import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { afterEach, describe, expect, test, vi } from "vitest";
import { evalModelFor } from "./config";
import { stepGuard } from "./steps";

// What actually reaches Anthropic, because that is where this went wrong: the
// app asked for `toolChoice: "none"` all along, and the provider turned it
// into a request without tools. If an upgrade of @ai-sdk/anthropic changes how
// it builds the body, this is what notices.

const tools: LanguageModelV3CallOptions["tools"] = [
  {
    type: "function",
    name: "readPage",
    description: "Read a page.",
    inputSchema: { type: "object", properties: {} },
  },
];

/** Sends one step on Reflective and returns the request it made. */
async function send(options: Partial<LanguageModelV3CallOptions>) {
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  const requests: Array<{ headers: Headers; body: Record<string, unknown> }> =
    [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: unknown, init: RequestInit) => {
      requests.push({
        headers: new Headers(init.headers),
        body: JSON.parse(String(init.body)),
      });
      return Response.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }),
  );
  await evalModelFor("reflective").doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...options,
  });
  expect(requests).toHaveLength(1);
  return requests[0]!;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the step that has to answer, on Claude", () => {
  test("keeps the same tools and only forbids using them", async () => {
    const before = await send({ tools, toolChoice: { type: "auto" } });
    const model = evalModelFor("reflective");
    const { toolChoice } = stepGuard(12)({
      stepNumber: 11,
      model,
      messages: [],
    });
    expect(toolChoice).toBe("none");
    const last = await send({ tools, toolChoice: { type: "none" } });
    expect(before.body.tools).toHaveLength(1);
    expect(last.body.tools).toEqual(before.body.tools);
    expect(last.body.tool_choice).toEqual({ type: "none" });
    // Nothing else about the request may differ.
    expect({ ...last.body, tool_choice: null }).toEqual({
      ...before.body,
      tool_choice: null,
    });
  });

  test("the mark never leaves the app", async () => {
    const { headers } = await send({ tools, toolChoice: { type: "none" } });
    expect([...headers.keys()].filter((k) => k.startsWith("x-dhee"))).toEqual(
      [],
    );
    expect(headers.get("x-api-key")).toBe("test");
  });

  test("a call that has no tools stays without them", async () => {
    const { body } = await send({ toolChoice: { type: "none" } });
    expect(body).not.toHaveProperty("tools");
    expect(body).not.toHaveProperty("tool_choice");
  });
});
