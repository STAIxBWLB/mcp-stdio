import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const server = `
import { serve, withImages } from "./src/index.ts";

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
    { name: "images", description: "Return a PNG", inputSchema: { type: "object", additionalProperties: false } },
    { name: "status", description: "Return status", inputSchema: { type: "object", additionalProperties: false } },
  ],
  handlers: { echo: args => args.text, images: () => withImages({ pages: 1 }, [{ data: Buffer.from("${png}", "base64"), mimeType: "image/png" }]), status: () => "ok" },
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
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["echo", "images", "status"]);

    const result = await client.callTool({ name: "echo", arguments: { text: "hello" } });
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify("hello") }]);

    const images = await client.callTool({ name: "images" });
    expect(images.content).toHaveLength(2);
    expect(images.content[0]).toEqual({ type: "text", text: '{"pages":1}' });
    const page = images.content[1];
    if (page?.type !== "image") throw new Error("Expected an image content block");
    expect(page.mimeType).toBe("image/png");
    expect(Buffer.from(page.data, "base64")).toEqual(Buffer.from(png, "base64"));

    const invalid = await client.callTool({ name: "echo", arguments: { text: 42 } });
    expect(invalid.isError).toBe(true);
    await expect(client.callTool({ name: "missing" })).rejects.toMatchObject({ code: -32602 });
  } finally {
    await client.close();
  }
});
