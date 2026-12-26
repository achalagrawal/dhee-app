// What a corpus tool does when its first answer is empty, so the model gets
// something usable in the same round instead of spending another one.
//
// On the 2026-11-28 prod export a tool round cost 4–7 seconds of model time
// and the tools themselves about one. Many of those rounds existed only
// because a tool came back empty:
//
//   - lookupDefinition missed 16% of the time. A tenth of the misses were the
//     right word in another spelling — सह-अस्तित्व for सहअस्तित्व, सम्बन्ध for
//     संबंध, अखंड for अखण्ड — and 41% of multi-word lookups missed outright.
//   - searchExactPhrase came back empty 44% of the time on Sonnet 5, because
//     models use it as a keyword search: 19% empty at one word, 92% at six.
//   - readPage failed on book ids that don't exist, and on the page numbers
//     lookupDefinition returns, which belong to the lexicon, not to a book.
//
// Each of those cost a round. Pure functions here; convex/md.ts does the I/O.

import { type BookId, codeOf } from "./books";

/** A corpus tool's JSON envelope, parsed, or null when it isn't JSON. */
export type Envelope = {
  count?: number;
  results?: unknown[];
  related?: unknown[];
  error?: string;
  [key: string]: unknown;
};

export function parseEnvelope(text: string): Envelope | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Envelope)
      : null;
  } catch {
    return null;
  }
}

/** True when an envelope holds no results and no related names. */
export function isEmpty(envelope: Envelope | null): boolean {
  if (!envelope || envelope.error) return false;
  const results = envelope.results?.length ?? envelope.count ?? 0;
  return results === 0 && (envelope.related?.length ?? 0) === 0;
}

// A nasal consonant with a virama before a consonant of its own class is
// written either way in these books: सम्बन्ध / संबंध, अखण्ड / अखंड.
const NASAL_BY_CLASS: Array<[string, string]> = [
  ["ङ", "कखगघ"],
  ["ञ", "चछजझ"],
  ["ण", "टठडढ"],
  ["न", "तथदध"],
  ["म", "पफबभ"],
];
const VIRAMA = "्";
const ANUSVARA = "ं";

/** Every half-nasal conjunct written as an anusvara: संबंध, अखंड. */
export function toAnusvara(word: string): string {
  let out = word;
  for (const [nasal, consonants] of NASAL_BY_CLASS) {
    out = out.replace(
      new RegExp(`${nasal}${VIRAMA}(?=[${consonants}])`, "g"),
      ANUSVARA,
    );
  }
  return out;
}

/** Every anusvara before a class consonant written as its half nasal. */
export function fromAnusvara(word: string): string {
  return word.replace(
    new RegExp(`${ANUSVARA}(?=([क-ह]))`, "g"),
    (_m, next: string) => {
      const match = NASAL_BY_CLASS.find(([, cs]) => cs.includes(next));
      return match ? `${match[0]}${VIRAMA}` : ANUSVARA;
    },
  );
}

/**
 * Other spellings of a term to try when the one asked for has no entry,
 * most likely first, without the original. Hyphens dropped or made spaces,
 * spaces dropped, nasals either way, chandrabindu as anusvara, visarga and
 * nukta dropped.
 */
export function spellingVariants(word: string): string[] {
  const base = word.trim().replace(/\s+/g, " ");
  const shapes = new Set<string>([
    base.replace(/-/g, ""),
    base.replace(/-/g, " "),
    base.replace(/[\s-]/g, ""),
  ]);
  shapes.add(base);
  const out = new Set<string>();
  for (const shape of shapes) {
    for (const form of [
      shape,
      toAnusvara(shape),
      fromAnusvara(shape),
      shape.replace(/ँ/g, ANUSVARA),
      shape.replace(/ः/g, ""),
      shape.replace(/़/g, ""),
    ]) {
      out.add(form);
    }
  }
  out.delete(base);
  out.delete(word);
  return [...out].filter((v) => v.trim().length > 0).slice(0, 8);
}

/** The words of a phrase worth looking up on their own, longest first. */
export function phraseWords(phrase: string): string[] {
  const words = phrase
    .split(/[\s\-–—,;:/]+/)
    .map((w) => w.replace(/[^\p{L}\p{M}]/gu, ""))
    .filter((w) => [...w].length >= 2);
  return [...new Set(words)]
    .sort((a, b) => [...b].length - [...a].length)
    .slice(0, 3);
}

/** What the model is told about a lookup's `pageno`. */
export const LEXICON_PAGE_NOTE =
  "pageno is a page of Paribhasha Sanhita (परिभाषा संहिता), the darshan's book of definitions, not of any book in listBooks. Cite it as परिभाषा संहिता with this page, never as a page of another book, and don't pass it to readPage.";

/** What the model is told about the passages a search by meaning returns. */
export const EXCERPT_NOTE =
  "Each text is an excerpt; its page says more before or after it. Never say what a whole page covers, or how it begins or ends, from an excerpt: open the page with readPage first.";

/**
 * Says that search results are excerpts. On 2026-12-27 all three models, asked
 * for the main point of two pages, took excerpts of under half of each for the
 * whole. It goes ahead of the results, because the app's own first lookups are
 * cut to length from the end.
 */
export function markExcerpts(text: string): string {
  const envelope = parseEnvelope(text);
  if (!envelope?.results?.length) return text;
  const { results, ...rest } = envelope;
  return JSON.stringify({ ...rest, about_text: EXCERPT_NOTE, results });
}

/** Adds fields to an envelope and serialises it again. */
export function annotate(
  envelope: Envelope,
  fields: Record<string, unknown>,
): string {
  return JSON.stringify({ ...envelope, ...fields });
}

/** Words in an exact-phrase query, for the hint about keeping it short. */
export function wordCount(query: string): number {
  return query.trim().split(/\s+/).filter(Boolean).length;
}

export type Book = {
  id: BookId;
  title: string;
  total_pages?: number;
  /** The last numbered page, when known: total_pages also counts front matter. */
  last_page?: number;
};

/**
 * Why a readPage failed, in terms the model can act on: which ids exist, or
 * which pages a real book has. Null when the book and page look valid, so the
 * server's own error stands — and when the list of books is empty, which means
 * the list couldn't be fetched, not that the id is wrong. During the December
 * 2026 outage that case told models a real book didn't exist.
 */
export function explainPageError(
  books: Book[],
  bookId: BookId,
  pageNo?: number,
  /** The book's first page: below zero when it has front matter. */
  firstPage?: number,
): string | null {
  if (books.length === 0) return null;
  const book = books.find((b) => codeOf(b.id) === codeOf(bookId));
  if (!book) {
    const ids = books.map((b) => `${codeOf(b.id)} (${b.title})`).join(", ");
    return `There is no book with id ${bookId}. Book ids come from listBooks or a search result; the books are: ${ids}. If this page number came from lookupDefinition, it is a page of Paribhasha Sanhita and can't be read here.`;
  }
  const last = book.last_page ?? book.total_pages;
  if (last === undefined || pageNo === undefined) return null;
  if (pageNo >= 1 && pageNo <= last) return null;
  const frontMatter =
    firstPage !== undefined && firstPage < 0
      ? `, and front matter ${firstPage} to -1`
      : "";
  const range = `${book.title} has pages 1–${last}${frontMatter}; there is no page ${pageNo}.`;
  return pageNo > last
    ? `${range} If this page number came from lookupDefinition, it is a page of Paribhasha Sanhita, not of this book.`
    : range;
}
