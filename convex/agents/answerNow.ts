import type { LanguageModelMiddleware } from "ai";

// Turning tools off for one step of a Claude reply, without taking them away.
//
// The step guard (convex/agents/steps.ts) ends a reply's lookups with
// `toolChoice: "none"`. The Anthropic API has that setting, but
// @ai-sdk/anthropic doesn't send it: it leaves out the tools instead. Sonnet
// 5.5 and later check the thinking they are sent back against the request it
// came from, tools included, so the step was refused ("Invalid `signature` in
// `thinking` block"), and `withFallback` quietly gave the person Quick's
// answer. On 2026-12-27 that was every Reflective reply that used up its
// lookups.
//
// So the middleware lets the tools through and marks the request, and the
// fetch swaps the mark for `tool_choice: none`. Anthropic's docs ask for
// exactly this: "set tool_choice to none, and keep tools as it was"
// (build-with-claude/preserved-thinking/change-tools-or-instructions).
//
// Worth checking when @ai-sdk/anthropic is upgraded: once it sends `none`
// itself, this file can go.

const MARK = "x-dhee-answer-now";

export const keepToolsWhenAnswering: LanguageModelMiddleware = {
  specificationVersion: "v3",
  transformParams: async ({ params }) =>
    params.toolChoice?.type === "none" && params.tools?.length
      ? {
          ...params,
          toolChoice: { type: "auto" },
          headers: { ...params.headers, [MARK]: "1" },
        }
      : params,
};

/** A fetch for the Anthropic provider that acts on the mark and removes it. */
export function answerNowFetch(
  // Read per call, so a test can stub the global.
  send: typeof fetch = (input, init) => fetch(input, init),
): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.has(MARK)) return await send(input, init);
    headers.delete(MARK);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return await send(input, {
      ...init,
      headers,
      body: JSON.stringify({ ...body, tool_choice: { type: "none" } }),
    });
  };
}
