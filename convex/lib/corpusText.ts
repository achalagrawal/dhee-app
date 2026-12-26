// Word search over the Devanagari books on Convex's text index.
//
// Convex tokenizes with Tantivy's SimpleTokenizer, which splits on anything
// that isn't alphanumeric — and the virama and some vowel signs aren't. So
// सत्य is indexed as सत and य: measured on this corpus, half of what a raw
// search for सत्य returned did not contain the word. The way round it is to
// index an ASCII copy, one token per word, and to search that copy with the
// query written the same way.
//
// The copy is written from a folded text, so the spellings these books and
// people use interchangeably (संबंध / सम्बन्ध, पाँच / पांच, दुःख / दुख) match.
//
// Pure, and free of imports: scripts/build-corpus.mjs runs this same file in
// Node to build the rows, so the index and the query can't drift apart.
// Changing FOLDING or the ENCODING means rebuilding and re-importing.

const VIRAMA = "\u094d";
const ANUSVARA = "\u0902";
const CHANDRABINDU = "\u0901";
// Visarga, nukta, zero-width joiners: dropped.
const DROPPED = new Set(["\u0903", "\u093c", "\u200c", "\u200d", "\ufeff"]);

// Half nasal + consonant of its own class → anusvara.
const CLASS_OF_NASAL: Record<string, string> = {
  ङ: "कखगघ",
  ञ: "चछजझ",
  ण: "टठडढ",
  न: "तथदध",
  म: "पफबभ",
};

export type Folded = {
  text: string;
  /** For each character of `text`, where it came from in the original. */
  at: number[];
};

/** Text with interchangeable spellings made one, keeping track of positions. */
export function fold(original: string): Folded {
  const chars: string[] = [];
  const from: number[] = [];
  for (let i = 0; i < original.length; i++) {
    // NFD splits a precomposed nukta letter (क़) so the nukta can be dropped.
    for (const c of original[i]!.normalize("NFD").toLowerCase()) {
      if (DROPPED.has(c)) continue;
      chars.push(c === CHANDRABINDU ? ANUSVARA : c);
      from.push(i);
    }
  }
  let text = "";
  const at: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    const followers = CLASS_OF_NASAL[chars[i]!];
    const next = chars[i + 2];
    const halfNasal =
      followers !== undefined &&
      chars[i + 1] === VIRAMA &&
      next !== undefined &&
      followers.includes(next);
    text += halfNasal ? ANUSVARA : chars[i]!;
    at.push(from[i]!);
    if (halfNasal) i++;
  }
  return { text, at };
}

// Everything in the Devanagari block except the dandas and the abbreviation
// sign, plus ASCII letters and digits.
const WORD = /[\u0900-\u0963\u0966-\u096f\u0971-\u097fa-z0-9]+/g;

/** The words of a text, folded. */
export function wordsOf(text: string): string[] {
  return fold(text).text.match(WORD) ?? [];
}

// The commonest 26 signs take one letter; the rest take a digit then a letter.
// A digit therefore always starts a two-character sign and never ends one,
// which is what lets `positions` tell a real match from a misaligned one.
// Tokens have to stay short: the index drops any of 32 characters or more, and
// the longest word in these books comes to well under that.
const COMMON = "ा्रकतसहनेविमपयंीोैजदलुअगधभ";
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const CODE = new Map<string, string>();
[...COMMON].forEach((c, i) => CODE.set(c, LETTERS[i]!));
for (let cp = 0x900, n = 0; cp <= 0x97f; cp++) {
  const c = String.fromCharCode(cp);
  if (CODE.has(c)) continue;
  CODE.set(c, `${Math.floor(n / 26)}${LETTERS[n % 26]}`);
  n++;
}
for (let i = 0; i < 10; i++) CODE.set(String(i), `8${LETTERS[i]}`);
for (const c of LETTERS) CODE.set(c, `9${c}`);

/** One word as an index token. */
export function encodeWord(word: string): string {
  let out = "";
  for (const c of word) out += CODE.get(c) ?? "";
  return out;
}

/** A page's text as the index holds it: its words, encoded, space-separated. */
export function encodeText(text: string): string {
  return wordsOf(text).map(encodeWord).join(" ");
}

/** Where `token` occurs in encoded text, ignoring misaligned matches. */
function positions(encoded: string, token: string): number[] {
  const out: number[] = [];
  let i = encoded.indexOf(token);
  while (i !== -1) {
    const before = encoded.charCodeAt(i - 1);
    if (!(before >= 48 && before <= 57)) out.push(i);
    i = encoded.indexOf(token, i + 1);
  }
  return out;
}

/**
 * Where the tokens occur together: the first token's position, with every
 * other token within `within` characters of it. -1 when they don't. Tokens
 * match inside a longer word, so जीवन finds सहजीवन.
 */
function together(
  text: string,
  tokens: string[],
  within: number,
  find: (text: string, token: string) => number[],
): number {
  const [first, ...rest] = tokens.map((t) => find(text, t));
  if (!first) return -1;
  let best = -1;
  let bestSpread = Infinity;
  for (const start of first) {
    let spread = 0;
    for (const others of rest) {
      let nearest = Infinity;
      for (const p of others) nearest = Math.min(nearest, Math.abs(p - start));
      spread = Math.max(spread, nearest);
    }
    if (spread <= within && spread < bestSpread) {
      best = start;
      bestSpread = spread;
    }
  }
  return best;
}

// How far apart the words of a query may sit. The book server these tools used
// to call allowed 20 characters of text; encoded text runs a little longer.
const NEAR_TEXT = 20;
const NEAR_ENCODED = 26;

/** How an encoded page matches: the words in a row, near each other, or not. */
export function matchKind(
  encoded: string,
  tokens: string[],
): "phrase" | "near" | null {
  if (tokens.length === 0) return null;
  if (positions(encoded, tokens.join(" ")).length > 0) return "phrase";
  return together(encoded, tokens, NEAR_ENCODED, positions) === -1
    ? null
    : "near";
}

function plainPositions(text: string, token: string): number[] {
  const out: number[] = [];
  for (let i = text.indexOf(token); i !== -1; i = text.indexOf(token, i + 1)) {
    out.push(i);
  }
  return out;
}

const BEFORE = 150;
const AFTER = 300;

// What `wordsOf` drops between two words: spaces, commas, dandas, hyphens.
const BETWEEN = "[^\\u0900-\\u0963\\u0966-\\u096f\\u0971-\\u097fa-z0-9]+";

/**
 * The part of a page around a match, cut between words. `words` come from
 * `wordsOf`, so they hold nothing a regular expression would read as a sign.
 */
export function snippetAround(content: string, words: string[]): string {
  const folded = fold(content);
  let hit =
    words.length === 0
      ? -1
      : folded.text.search(new RegExp(words.join(BETWEEN), "u"));
  // Encoded and plain distances differ slightly, so look a little wider before
  // falling back to the first word rather than the page top.
  for (const within of [NEAR_TEXT, NEAR_TEXT * 2]) {
    if (hit === -1) hit = together(folded.text, words, within, plainPositions);
  }
  if (hit === -1) hit = folded.text.indexOf(words[0] ?? "");
  const centre = hit === -1 ? 0 : (folded.at[hit] ?? 0);

  let start = Math.max(0, centre - BEFORE);
  let end = Math.min(content.length, centre + AFTER);
  if (start > 0) {
    const space = content.slice(start, centre).search(/\s/);
    start = space === -1 ? centre : start + space + 1;
  }
  if (end < content.length) {
    const space = content.lastIndexOf(" ", end);
    if (space > centre) end = space;
  }
  return `${start > 0 ? "…" : ""}${content.slice(start, end).trim()}${end < content.length ? "…" : ""}`;
}
