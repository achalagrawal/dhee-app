import type { HttpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";

// The books over HTTP, read-only, for the MD MCP server (md-mcp), which used
// to read them from the old book server. The bodies are the same envelopes
// Dhee's own tools get, so the MCP server passes them straight through.
//
//   GET /corpus/books
//   GET /corpus/toc?book_id=138
//   GET /corpus/page?book_id=138&page_no=63
//   GET /corpus/search?q=…&page=1&book_ids=138,142
//
// Open, like the MCP server in front of it and the book server before it: the
// books are public and nothing about a person is reachable from here. Queries
// go to Convex only, never back to the MCP server, so the two can't loop.

const MAX_QUERY_CHARS = 500;
const MAX_BOOK_IDS = 50;

function json(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

const badRequest = (error: string) => json(JSON.stringify({ error }), 400);

/** An envelope as a response: 404 when it is an error, 503 with no books. */
function send(envelope: string | null): Response {
  if (envelope === null) {
    return json(
      JSON.stringify({ error: "The books are not loaded on this deployment." }),
      503,
    );
  }
  return json(envelope, envelope.startsWith('{"error"') ? 404 : 200);
}

/** A whole-number parameter; undefined when absent, null when malformed. */
function integer(params: URLSearchParams, name: string) {
  const raw = params.get(name);
  if (raw === null) return undefined;
  return /^-?\d{1,6}$/.test(raw) ? Number(raw) : null;
}

const books = httpAction(async (ctx) =>
  send(await ctx.runQuery(internal.corpus.books, {})),
);

const toc = httpAction(async (ctx, request) => {
  const bookId = integer(new URL(request.url).searchParams, "book_id");
  if (bookId == null) return badRequest("book_id must be a whole number.");
  return send(await ctx.runQuery(internal.corpus.toc, { bookId }));
});

const page = httpAction(async (ctx, request) => {
  const params = new URL(request.url).searchParams;
  const bookId = integer(params, "book_id");
  const pageNo = integer(params, "page_no");
  if (bookId == null || pageNo == null) {
    return badRequest("book_id and page_no must be whole numbers.");
  }
  return send(await ctx.runQuery(internal.corpus.page, { bookId, pageNo }));
});

const search = httpAction(async (ctx, request) => {
  const params = new URL(request.url).searchParams;
  const query = params.get("q")?.trim() ?? "";
  if (query === "" || query.length > MAX_QUERY_CHARS) {
    return badRequest(`q must be 1 to ${MAX_QUERY_CHARS} characters.`);
  }
  const page = integer(params, "page");
  if (page === null) return badRequest("page must be a whole number.");
  const ids = (params.get("book_ids") ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (ids.length > MAX_BOOK_IDS || !ids.every((id) => /^\d{1,6}$/.test(id))) {
    return badRequest("book_ids must be comma-separated book ids.");
  }
  return send(
    await ctx.runQuery(internal.corpus.exactSearch, {
      query,
      page,
      bookIds: ids.length > 0 ? ids.map(Number) : undefined,
    }),
  );
});

export function registerCorpusRoutes(http: HttpRouter) {
  http.route({ path: "/corpus/books", method: "GET", handler: books });
  http.route({ path: "/corpus/toc", method: "GET", handler: toc });
  http.route({ path: "/corpus/page", method: "GET", handler: page });
  http.route({ path: "/corpus/search", method: "GET", handler: search });
}
