// What each book is called by the tools: a short code a reader can recognise,
// so an id that slips into a reply still says which book it means.
//
// The tables and the search index keep the row numbers of the database the
// books came from. Those are translated in convex/md.ts, on the way in and out,
// and nowhere else. Numbers are still accepted, since older chats carry them.
//
// The MCP server has the same list (md-mcp, src/books.ts). Give a new book its
// code in both; until then it goes by its number.

const CODES: Record<number, string> = {
  138: "MVD", // मानव व्यवहार दर्शन
  139: "MKD", // मानव कर्म दर्शन
  144: "MABD", // मानव अभ्यास दर्शन
  140: "MAND", // मानव अनुभव दर्शन
  110: "SB", // समाधानात्मक भौतिकवाद
  142: "VJ", // व्यवहारात्मक जनवाद
  108: "AA", // अनुभवात्मक अध्यात्मवाद
  106: "VS", // व्यवहारवादी समाजशास्त्र
  109: "AS", // आवर्तनशील अर्थशास्त्र
  148: "MSM", // मानव संचेतनावादी मनोविज्ञान
  135: "MSSV", // मानवीय संविधान सूत्र व्याख्या
  107: "JVEP", // जीवन विद्या एक परिचय
  146: "SEP", // सहअस्तित्ववाद - एक परिचय
  147: "MTA", // मूल तत्व अवलोकन
  149: "SV", // सहअस्तित्ववादी विज्ञान (1999)
  150: "MDEP", // मध्यस्थ दर्शन - एक परिचय (1999)
  151: "PP1", // प्रारंभिक पाठमाला - भाग 1
  152: "SATSANG", // सत्संग (२००५)
};

const NUMBERS = new Map(
  Object.entries(CODES).map(([number, code]) => [code, Number(number)]),
);

/** A book by its code or its number. */
export type BookId = string | number;

/** The row number a code or number stands for; null when it is neither. */
export function bookNumber(id: BookId): number | null {
  const wanted = String(id).trim().toUpperCase();
  if (/^\d+$/.test(wanted)) return Number(wanted);
  return NUMBERS.get(wanted) ?? null;
}

/** A book's code. One without a code keeps its number, and junk stays as is. */
export function codeOf(id: BookId): string {
  const number = bookNumber(id);
  return number === null ? String(id) : (CODES[number] ?? String(number));
}

/** A tool's JSON envelope with its books by code; other text unchanged. */
export function withBookCodes(text: string): string {
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    return text;
  }
  if (!isRecord(envelope)) return text;
  const named = nameBook(envelope);
  if (Array.isArray(named.results)) {
    named.results = named.results.map((row: unknown) =>
      isRecord(row) ? nameBook(row) : row,
    );
  }
  return JSON.stringify(named);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nameBook(row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...row };
  for (const key of ["id", "book_id"]) {
    const id = out[key];
    if (typeof id === "number" || typeof id === "string") out[key] = codeOf(id);
  }
  return out;
}
