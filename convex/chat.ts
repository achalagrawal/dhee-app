import {
  type MessageDoc,
  abortStream,
  createThread,
  getFile,
  getThreadMetadata,
  listMessages,
  listStreams,
  listUIMessages,
  stepCountIs,
  syncStreams,
  updateThreadMetadata,
  vStreamArgs,
} from "@convex-dev/agent";
import type { ImagePart, ModelMessage } from "ai";
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { z } from "zod";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
  action,
  internalAction,
  mutation,
  query,
} from "./_generated/server";
import {
  MAX_TOOL_CALLS,
  REPLY_STEPS,
  STUDY_STEPS,
  answerOnFinalStep,
  buildSystemPrompt,
  dhee,
  isCorpusLens,
} from "./agents/dhee";
import {
  backgroundModel,
  languageModelFor,
  rescueModel,
} from "./agents/config";
import { availableModelTiers } from "./agents/availability";
import { isLightKind } from "./agents/router";
import {
  isOpenModelSlug,
  modelSlugFor,
  resolveModelTier,
} from "./agents/models";
import {
  planPrefetch,
  prefetchNote,
  runPrefetch,
  withPrefetchNote,
} from "./agents/prefetch";
import { answerOnlyMessages, withoutToolParts } from "./agents/steps";
import {
  MEMORY_EXTRACTION_IDLE_MS,
  MEMORY_EXTRACTION_INTERVAL_TURNS,
} from "./config";
import { detectsCrisis } from "./lib/crisis";
import { detectReplyScript } from "./lib/script";
import {
  deleteSharesForThread,
  deleteSharesForUser,
  revokeSharesTouching,
} from "./share";
import {
  deleteRoutesForThread,
  routeIncognitoTurn,
  routeSavedTurn,
} from "./routing";
import { mdTools, withCallBudget } from "./tools/md";
import { requireUserId } from "./users";

// Chat surface. Every entry point is user-scoped: a thread belongs to the
// person who created it, and no query returns another person's messages.
//
// Flow: `sendMessage` mutation saves the user turn and schedules the reply,
// so the client can render optimistically while `streamReply` streams deltas
// over websockets.
//
// Loop conventions are written down once in docs/build/specs/chat-loop.md.

// What a reply needs about a person, as `users.personalizationForUser` returns
// it. Deliberately narrower than `PromptInputs`: no `contextBlock`.
//
// `preferredModel` is in here but is not a prompt input — it selects the model,
// and rides along so generating a reply costs one profile read rather than two.
type Personalization = {
  nickname?: string;
  occupation?: string;
  aboutYou?: string;
  traditions: string[];
  preferredModel?: string;
};

const STOP_REASON = "Stopped by the person.";

// Bounds the read; a turn is a handful of rows, so it should never be reached.
const TURN_LOOKBACK = 100;

// Bounds the read and the delete to one mutation's budget.
const EDIT_LOOKBACK = 200;

// NOT the message `_id`: the agent collapses one assistant turn's several
// documents into a single UIMessage keyed by the first, and that key is what
// `messageFeedback.messageId` holds.
function uiMessageKey(doc: MessageDoc): string {
  return `${doc.threadId}-${doc.order}-${doc.stepOrder}`;
}

type Marks = { edited: string[]; stopped: string[] };

// Drops everything keyed to a message's position — rating, "edited" mark,
// "stopped" mark — and returns the marks that survived. Whatever replaces a
// discarded tail reuses those positions, so a mark left behind lands on the
// wrong message: a rating nobody gave, or a failure read as a deliberate stop.
async function clearMarksFor(
  ctx: MutationCtx,
  threadId: string,
  docs: MessageDoc[],
): Promise<Marks> {
  const keys = new Set(docs.map(uiMessageKey));
  for (const key of keys) {
    const row = await ctx.db
      .query("messageFeedback")
      .withIndex("by_message", (q) => q.eq("messageId", key))
      .unique();
    if (row) await ctx.db.delete(row._id);
  }
  const meta = await threadMetaFor(ctx, threadId);
  const edited = meta?.editedMessages ?? [];
  const stopped = meta?.stoppedMessages ?? [];
  const kept: Marks = {
    edited: edited.filter((k) => !keys.has(k)),
    stopped: stopped.filter((k) => !keys.has(k)),
  };
  const dropped =
    kept.edited.length !== edited.length ||
    kept.stopped.length !== stopped.length;
  if (meta && dropped) {
    await ctx.db.patch(meta._id, {
      editedMessages: kept.edited,
      stoppedMessages: kept.stopped,
    });
  }
  return kept;
}

// A message and everything after it. Collected rather than deleted by order
// range because `clearMarksFor` needs the keys.
async function messagesFrom(
  ctx: MutationCtx,
  threadId: string,
  messageId: string,
): Promise<MessageDoc[]> {
  const { page } = await listMessages(ctx, components.agent, {
    threadId,
    paginationOpts: { cursor: null, numItems: EDIT_LOOKBACK },
  });
  // Newest first, so the tail is everything up to and including the target.
  const index = page.findIndex((m) => m._id === messageId);
  if (index === -1) {
    throw new Error("That message is too far back to edit.");
  }
  return page.slice(0, index + 1);
}

// A started reply is an active stream; one only scheduled is a pending row in
// `tail`. Both checked here, so a third caller can't inherit half a guard.
async function assertNoActiveReply(
  ctx: MutationCtx,
  threadId: string,
  tail: MessageDoc[],
): Promise<void> {
  const streaming = await listStreams(ctx, components.agent, {
    threadId,
    includeStatuses: ["streaming"],
  });
  if (streaming.length > 0 || tail.some((m) => m.status === "pending")) {
    throw new Error("Dhee is still replying.");
  }
}

// Compares positions rather than assuming how the component numbers a reply
// relative to its prompt: `listMessages` returns newest-first, so everything
// before the first user message it yields is later in the conversation.
async function lastUserTurn(
  ctx: MutationCtx,
  threadId: string,
): Promise<{ prompt: MessageDoc; after: MessageDoc[] } | null> {
  const { page } = await listMessages(ctx, components.agent, {
    threadId,
    paginationOpts: { cursor: null, numItems: TURN_LOOKBACK },
  });
  const index = page.findIndex((m) => m.message?.role === "user");
  const prompt = index === -1 ? undefined : page[index];
  if (!prompt) return null;
  return { prompt, after: page.slice(0, index) };
}

// Resolves attached photos into the parts a model message carries. Each
// `getFile` also proves the id is a file the component knows about, so an id
// the client invented never reaches `saveMessage`.
//
// Photos only, deliberately: `getFile` returns an image part solely for an
// `image/*` media type, and `attachments.attach` refuses anything else at
// upload time. Documents come back as `filePart` and are a later slice — see
// docs/build/specs/photo-attachments.md.
async function imagePartsFor(
  ctx: MutationCtx,
  fileIds: string[],
): Promise<ImagePart[]> {
  const parts: ImagePart[] = [];
  for (const fileId of fileIds) {
    const { imagePart } = await getFile(ctx, components.agent, fileId);
    if (!imagePart) throw new Error("Only photos can be attached.");
    parts.push(imagePart);
  }
  return parts;
}

async function authorizeThread(
  ctx: QueryCtx | MutationCtx | ActionCtx,
  threadId: string,
): Promise<void> {
  const userId = await requireUserId(ctx);
  const { userId: threadUserId } = await getThreadMetadata(
    ctx,
    components.agent,
    { threadId },
  );
  if (threadUserId !== userId) {
    throw new Error("Not your conversation.");
  }
}

function threadMetaFor(ctx: QueryCtx | MutationCtx, threadId: string) {
  return ctx.db
    .query("threadMeta")
    .withIndex("by_thread", (q) => q.eq("threadId", threadId))
    .unique();
}

// Upsert Dhee's per-thread metadata row. Threads originate in the agent
// component, so their first `threadMeta` row is created lazily the first time
// we need to attach something (a turn count, a star, a pin).
async function upsertThreadMeta(
  ctx: MutationCtx,
  threadId: string,
  userId: Id<"users">,
  patch: Partial<{
    turnsSinceExtraction: number;
    pendingExtraction: Id<"_scheduled_functions"> | undefined;
    starred: boolean;
    pinned: boolean;
    editedMessages: string[];
    stoppedMessages: string[];
    crisisFlagged: boolean;
  }>,
): Promise<void> {
  const meta = await threadMetaFor(ctx, threadId);
  if (meta) {
    await ctx.db.patch(meta._id, patch);
  } else {
    await ctx.db.insert("threadMeta", {
      userId,
      threadId,
      turnsSinceExtraction: 0,
      ...patch,
    });
  }
}

// Drop a thread's queued idle extraction. Every deletion path must call this
// before removing the meta row, and the reason is a race rather than tidiness:
// `deleteThreadAsync` pages messages out in the background, so a flush left on
// the queue can wake up while the conversation is half-deleted and write
// memories from something the person just asked us to forget.
//
// Cancelling is best-effort. A job that already ran or was already cancelled
// must not turn a delete into an error.
async function cancelPendingExtraction(
  ctx: MutationCtx,
  meta: { pendingExtraction?: Id<"_scheduled_functions"> },
): Promise<void> {
  if (!meta.pendingExtraction) return;
  try {
    await ctx.scheduler.cancel(meta.pendingExtraction);
  } catch {
    // Already fired or gone.
  }
}

export const listThreads = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    const userId = await requireUserId(ctx);
    return await ctx.runQuery(components.agent.threads.listThreadsByUserId, {
      userId,
      paginationOpts,
    });
  },
});

export const startThread = mutation({
  args: {},
  returns: v.string(),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    return await createThread(ctx, components.agent, { userId });
  },
});

export const sendMessage = mutation({
  args: {
    threadId: v.string(),
    prompt: v.string(),
    // Photos from `attachments.attach`, in the order they were picked.
    fileIds: v.optional(v.array(v.string())),
  },
  returns: v.null(),
  handler: async (ctx, { threadId, prompt, fileIds = [] }) => {
    await authorizeThread(ctx, threadId);
    const userId = await requireUserId(ctx);

    const text = prompt.trim();
    // A photo on its own is a real question — "what is this?" — so text is
    // only required when nothing else was sent.
    if (!text && fileIds.length === 0) {
      throw new Error("A message needs something in it.");
    }

    // A plain prompt stays a plain prompt: every turn without photos saves
    // exactly the shape it did before attachments existed. `metadata.fileIds`
    // is what takes each file's refcount from 0 to 1, which is what stops the
    // vacuum treating an attached photo as an abandoned upload.
    const images = await imagePartsFor(ctx, fileIds);
    const { messageId } = await dhee.saveMessage(ctx, {
      threadId,
      ...(images.length > 0
        ? {
            message: {
              role: "user" as const,
              content: [
                ...images,
                ...(text ? [{ type: "text" as const, text }] : []),
              ],
            },
            metadata: { fileIds },
          }
        : { prompt: text }),
      skipEmbeddings: true,
    });

    // Count turns so the extraction workflow fires every N.
    //
    // The counter resets here, when a run is *scheduled*, not when one
    // finishes. Extraction is a workflow that takes seconds, and at a short
    // interval a fast conversation would otherwise cross the threshold again
    // on every turn until the first run got around to resetting it — firing a
    // fresh workflow each time. Resetting at schedule time makes the counter a
    // clock rather than a status flag, and one turn can only ever start one
    // run.
    const meta = await threadMetaFor(ctx, threadId);
    const turns = (meta?.turnsSinceExtraction ?? 0) + 1;
    const dueByTurnCount = turns >= MEMORY_EXTRACTION_INTERVAL_TURNS;

    // Debounce the idle flush: this turn means the conversation is not idle,
    // so drop the run queued by the previous turn and queue a fresh one. The
    // cancel is best-effort — a job that already ran or was already cancelled
    // is not an error worth failing someone's message over.
    if (meta?.pendingExtraction) {
      try {
        await ctx.scheduler.cancel(meta.pendingExtraction);
      } catch {
        // Already fired or gone; the new job below supersedes it either way.
      }
    }
    const pendingExtraction = await ctx.scheduler.runAfter(
      MEMORY_EXTRACTION_IDLE_MS,
      internal.memory.runExtraction,
      { userId, threadId },
    );

    await upsertThreadMeta(ctx, threadId, userId, {
      turnsSinceExtraction: dueByTurnCount ? 0 : turns,
      pendingExtraction,
      // Sticky once raised: the banner stays for the rest of the conversation
      // rather than blinking away on the next ordinary message. Never cleared
      // here — a new conversation is how someone leaves it behind.
      ...(meta?.crisisFlagged || detectsCrisis(prompt)
        ? { crisisFlagged: true }
        : {}),
    });

    await ctx.scheduler.runAfter(0, internal.chat.streamReply, {
      threadId,
      promptMessageId: messageId,
      userId,
      promptText: text,
    });

    // The counter catches a conversation while it is still running; the idle
    // flush above catches whatever it leaves behind. Both can fire on the same
    // thread — `extractFromThread` bails when the watermark shows nothing new,
    // so the overlap costs a query rather than a model call.
    if (dueByTurnCount) {
      await ctx.scheduler.runAfter(0, internal.memory.runExtraction, {
        userId,
        threadId,
      });
    }
    return null;
  },
});

// Incognito: a one-shot reply that persists nothing. It reads no personal
// context block and passes `saveMessages: "none"`, so the exchange leaves no
// trace — no thread, no message rows, no memory extraction. The client holds
// the transcript in memory and sends the whole history each turn. It still
// grounds in the corpus (tools run during generation), just statelessly.
export const incognitoReply = action({
  args: {
    messages: v.array(
      v.object({
        role: v.union(v.literal("user"), v.literal("assistant")),
        text: v.string(),
      }),
    ),
  },
  // Incognito persists nothing, so the crisis flag cannot live on threadMeta
  // the way it does for a saved thread. It comes back with the reply instead
  // and the client holds it for the session — the safety net has to reach the
  // people who chose not to be recorded too.
  returns: v.object({ text: v.string(), crisisFlagged: v.boolean() }),
  handler: async (ctx, { messages }) => {
    const userId = await requireUserId(ctx);
    const crisisFlagged = messages.some(
      (m) => m.role === "user" && detectsCrisis(m.text),
    );
    // Personalization applies, memory does not. Incognito means "don't save
    // this", not "pretend you don't know me" — a nickname is a setting the
    // person maintains, while the memory block is derived from exactly the
    // saved conversations they opted out of. See the spec's incognito section.
    // Annotated rather than inferred: this action reads through `internal`,
    // which includes this module, and TypeScript can't unwind that on its own.
    //
    // Typed to what the query actually returns rather than to `PromptInputs`.
    // The wider type would let a `contextBlock` field flow straight into the
    // one place the spec says memory must never reach.
    const personalization: Personalization = await ctx.runQuery(
      internal.users.personalizationForUser,
      { userId },
    );
    // The script rule applies here too — incognito is about not saving the
    // conversation, not about answering it worse. Taken from the newest user
    // message, which is the one being replied to.
    const latest = [...messages].reverse().find((m) => m.role === "user");
    const replyScript = detectReplyScript(latest?.text ?? "");
    const history: ModelMessage[] = messages.map((m) => ({
      role: m.role,
      content: m.text,
    }));
    // Persist nothing, and pull in no prior context — a userId is required
    // by the agent, but recentMessages:0 + no search keeps the turn
    // sandboxed to just what the client sent.
    const sandboxed = {
      storageOptions: { saveMessages: "none" },
      contextOptions: { recentMessages: 0, searchOptions: { limit: 0 } },
    } as const;
    const previousUser = [...messages]
      .reverse()
      .filter((m) => m.role === "user")[1];
    // The first round of lookups runs while Auto routes, so it costs no wait
    // of its own; the route's kind then decides what of it the model sees.
    const prefetching = runPrefetch(ctx, planPrefetch(latest?.text ?? ""));
    const route =
      resolveModelTier(
        personalization.preferredModel,
        availableModelTiers(),
      ) === "auto"
        ? await routeIncognitoTurn(ctx, {
            userId,
            text: latest?.text ?? "",
            ...(previousUser ? { previousText: previousUser.text } : {}),
          })
        : undefined;
    const tier = route ? route.tier : personalization.preferredModel;
    const note = prefetchNote(await prefetching, route?.kind);
    const system = buildSystemPrompt({
      ...personalization,
      ...(replyScript ? { replyScript } : {}),
      openModel: isOpenModelSlug(modelSlugFor(tier, availableModelTiers())),
    });
    const result = await dhee.generateText(
      ctx,
      { userId },
      {
        system,
        messages: note ? [...history, note] : history,
        // Study mode is a setting, and settings apply in incognito.
        ...replyOptionsFor(
          personalization.traditions,
          tier,
          undefined,
          route?.kind,
        ),
      },
      sandboxed,
    );
    // Incognito shows only the final step's text, so that is what has to be
    // non-empty.
    if (result.text.trim()) {
      return { text: result.text, crisisFlagged };
    }
    // The same rescue a saved thread gets (`rescueEmptyReply`), from the
    // lookups this call made.
    const rescued = await dhee.generateText(
      ctx,
      { userId },
      {
        system,
        messages: [...history, ...answerOnlyMessages(result.response.messages)],
        model: rescueModel(),
        activeTools: [],
        toolChoice: "none",
        stopWhen: stepCountIs(1),
      },
      sandboxed,
    );
    return { text: rescued.text, crisisFlagged };
  },
});

/**
 * How much prior conversation a reply is built on.
 *
 * The Agent's default is 100 recent messages *including tool traffic* — the
 * doc comment on `excludeToolMessages` claims the opposite, but the component
 * reads `args.excludeToolMessages ? [false] : [true, false]`, so tool messages
 * are in unless you say otherwise. That default is expensive here in a way it
 * isn't for most agents: a study-mode turn can add a dozen steps of raw Hindi
 * corpus passages, and every one of them would be replayed on every later turn
 * for the life of the thread.
 *
 * Dropping them is safe because the corpus never reaches the person through a
 * tool message anyway — study mode already requires the reply itself to name
 * the book and page, so what matters survives in the assistant text.
 */
export const REPLY_CONTEXT_OPTIONS = {
  recentMessages: 20,
  excludeToolMessages: true,
} as const;

/**
 * The per-turn options that depend on who is asking. Split out as a pure
 * function so the step budget and the context window can be asserted directly
 * — the spec asks for this to be checked on the arguments rather than by
 * running the model.
 */
export function replyOptionsFor(
  traditions: string[] | undefined,
  preferredModel?: string,
  threadId?: string,
  /** Auto's reading of the question, when Auto chose the tier. */
  kind?: string,
) {
  const steps = isCorpusLens(traditions) ? STUDY_STEPS : REPLY_STEPS;
  const openrouter = {
    ...(threadId ? { session_id: threadId } : {}),
    ...(isLightKind(kind) ? { reasoning: LIGHT_REASONING } : {}),
  };
  return {
    // Keeps a conversation on one OpenRouter provider, so its prompt cache is
    // still there on the next turn. Without it OpenRouter picks a provider per
    // request and only sticks after it has seen a cache hit, and a hit is
    // unlikely when turns are minutes apart: on 2026-11-24, three identical
    // Kimi K3.1 Pro requests a minute apart cached nothing, two of them on the
    // same provider. With `session_id`, OpenRouter pins the provider from the
    // first successful reply until the session has been idle for a few
    // minutes. A cached input token costs about a tenth of an uncached one.
    //
    // Only for a saved thread. Incognito has no thread id, and inventing one
    // from the person's id would tie their incognito turns together at
    // OpenRouter, which is the opposite of what incognito promises. Ignored by
    // the Anthropic provider (Reflective); Reflective's fallback to Quick goes
    // through OpenRouter and gets it.
    //
    // A light question (a term, a page, a draft) also thinks less before it
    // answers — see LIGHT_REASONING.
    ...(Object.keys(openrouter).length > 0
      ? { providerOptions: { openrouter } }
      : {}),
    // The tier this person chose. Named per call rather than left to the
    // Agent's constructor default, because the choice is per person and the
    // Agent is one shared instance.
    model: languageModelFor(preferredModel),
    // A study question spends steps before it can answer: find the book,
    // read the page, look up the terms it turns on. REPLY_STEPS is sized for
    // "search, look up a term, maybe read a page, reply", and a study turn
    // runs past it.
    stopWhen: stepCountIs(steps),
    // Whatever the budget, its last step answers rather than calls a tool —
    // see `answerOnFinalStep`.
    prepareStep: answerOnFinalStep(steps),
    // A fresh set of the tools for this reply, sharing one budget of calls:
    // the step budget bounds rounds, and this bounds what a round can hold.
    tools: withCallBudget(mdTools, MAX_TOOL_CALLS),
  };
}

/**
 * Reasoning effort for a question Auto read as light. Reasoning is most of a
 * DeepSeek reply's output, so most of its writing time: on the 2026-11-28
 * eval, `low` cut the median reply from 27 s to 21.5 s with quality unchanged
 * on everything but deep study questions, where the judge's score fell from
 * 4.2 to 3.2. Auto sends those to the deep tier anyway, so only light kinds
 * get it; a fixed tier keeps the model's default.
 */
export const LIGHT_REASONING = { effort: "low" } as const;

/**
 * Whether a turn ended with text a person can read. The last step decides: a
 * turn that says "I'll look for every page" on its way into the lookups and
 * then nothing has not answered, whatever its earlier steps wrote.
 */
export function wroteAnswer(steps: ReadonlyArray<{ text: string }>): boolean {
  return (steps.at(-1)?.text ?? "").trim().length > 0;
}

/**
 * Writes the answer a turn failed to write, from what it looked up.
 *
 * The last line of defence behind the final-step guard (`stepGuard` in
 * convex/agents/steps.ts). A turn that still ends with nothing written —
 * DeepSeek wrote only markup, which the filter removed, or stopped without
 * writing — would otherwise leave an empty bubble. This makes one more call,
 * on `rescueModel`, with no tools, the turn's lookups rewritten as plain text
 * and earlier turns' tool traffic left out as usual. It is saved as part of
 * the same reply, so the person sees an answer arrive late rather than none.
 */
async function rescueEmptyReply(
  ctx: ActionCtx,
  args: {
    threadId: string;
    userId: Id<"users">;
    promptMessageId: string;
    system: string;
  },
) {
  console.warn(`empty reply in ${args.threadId}; rescuing on another model`);
  const result = await dhee.streamText(
    ctx,
    { threadId: args.threadId, userId: args.userId },
    {
      promptMessageId: args.promptMessageId,
      system: args.system,
      model: rescueModel(),
      activeTools: [],
      toolChoice: "none",
      stopWhen: stepCountIs(1),
    },
    {
      saveStreamDeltas: { chunking: "word", throttleMs: 100 },
      // The turn's own tool messages are what the answer has to be written
      // from, so they are read in here and flattened below.
      contextOptions: { ...REPLY_CONTEXT_OPTIONS, excludeToolMessages: false },
      contextHandler: async (
        _ctx,
        { recent, inputPrompt, existingResponses },
      ) => rescueContext({ recent, inputPrompt, existingResponses }),
    },
  );
  await result.consumeStream();
}

/**
 * The messages a rescue is written from: earlier turns without their tool
 * traffic (as every reply gets them), then this turn's question, then this
 * turn's lookups as plain text, then the note to answer now.
 */
export function rescueContext(parts: {
  recent: ModelMessage[];
  inputPrompt: ModelMessage[];
  existingResponses: ModelMessage[];
}): ModelMessage[] {
  return [
    ...withoutToolParts(parts.recent),
    ...parts.inputPrompt,
    ...answerOnlyMessages(parts.existingResponses),
  ];
}

export const streamReply = internalAction({
  args: {
    threadId: v.string(),
    promptMessageId: v.string(),
    userId: v.id("users"),
    // What the person actually typed this turn, for the script rule. Passed in
    // rather than read back from the component: every caller already holds it,
    // and a reply that answers in the wrong script is not worth a round trip.
    promptText: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { threadId, promptMessageId, userId, promptText }) => {
    const [contextBlock, personalization] = await Promise.all([
      ctx.runQuery(internal.memory.contextBlockForUser, { userId }),
      ctx.runQuery(internal.users.personalizationForUser, { userId }),
    ]);
    const replyScript = detectReplyScript(promptText ?? "");
    // The first round of lookups runs while Auto routes, so it costs no wait
    // of its own; the route's kind then decides what of it the model sees.
    // See convex/agents/prefetch.ts.
    const prefetching = runPrefetch(ctx, planPrefetch(promptText ?? ""));
    // Auto picks a tier for this turn; any other choice is used as stored.
    const route =
      resolveModelTier(
        personalization.preferredModel,
        availableModelTiers(),
      ) === "auto"
        ? await routeSavedTurn(ctx, { threadId, userId, promptMessageId })
        : undefined;
    const tier = route ? route.tier : personalization.preferredModel;
    const note = prefetchNote(await prefetching, route?.kind);
    const system = buildSystemPrompt({
      contextBlock,
      ...personalization,
      ...(replyScript ? { replyScript } : {}),
      openModel: isOpenModelSlug(modelSlugFor(tier, availableModelTiers())),
    });
    try {
      const result = await dhee.streamText(
        ctx,
        { threadId, userId },
        {
          promptMessageId,
          system,
          ...replyOptionsFor(
            personalization.traditions,
            tier,
            threadId,
            route?.kind,
          ),
        },
        {
          saveStreamDeltas: { chunking: "word", throttleMs: 100 },
          contextOptions: REPLY_CONTEXT_OPTIONS,
          // Only in the model's view: the note is never saved to the thread.
          ...(note
            ? {
                contextHandler: async (
                  _ctx: unknown,
                  parts: Parameters<typeof withPrefetchNote>[0],
                ) => withPrefetchNote(parts, note),
              }
            : {}),
        },
      );
      await result.consumeStream();
      // Only a turn that finished normally and ended without an answer. A stream that
      // failed is already reported as failed, with its own retry, and a stop
      // throws out of `consumeStream` before this line.
      const steps = await Promise.resolve(result.steps).catch(() => null);
      const finish = await Promise.resolve(result.finishReason).catch(
        () => "error",
      );
      if (steps && finish !== "error" && !wroteAnswer(steps)) {
        await rescueEmptyReply(ctx, {
          threadId,
          userId,
          promptMessageId,
          system,
        });
      }
    } finally {
      // In `finally` because a stopped stream makes the consume throw, and a
      // thread stopped on its first turn still needs a name.
      //
      // `titleThread` no-ops once a title exists, so scheduling it every turn
      // spent an action invocation per turn to do this same read and give up.
      // Reading it here keeps the read and drops the scheduler round-trip.
      const { title } = await getThreadMetadata(ctx, components.agent, {
        threadId,
      });
      if (!title?.trim()) {
        await ctx.scheduler.runAfter(0, internal.chat.titleThread, {
          threadId,
        });
      }
    }
    return null;
  },
});

// Aborting cancels the model request itself: the component's stream row leaves
// "streaming", the generating action's next delta write fails, and that aborts
// the `AbortController` whose signal `streamText` handed to the model call.
// Deltas already written are finalized into a real message, so the partial
// reply stays readable.
export const stopGeneration = mutation({
  args: { threadId: v.string() },
  // False when there was nothing in flight — a no-op, not an error.
  returns: v.boolean(),
  handler: async (ctx, { threadId }) => {
    await authorizeThread(ctx, threadId);
    const userId = await requireUserId(ctx);
    const active = await listStreams(ctx, components.agent, {
      threadId,
      includeStatuses: ["streaming"],
    });
    let stopped = false;
    const marked: string[] = [];
    for (const stream of active) {
      const didAbort = await abortStream(ctx, components.agent, {
        streamId: stream.streamId,
        reason: STOP_REASON,
      });
      if (didAbort) {
        marked.push(`${threadId}-${stream.order}-${stream.stepOrder}`);
      }
      stopped = stopped || didAbort;
    }
    // The turn finalizes as `failed` either way, so without this the client
    // can't tell a stop from a model failure and would show an error card on
    // something that worked exactly as asked. Spec §7.
    if (marked.length > 0) {
      const meta = await threadMetaFor(ctx, threadId);
      await upsertThreadMeta(ctx, threadId, userId, {
        stoppedMessages: [...(meta?.stoppedMessages ?? []), ...marked],
      });
    }
    return stopped;
  },
});

// Replaces rather than appends: no "1 of 2 responses" browser, so keeping the
// discarded reply would only leave an unreachable row. Spec §5.
export const regenerate = mutation({
  args: { threadId: v.string() },
  returns: v.null(),
  handler: async (ctx, { threadId }) => {
    await authorizeThread(ctx, threadId);
    const userId = await requireUserId(ctx);

    const turn = await lastUserTurn(ctx, threadId);
    if (!turn || turn.after.length === 0) {
      throw new Error("There's no reply to try again yet.");
    }
    await assertNoActiveReply(ctx, threadId, turn.after);

    await clearMarksFor(ctx, threadId, turn.after);
    await revokeSharesTouching(ctx, threadId, turn.after);
    await dhee.deleteMessages(ctx, {
      messageIds: turn.after.map((m) => m._id),
    });

    // `turnsSinceExtraction` deliberately untouched: not a new user turn, and
    // counting it would fire memory extraction on a conversation that hasn't moved.
    await ctx.scheduler.runAfter(0, internal.chat.streamReply, {
      threadId,
      promptMessageId: turn.prompt._id,
      userId,
      ...(turn.prompt.text ? { promptText: turn.prompt.text } : {}),
    });
    return null;
  },
});

// Forks the conversation at the edited turn: the replies that followed
// answered a question nobody is asking any more. Spec §6.
export const editAndResend = mutation({
  args: { threadId: v.string(), messageId: v.string(), prompt: v.string() },
  returns: v.null(),
  handler: async (ctx, { threadId, messageId, prompt }) => {
    await authorizeThread(ctx, threadId);
    const userId = await requireUserId(ctx);

    const trimmed = prompt.trim();
    if (!trimmed) throw new Error("A message needs something in it.");

    const [target] = await ctx.runQuery(
      components.agent.messages.getMessagesByIds,
      { messageIds: [messageId] },
    );
    if (!target || target.threadId !== threadId) {
      throw new Error("That message is not in this conversation.");
    }
    // Refused, not just hidden in the UI: memory extraction would later read a
    // rewritten assistant message back as something Dhee said.
    if (target.message?.role !== "user") {
      throw new Error("Only your own messages can be edited.");
    }

    const discarded = await messagesFrom(ctx, threadId, target._id);
    await assertNoActiveReply(ctx, threadId, discarded);

    const marks = await clearMarksFor(ctx, threadId, discarded);
    await revokeSharesTouching(ctx, threadId, discarded);
    await dhee.deleteMessages(ctx, { messageIds: discarded.map((m) => m._id) });

    // An edit rewrites the words, not what was shown. Dropping the photos here
    // would delete them out of the conversation through a button labelled
    // "edit" — so they are carried onto the replacement, refcounts and all.
    const content = target.message.content;
    const images = Array.isArray(content)
      ? (content.filter((part) => part.type === "image") as ImagePart[])
      : [];

    const { messageId: newMessageId, message: saved } = await dhee.saveMessage(
      ctx,
      {
        threadId,
        ...(images.length > 0
          ? {
              message: {
                role: "user" as const,
                content: [...images, { type: "text" as const, text: trimmed }],
              },
              metadata: { fileIds: target.fileIds ?? [] },
            }
          : { prompt: trimmed }),
        skipEmbeddings: true,
      },
    );

    await upsertThreadMeta(ctx, threadId, userId, {
      editedMessages: [...marks.edited, uiMessageKey(saved)],
    });

    // An edit is a way of writing a message like any other, so the safety net
    // covers it — otherwise rewording through edit slips past the banner.
    // Sticky like sendMessage's: set, never cleared here.
    if (detectsCrisis(trimmed)) {
      await upsertThreadMeta(ctx, threadId, userId, { crisisFlagged: true });
    }

    // No turn bump: this replaces a turn rather than adding one, so counting it
    // would run memory extraction a turn early.
    await ctx.scheduler.runAfter(0, internal.chat.streamReply, {
      threadId,
      promptMessageId: newMessageId,
      userId,
      promptText: trimmed,
    });
    return null;
  },
});

/** What a title is written from: the last few messages, no tool traffic. */
export const TITLE_CONTEXT_OPTIONS = {
  recentMessages: 4,
  excludeToolMessages: true,
} as const;

export const titleThread = internalAction({
  args: { threadId: v.string() },
  returns: v.null(),
  handler: async (ctx, { threadId }) => {
    const meta = await getThreadMetadata(ctx, components.agent, { threadId });
    // First reply wins; later turns leave the established title alone.
    if (meta.title?.trim()) return null;

    const { object } = await dhee.generateObject(
      ctx,
      { threadId },
      {
        // Deliberately not the Dhee persona: this call should not reach for
        // corpus tools or answer anything, just label what was said. For the
        // same reason it doesn't need the chat model — labelling is the one
        // job in the pipeline where the cheaper model is plainly enough.
        model: backgroundModel,
        system:
          "You write short labels for saved conversations. Write in the same language the person used. Use their own plain words — never introduce specialized or philosophical vocabulary. The title is for finding this conversation again in a list.",
        schema: z.object({
          title: z
            .string()
            .describe(
              "At most six words naming what this conversation is about, from the person's point of view. No quotes, no trailing punctuation.",
            ),
          summary: z
            .string()
            .describe("One plain sentence describing what was discussed."),
        }),
        prompt:
          "Write a title and one-sentence summary for the conversation so far.",
      },
      {
        storageOptions: { saveMessages: "none" },
        // The opening exchange is what a title names. Left to the agent's
        // default, this read 100 messages with every tool call and corpus
        // page in them — on the 2026-11-28 export, titling cost more per call
        // than some replies, and sent study material to a call that only
        // needs the question.
        contextOptions: TITLE_CONTEXT_OPTIONS,
      },
    );

    await updateThreadMetadata(ctx, components.agent, {
      threadId,
      patch: { title: object.title, summary: object.summary },
    });
    return null;
  },
});

export const renameThread = mutation({
  args: { threadId: v.string(), title: v.string() },
  returns: v.null(),
  handler: async (ctx, { threadId, title }) => {
    await authorizeThread(ctx, threadId);
    const trimmed = title.trim();
    if (!trimmed) throw new Error("A conversation needs a name.");
    await updateThreadMetadata(ctx, components.agent, {
      threadId,
      patch: { title: trimmed.slice(0, 120) },
    });
    return null;
  },
});

export const deleteThread = mutation({
  args: { threadId: v.string() },
  returns: v.null(),
  handler: async (ctx, { threadId }) => {
    await authorizeThread(ctx, threadId);
    // Async deletion pages through messages and streams, so a long
    // conversation doesn't blow the mutation's time budget.
    await dhee.deleteThreadAsync(ctx, { threadId });
    const meta = await threadMetaFor(ctx, threadId);
    if (meta) {
      await cancelPendingExtraction(ctx, meta);
      await ctx.db.delete(meta._id);
    }
    const feedback = await ctx.db
      .query("messageFeedback")
      .withIndex("by_thread", (q) => q.eq("threadId", threadId))
      .collect();
    for (const row of feedback) await ctx.db.delete(row._id);
    await deleteRoutesForThread(ctx, threadId);
    // A share of a deleted thread points at messages that are going away, and
    // there would be no screen left to revoke it from.
    await deleteSharesForThread(ctx, threadId);
    return null;
  },
});

// Deletes conversations only. What Dhee has learned about the person lives
// in the user-model tables and is cleared separately by
// `understanding.forgetEverything`, so each can be chosen on its own.
export const deleteAllThreads = mutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const { page } = await ctx.runQuery(
      components.agent.threads.listThreadsByUserId,
      { userId, paginationOpts: { cursor: null, numItems: 500 } },
    );
    for (const thread of page) {
      await dhee.deleteThreadAsync(ctx, { threadId: thread._id });
    }
    const metas = await ctx.db
      .query("threadMeta")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    for (const meta of metas) {
      await cancelPendingExtraction(ctx, meta);
      await ctx.db.delete(meta._id);
    }
    const feedback = await ctx.db
      .query("messageFeedback")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    for (const row of feedback) await ctx.db.delete(row._id);
    const routes = await ctx.db
      .query("turnRoutes")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    for (const row of routes) await ctx.db.delete(row._id);
    await deleteSharesForUser(ctx, userId);
    return page.length;
  },
});

// ---- Star / pin -----------------------------------------------------------

export const setStarred = mutation({
  args: { threadId: v.string(), starred: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { threadId, starred }) => {
    await authorizeThread(ctx, threadId);
    const userId = await requireUserId(ctx);
    await upsertThreadMeta(ctx, threadId, userId, { starred });
    return null;
  },
});

export const setPinned = mutation({
  args: { threadId: v.string(), pinned: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { threadId, pinned }) => {
    await authorizeThread(ctx, threadId);
    const userId = await requireUserId(ctx);
    await upsertThreadMeta(ctx, threadId, userId, { pinned });
    return null;
  },
});

// The star/pin flags for the signed-in person's threads. Returned as a flat
// list (only threads that carry a flag) so the client can build a lookup and
// merge it onto the agent component's thread list.
export const threadFlags = query({
  args: {},
  returns: v.array(
    v.object({
      threadId: v.string(),
      starred: v.boolean(),
      pinned: v.boolean(),
    }),
  ),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const metas = await ctx.db
      .query("threadMeta")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    return metas
      .filter((m) => m.starred || m.pinned)
      .map((m) => ({
        threadId: m.threadId,
        starred: !!m.starred,
        pinned: !!m.pinned,
      }));
  },
});

// One conversation's own name and flags, for the screen that is inside it.
// The chat header names the conversation and its menu acts on it, and neither
// can read that off `listThreads`: that query is paginated, and a thread
// reached by deep link or search may not be on the page the client holds.
// `title` is null until the titling pass has named the thread — the client
// decides what an unnamed conversation is called.
export const threadInfo = query({
  args: { threadId: v.string() },
  returns: v.object({
    title: v.union(v.string(), v.null()),
    starred: v.boolean(),
    pinned: v.boolean(),
  }),
  handler: async (ctx, { threadId }) => {
    await authorizeThread(ctx, threadId);
    const { title } = await getThreadMetadata(ctx, components.agent, {
      threadId,
    });
    const meta = await threadMetaFor(ctx, threadId);
    return {
      title: title?.trim() ? title.trim() : null,
      starred: !!meta?.starred,
      pinned: !!meta?.pinned,
    };
  },
});

// Whether this conversation has raised the support banner. Authorized like
// every other thread read, so one person's flag is never visible to another.
export const threadCrisisFlag = query({
  args: { threadId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { threadId }) => {
    await authorizeThread(ctx, threadId);
    const meta = await ctx.db
      .query("threadMeta")
      .withIndex("by_thread", (q) => q.eq("threadId", threadId))
      .unique();
    return !!meta?.crisisFlagged;
  },
});

// ---- Message feedback -----------------------------------------------------

export const setMessageFeedback = mutation({
  args: {
    threadId: v.string(),
    messageId: v.string(),
    // null clears an existing rating (toggling the active thumb off).
    rating: v.union(v.literal("up"), v.literal("down"), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, { threadId, messageId, rating }) => {
    await authorizeThread(ctx, threadId);
    const userId = await requireUserId(ctx);
    const existing = await ctx.db
      .query("messageFeedback")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .unique();
    if (rating === null) {
      if (existing) await ctx.db.delete(existing._id);
      return null;
    }
    if (existing) {
      await ctx.db.patch(existing._id, { rating });
    } else {
      await ctx.db.insert("messageFeedback", {
        userId,
        threadId,
        messageId,
        rating,
        createdAt: Date.now(),
      });
    }
    return null;
  },
});

export const threadFeedback = query({
  args: { threadId: v.string() },
  returns: v.array(
    v.object({
      messageId: v.string(),
      rating: v.union(v.literal("up"), v.literal("down")),
    }),
  ),
  handler: async (ctx, { threadId }) => {
    await authorizeThread(ctx, threadId);
    const rows = await ctx.db
      .query("messageFeedback")
      .withIndex("by_thread", (q) => q.eq("threadId", threadId))
      .collect();
    return rows.map((r) => ({ messageId: r.messageId, rating: r.rating }));
  },
});

// Both marks on one subscription: the screen needs them at the same moments,
// and each extra query is another socket round-trip per delta.
export const threadMarks = query({
  args: { threadId: v.string() },
  returns: v.object({
    edited: v.array(v.string()),
    stopped: v.array(v.string()),
  }),
  handler: async (ctx, { threadId }) => {
    await authorizeThread(ctx, threadId);
    const meta = await threadMetaFor(ctx, threadId);
    return {
      edited: meta?.editedMessages ?? [],
      stopped: meta?.stoppedMessages ?? [],
    };
  },
});

export const listThreadMessages = query({
  args: {
    threadId: v.string(),
    paginationOpts: paginationOptsValidator,
    streamArgs: vStreamArgs,
  },
  handler: async (ctx, args) => {
    await authorizeThread(ctx, args.threadId);
    const streams = await syncStreams(ctx, components.agent, {
      threadId: args.threadId,
      streamArgs: args.streamArgs,
    });
    const paginated = await listUIMessages(ctx, components.agent, {
      threadId: args.threadId,
      paginationOpts: args.paginationOpts,
    });
    return { ...paginated, streams };
  },
});
