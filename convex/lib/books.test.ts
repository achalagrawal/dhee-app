import { describe, expect, test } from "vitest";
import { bookNumber, codeOf, withBookCodes } from "./books";

describe("book codes", () => {
  test("a code, in any case, and the old number are the same book", () => {
    expect(["MVD", " mvd ", "138", 138].map(bookNumber)).toEqual([
      138, 138, 138, 138,
    ]);
    expect(["MVD", "mvd", 138].map(codeOf)).toEqual(["MVD", "MVD", "MVD"]);
  });

  test("a book without a code goes by its number, and junk is no book", () => {
    expect(codeOf(999)).toBe("999");
    expect(bookNumber("AD")).toBeNull();
  });
});

describe("withBookCodes", () => {
  test("names the envelope's book and each result's", () => {
    const text = JSON.stringify({
      book_id: 138,
      results: [{ id: 142, title: "…" }, { book_id: 110, page_no: 139 }, null],
    });
    expect(JSON.parse(withBookCodes(text))).toEqual({
      book_id: "MVD",
      results: [
        { id: "VJ", title: "…" },
        { book_id: "SB", page_no: 139 },
        null,
      ],
    });
  });

  test("leaves codes and plain text alone", () => {
    const coded = '{"results":[{"book_id":"MVD"}]}';
    expect(withBookCodes(coded)).toBe(coded);
    expect(withBookCodes("No results found.")).toBe("No results found.");
  });
});
