import { expect, test } from "bun:test";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listen, runConformance, runTranscripts, type Handler, type ListenOptions, type SessionContext } from "../src/index.ts";
import { bindAlias, startListener } from "../src/listen.ts";

const defaults = { name: "fixture", version: "1", tools: [], handlers: {} };
const hello = (cwd = "/fixture", env: Record<string, string> = {}) => line({
  v: 1, tool: defaults.name, version: defaults.version, cwd, env, pid: process.pid,
});
const line = (value: unknown) => JSON.stringify(value) + "\n";
const request = (id: number, method: string, params?: unknown) => line({ jsonrpc: "2.0", id, method, params });
const initialize = request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} }) +
  line({ jsonrpc: "2.0", method: "notifications/initialized" });
const stateless = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};
const uri = new URL("../fixtures/v1/socket/", import.meta.url);

async function withPath(run: (path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "mcp-socket-"));
  try { await run(join(dir, "s")); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

async function exchange(path: string, data: Buffer | string) {
  const socket = createConnection(path);
  socket.end(data);
  const chunks: Buffer[] = [];
  for await (const chunk of socket) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

function nextResponse(socket: Socket) {
  return new Promise<any>((resolve, reject) => {
    let data = "";
    const read = (chunk: Buffer) => {
      data += chunk.toString();
      const newline = data.indexOf("\n");
      if (newline < 0) return;
      cleanup();
      resolve(JSON.parse(data.slice(0, newline)));
    };
    const closed = () => { cleanup(); reject(new Error("Socket closed before response")); };
    const cleanup = () => {
      socket.off("data", read);
      socket.off("close", closed);
    };
    socket.on("data", read);
    socket.once("close", closed);
  });
}

test("skips an alias that differs from the requested socket name only by case", async () => {
  await withPath(async path => {
    const candidates = ["S", "T"];
    let generated = 0;
    const alias = bindAlias(path, () => Buffer.from(candidates[generated++] + "AAA", "base64url"));
    expect(alias).toBe(join(dirname(path), "T"));
    expect(generated).toBe(2);
  });
});

test("real same-user connections replay the stdio protocol over a socket", async () => {
  const results = await runConformance(defaults, "socket");
  expect(results.length).toBeGreaterThan(10);
  for (const result of results) expect(result.actual, result.id).toBe(result.expected);
});

test("each hello refusal sends exactly one error line before closing", async () => {
  const data = await readFile(new URL("hello.jsonl", uri), "utf8");
  const cases = data.trimEnd().split("\n").map(row => JSON.parse(row) as {id: string; input: string | number[]; output: string });
  await withPath(async path => {
    const listener = await startListener({ ...defaults, socket: path, limits: { frameBytes: 512 } });
    try {
      for (const item of cases) {
        const input = typeof item.input === "string" ? item.input : Buffer.from(item.input);
        expect(await exchange(path, input), item.id).toBe(item.output);
      }
    } finally { listener.stop(); await listener.closed; }
  });
});

test.each(["different user", "failed read"])("closes a %s connection without reading or replying", async label => {
  await withPath(async path => {
    let calls = 0;
    const listener = await startListener({ ...defaults, socket: path }, async () => ({
      uid() {
        calls++;
        if (label === "failed read") throw new Error("credential read failed");
        return process.getuid!() + 1;
      },
      close() {},
    }));
    try {
      const socket = createConnection(path);
      const responses: Buffer[] = [];
      socket.on("data", chunk => responses.push(Buffer.from(chunk)));
      socket.on("error", () => {});
      await new Promise<void>(resolve => socket.once("close", () => resolve()));
      expect(calls).toBe(1);
      expect(responses).toEqual([]);
    } finally { listener.stop(); await listener.closed; }
  });
});

test("does not bind when the credential reader cannot load", async () => {
  await withPath(async path => {
    await expect(startListener({ ...defaults, socket: path }, async () => { throw new Error("fixture"); }))
      .rejects.toThrow("Cannot load the socket peer credential reader (fixture)");
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("stdio accepts one-argument handlers and supplies the process context", async () => {
  let context: SessionContext | undefined;
  const oneArg: Handler = args => args;
  const handlers = {
    inspect(args: Record<string, unknown>, session: SessionContext) {
      context = session;
      return oneArg(args, session);
    },
  };
  const tools = [{ name: "inspect", description: "fixture", inputSchema: { type: "object", additionalProperties: false } }];
  const input = initialize + request(2, "tools/call", { name: "inspect" });
  const [result] = await runTranscripts([{ id: "stdio-context", input, output: "" }], { ...defaults, tools, handlers });
  expect(JSON.parse(result!.actual.trimEnd().split("\n").at(-1)!).result.content[0].text).toBe("{}");
  expect(context?.sessionId).toMatch(/^[a-f0-9-]{36}$/);
  expect(context?.cwd).toBe(process.cwd());
  expect(context?.env).toBe(process.env);
});

test("concurrent sessions keep their context and protocol era through handlers and callbacks", async () => {
  const [first, second] = JSON.parse(await readFile(new URL("two-sessions.json", uri), "utf8")) as [
    { cwd: string; env: Record<string, string> }, { cwd: string; env: Record<string, string> },
  ];
  await withPath(async path => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const successes: SessionContext[] = [], failures: SessionContext[] = [], calls: SessionContext[] = [];
    const allObserved = Promise.withResolvers<void>();
    const definitions = ["inspect", "fail"].map(name => ({ name, description: name, inputSchema: { type: "object", additionalProperties: false } }));
    const listener = await startListener({
      ...defaults, socket: path, tools: definitions,
      handlers: {
        async inspect(_args, context) {
          calls.push(context);
          if (context.cwd === first.cwd) { entered.resolve(); await release.promise; }
          return [context.sessionId, context.cwd, context.env.FIXTURE, Object.keys(context.env)];
        },
        fail(_args, context) { calls.push(context); throw new Error("fixture"); },
      },
      onEmitted(_tool, _id, _value, context) { successes.push(context); if (successes.length === 2) allObserved.resolve(); },
      failureText(_error, context) { failures.push(context); return context.cwd; },
    });
    const a = createConnection(path), b = createConnection(path);
    try {
      const init = nextResponse(a);
      a.write(hello(first.cwd, first.env) + initialize);
      expect((await init).result.protocolVersion).toBe("2025-11-25");
      const callA = nextResponse(a);
      a.write(request(2, "tools/call", { name: "inspect" }));
      await entered.promise;
      const callB = nextResponse(b);
      b.write(hello(second.cwd, second.env) + request(2, "tools/call", { name: "inspect", _meta: stateless }));
      const resultB = (await callB).result;
      expect(resultB.resultType).toBe("complete");
      expect(JSON.parse(resultB.content[0].text)).toEqual([calls[1]!.sessionId, second.cwd, second.env.FIXTURE, ["FIXTURE"]]);
      release.resolve();
      const resultA = (await callA).result;
      expect(resultA.resultType).toBeUndefined();
      expect(JSON.parse(resultA.content[0].text)).toEqual([calls[0]!.sessionId, first.cwd, first.env.FIXTURE, ["FIXTURE"]]);
      expect(calls[0]!.sessionId).not.toBe(calls[1]!.sessionId);
      await allObserved.promise;
      expect(successes[0]).toBe(calls[1]);
      expect(successes[1]).toBe(calls[0]);
      for (const [socket, params, expected] of [
        [a, { name: "fail" }, calls[0]!],
        [b, { name: "fail", _meta: stateless }, calls[1]!],
      ] as const) {
        const reply = nextResponse(socket);
        socket.write(request(3, "tools/call", params));
        expect((await reply).result.content[0].text).toBe(expected.cwd);
        expect(failures.at(-1)).toBe(expected);
        expect(calls.at(-1)).toBe(expected);
      }
    } finally {
      release.resolve();
      a.destroy(); b.destroy();
      listener.stop();
      await listener.closed;
    }
  });
});

test("idle exit runs close once when nobody connects and unlinks the bound socket", async () => {
  await withPath(async path => {
    let count = 0;
    await listen({ ...defaults, socket: path, idleExitMs: 10, close() { count++; } });
    expect(count).toBe(1);
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("idle exit waits for open connections including one without a hello", async () => {
  await withPath(async path => {
    let count = 0;
    const listener = await startListener({ ...defaults, socket: path, idleExitMs: 50, close() { count++; } });
    const socket = createConnection(path);
    try {
      await once(socket, "connect");
      await Bun.sleep(100);
      expect(count).toBe(0);
      await access(path);
      const closed = once(socket, "close");
      socket.end(hello());
      await closed;
      await listener.closed;
      expect(count).toBe(1);
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { socket.destroy(); listener.stop(); await listener.closed; }
  });
});

test("refuses an occupied path and preserves a replacement path on shutdown", async () => {
  await withPath(async path => {
    const listener = await startListener({ ...defaults, socket: path });
    try {
      await expect(startListener({ ...defaults, socket: path })).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(await exchange(path, hello() + request(1, "ping"))).toBe(line({ jsonrpc: "2.0", id: 1, result: {} }));
      await unlink(path);
      await writeFile(path, "replacement");
    } finally { listener.stop(); await listener.closed; }
    expect(await readFile(path, "utf8")).toBe("replacement");
  });
});

test("destroying a connection during a call leaves another session usable", async () => {
  await withPath(async path => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const options: ListenOptions = {
      ...defaults, socket: path,
      tools: [{ name: "wait", description: "fixture", inputSchema: { type: "object", additionalProperties: false } }],
      handlers: { wait: async () => { entered.resolve(); await release.promise; return "x".repeat(200_000); } },
    };
    const listener = await startListener(options);
    const a = createConnection(path), b = createConnection(path);
    try {
      a.write(hello() + request(1, "tools/call", { name: "wait", _meta: stateless }));
      await entered.promise;
      const aClosed = once(a, "close");
      a.destroy();
      await aClosed;
      release.resolve();
      const reply = nextResponse(b);
      b.write(hello() + request(2, "ping"));
      expect((await reply).result).toEqual({});
      const bClosed = once(b, "close");
      b.end();
      await bClosed;
    } finally {
      release.resolve();
      a.destroy(); b.destroy();
      listener.stop(); await listener.closed;
    }
  });
});


test("large responses are written in full before onEmitted runs", async () => {
  await withPath(async path => {
    const value = "a".repeat(512 * 1024);
    const observed = Promise.withResolvers<unknown>();
    const listener = await startListener({
      ...defaults, socket: path, limits: { resultBytes: 1024 * 1024 },
      tools: [{ name: "large", description: "fixture", inputSchema: { type: "object", additionalProperties: false } }],
      handlers: { large: () => value },
      onEmitted(_tool, _id, result) { observed.resolve(result); },
    });
    try {
      const output = await exchange(path, hello() + request(1, "tools/call", { name: "large", _meta: stateless }));
      expect(JSON.parse(output).result.content[0].text).toBe(JSON.stringify(value));
      expect(await observed.promise).toBe(value);
    } finally { listener.stop(); await listener.closed; }
  });
});
