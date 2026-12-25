import { afterEach, expect, test, vi } from "vitest";
import { callMcpTool } from "./mcp";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// The server logs what it is asked. Without this header a person's own words,
// incognito chats included, would be kept there for 90 days.
test("asks the MCP server to keep none of the text", async () => {
  vi.stubEnv("MD_MCP_URL", undefined);
  const fetch = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(
        'event: message\ndata: {"result":{"content":[{"type":"text","text":"ok"}]}}\n\n',
      ),
  );
  vi.stubGlobal("fetch", fetch);

  expect(await callMcpTool("semantic_search", { query: "q" })).toBe("ok");

  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe("https://mcp.dhee.app/mcp");
  expect(new Headers(init.headers).get("X-Mcp-Private")).toBe("1");
});
