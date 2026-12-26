# Spec: The books on Convex

**Epic:** 3 — Chat & messages
**Status when written:** ⬜

## Why

Exact search, page reading, contents and the book list all went through the MD
MCP server to the old book server, `db.madhyasth.org`. That server has answered
503 since 2026-12-05, and four of Dhee's six corpus tools failed with it. The
books rarely change, so Dhee keeps its own copy.

## Behavioral contract

- `searchExactPhrase`, `readPage`, `readBookToc` and `listBooks` answer from
  Convex. `searchWisdom` and `lookupDefinition` use the MCP server, which is a
  Convex project of its own at `mcp.dhee.app` (repo md-mcp) with no access to
  Dhee's data. It searches 12 books by meaning; the old one searched 5.
- Every call to it carries `X-Mcp-Private`, so its search log keeps no text from
  Dhee. The queries can be people's own words, incognito chats included.
- The tools call books by code (`MVD`, `SB`); `convex/lib/books.ts` has the list.
  The tables and the search index keep the old server's numbers, which
  `convex/md.ts` translates both ways. The tools still accept them, since older
  chats carry them. Page numbers are the old server's too.
- An id that names no book is an error listing the real ones, in searches too.
- Exact search returns pages with the words in a row first, then pages with
  them close together, marked `near`. `phrase_matches` counts the first kind.
  Interchangeable spellings match (संबंध / सम्बन्ध).
- A page gives `next_page` and `previous_page`, or null at the book's ends.
- One search checks at most 1,000 pages. For a very common word the total is
  then a minimum, marked `total_is_minimum`.
- A deployment with no copy loaded falls back to the MCP server.
- A wrong page is answered with the range that exists. An unreachable book list
  is never reported as a wrong book id.

## Backend contract

- Tables: `corpusBooks`, `corpusPages`, `corpusSearch`.
- Functions (internal): `corpus.books`, `corpus.toc`, `corpus.page`,
  `corpus.exactSearch`. Each returns the MCP server's JSON envelope, or null
  when no copy is loaded. `convex/md.ts` calls them first.
- Why a separate search table: Convex's tokenizer splits Hindi words at the
  virama. `convex/lib/corpusText.ts` writes each word as one ASCII token.
- Tests: `convex/corpus.test.ts`, `convex/lib/corpusText.test.ts`.

- `convex/corpusHttp.ts` serves the same envelopes read-only at `/corpus/books`,
  `/toc`, `/page` and `/search`, for the MCP server. Open, as the books are
  public; it never calls the MCP server, so the two can't loop. It takes and
  gives books by number, which that server translates itself.

## Loading the books

The text is not committed. Build it from the book server's SQLite file:

```bash
node scripts/build-corpus.mjs path/to/db.sqlite3
npx convex import --replace .corpus/corpus.zip         # this backend
npx convex import --replace --prod .corpus/corpus.zip  # production
```

Never `--replace-all`, which also empties every other table. After changing
`corpusText.ts`, rebuild and import again.

## Not in this step

- The new book server's text (`be.madhyasth.org`), which has different page
  numbers and book codes. It has to arrive together with a new index for search
  by meaning, or citations stop matching.
