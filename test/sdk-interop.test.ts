import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const server = `
import { serve } from "./src/index.ts";

await serve({
  name: "fixture",
  version: "1",
  tools: [
    {
      name: "echo",
      description: "Echo text",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    },
    { name: "status", description: "Return status", inputSchema: { type: "object", additionalProperties: false } },
  ],
  handlers: { echo: args => args.text, status: () => "ok" },
});
`;

test.each([
  { mode: "default", era: "legacy", revision: "2025-11-25" },
  { mode: "auto", era: "modern", revision: "2026-07-28" },
] as const)("official SDK client in $mode mode over stdio", async ({ mode, era, revision }) => {
  const client = new Client({ name: "sdk-interop", version: "1" },
    mode === "auto" ? { versionNegotiation: { mode: "auto" } } : undefined);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--eval", server],
    cwd: import.meta.dir + "/..",
    stderr: "inherit",
  });

  try {
    await client.connect(transport);
    expect(client.getProtocolEra()).toBe(era);
    expect(client.getNegotiatedProtocolVersion()).toBe(revision);
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["echo", "status"]);

    const result = await client.callTool({ name: "echo", arguments: { text: "hello" } });
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify("hello") }]);

    const invalid = await client.callTool({ name: "echo", arguments: { text: 42 } });
    expect(invalid.isError).toBe(true);
    await expect(client.callTool({ name: "missing" })).rejects.toMatchObject({ code: -32602 });
  } finally {
    await client.close();
  }
});
