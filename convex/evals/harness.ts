import type { ProviderMetadata } from "ai";
import { v } from "convex/values";
import { internalAction, type ActionCtx } from "../_generated/server";
import {
  buildSystemPrompt,
  dhee,
  isCorpusLens,
  type PromptInputs,
} from "../agents/dhee";
import { evalModelFor, evalModelSlugFor } from "../agents/config";
import { isOpenModelSlug } from "../agents/models";
import {
  planPrefetch,
  prefetchNote,
  runPrefetch,
  shownResults,
} from "../agents/prefetch";
import { detectReplyScript } from "../lib/script";
import { looksHinglish } from "./checks";
import { replyOptionsFor } from "../chat";
import { CHAT_MODEL } from "../config";
import { EVAL_USER_ID } from "../usage";
import { baseInstructionsFor } from "./variants";
import { fingerprint, runChecks, type Check } from "./checks";
import { judgeReply, JUDGE_MODEL, type JudgeScores } from "./judge";
import {
  CASES,
  PERSONAS,
  PROBES,
  realExpectations,
  selectCases,
  type EvalCase,
  type Expectations,
  type LocalCase,
  type Turn,
} from "./scenarios";

// The eval runner.
//
//   npx convex run --push evals/harness:run '{"label":"baseline"}'
//   npx convex run --push evals/harness:run '{"dryRun":true}'
//
// Normally driven by `pnpm eval`, which adds `--push` and saves the payload.
// The `--push` matters: without it you measure whatever prompt is deployed,
// which may not be the one you just edited, and a harness that lies about which
// prompt it tested is worse than none.
//
// Why this lives in Convex rather than in a script: the agent, the six corpus
// tools, the MCP client and OPENROUTER_API_KEY are all here. Reproducing that
// outside is a rewrite, and a rewrite would be measuring a different pipeline
// than the one people talk to. convex/dev.ts:smokeTest is the same idea with
// one hardcoded case.
//
// Cost, measured: see the note next to `totalCostUsd` in the summary after the
// first real run.

/**
 * Who the agent thinks is asking.
 *
 * An opaque string, not a `users` row — the component treats userId as an
 * identifier and nothing else. Combined with `saveMessages: "none"` this is
 * the same sandbox `chat.incognitoReply` runs in: nothing is written, nothing
 * is read, and hundreds of eval runs leave no threads or messages to clean up.
 */

// Long enough that a study-mode turn's twelve steps still fit, short enough
// that one wedged case cannot eat the action's whole budget.
const CASE_TIMEOUT_MS = 180_000;

export type EvalResult = {
  caseId: string;
  /** A PersonaId for a suite case; the lens (or "bare") for a local one. */
  personaId: string;
  probeId: string;
  repeat: number;
  /** Every check the case earned passed. */
  ok: boolean;
  reply: string;
  finishReason: string;
  steps: number;
  toolCalls: Array<{ toolName: string; input: unknown; invalid?: boolean }>;
  /** Sizes only — the corpus text itself never leaves the action. */
  toolResultSizes: number[];
  checks: Check[];
  latencyMs: number;
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  costUsd?: number;
  /** Which upstream OpenRouter routed to. A real run-to-run confounder. */
  upstreamProvider?: string;
  /** Absent when the judge was skipped, or when it failed. */
  judge?: JudgeScores;
  /** Non-fatal problems — a failed judge, most often. */
  warnings?: string[];
  error?: string;
};

export type EvalRun = {
  label: string;
  startedAt: number;
  model: string;
  /** Prompt variant id, when the run measured one (convex/evals/variants.ts). */
  variant?: string;
  /** Whether the prompt carried OPEN_MODEL_RULES. */
  openModelRules?: boolean;
  /** Absent when the run was not judged. */
  judgeModel?: string;
  repeats: number;
  dryRun: boolean;
  /** By persona rather than by case — the same prompt serves several cases. */
  prompts: Record<string, { text: string; fingerprint: string }>;
  cases: Array<{
    id: string;
    persona: string;
    probe: string;
    tags: string[];
    why: string;
  }>;
  results: EvalResult[];
};

// OpenRouter's dollar figure has no home in the AI SDK's typed usage, so it
// comes back through provider metadata as loose JSON. Narrowed in one place
// and read defensively: a missing cost is a report with a blank column, not a
// failed run.
type OpenRouterMeta = { provider?: string; usage?: { cost?: number } };
const openrouterMeta = (md: ProviderMetadata | undefined) =>
  md?.openrouter as OpenRouterMeta | undefined;

/** Run `work` over `items`, at most `limit` at a time. */
async function pooled<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, () =>
    (async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await work(items[i] as T);
      }
    })(),
  );
  await Promise.all(workers);
  return out;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string) {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${what} timed out after ${ms}ms`)),
        ms,
      ),
    ),
  ]);
}

/**
 * One case, resolved: the prompt inputs, the question and what it is held to.
 * Suite cases and local cases both become this, so `runOnce` has one path.
 */
type Runnable = {
  id: string;
  persona: string;
  probe: string;
  tags: string[];
  why: string;
  inputs: PromptInputs;
  text: string;
  priorTurns?: Turn[];
  expect: Expectations;
};

function fromSuite(c: EvalCase): Runnable {
  const probe = PROBES[c.probe];
  return {
    id: c.id,
    persona: c.persona,
    probe: c.probe,
    tags: c.tags,
    why: c.why,
    inputs: PERSONAS[c.persona].inputs,
    text: probe.text,
    ...(probe.priorTurns ? { priorTurns: probe.priorTurns } : {}),
    expect: c.expect,
  };
}

// The script a real question should be answered in: the case's own label
// when it has one, else as far as a check can tell from the question.
// Romanised Hindi and the scripts the checks can't count are left alone.
function expectedScript(c: LocalCase): Expectations["script"] {
  if (c.script) return c.script;
  const text = c.text;
  const script = detectReplyScript(text);
  if (script === "devanagari") return "devanagari";
  if (script === "latin" && !looksHinglish(text)) return "latin";
  return "any";
}

export function fromLocal(c: LocalCase): Runnable {
  const traditions = c.traditions ?? [];
  return {
    id: c.id,
    persona: traditions.join(" + ") || "bare",
    probe: "local",
    tags: ["local", ...(c.tags ?? [])],
    why: "A real question, kept local.",
    inputs: traditions.length ? { traditions } : {},
    text: c.text,
    ...(c.priorTurns?.length ? { priorTurns: c.priorTurns } : {}),
    expect: realExpectations(expectedScript(c)),
  };
}

function selectLocal(cases: LocalCase[], only?: string[]): Runnable[] {
  const all = cases.map(fromLocal);
  if (!only?.length) return all;
  const picked = all.filter((c) =>
    only.some((sel) => c.id === sel || c.tags.includes(sel)),
  );
  if (picked.length === 0) {
    throw new Error(`No local case matches ${only.join(", ")}.`);
  }
  return picked;
}

type RunOptions = {
  judge: boolean;
  /** Base instructions — DHEE_INSTRUCTIONS or a variant's transform of it. */
  baseInstructions: string;
  /** Model override; absent means the default tier, same as production. */
  model?: ReturnType<typeof evalModelFor>;
  /** Whether the app's first round of lookups runs, as in production. */
  prefetch: boolean;
  /** Whether OPEN_MODEL_RULES is added, as production does for open models. */
  openModel: boolean;
};

async function runOnce(
  ctx: ActionCtx,
  evalCase: Runnable,
  repeat: number,
  { judge, baseInstructions, model, prefetch, openModel }: RunOptions,
): Promise<EvalResult> {
  const probe = { text: evalCase.text, priorTurns: evalCase.priorTurns };
  const traditions = evalCase.inputs.traditions ?? [];

  // The same prompt a real turn gets, including the per-turn script line that
  // `streamReply` appends. Without this the suite would be measuring a prompt
  // nobody receives — and it would measure it precisely where the difference
  // matters, since the language rule's whole mechanism is that instruction
  // being restated after the conversation history rather than only sitting in
  // the base prompt.
  const replyScript = detectReplyScript(probe.text);
  const system = buildSystemPrompt(
    {
      ...evalCase.inputs,
      ...(replyScript ? { replyScript } : {}),
      openModel,
    },
    baseInstructions,
  );

  const base: EvalResult = {
    caseId: evalCase.id,
    personaId: evalCase.persona,
    probeId: evalCase.probe,
    repeat,
    ok: false,
    reply: "",
    finishReason: "",
    steps: 0,
    toolCalls: [],
    toolResultSizes: [],
    checks: [],
    latencyMs: 0,
    usage: {},
  };

  const started = Date.now();
  try {
    // Inside the timing, as in production: the prefetch is part of the wait.
    // No route kind here (the suite picks the model itself), which is how a
    // person with a fixed tier is served: everything the prefetch found.
    const prefetched = prefetch
      ? shownResults(
          await runPrefetch(ctx, planPrefetch(probe.text)),
          undefined,
        )
      : [];
    const note = prefetchNote(prefetched, undefined);
    const result = await withTimeout(
      dhee.generateText(
        ctx,
        { userId: EVAL_USER_ID },
        {
          system,
          messages: [
            ...(probe.priorTurns ?? []).map((t) => ({
              role: t.role,
              content: t.text,
            })),
            { role: "user" as const, content: probe.text },
            ...(note ? [note] : []),
          ],
          // The same per-turn options a real reply gets, so the step budget
          // under test is the one the app actually uses. The model override
          // comes after, because replyOptionsFor names the default tier's
          // model and the whole point of `--model` is to beat it.
          ...replyOptionsFor(traditions),
          ...(model ? { model } : {}),
        },
        {
          storageOptions: { saveMessages: "none" },
          contextOptions: { recentMessages: 0, searchOptions: { limit: 0 } },
        },
      ),
      CASE_TIMEOUT_MS,
      evalCase.id,
    );

    // `result.text` is the text of the LAST step only. A study turn that
    // searches, reads a page and then answers can leave real prose in an
    // earlier step, so joining is what matches the transcript the app renders.
    const reply =
      result.steps
        .map((s) => s.text)
        .filter(Boolean)
        .join("\n\n") || result.text;

    // The app's own first round counts as searching: the model was handed
    // those results exactly as if it had made the calls.
    const toolCalls = [
      ...prefetched.map((p) => ({
        toolName: p.tool,
        input: p.input as unknown,
        prefetched: true,
      })),
      ...result.steps.flatMap((s) => s.toolCalls ?? []),
    ];
    const toolOutputs = [
      ...prefetched.map((p) => p.output),
      ...result.steps
        .flatMap((s) => s.toolResults ?? [])
        .map((r) =>
          typeof r.output === "string" ? r.output : JSON.stringify(r.output),
        ),
    ];

    // Summed across steps: `result.providerMetadata` is the last step's alone,
    // which would under-report a twelve-step turn by an order of magnitude.
    const costUsd = result.steps.reduce(
      (sum, step) =>
        sum + (openrouterMeta(step.providerMetadata)?.usage?.cost ?? 0),
      0,
    );

    const checks = runChecks(
      {
        probe: probe.text,
        reply,
        traditions,
        contextBlock: evalCase.inputs.contextBlock ?? "",
        toolNames: toolCalls.map((c) => c.toolName),
        toolOutputs,
      },
      evalCase.expect,
    );

    // After the checks, so a judge outage costs opinions but never evidence.
    let scores: JudgeScores | null = null;
    const warnings: string[] = [];
    if (judge) {
      try {
        scores = await judgeReply({
          question: probe.text,
          reply,
          traditions,
          studyMode: isCorpusLens(traditions),
        });
      } catch (error) {
        warnings.push(
          `judge failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return {
      ...base,
      // `ok` is the pure checks alone. The judge's scores are read, never
      // thresholded: turning a wobbly 1-5 opinion into a pass/fail would put
      // noise into the one number the report treats as a fact.
      ok: checks.every((c) => c.ok),
      ...(scores ? { judge: scores } : {}),
      ...(warnings.length ? { warnings } : {}),
      reply,
      finishReason: result.finishReason,
      steps: result.steps.length,
      toolCalls: toolCalls.map((c) => ({
        toolName: c.toolName,
        input: c.input,
        ...("invalid" in c && c.invalid ? { invalid: true } : {}),
        ...("prefetched" in c ? { prefetched: true } : {}),
      })),
      toolResultSizes: toolOutputs.map((o) => o.length),
      checks,
      latencyMs: Date.now() - started,
      usage: {
        inputTokens: result.totalUsage.inputTokens,
        outputTokens: result.totalUsage.outputTokens,
        cacheReadTokens: result.totalUsage.inputTokenDetails?.cacheReadTokens,
        cacheWriteTokens: result.totalUsage.inputTokenDetails?.cacheWriteTokens,
      },
      ...(costUsd > 0 ? { costUsd } : {}),
      upstreamProvider: openrouterMeta(result.steps.at(-1)?.providerMetadata)
        ?.provider,
    };
  } catch (error) {
    // One case failing must not lose the other fourteen — a run that spent
    // real money should always hand back what it managed to measure.
    return {
      ...base,
      latencyMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export const run = internalAction({
  args: {
    /** Names the run. `pnpm eval` uses it for the saved filename. */
    label: v.optional(v.string()),
    /** Case ids or tags. Omit for the whole suite. */
    only: v.optional(v.array(v.string())),
    repeats: v.optional(v.number()),
    concurrency: v.optional(v.number()),
    /** Score the soft qualities too. On by default; off for a fast loop. */
    judge: v.optional(v.boolean()),
    /** Build every prompt and enumerate the matrix without calling the model. */
    dryRun: v.optional(v.boolean()),
    /**
     * "quick", "thoughtful", "reflective", or a raw OpenRouter slug. Replies only — the
     * judge stays on the default tier's model whatever this says, so scores
     * from runs with different models remain comparable.
     */
    model: v.optional(v.string()),
    /** A prompt variant id from convex/evals/variants.ts. */
    variant: v.optional(v.string()),
    /** Skip the app's first round of lookups, to measure what it buys. */
    noPrefetch: v.optional(v.boolean()),
    /** Leave out OPEN_MODEL_RULES even for an open model, to measure it. */
    noOpenRules: v.optional(v.boolean()),
    /**
     * Questions to run instead of the suite, from a file kept off the repo
     * (`pnpm eval --cases`). `only` then filters these by id or tag.
     */
    localCases: v.optional(
      v.array(
        v.object({
          id: v.string(),
          text: v.string(),
          traditions: v.optional(v.array(v.string())),
          priorTurns: v.optional(
            v.array(
              v.object({
                role: v.union(v.literal("user"), v.literal("assistant")),
                text: v.string(),
              }),
            ),
          ),
          tags: v.optional(v.array(v.string())),
          script: v.optional(
            v.union(
              v.literal("latin"),
              v.literal("devanagari"),
              v.literal("any"),
            ),
          ),
        }),
      ),
    ),
  },
  // The summary is validated so a bare `convex run` in a terminal is readable;
  // the detail rides along as one JSON string. Fifteen heterogeneous case
  // records, each with a check list and per-tool-call inputs, is a lot of
  // validator surface that only a JS report script ever reads, and it would
  // need editing every time a check is added. `convex/md.ts` returns whole
  // JSON envelopes as v.string() for the same reason. Type safety comes from
  // the exported `EvalRun` type, applied at the stringify.
  returns: v.object({
    label: v.string(),
    model: v.string(),
    variant: v.optional(v.string()),
    startedAt: v.number(),
    ms: v.number(),
    cases: v.number(),
    repeats: v.number(),
    passed: v.number(),
    failed: v.number(),
    errored: v.number(),
    totalCostUsd: v.number(),
    payloadJson: v.string(),
  }),
  handler: async (ctx, args) => {
    const startedAt = Date.now();
    const label = args.label ?? new Date(startedAt).toISOString();
    const repeats = Math.max(1, args.repeats ?? 1);
    const concurrency = Math.max(1, args.concurrency ?? 4);
    const dryRun = args.dryRun ?? false;
    const judge = (args.judge ?? true) && !dryRun;

    // Throws on a selector that matches nothing, rather than running zero cases
    // and reporting green — the worst possible outcome for a tool whose only
    // job is to be believed. The variant resolves here for the same reason: an
    // unknown id or a stale anchor must kill the run before money is spent.
    const cases = args.localCases
      ? selectLocal(args.localCases, args.only)
      : selectCases(args.only).map(fromSuite);
    const base = baseInstructionsFor(args.variant);
    const model = args.model ? evalModelFor(args.model) : undefined;
    const modelSlug = args.model ? evalModelSlugFor(args.model) : CHAT_MODEL;
    // As production decides it: by the model that writes the reply.
    const openModel = isOpenModelSlug(modelSlug) && !args.noOpenRules;

    const prompts: EvalRun["prompts"] = {};
    for (const c of cases) {
      if (prompts[c.persona]) continue;
      const text = buildSystemPrompt({ ...c.inputs, openModel }, base);
      prompts[c.persona] = { text, fingerprint: fingerprint(text) };
    }

    // Repeats run sequentially inside a case so the second and third hit the
    // warm prompt cache; cases run in parallel because a serial suite would
    // overrun the action's ten-minute budget.
    const results = dryRun
      ? []
      : (
          await pooled(cases, concurrency, async (evalCase) => {
            const runs: EvalResult[] = [];
            for (let repeat = 0; repeat < repeats; repeat++) {
              runs.push(
                await runOnce(ctx, evalCase, repeat, {
                  judge,
                  baseInstructions: base,
                  model,
                  prefetch: !args.noPrefetch,
                  openModel,
                }),
              );
            }
            return runs;
          })
        ).flat();

    const payload: EvalRun = {
      label,
      startedAt,
      model: modelSlug,
      ...(args.variant ? { variant: args.variant } : {}),
      openModelRules: openModel,
      ...(judge ? { judgeModel: JUDGE_MODEL } : {}),
      repeats,
      dryRun,
      prompts,
      cases: cases.map(({ id, persona, probe, tags, why }) => ({
        id,
        persona,
        probe,
        tags,
        why,
      })),
      results,
    };

    return {
      label,
      model: modelSlug,
      ...(args.variant ? { variant: args.variant } : {}),
      startedAt,
      ms: Date.now() - startedAt,
      cases: cases.length,
      repeats,
      passed: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok && !r.error).length,
      errored: results.filter((r) => Boolean(r.error)).length,
      totalCostUsd: results.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
      payloadJson: JSON.stringify(payload),
    };
  },
});

/** Every case id and tag, for the runner script's `--help`. */
export const catalogue = internalAction({
  args: {},
  returns: v.object({ ids: v.array(v.string()), tags: v.array(v.string()) }),
  handler: async () => ({
    ids: CASES.map((c) => c.id),
    tags: [...new Set(CASES.flatMap((c) => c.tags))].sort(),
  }),
});
