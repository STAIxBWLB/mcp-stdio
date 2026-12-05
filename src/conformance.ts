import { createHash } from "node:crypto";
import { SKILL_CAPABILITIES } from "./skills.ts";
import { OPAQUE_FAILURE } from "./messages.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { serve, newSessionContext, ResultTooLarge, withImages, type ServeOptions } from "./server.ts";
import { startListener } from "./listen.ts";

/** A recorded request stream and its exact response stream. */
export interface TranscriptCase { id: string; input: string | number[] | { repeat: string; count: number; suffix: string }; output: string; packageOutput?: string; spec?: string }
export interface TranscriptResult { id: string; expected: string; actual: string; passed: boolean }
type ReplayOptions = Omit<ServeOptions, "input" | "output" | "close">;
export type TranscriptTransport = "stdio" | "socket";

async function replaySocket(input: Buffer, options: ReplayOptions): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mcp-transcript-"));
  const path = join(dir, "s");
  try {
    const listener = await startListener({ ...options, socket: path });
    try {
      const socket = createConnection(path);
      const hello = { v: 1, tool: options.name, version: options.version, cwd: process.cwd(), env: {}, pid: process.pid };
      socket.end(Buffer.concat([Buffer.from(JSON.stringify(hello) + "\n"), input]));
      const chunks: Buffer[] = [];
      for await (const chunk of socket) chunks.push(chunk);
      return Buffer.concat(chunks).toString();
    } finally {
      listener.stop();
      await listener.closed;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Replay transcript cases against a consumer's actual tool table and options. */
export function runTranscripts(options: ReplayOptions, transport?: TranscriptTransport): Promise<TranscriptResult[]>;
export function runTranscripts(cases: readonly TranscriptCase[], options: ReplayOptions, transport?: TranscriptTransport): Promise<TranscriptResult[]>;
export async function runTranscripts(
  casesOrOptions: readonly TranscriptCase[] | ReplayOptions,
  optionsOrTransport?: ReplayOptions | TranscriptTransport,
  transport: TranscriptTransport = "stdio",
): Promise<TranscriptResult[]> {
  if (!Array.isArray(casesOrOptions)) {
    return runConformance(casesOrOptions as ReplayOptions, optionsOrTransport as TranscriptTransport | undefined);
  }
  const cases = casesOrOptions as readonly TranscriptCase[], options = optionsOrTransport as ReplayOptions;
  const results: TranscriptResult[] = [];
  for (const item of cases) {
    let actual = "";
    const output = new Writable({ write(chunk, _encoding, callback) { actual += chunk.toString(); callback(); } });
    const input = typeof item.input === "string" || Array.isArray(item.input) ? item.input : item.input.repeat.repeat(item.input.count) + item.input.suffix;
    if (transport === "socket") actual = await replaySocket(Buffer.from(input), options);
    else await serve({ ...options, input: Readable.from([Buffer.from(input)]), output });
    const expected = item.packageOutput ?? item.output;
    results.push({ id: item.id, expected, actual, passed: actual === expected });
  }
  return results;
}

type VersionedFixtureCase = TranscriptCase & { tools?: ServeOptions["tools"] };

/** Run the shared protocol and handler cases with a consumer's configuration. */
export async function runConformance(options: ReplayOptions, transport: TranscriptTransport = "stdio"): Promise<TranscriptResult[]> {
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const request = (id: number, method: string, params?: unknown) => line({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
  const response = (id: number | null, result: unknown) => line({ jsonrpc: "2.0", id, result });
  const err = (id: number | null, code: number, message: string) => line({ jsonrpc: "2.0", id, error: { code, message } });
  const ready = request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} }) + line({ jsonrpc: "2.0", method: "notifications/initialized" });
  const initializeResponse = (protocolVersion: string) => response(1, { protocolVersion, capabilities: { tools: { listChanged: false }, ...(options.skills ? SKILL_CAPABILITIES : {}) }, serverInfo: { name: options.name, version: options.version }, ...(options.instructions === undefined ? {} : { instructions: options.instructions }) });
  const initialized = initializeResponse("2025-06-18");
  const frameBytes = options.limits?.frameBytes ?? 65_536;
  const resultBytes = options.limits?.resultBytes ?? 262_144;
  const cases: { item: TranscriptCase; options: Omit<ServeOptions, "input" | "output" | "close"> }[] = [];
  const add = (id: string, input: string | number[], output: string, selected = options) => cases.push({ item: { id, input, output }, options: selected });
  add("phases", request(2, "ping") + request(3, "tools/list") + ready + request(4, "ping") + request(5, "unknown"), response(2, {}) + err(3, -32002, "Initialize the session first") + initialized + response(4, {}) + err(5, -32601, "Method not found"));
  add("reinitialize", ready + request(2, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} }), initialized + err(2, -32602, "Invalid initialization"));
  add("invalid-call-params", ready + request(2, "tools/call", []), initialized + err(2, -32602, "Invalid tool call"));
  add("list", ready + request(2, "tools/list") + request(3, "tools/list", { cursor: "x" }), initialized + response(2, { tools: options.tools }) + err(3, -32602, "Invalid tool listing arguments"));
  add("invalid-id", ready + line({ jsonrpc: "2.0", id: null, method: "ping" }), initialized + err(null, -32600, "Invalid request id"));
  add("notification", ready + line({ jsonrpc: "2.0", method: "tools/call", params: { name: options.tools[0]?.name ?? "missing", arguments: {} } }) + request(2, "ping"), initialized + response(2, {}));
  add("unknown-tool", ready + request(2, "tools/call", { name: "__mcp_stdio_unknown_tool__" }), initialized + err(2, -32602, "Invalid tool name or arguments"));
  add("overflow", "x".repeat(frameBytes + 1) + "\n" + request(2, "ping"), err(null, -32600, `Request exceeds the ${frameBytes % 1024 === 0 ? `${frameBytes / 1024} KiB` : `${frameBytes} bytes`} frame bound`) + response(2, {}));
  add("invalid-utf8", [195], err(null, -32700, "Invalid UTF-8 input"));
  add("incomplete", "{", err(null, -32700, "Incomplete request at EOF"));
  const objectTool = options.tools.find(tool => tool.inputSchema.type === "object" && Object.hasOwn(options.handlers, tool.name));
  if (objectTool) add("consumer-invalid-arguments", ready + request(2, "tools/call", { name: objectTool.name, arguments: [] }), initialized + err(2, -32602, "arguments: expected object"));
  const schema = { type: "object", properties: { text: { type: "string" } }, additionalProperties: false };
  const fixtureNames = ["echo", "fail", "named", "large"];
  const tools = fixtureNames.map(name => ({ name, description: name, inputSchema: schema }));
  const failure = new Error("fixture failure"), named = { code: "candidate_queue_full" };
  const fixtureOptions = { ...options, tools, handlers: { echo: (args: Record<string, unknown>) => args, fail: () => { throw failure; }, named: () => { throw named; }, large: () => "x".repeat(Number.isFinite(resultBytes) ? resultBytes + 1 : 262_145) } };
  const context = newSessionContext(process.cwd(), transport === "socket" ? Object.create(null) : process.env);
  const failureResult = (value: unknown) => {
    let text: string | undefined;
    try { text = options.failureText?.(value, context); } catch { /* same fallback as serve */ }
    return { isError: true, content: [{ type: "text", text: text ?? OPAQUE_FAILURE }] };
  };
  add("invalid-arguments", ready + request(2, "tools/call", { name: "echo", arguments: { text: 7 } }), initialized + err(2, -32602, "text: expected string"), fixtureOptions);
  const oversizeInput = Number.isFinite(resultBytes) ? request(4, "tools/call", { name: "large" }) : "";
  const oversizeOutput = Number.isFinite(resultBytes) ? response(4, failureResult(new ResultTooLarge(resultBytes))) : "";
  add("handler-failures", ready + request(2, "tools/call", { name: "fail" }) + request(3, "tools/call", { name: "named" }) + oversizeInput, initialized + response(2, failureResult(failure)) + response(3, failureResult(named)) + oversizeOutput, fixtureOptions);
  add("emitted", ready + request(2, "tools/call", { name: "echo", arguments: {} }), initialized + response(2, { content: [{ type: "text", text: "{}" }] }), fixtureOptions);
  const boundedName = options.tools.find(tool => { const bound = options.limits?.toolFrameBytes?.(tool.name); return bound !== undefined && bound < frameBytes; })?.name;
  if (boundedName) {
    const bound = options.limits!.toolFrameBytes!(boundedName)!;
    const boundedTools = [{ name: boundedName, description: "bound", inputSchema: schema }];
    const boundedOptions = { ...options, tools: boundedTools, handlers: { [boundedName]: () => ({}) } };
    const call = request(2, "tools/call", { name: boundedName, arguments: { text: "x".repeat(bound) } });
    if (Buffer.byteLength(call) - 1 <= frameBytes) add("tool-frame-bound", ready + call, initialized + err(2, -32600, `${boundedName} request exceeds ${bound % 1024 === 0 ? `${bound / 1024} KiB` : `${bound} bytes`} as the frame it was sent in; shorten the request or split the batch`), boundedOptions);
  }
  const versionedFixture = await readFile(new URL("../fixtures/v1/2025-11-25.jsonl", import.meta.url), "utf8");
  const versionedCases: VersionedFixtureCase[] = versionedFixture.trimEnd().split("\n").map(line => {
    const item = JSON.parse(line) as VersionedFixtureCase;
    // The fixture starts with initialize. Adapt only its server identity and instructions.
    const output = initializeResponse("2025-11-25") + item.output.slice(item.output.indexOf("\n") + 1);
    return { ...item, output };
  });
  for (const item of versionedCases) cases.push({ item, options: { ...fixtureOptions, tools: item.tools ?? fixtureOptions.tools } });
  const statelessFixture = await readFile(new URL("../fixtures/v1/2026-07-28.jsonl", import.meta.url), "utf8");
  for (const entry of statelessFixture.trimEnd().split("\n")) {
    const item = JSON.parse(entry) as VersionedFixtureCase;
    const output = item.output.trimEnd().split("\n").map(row => {
      const message = JSON.parse(row);
      const result = message.result;
      const serverInfo = { name: options.name, version: options.version };
      if (result?.capabilities && options.skills) Object.assign(result.capabilities, SKILL_CAPABILITIES);
      if (result?.serverInfo) result.serverInfo = serverInfo;
      if (result?._meta) result._meta["io.modelcontextprotocol/serverInfo"] = serverInfo;
      if (result?.tools && options.listCache) {
        result.ttlMs = options.listCache.ttlMs;
        result.cacheScope = options.listCache.cacheScope;
      }
      if (result?.supportedVersions || result?.serverInfo) {
        if (options.instructions !== undefined) {
          // Keep instructions before cache fields in the discovery response.
          if (result.supportedVersions) {
            const { ttlMs, cacheScope, _meta, ...discovery } = result;
            message.result = { ...discovery, instructions: options.instructions, ttlMs, cacheScope, _meta };
          } else result.instructions = options.instructions;
        }
      }
      return line(message);
    }).join("");
    cases.push({ item: { ...item, output }, options: { ...fixtureOptions, tools: item.tools ?? fixtureOptions.tools } });
  }
  const imageFixture = await readFile(new URL("../fixtures/v1/tool-results/images.jsonl", import.meta.url), "utf8");
  const imageOptions: ReplayOptions = {
    name: "fixture", version: "1",
    tools: [{ name: "images", description: "Return images", inputSchema: schema, outputSchema: schema }],
    handlers: { images: () => withImages({ text: "images" }, [
      { data: Uint8Array.of(1, 2, 3), mimeType: "image/png" },
      { data: "BA==", mimeType: "image/gif" },
    ]) },
  };
  for (const entry of imageFixture.trimEnd().split("\n")) cases.push({ item: JSON.parse(entry), options: imageOptions });

  const results: TranscriptResult[] = [];
  for (const { item, options: selected } of cases) {
    let observed = 0;
    const observes = item.id === "emitted" || item.id === "2026-07-28-emitted";
    const current = observes ? { ...selected, onEmitted: async (...args: Parameters<NonNullable<ServeOptions["onEmitted"]>>) => { observed++; await selected.onEmitted?.(...args); } } : selected;
    results.push(...await runTranscripts([item], current, transport));
    if (observes) results.push({ id: `${item.id}-observation`, expected: "1", actual: String(observed), passed: observed === 1 });
  }
  if (options.skills) {
    const capture = async (input: string) => {
      const [result] = await runTranscripts([{ id: "skills", input: ready + input, output: "" }], options, transport);
      return result!.actual.trimEnd().split("\n").map(row => JSON.parse(row));
    };
    const [init, list] = await capture(request(2, "skills/list"));
    const same = (id: string, expected: unknown, actual: unknown) => {
      const want = JSON.stringify(expected) ?? "", got = JSON.stringify(actual) ?? "";
      results.push({ id, expected: want, actual: got, passed: want === got });
    };
    same("skills-capabilities", SKILL_CAPABILITIES, {
      resources: init.result?.capabilities?.resources,
      extensions: init.result?.capabilities?.extensions,
    });
    const entries = list.result?.skills;
    same("skills-list", true, Array.isArray(entries));
    if (Array.isArray(entries)) {
      const checks: ((message: { result?: Record<string, unknown> }) => void)[] = [];
      let input = "";
      for (const entry of entries) {
        input += request(checks.length + 2, "skills/get", { uri: entry.uri });
        checks.push(message => same(`skills-get:${entry.uri}`, entry, message.result?.skill));
        same(`skills-manifest:${entry.uri}`, true, Array.isArray(entry.resources) &&
          entry.resources.some((resource: { uri: string }) => resource.uri === entry.uri));
        for (const resource of entry.resources ?? []) {
          input += request(checks.length + 2, "resources/read", { uri: resource.uri });
          checks.push(message => {
            const contents = message.result?.contents;
            const content = Array.isArray(contents) && contents[0];
            const bytes = typeof content?.text === "string" ? Buffer.from(content.text) :
              typeof content?.blob === "string" ? Buffer.from(content.blob, "base64") : undefined;
            same(`skills-read:${resource.uri}`, [resource.uri, resource.size, resource.digest], bytes && [
              content.uri, bytes.length, "sha256:" + createHash("sha256").update(bytes).digest("hex"),
            ]);
          });
        }
      }
      if (checks.length) {
        const [, ...responses] = await capture(input);
        checks.forEach((check, index) => check(responses[index] ?? {}));
      }
    }
  }
  return results;
}
