import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { type QueryCtx, internalQuery } from "./_generated/server";
import { explainPageError } from "./lib/corpusRecovery";
import {
  encodeWord,
  matchKind,
  snippetAround,
  wordsOf,
} from "./lib/corpusText";

// Dhee's own copy of the books, so reading them doesn't depend on anyone
// else's server being up. The rows are built by scripts/build-corpus.mjs and
// loaded with `convex import`; nothing in the app writes them.
//
// Each query answers with the same JSON envelope the corpus MCP server sends,
// because that is what the tools and prompts are written against. Null means
// this deployment has no copy loaded (a fresh worktree, a preview), and the
// caller goes to the MCP server instead. md-mcp has a copy of this file and of
// lib/corpusText.ts, so change both. See docs/build/specs/corpus-on-convex.md.

const envelope = v.union(v.null(), v.string());

/** More than there are books; a bound, not a page size. */
const MAX_BOOKS = 100;

async function allBooks(ctx: QueryCtx): Promise<Doc<"corpusBooks">[]> {
  return await ctx.db
    .query("corpusBooks")
    .withIndex("by_bookId")
    .order("desc")
    .take(MAX_BOOKS);
}

const forErrors = (books: Doc<"corpusBooks">[]) =>
  books.map((b) => ({
    id: b.bookId,
    title: b.title,
    last_page: b.lastPage,
  }));

/** The number of a book's nearest page after or before one, or null. */
async function neighbour(
  ctx: QueryCtx,
  bookId: number,
  pageNo: number,
  side: "next" | "previous",
): Promise<number | null> {
  const pages = ctx.db.query("corpusPages");
  const found =
    side === "next"
      ? await pages
          .withIndex("by_bookId_and_pageNo", (q) =>
            q.eq("bookId", bookId).gt("pageNo", pageNo),
          )
          .first()
      : await pages
          .withIndex("by_bookId_and_pageNo", (q) =>
            q.eq("bookId", bookId).lt("pageNo", pageNo),
          )
          .order("desc")
          .first();
  return found?.pageNo ?? null;
}

const frontMatter = (pageNo: number) =>
  pageNo < 0 ? { is_front_matter: true } : {};

export const books = internalQuery({
  args: {},
  returns: envelope,
  handler: async (ctx) => {
    const all = await allBooks(ctx);
    if (all.length === 0) return null;
    return JSON.stringify({
      count: all.length,
      results: all.map((b) => ({
        id: b.bookId,
        title: b.title,
        author_name: b.author,
        last_page: b.lastPage,
      })),
    });
  },
});

type TocNode = {
  chapter_name: string;
  page_no: number;
  is_front_matter?: boolean;
  children?: TocNode[];
};

/** The flat, in-order rows back into the nested shape the model is used to. */
function nest(toc: Doc<"corpusBooks">["toc"]): TocNode[] {
  const roots: TocNode[] = [];
  const path: TocNode[] = [];
  for (const { title, pageNo, depth } of toc) {
    const node: TocNode = {
      chapter_name: title,
      page_no: pageNo,
      ...frontMatter(pageNo),
    };
    path.length = Math.min(path.length, depth);
    const parent = path.at(-1);
    if (parent) (parent.children ??= []).push(node);
    else roots.push(node);
    path.push(node);
  }
  return roots;
}

export const toc = internalQuery({
  args: { bookId: v.number() },
  returns: envelope,
  handler: async (ctx, { bookId }) => {
    const book = await ctx.db
      .query("corpusBooks")
      .withIndex("by_bookId", (q) => q.eq("bookId", bookId))
      .unique();
    if (book) {
      const results = nest(book.toc);
      return JSON.stringify({
        count: results.length,
        book_id: bookId,
        book_title: book.title,
        last_page: book.lastPage,
        results,
      });
    }
    const all = await allBooks(ctx);
    if (all.length === 0) return null;
    return JSON.stringify({ error: explainPageError(forErrors(all), bookId) });
  },
});

export const page = internalQuery({
  args: { bookId: v.number(), pageNo: v.number() },
  returns: envelope,
  handler: async (ctx, { bookId, pageNo }) => {
    const book = await ctx.db
      .query("corpusBooks")
      .withIndex("by_bookId", (q) => q.eq("bookId", bookId))
      .unique();
    const found = book
      ? await ctx.db
          .query("corpusPages")
          .withIndex("by_bookId_and_pageNo", (q) =>
            q.eq("bookId", bookId).eq("pageNo", pageNo),
          )
          .unique()
      : null;
    if (!book || !found) {
      const all = await allBooks(ctx);
      if (all.length === 0) return null;
      const first = await neighbour(ctx, bookId, -Infinity, "next");
      return JSON.stringify({
        error:
          explainPageError(
            forErrors(all),
            bookId,
            pageNo,
            first ?? undefined,
          ) ?? `${book?.title ?? "This book"} has no page ${pageNo}.`,
      });
    }
    // Numbers, not flags: page -1 is followed by 1, so adding one won't do.
    return JSON.stringify({
      count: 1,
      next_page: await neighbour(ctx, bookId, pageNo, "next"),
      previous_page: await neighbour(ctx, bookId, pageNo, "previous"),
      results: [
        {
          book_id: bookId,
          book_title: book.title,
          category: book.category,
          page_no: pageNo,
          ...frontMatter(pageNo),
          content: found.content,
        },
      ],
    });
  },
});

const PAGE_SIZE = 10;
/** Convex reads at most 1,024 rows from a text index per query. */
const MAX_CANDIDATES = 1000;
/** Convex takes at most 16 terms in one search. */
const MAX_TERMS = 16;

export const exactSearch = internalQuery({
  args: {
    query: v.string(),
    page: v.optional(v.number()),
    bookIds: v.optional(v.array(v.number())),
  },
  returns: envelope,
  handler: async (ctx, { query, page, bookIds }) => {
    const all = await allBooks(ctx);
    if (all.length === 0) return null;

    const words = wordsOf(query);
    const tokens = words.map(encodeWord);
    const terms = tokens.slice(0, MAX_TERMS).join(" ");
    const wanted = new Set(bookIds ?? []);
    const scopes: Array<number | null> =
      wanted.size === 0
        ? [null]
        : all.map((b) => b.bookId).filter((id) => wanted.has(id));

    // The index finds pages with any of the words, best first; matchKind then
    // keeps the ones that really hold them together.
    const phrase: Doc<"corpusSearch">[] = [];
    const near: Doc<"corpusSearch">[] = [];
    let budget = tokens.length === 0 ? 0 : MAX_CANDIDATES;
    let truncated = false;
    for (const scope of scopes) {
      if (budget <= 0) break;
      const candidates = await ctx.db
        .query("corpusSearch")
        .withSearchIndex("search_text", (q) => {
          const search = q.search("text", terms);
          return scope === null ? search : search.eq("bookId", scope);
        })
        .take(budget);
      budget -= candidates.length;
      truncated = budget <= 0;
      for (const row of candidates) {
        const kind = matchKind(row.text, tokens);
        if (kind === "phrase") phrase.push(row);
        else if (kind === "near") near.push(row);
      }
    }

    const hits = [
      ...phrase.map((row) => ({ ...row, near: false })),
      ...near.map((row) => ({ ...row, near: true })),
    ];
    const current = Math.max(1, Math.floor(page ?? 1));
    const shown = hits.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
    const titles = new Map(all.map((b) => [b.bookId, b.title]));
    const results = await Promise.all(
      shown.map(async ({ bookId, pageNo, near }) => {
        const found = await ctx.db
          .query("corpusPages")
          .withIndex("by_bookId_and_pageNo", (q) =>
            q.eq("bookId", bookId).eq("pageNo", pageNo),
          )
          .unique();
        return {
          book_id: bookId,
          book_title: titles.get(bookId) ?? "",
          page_no: pageNo,
          ...frontMatter(pageNo),
          ...(near ? { near: true } : {}),
          snippet: snippetAround(found?.content ?? "", words),
        };
      }),
    );
    return JSON.stringify({
      count: results.length,
      query,
      total_matches: hits.length,
      // How many of those hold the words in a row; the rest hold them close by.
      ...(words.length > 1 ? { phrase_matches: phrase.length } : {}),
      // One search may read only so many pages, and common words use them up.
      ...(truncated && hits.length > 0 ? { total_is_minimum: true } : {}),
      page: current,
      total_pages: Math.max(1, Math.ceil(hits.length / PAGE_SIZE)),
      has_more: hits.length > current * PAGE_SIZE,
      results,
    });
  },
});
