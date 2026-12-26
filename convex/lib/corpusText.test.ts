import { describe, expect, test } from "vitest";
import {
  encodeText,
  encodeWord,
  fold,
  matchKind,
  snippetAround,
  wordsOf,
} from "./corpusText";

const tokens = (query: string) => wordsOf(query).map(encodeWord);
const match = (text: string, query: string) =>
  matchKind(encodeText(text), tokens(query));

describe("fold", () => {
  test.each([
    ["सम्बन्ध", "संबंध"],
    ["अखण्ड", "अखंड"],
    ["पाँच", "पांच"],
    ["दुःख", "दुख"],
    // The nukta letter as one code point and as two.
    ["\u0958लम", "क\u093cलम"],
  ])("%s and %s fold alike", (a, b) => {
    expect(fold(a).text).toBe(fold(b).text);
  });

  test("keeps different words different", () => {
    expect(fold("जन्म").text).toBe("जन्म");
    expect(fold("सुख").text).not.toBe(fold("दुख").text);
  });

  test("says where each character came from", () => {
    const original = "सम्बन्ध है";
    const { text, at } = fold(original);
    expect(at).toHaveLength(text.length);
    expect(original[at[text.indexOf("है")]!]).toBe("ह");
  });
});

describe("encoding", () => {
  test("every word is one plain ASCII token, conjuncts included", () => {
    expect(encodeText("सत्य, अस्तित्व — न्याय।")).toMatch(
      /^[a-z0-9]+ [a-z0-9]+ [a-z0-9]+$/,
    );
  });

  test("words that differ encode differently", () => {
    const words = ["सत्य", "सत", "सत्व", "सती", "61", "६१", "a", "क"];
    expect(new Set(words.map(encodeWord)).size).toBe(words.length);
  });

  test("tokens stay under the index's 32-character limit", () => {
    expect(encodeWord("मानवसंचेतनावादीमनोविज्ञान").length).toBeLessThan(32);
  });
});

describe("matchKind", () => {
  test("words in a row are a phrase, words close by are near", () => {
    expect(match("यह जीवन विद्या है", "जीवन विद्या")).toBe("phrase");
    expect(match("विद्या और जीवन", "जीवन विद्या")).toBe("near");
  });

  test("one word missing, or far away, is no match", () => {
    expect(match("यह जीवन है", "जीवन विद्या")).toBeNull();
    expect(match(`जीवन ${"और ".repeat(30)}विद्या`, "जीवन विद्या")).toBeNull();
  });

  test("finds a word inside a longer one, but not a half-read sign", () => {
    expect(match("सहजीवन", "जीवन")).toBe("phrase");
    // Every pair of single letters, in case one sign's second half reads as
    // the start of another word.
    expect(matchKind("0aab", ["ab"])).toBe("phrase");
    expect(matchKind("0ab", ["ab"])).toBeNull();
  });

  test("a query with no words matches nothing", () => {
    expect(match("जीवन", " — ।")).toBeNull();
  });
});

describe("snippetAround", () => {
  const page = `${"पहले का पाठ ".repeat(40)}यहाँ सम्बन्ध की पहचान है। ${"बाद का पाठ ".repeat(60)}`;

  test("shows the original spelling around the match, cut between words", () => {
    const snippet = snippetAround(page, wordsOf("संबंध"));
    expect(snippet).toContain("यहाँ सम्बन्ध की पहचान है।");
    expect(snippet.length).toBeLessThan(470);
    expect(snippet).toMatch(/^…(पहले|का|पाठ) /);
    expect(snippet).toMatch(/ (बाद|का|पाठ)…$/);
  });

  test("finds the phrase across punctuation, not the first of its words", () => {
    const far = `जीवन है। ${"और बात ".repeat(120)}जीवन, विद्या का अर्थ।`;
    expect(snippetAround(far, wordsOf("जीवन विद्या"))).toContain(
      "जीवन, विद्या का अर्थ",
    );
  });

  test("a short page comes back whole", () => {
    expect(snippetAround("जीवन है।", wordsOf("जीवन"))).toBe("जीवन है।");
  });
});
