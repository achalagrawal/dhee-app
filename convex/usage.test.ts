import { describe, expect, test, vi } from "vitest";
import { MODEL_SLUGS } from "./agents/models";
import { BACKGROUND_MODEL, CHAT_MODEL } from "./config";
import {
  CLAUDE_PRICES,
  answeringModel,
  classifyAgentCall,
  estimateClaudeCostUsd,
  costFromProviderMetadata,
  EVAL_USER_ID,
  toUsageRecord,
} from "./usage";
import { initTest, createUser } from "./test.setup";
import { internal } from "./_generated/api";

describe("answeringModel", () => {
  const fallbackModel = CHAT_MODEL;

  test("books a Reflective reply the fallback answered to the fallback", () => {
    // Claude calls go to Anthropic directly, so OpenRouter metadata on one
    // means the fallback answered it.
    expect(
      answeringModel({
        model: "anthropic/claude-sonnet-5",
        provider: "anthropic.messages",
        providerMetadata: { openrouter: { usage: { cost: 0.001 } } },
        fallbackModel,
      }),
    ).toEqual({ model: fallbackModel, provider: "openrouter" });
  });

  test("leaves a reply Claude answered as Claude's", () => {
    expect(
      answeringModel({
        model: "anthropic/claude-sonnet-5",
        provider: "anthropic.messages",
        providerMetadata: { anthropic: { cacheCreationInputTokens: 0 } },
        fallbackModel,
      }),
    ).toEqual({
      model: "anthropic/claude-sonnet-5",
      provider: "anthropic.messages",
    });
  });

  test("leaves an open-weight reply alone", () => {
    expect(
      answeringModel({
        model: CHAT_MODEL,
        provider: "openrouter",
        providerMetadata: { openrouter: {} },
        fallbackModel,
      }),
    ).toEqual({ model: CHAT_MODEL, provider: "openrouter" });
  });
});

describe("answeringModel — Claude answering for an open-weight tier", () => {
  const claude = "anthropic/claude-sonnet-5-6";

  test("books a Quick call Claude answered to Claude", () => {
    // OpenRouter failed and the Claude fallback answered: the ledger must not
    // file Sonnet's tokens under DeepSeek's name.
    expect(
      answeringModel({
        model: CHAT_MODEL,
        provider: "openrouter.chat",
        providerMetadata: { anthropic: { cacheCreationInputTokens: 0 } },
        fallbackModel: CHAT_MODEL,
        claudeFallbackModel: claude,
      }),
    ).toEqual({ model: claude, provider: "anthropic.messages" });
  });

  test("leaves a Quick call OpenRouter answered alone", () => {
    expect(
      answeringModel({
        model: CHAT_MODEL,
        provider: "openrouter.chat",
        providerMetadata: { openrouter: {} },
        fallbackModel: CHAT_MODEL,
        claudeFallbackModel: claude,
      }),
    ).toEqual({ model: CHAT_MODEL, provider: "openrouter.chat" });
  });
});

describe("estimateClaudeCostUsd", () => {
  const model = "anthropic/claude-sonnet-5-6";

  test("every Claude model the app uses has a price", () => {
    const claude = Object.values(MODEL_SLUGS).filter((slug) =>
      slug.startsWith("anthropic/"),
    );
    expect(claude).not.toEqual([]);
    for (const slug of claude) expect(CLAUDE_PRICES).toHaveProperty([slug]);
  });

  test("prices fresh input, cache writes, cache reads and output separately", () => {
    // 1,000 fresh + 2,000 written + 10,000 read = 13,000 prompt tokens, as
    // the Anthropic provider totals them; 500 out.
    const cost = estimateClaudeCostUsd({
      model,
      promptTokens: 13_000,
      completionTokens: 500,
      usage: {
        inputTokenDetails: {
          noCacheTokens: 1_000,
          cacheWriteTokens: 2_000,
          cacheReadTokens: 10_000,
        },
      },
    });
    const { input, cacheWrite, cacheRead, output } = CLAUDE_PRICES[model]!;
    expect(cost).toBeCloseTo(
      (1_000 * input + 2_000 * cacheWrite + 10_000 * cacheRead + 500 * output) /
        1e6,
      10,
    );
  });

  test("works out the split from cachedInputTokens and provider metadata", () => {
    const fromDetails = estimateClaudeCostUsd({
      model,
      promptTokens: 13_000,
      completionTokens: 500,
      usage: {
        inputTokenDetails: {
          noCacheTokens: 1_000,
          cacheWriteTokens: 2_000,
          cacheReadTokens: 10_000,
        },
      },
    });
    const fromFallbacks = estimateClaudeCostUsd({
      model,
      promptTokens: 13_000,
      completionTokens: 500,
      usage: { cachedInputTokens: 10_000 },
      providerMetadata: { anthropic: { cacheCreationInputTokens: 2_000 } },
    });
    expect(fromFallbacks).toBeCloseTo(fromDetails!, 10);
  });

  test("leaves a model with no listed price unestimated", () => {
    expect(
      estimateClaudeCostUsd({
        model: "anthropic/claude-opus-5-5",
        promptTokens: 1000,
        completionTokens: 100,
        usage: {},
      }),
    ).toBeUndefined();
  });

  test("a Claude row gets an estimate, never a billed cost", () => {
    const record = toUsageRecord({
      kind: "chat",
      model,
      usage: { inputTokens: 5_000, outputTokens: 200 },
    });
    expect(record.costUsd).toBeUndefined();
    expect(record.estimatedCostUsd).toBeGreaterThan(0);
  });

  test("an OpenRouter row keeps its billed cost and gets no estimate", () => {
    const record = toUsageRecord({
      kind: "chat",
      model: CHAT_MODEL,
      usage: { inputTokens: 5_000, outputTokens: 200 },
      providerMetadata: { openrouter: { usage: { cost: 0.001 } } },
    });
    expect(record.costUsd).toBe(0.001);
    expect(record).not.toHaveProperty("estimatedCostUsd");
  });
});

describe("classifyAgentCall", () => {
  const backgroundModel = BACKGROUND_MODEL;

  test("a reply in a thread is chat", () => {
    expect(
      classifyAgentCall({ model: CHAT_MODEL, threadId: "t1", backgroundModel }),
    ).toBe("chat");
  });

  test("the background model means titling", () => {
    // Titling is the only agent call that runs on the cheaper model, which is
    // what makes this inferable at all.
    expect(
      classifyAgentCall({
        model: backgroundModel,
        threadId: "t1",
        backgroundModel,
      }),
    ).toBe("title");
  });

  test("the harness's user means eval, whatever else is true of the call", () => {
    // Eval runs look exactly like incognito — no thread, the chat model — so
    // the only thing that tells them apart is who they run as.
    expect(
      classifyAgentCall({
        model: CHAT_MODEL,
        threadId: undefined,
        backgroundModel,
        userId: EVAL_USER_ID,
      }),
    ).toBe("eval");
  });

  test("no thread means incognito", () => {
    // Incognito saves nothing, so it has no thread to belong to — that absence
    // is the signal.
    expect(
      classifyAgentCall({
        model: CHAT_MODEL,
        threadId: undefined,
        backgroundModel,
      }),
    ).toBe("incognito");
  });
});

describe("costFromProviderMetadata", () => {
  test("reads the billed cost the provider reports", () => {
    expect(
      costFromProviderMetadata({ openrouter: { usage: { cost: 0.0213 } } }),
    ).toBe(0.0213);
  });

  test("returns undefined rather than guessing when nothing is reported", () => {
    // A missing cost must stay visibly missing. Inferring one from a price
    // table would look identical to a measurement long after it went stale.
    expect(costFromProviderMetadata(undefined)).toBeUndefined();
    expect(costFromProviderMetadata(null)).toBeUndefined();
    expect(costFromProviderMetadata({})).toBeUndefined();
    expect(costFromProviderMetadata({ openrouter: {} })).toBeUndefined();
    expect(
      costFromProviderMetadata({ openrouter: { usage: {} } }),
    ).toBeUndefined();
    expect(
      costFromProviderMetadata({ openrouter: { usage: { cost: "0.02" } } }),
    ).toBeUndefined();
  });

  test("rejects a non-finite cost", () => {
    expect(
      costFromProviderMetadata({ openrouter: { usage: { cost: NaN } } }),
    ).toBeUndefined();
  });
});

describe("toUsageRecord", () => {
  test("carries counts and cost through", () => {
    const record = toUsageRecord({
      kind: "chat",
      model: CHAT_MODEL,
      provider: "openrouter",
      agentName: "Dhee",
      usage: {
        promptTokens: 9000,
        completionTokens: 300,
        cachedInputTokens: 6000,
        reasoningTokens: 120,
      },
      providerMetadata: { openrouter: { usage: { cost: 0.02 } } },
    });
    expect(record).toMatchObject({
      kind: "chat",
      promptTokens: 9000,
      completionTokens: 300,
      cachedInputTokens: 6000,
      reasoningTokens: 120,
      costUsd: 0.02,
    });
  });

  test("reads the newer AI SDK token field names too", () => {
    // These were renamed between SDK versions and the component sits between
    // us and whichever the provider used. Reading both means a rename degrades
    // to a visible zero rather than a silently empty ledger.
    const record = toUsageRecord({
      kind: "title",
      model: BACKGROUND_MODEL,
      usage: { inputTokens: 1200, outputTokens: 40 },
    });
    expect(record.promptTokens).toBe(1200);
    expect(record.completionTokens).toBe(40);
  });

  test("survives a call that reports no usage at all", () => {
    const record = toUsageRecord({
      kind: "extraction",
      model: BACKGROUND_MODEL,
      usage: undefined,
    });
    expect(record.promptTokens).toBe(0);
    expect(record.completionTokens).toBe(0);
    expect(record.costUsd).toBeUndefined();
  });

  test("omits cached tokens rather than defaulting them to zero", () => {
    // Absent and zero mean different things — "not told" versus "nothing was
    // cached" — and a cache hit rate is only honest if they stay apart.
    const record = toUsageRecord({
      kind: "chat",
      model: CHAT_MODEL,
      usage: { promptTokens: 10, completionTokens: 2 },
    });
    expect("cachedInputTokens" in record).toBe(false);
  });
});

describe("usage.record", () => {
  test("writes a row that carries no conversation content", async () => {
    const t = initTest();
    const userId = await createUser(t, { email: "one@example.com" });

    await t.mutation(internal.usage.record, {
      userId,
      threadId: "thread-1",
      kind: "extraction",
      model: BACKGROUND_MODEL,
      provider: "openrouter",
      promptTokens: 4000,
      completionTokens: 220,
      costUsd: 0.006,
    });

    const rows = await t.run(async (ctx) => ctx.db.query("llmUsage").collect());
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      kind: "extraction",
      promptTokens: 4000,
      completionTokens: 220,
      costUsd: 0.006,
    });
    expect(row!.createdAt).toBeGreaterThan(0);

    // The ledger is about money, not about people. Anything resembling message
    // text in here would make it a second copy of the conversation store.
    const fields = Object.keys(row!);
    for (const forbidden of ["text", "prompt", "reply", "content", "title"]) {
      expect(fields).not.toContain(forbidden);
    }
  });

  test("keeps the person on the row when the id is a real one", async () => {
    const t = initTest();
    const userId = await createUser(t, { email: "real@example.com" });

    await t.mutation(internal.usage.record, {
      userId,
      kind: "chat",
      model: CHAT_MODEL,
      promptTokens: 10,
      completionTokens: 1,
    });

    const [row] = await t.run(async (ctx) =>
      ctx.db.query("llmUsage").collect(),
    );
    expect(row?.userId).toBe(userId);
  });

  test("files the harness's spend as eval, with no person and no complaint", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const t = initTest();
      await t.mutation(internal.usage.record, {
        userId: EVAL_USER_ID,
        kind: "eval",
        model: CHAT_MODEL,
        promptTokens: 10,
        completionTokens: 1,
      });

      const [row] = await t.run(async (ctx) =>
        ctx.db.query("llmUsage").collect(),
      );
      expect(row).toMatchObject({ kind: "eval" });
      expect(row?.userId).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("keeps a row for an id it cannot place, and says so", async () => {
    // The validator used to reject this at the boundary, loudly. Now the row
    // survives — accounting must never be what fails — but a silent drop of
    // the attribution would be a quiet misstatement of who cost what.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const t = initTest();
      await t.mutation(internal.usage.record, {
        userId: "not-a-users-id",
        kind: "chat",
        model: CHAT_MODEL,
        promptTokens: 10,
        completionTokens: 1,
      });

      const rows = await t.run(async (ctx) =>
        ctx.db.query("llmUsage").collect(),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.userId).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("separates the kinds that write no message from the ones that do", async () => {
    // The reason this table exists: titling, incognito and extraction all leave
    // no message row, so without a ledger their spend is indistinguishable from
    // zero. This is the assertion that they land somewhere countable.
    const t = initTest();
    const userId = await createUser(t, { email: "two@example.com" });

    for (const kind of ["chat", "title", "extraction", "incognito"] as const) {
      await t.mutation(internal.usage.record, {
        userId,
        kind,
        model:
          kind === "chat" || kind === "incognito"
            ? CHAT_MODEL
            : BACKGROUND_MODEL,
        promptTokens: 100,
        completionTokens: 10,
        costUsd: 0.001,
      });
    }

    const invisible = await t.run(async (ctx) =>
      ctx.db
        .query("llmUsage")
        .withIndex("by_kind", (q) => q.eq("kind", "extraction"))
        .collect(),
    );
    expect(invisible).toHaveLength(1);

    const all = await t.run(async (ctx) => ctx.db.query("llmUsage").collect());
    expect(new Set(all.map((r) => r.kind)).size).toBe(4);
  });
});
