/**
 * Record the agent-review pair from a released `arev mcp` over stdio.
 * Usage: bun scripts/record-agent-review.ts <agent-review-package-root>
 * The root holds bin/arev.js with its dependencies installed, e.g. node_modules/@staix/agent-review from `bun add @staix/agent-review@0.14.0`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = process.argv[2];
if (!root) throw new Error("Package root is required; pass the directory containing bin/arev.js.");
const line = (x: unknown) => JSON.stringify(x) + "\n";
const req = (id: unknown, method: string, params?: unknown) => line({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
const init = req(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} });
const ready = init + line({ jsonrpc: "2.0", method: "notifications/initialized" });
type Input = string | number[] | { repeat: string; count: number; suffix: string };
const bytes = (input: Input) => typeof input === "string" ? Buffer.from(input) : Array.isArray(input) ? Buffer.from(input) : Buffer.from(input.repeat.repeat(input.count) + input.suffix);

async function run(input: Input): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), "arev-record-"));
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", resolve(root, "bin/arev.js"), "mcp"], {
      cwd: home, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, AGENTHUB_HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "inherit",
    });
    child.stdin.write(bytes(input));
    await child.stdin.end();
    const output = await new Response(child.stdout).text();
    if (await child.exited !== 0) throw new Error("arev mcp exited with an error; check the package root");
    return output;
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const overflow = { repeat: "x", count: 65_537, suffix: "\n" + req(2, "ping") };
const listMeta = ready + req(2, "tools/list", { _meta: { x: 1 } });
const tools = JSON.parse((await run(listMeta)).trimEnd().split("\n")[1]).result.tools;
const consumer = [
  { name: "basic", input: req(1, "ping") + req(2, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} }) + line({ jsonrpc: "2.0", method: "notifications/initialized" }) + req(3, "ping") + req(4, "does/not/exist") },
  { name: "unknown-tool", input: ready + req(2, "tools/call", { name: "missing" }) },
  { name: "lenient-init", input: req(1, "initialize", { protocolVersion: "2025-06-18" }) },
  { name: "overflow", input: overflow, tools, frameBytes: 65_536 },
  { name: "list-meta", input: listMeta, tools, frameBytes: 65_536 },
  { name: "invalid-arguments", input: ready + req(2, "tools/call", { name: "arev_show", arguments: { head: 1 } }), tools, handlerNames: ["arev_show"] },
];
const protocol = [
  { name: "phases-ping", input: req(2, "ping") + req(3, "tools/list") + ready + req(4, "ping") + req(5, "unknown/method") },
  { name: "notifications", input: ready + line({ jsonrpc: "2.0", method: "tools/call", params: { name: "nonexistent", arguments: {} } }) + req(2, "ping") },
  { name: "invalid-ids", input: ready + req(null, "ping") + req(true, "ping") + req(1.5, "ping") },
  { name: "invalid-utf8", input: [255] },
  { name: "truncated-eof", input: '{"jsonrpc":"2.0"' },
];
for (const [file, prefix, cases] of [["agent-review.jsonl", "agent-review", consumer], ["agent-review-protocol.jsonl", "agent-review-protocol", protocol]] as const) {
  const rows = [];
  for (const { name, input, ...rest } of cases) rows.push(JSON.stringify({ id: `${prefix}-${name}`, input, output: await run(input), ...rest }));
  writeFileSync(`fixtures/v1/${file}`, rows.join("\n") + "\n");
}
