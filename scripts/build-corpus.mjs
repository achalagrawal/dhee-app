// Builds the import file for Dhee's own copy of the books (convex/corpus.ts).
//
//   node scripts/build-corpus.mjs <path/to/db.sqlite3> [out.zip]
//
// Reads the book server's SQLite database, read-only, and writes a zip in
// Convex's import layout, .corpus/corpus.zip by default. Load it with:
//
//   npx convex import --replace .corpus/corpus.zip          # this backend
//   npx convex import --replace --prod .corpus/corpus.zip   # production
//
// Use --replace, never --replace-all: the first swaps the three corpus tables
// in one transaction, the second also empties every other table.
//
// The books' text must not be committed, so .corpus/ is in .gitignore. The
// search rows are written by the same code that reads them, which is why this
// needs a Node that runs TypeScript directly (22.18 or later).

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { encodeText } from "../convex/lib/corpusText.ts";

const [source, target = ".corpus/corpus.zip"] = process.argv.slice(2);
if (!source) {
  console.error(
    "Usage: node scripts/build-corpus.mjs <path/to/db.sqlite3> [out.zip]",
  );
  process.exit(1);
}

const db = new DatabaseSync(source, { readOnly: true });
const pages = db
  .prepare(
    `select p.book_id as bookId, p.page_no as pageNo, p.content
       from book_page p join book_book b on b.id = p.book_id
      where b.publish_status = 'published'
      order by p.book_id, p.page_no`,
  )
  .all();

const tocRows = db
  .prepare(
    `select id, book_id as bookId, parent_id as parent, chapter_name as title,
            page_no as pageNo
       from book_toc order by "order", page_no`,
  )
  .all();

function toc(bookId, parent = null, depth = 0) {
  return tocRows
    .filter((row) => row.bookId === bookId && row.parent === parent)
    .flatMap((row) => [
      { title: row.title, pageNo: row.pageNo, depth },
      ...toc(bookId, row.id, depth + 1),
    ]);
}

const books = db
  .prepare(
    `select id as bookId, title, author_name as author, category,
            total_pages as totalPages
       from book_book where publish_status = 'published' order by id`,
  )
  .all()
  .map((book) => ({
    ...book,
    lastPage: Math.max(
      0,
      ...pages.filter((p) => p.bookId === book.bookId).map((p) => p.pageNo),
    ),
    toc: toc(book.bookId),
  }));

const tables = {
  corpusBooks: books,
  corpusPages: pages,
  corpusSearch: pages.map(({ bookId, pageNo, content }) => ({
    bookId,
    pageNo,
    text: encodeText(content),
  })),
};

const out = path.resolve(target);
const dir = path.dirname(out);
fs.mkdirSync(dir, { recursive: true });
for (const [table, rows] of Object.entries(tables)) {
  fs.mkdirSync(path.join(dir, table), { recursive: true });
  fs.writeFileSync(
    path.join(dir, table, "documents.jsonl"),
    rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
  );
}
fs.rmSync(out, { force: true });
const zipped = spawnSync(
  "zip",
  ["-qr", out, ...Object.keys(tables).map((t) => `${t}/documents.jsonl`)],
  { cwd: dir, stdio: "inherit" },
);
if (zipped.status !== 0) {
  console.error("Could not write the zip.");
  process.exit(1);
}
let longest = 0;
for (const { text } of tables.corpusSearch) {
  for (const word of text.split(" ")) longest = Math.max(longest, word.length);
}
console.log(
  `${books.length} books, ${pages.length} pages → ${out}\n` +
    `Longest search token: ${longest} characters (the index drops 32 and over).`,
);
