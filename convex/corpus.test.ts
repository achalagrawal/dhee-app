import { afterEach, describe, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import { encodeText } from "./lib/corpusText";
import { initTest } from "./test.setup";

type Harness = ReturnType<typeof initTest>;

const BOOKS = [
  {
    bookId: 138,
    title: "पहली किताब",
    author: "लेखक",
    category: "darshan",
    totalPages: 4,
    lastPage: 3,
    toc: [
      { title: "प्रस्तावना", pageNo: -1, depth: 0 },
      { title: "अध्याय 1", pageNo: 1, depth: 0 },
      { title: "भाग क", pageNo: 2, depth: 1 },
      { title: "अध्याय 2", pageNo: 3, depth: 0 },
    ],
  },
  {
    bookId: 142,
    title: "दूसरी किताब",
    author: "लेखक",
    category: "vaad",
    totalPages: 1,
    lastPage: 1,
    toc: [],
  },
];

const PAGES: Array<[number, number, string]> = [
  [138, -1, "प्रस्तावना में सत्य की चर्चा।"],
  [138, 1, "सत्य एक है। सम्बन्ध की पहचान।"],
  [138, 2, "सत असत का भेद।"],
  [138, 3, "पहचान और संबंध, दोनों।"],
  [142, 1, "संबंध की पहचान यहाँ भी है।"],
];

async function load(t: Harness) {
  await t.run(async (ctx) => {
    for (const book of BOOKS) await ctx.db.insert("corpusBooks", book);
    for (const [bookId, pageNo, content] of PAGES) {
      await ctx.db.insert("corpusPages", { bookId, pageNo, content });
      await ctx.db.insert("corpusSearch", {
        bookId,
        pageNo,
        text: encodeText(content),
      });
    }
  });
}

/** Fails any call that leaves Convex. */
function noNetwork() {
  const fetch = vi.fn(async () => {
    throw new Error("went to the network");
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe("corpus — with the books loaded, the tools never leave Convex", () => {
  test("lists the books", async () => {
    const t = initTest();
    await load(t);
    const fetch = noNetwork();
    const out = JSON.parse(await t.action(internal.md.listBooks, {}));
    expect(out.count).toBe(2);
    expect(out.results[1]).toEqual({
      id: "MVD",
      title: "पहली किताब",
      author_name: "लेखक",
      last_page: 3,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  test("nests a table of contents and marks front matter", async () => {
    const t = initTest();
    await load(t);
    noNetwork();
    const out = JSON.parse(
      await t.action(internal.md.getBookToc, { bookId: 138 }),
    );
    expect(out).toEqual({
      count: 3,
      book_id: "MVD",
      book_title: "पहली किताब",
      last_page: 3,
      results: [
        { chapter_name: "प्रस्तावना", page_no: -1, is_front_matter: true },
        {
          chapter_name: "अध्याय 1",
          page_no: 1,
          children: [{ chapter_name: "भाग क", page_no: 2 }],
        },
        { chapter_name: "अध्याय 2", page_no: 3 },
      ],
    });
  });

  test("reads a page, and steps from front matter to page 1", async () => {
    const t = initTest();
    await load(t);
    noNetwork();
    const read = async (pageNo: number) =>
      JSON.parse(
        await t.action(internal.md.getBookPage, { bookId: 138, pageNo }),
      );
    const front = await read(-1);
    expect(front).toMatchObject({ next_page: 1, previous_page: null });
    expect(front.results[0].is_front_matter).toBe(true);
    const last = await read(3);
    expect(last).toMatchObject({
      count: 1,
      next_page: null,
      previous_page: 2,
    });
    expect(last.results[0]).toMatchObject({
      book_id: "MVD",
      page_no: 3,
      content: "पहचान और संबंध, दोनों।",
    });
  });

  test("a wrong page or book is explained with what does exist", async () => {
    const t = initTest();
    await load(t);
    noNetwork();
    const error = async (bookId: number, pageNo: number) =>
      JSON.parse(await t.action(internal.md.getBookPage, { bookId, pageNo }))
        .error as string;
    // The last numbered page, not the count that includes front matter.
    expect(await error(138, 4)).toContain("pages 1–3");
    expect(await error(138, 0)).toBe(
      "पहली किताब has pages 1–3, and front matter -1 to -1; there is no page 0.",
    );
    expect(await error(999, 1)).toContain("MVD (पहली किताब)");
    const toc = JSON.parse(
      await t.action(internal.md.getBookToc, { bookId: 999 }),
    );
    expect(toc.error).toContain("no book with id 999");
  });

  test("takes a book by its code or its number", async () => {
    const t = initTest();
    await load(t);
    noNetwork();
    for (const bookId of ["MVD", "mvd", "138", 138]) {
      const out = JSON.parse(
        await t.action(internal.md.getBookPage, { bookId, pageNo: 1 }),
      );
      expect(out.results[0].book_id).toBe("MVD");
    }
    for (const out of [
      await t.action(internal.md.getBookPage, { bookId: "XYZ", pageNo: 1 }),
      await t.action(internal.md.getBookToc, { bookId: "XYZ" }),
      await t.action(internal.md.lexicalSearch, {
        query: "सत्य",
        bookIds: ["MVD", "XYZ"],
      }),
      await t.action(internal.md.semanticSearch, {
        query: "सत्य",
        bookIds: ["XYZ"],
      }),
    ]) {
      expect(JSON.parse(out).error).toContain("no book with id XYZ");
      expect(JSON.parse(out).error).toContain("VJ (दूसरी किताब)");
    }
  });

  test("a book without a chapter list says so", async () => {
    const t = initTest();
    await load(t);
    noNetwork();
    const out = JSON.parse(
      await t.action(internal.md.getBookToc, { bookId: "VJ" }),
    );
    expect(out).toMatchObject({ count: 0, book_title: "दूसरी किताब" });
    expect(out.note).toContain("no table of contents");
  });
});

describe("corpus — exact search", () => {
  const search = async (
    t: Harness,
    args: { query: string; page?: number; bookIds?: Array<string | number> },
  ) => JSON.parse(await t.action(internal.md.lexicalSearch, args));
  const where = (out: { results: { book_id: string; page_no: number }[] }) =>
    out.results.map((r) => `${r.book_id}:${r.page_no}`).sort();

  test("finds the word itself, not its pieces", async () => {
    const t = initTest();
    await load(t);
    noNetwork();
    const out = await search(t, { query: "सत्य" });
    expect(where(out)).toEqual(["MVD:-1", "MVD:1"]);
    expect(out).toMatchObject({ total_matches: 2, has_more: false });
  });

  test("matches either spelling, words in a row first", async () => {
    const t = initTest();
    await load(t);
    noNetwork();
    const out = await search(t, { query: "संबंध की पहचान" });
    expect(where(out)).toEqual(["MVD:1", "VJ:1"]);
    const near = await search(t, { query: "संबंध पहचान" });
    expect(where(near)).toEqual(["MVD:1", "MVD:3", "VJ:1"]);
  });

  test("tells pages with the phrase from pages with only its words", async () => {
    const t = initTest();
    await load(t);
    noNetwork();
    const out = await search(t, { query: "पहचान यहाँ" });
    expect(out).toMatchObject({ total_matches: 1, phrase_matches: 1 });
    expect(out.results[0].near).toBeUndefined();
    const loose = await search(t, { query: "संबंध पहचान" });
    expect(loose).toMatchObject({ total_matches: 3, phrase_matches: 0 });
    expect(loose.results.every((r: { near?: boolean }) => r.near)).toBe(true);
    // One word can't be close to itself.
    expect(await search(t, { query: "सत्य" })).not.toHaveProperty(
      "phrase_matches",
    );
  });

  test("stays inside the books asked for", async () => {
    const t = initTest();
    await load(t);
    noNetwork();
    for (const bookIds of [["VJ"], [142]]) {
      expect(where(await search(t, { query: "संबंध", bookIds }))).toEqual([
        "VJ:1",
      ]);
    }
  });

  test("a page past the end is empty, and still says how many there are", async () => {
    const t = initTest();
    await load(t);
    noNetwork();
    expect(await search(t, { query: "सत्य", page: 2 })).toMatchObject({
      count: 0,
      total_matches: 2,
      total_pages: 1,
      has_more: false,
    });
  });
});

test("corpus — with no copy loaded, the tools still ask the server", async () => {
  const t = initTest();
  const names: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      names.push(JSON.parse(String(init.body)).params.name);
      const text = JSON.stringify({ count: 1, results: [{ id: 1 }] });
      return new Response(
        `data: ${JSON.stringify({ result: { content: [{ type: "text", text }] } })}\n\n`,
      );
    }),
  );
  await t.action(internal.md.listBooks, {});
  await t.action(internal.md.getBookToc, { bookId: 1 });
  await t.action(internal.md.getBookPage, { bookId: 1, pageNo: 1 });
  await t.action(internal.md.lexicalSearch, { query: "सत्य" });
  expect(names).toEqual([
    "list_books",
    "get_book_toc",
    "get_book_page",
    "lexical_search_books",
  ]);
});

describe("corpus — over HTTP, for the MCP server", () => {
  const get = async (t: Harness, path: string) => {
    const response = await t.fetch(path, { method: "GET" });
    return { status: response.status, body: await response.json() };
  };

  test("serves the same envelopes the tools get", async () => {
    const t = initTest();
    await load(t);
    expect(await get(t, "/corpus/books")).toMatchObject({
      status: 200,
      body: { count: 2 },
    });
    expect(await get(t, "/corpus/toc?book_id=138")).toMatchObject({
      status: 200,
      body: { count: 3 },
    });
    expect(await get(t, "/corpus/page?book_id=138&page_no=-1")).toMatchObject({
      status: 200,
      // Numbers here: the MCP server turns them into codes itself.
      body: { previous_page: null, results: [{ book_id: 138 }] },
    });
    const q = encodeURIComponent("संबंध");
    expect(await get(t, `/corpus/search?q=${q}&book_ids=142`)).toMatchObject({
      status: 200,
      body: { total_matches: 1 },
    });
  });

  test("a page that doesn't exist is a 404 that says what does", async () => {
    const t = initTest();
    await load(t);
    const { status, body } = await get(t, "/corpus/page?book_id=138&page_no=9");
    expect(status).toBe(404);
    expect(body.error).toContain("pages 1–3");
  });

  test.each([
    "/corpus/toc",
    "/corpus/page?book_id=138",
    "/corpus/page?book_id=x&page_no=1",
    "/corpus/search",
    "/corpus/search?q=a&page=two",
    "/corpus/search?q=a&book_ids=1;2",
    `/corpus/search?q=${"a".repeat(501)}`,
  ])("refuses %s", async (path) => {
    const t = initTest();
    await load(t);
    expect((await get(t, path)).status).toBe(400);
  });

  test("with no books loaded it says so, and asks no one else", async () => {
    const t = initTest();
    const fetch = noNetwork();
    expect((await get(t, "/corpus/books")).status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
  });
});
