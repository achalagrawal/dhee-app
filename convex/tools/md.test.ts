import { asSchema } from "ai";
import { describe, expect, test } from "vitest";
import {
  CALL_BUDGET_SPENT,
  LAST_LOOKUP_NOTE,
  mdTools,
  withCallBudget,
} from "./md";

describe("withCallBudget", () => {
  const fakeTools = () => {
    const seen: unknown[] = [];
    const tool = {
      description: "x",
      execute(this: unknown, input: unknown) {
        seen.push({ self: this, input });
        return Promise.resolve(`ran ${JSON.stringify(input)}`);
      },
    };
    return { tools: { a: tool, b: { ...tool } }, seen };
  };

  test("runs calls until the shared budget is spent, then returns the note", async () => {
    const { tools, seen } = fakeTools();
    const budgeted = withCallBudget(tools, 2);
    expect(await budgeted.a.execute({ q: 1 })).toBe('ran {"q":1}');
    expect(await budgeted.b.execute({ q: 2 })).toBe(
      `ran {"q":2}\n\n${LAST_LOOKUP_NOTE}`,
    );
    expect(await budgeted.a.execute({ q: 3 })).toBe(CALL_BUDGET_SPENT);
    expect(seen).toHaveLength(2);
  });

  test("passes `this` through, which is how the agent hands tools its ctx", async () => {
    const { tools, seen } = fakeTools();
    const bound = { ...withCallBudget(tools, 5).a, ctx: "convex-ctx" };
    await bound.execute({ q: 1 });
    expect((seen[0] as { self: { ctx: string } }).self.ctx).toBe("convex-ctx");
  });

  test("each set has its own count", async () => {
    const { tools } = fakeTools();
    const first = withCallBudget(tools, 1);
    await first.a.execute({});
    const second = withCallBudget(tools, 1);
    expect(await second.a.execute({})).toContain("ran {}");
  });

  test("only one call in a round is told it was the last", async () => {
    const { tools } = fakeTools();
    const budgeted = withCallBudget(tools, 2);
    const round = await Promise.all(
      [1, 2, 3].map((q) => budgeted.a.execute({ q })),
    );
    expect(round.map((r) => String(r).includes(LAST_LOOKUP_NOTE))).toEqual([
      false,
      true,
      false,
    ]);
  });
});

describe("book ids", () => {
  test("a model is asked for a string, and a number is taken as one", async () => {
    const page = asSchema(mdTools.readPage.inputSchema);
    expect(await page.jsonSchema).toMatchObject({
      properties: { bookId: { type: "string" }, pageNo: { type: "number" } },
      required: ["bookId", "pageNo"],
    });
    const search = asSchema(mdTools.searchWisdom.inputSchema);
    expect(await search.jsonSchema).toMatchObject({
      properties: { bookIds: { type: "array", items: { type: "string" } } },
      required: ["query"],
    });
    expect(await page.validate!({ bookId: 138, pageNo: 1 })).toEqual({
      success: true,
      value: { bookId: "138", pageNo: 1 },
    });
    expect(await page.validate!({ pageNo: 1 })).toMatchObject({
      success: false,
    });
  });
});
