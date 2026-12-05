import { describe, expect, test } from "bun:test";
import { Readable, Writable } from "node:stream";
import { readFrames } from "../src/framing.ts";
import { outputError } from "../src/validator.ts";
import { argumentError, schemaError, validArguments, writeConfirmed } from "../src/index.ts";

describe("validator", () => {
  test("validates union branches, limits and unsafe values", () => {
    const schema = { oneOf: [{ type: "string", pattern: "^a", maxLength: 4 }, { type: "integer", minimum: 1 }] };
    expect(validArguments("abc", schema)).toBe(true);
    expect(validArguments(2, schema)).toBe(true);
    expect(validArguments("xyz", schema)).toBe(false);
    expect(validArguments("a\0", {})).toBe(false);
    expect(validArguments(JSON.parse('{"constructor":1}'), {})).toBe(false);
    expect(validArguments("x", { type: "string", unknown: true })).toBe(false);
    expect(argumentError({ x: "abc" }, { type: "object", properties: { x: { type: "string", maxLength: 2 } } })).toBe("x: longer than 2");
  });

  test("unknown arguments list fields from the rejected object's schema", () => {
    const schema = {
      type: "object",
      properties: {
        question: { type: "object", properties: { instructions: {}, options: {} }, additionalProperties: false },
        title: {},
        empty: { type: "object", additionalProperties: false },
      },
    };
    expect(argumentError({ extra: "private value" }, schema)).toBe("unknown argument: extra; allowed: question, title, empty");
    expect(argumentError({ question: { id: 32 } }, schema)).toBe("question: unknown argument: id; allowed: instructions, options");
    expect(argumentError({ empty: { id: 32 } }, schema)).toBe("empty: unknown argument: id; no arguments accepted");
  });

  test("closed output schemas still reject unknown keys with the existing diagnostic", () => {
    const schema = { type: "object", properties: { text: { type: "string" } }, additionalProperties: false };
    expect(outputError({ text: "ok" }, schema)).toBeUndefined();
    expect(outputError({ extra: "private value" }, schema)).toBe("output: unknown argument: extra");
  });

  test("unknown argument hints limit the number and length of accepted field names", () => {
    const names = Array.from({ length: 13 }, (_, index) => `field${index + 1}`);
    const schema = { type: "object", properties: Object.fromEntries(names.map(name => [name, {}])) };
    expect(argumentError({ extra: 1 }, schema)).toBe(`unknown argument: extra; allowed: ${names.slice(0, 12).join(", ")}, ...`);
    const longNames = Object.fromEntries(["a", "b", "c"].map(char => [char.repeat(180), {}]));
    expect(argumentError({ extra: 1 }, { type: "object", properties: longNames })).toBe(
      `unknown argument: extra; allowed: ${"a".repeat(180)}, ${"b".repeat(180)}, ...`,
    );
  });
});

test("frame overflow recovers and incomplete and invalid UTF-8 are refused", async () => {
  const frames: string[] = [], errors: string[] = [];
  await readFrames(Readable.from([Buffer.from("123456\nok\npartial")]), 5, async line => { frames.push(line); }, async error => { errors.push(error); });
  expect(frames).toEqual(["ok"]);
  expect(errors).toEqual(["overflow", "incomplete"]);
  errors.length = 0;
  await readFrames(Readable.from([Buffer.from([0xc3])]), 5, async () => {}, async error => { errors.push(error); });
  expect(errors).toEqual(["utf8"]);
});

test("writeConfirmed waits for the write callback", async () => {
  let done: ((error?: Error | null) => void) | undefined;
  const output = new Writable({ write(_chunk, _encoding, callback) { done = callback; } });
  let resolved = false;
  const write = writeConfirmed(output, "response\n").then(() => { resolved = true; });
  await Promise.resolve();
  expect(resolved).toBe(false);
  done?.();
  await write;
  expect(resolved).toBe(true);
});

test("initialize requires capabilities and client info and negotiates protocol", async () => {
  const { initialize } = await import("../src/initialize.ts");
  expect(initialize({ protocolVersion: "unknown" }, "example", "1")).toBeUndefined();
  for (const protocolVersion of ["unknown", "2026-07-28"]) {
    expect(initialize({ protocolVersion, capabilities: {}, clientInfo: {} }, "example", "1")?.protocolVersion).toBe("2025-11-25");
  }
});

test("tool argument errors use the revision negotiated at initialization", async () => {
  const { runTranscripts } = await import("../src/index.ts");
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const init = (id: number, protocolVersion: string) => line({
    jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: {} },
  });
  const cases = ["2025-06-18", "2025-03-26", "2024-11-05"].map(protocolVersion => ({
    id: protocolVersion,
    input: init(1, protocolVersion) + init(2, "2025-11-25")
      + line({ jsonrpc: "2.0", method: "notifications/initialized" })
      + line({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { text: 7 } } }),
    output: line({ jsonrpc: "2.0", id: 1, result: {
      protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "fixture", version: "1" },
    } }) + line({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "Invalid initialization" } })
      + line({ jsonrpc: "2.0", id: 3, error: { code: -32602, message: "text: expected string" } }),
  }));
  const results = await runTranscripts(cases, {
    name: "fixture", version: "1",
    tools: [{ name: "echo", description: "", inputSchema: { type: "object", properties: { text: { type: "string" } } } }],
    handlers: { echo: args => args },
  });
  for (const result of results) expect(result.actual, result.id).toBe(result.expected);
});

test("observer runs only after a successful response write", async () => {
  const { serve } = await import("../src/index.ts");
  const request = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: {} } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "fail", arguments: {} } },
  ].map(item => JSON.stringify(item)).join("\n") + "\n";
  const writes: string[] = [], observations: unknown[] = [];
  const output = new Writable({ write(chunk, _encoding, callback) { writes.push(chunk.toString()); callback(); } });
  await serve({ name: "fixture", version: "1", input: Readable.from([request]), output,
    tools: ["echo", "fail"].map(name => ({ name, description: name, inputSchema: { type: "object", additionalProperties: false } })),
    handlers: { echo: () => ({ ok: true }), fail: () => { throw Error("sensitive"); } },
    onEmitted: (tool, id, value) => { observations.push([tool, id, value, writes.length]); },
  });
  expect(observations).toEqual([["echo", 2, { ok: true }, 2]]);
  expect(writes.join("")).not.toContain("sensitive");
});

test("image results enforce combined bytes and image validity before emission", async () => {
  const { serve, ResultTooLarge, withImages } = await import("../src/index.ts");
  const value = { text: "한" };
  const text = JSON.stringify(value);
  const png = { data: Uint8Array.of(99, 1, 99).subarray(1, 2), mimeType: "image/png" };
  const gif = { data: "Ag==", mimeType: "image/gif" };
  const plainValue = { content: [] };
  const handlers = {
    exact: () => withImages(value, [png, gif]),
    tooLarge: () => withImages(value, [png, gif, png]),
    mime: () => withImages(value, [{ ...png, mimeType: "image/svg+xml" }]),
    noncanonical: () => withImages(value, [{ ...gif, data: "Ah==" }]),
    unpadded: () => withImages(value, [{ ...gif, data: "Ag" }]),
    garbage: () => withImages(value, [{ ...gif, data: "Ag!!" }]),
    tooMany: () => withImages(value, Array(33).fill(png)),
    plain: () => plainValue,
  };
  const request = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    ...Object.keys(handlers).map((name, index) => ({ jsonrpc: "2.0", id: index + 2, method: "tools/call", params: { name } })),
  ].map(item => JSON.stringify(item) + "\n").join("");
  const writes: string[] = [], observed: unknown[] = [];
  const output = new Writable({ write(chunk, _encoding, callback) { writes.push(chunk.toString()); callback(); } });
  await serve({ name: "fixture", version: "1", input: Readable.from([request]), output,
    tools: Object.keys(handlers).map(name => ({ name, description: name, inputSchema: { type: "object", additionalProperties: false } })),
    handlers,
    limits: { resultBytes: Buffer.byteLength(text) + 8 },
    failureText: error => error instanceof ResultTooLarge ? "too large" : "invalid image",
    onEmitted: (_tool, _id, result) => { observed.push(result); },
  });
  const [, exact, tooLarge, ...rest] = writes.map(line => JSON.parse(line).result);
  expect(exact.content).toEqual([
    { type: "text", text },
    { type: "image", data: "AQ==", mimeType: "image/png" },
    { type: "image", data: "Ag==", mimeType: "image/gif" },
  ]);
  expect(tooLarge).toEqual({ isError: true, content: [{ type: "text", text: "too large" }] });
  expect(rest.slice(0, -1)).toEqual(Array(5).fill({ isError: true, content: [{ type: "text", text: "invalid image" }] }));
  expect(rest.at(-1)).toEqual({ content: [{ type: "text", text: JSON.stringify(plainValue) }] });
  expect(observed).toEqual([value, plainValue]);
});

test("image entries name their fault and markers from another package copy are served", async () => {
  const { serve, withImages } = await import("../src/index.ts");
  // A query string loads a second, independent instance of the module, as a duplicated dependency would.
  const specifier: string = "../src/server.ts?second-copy";
  const copy = await import(specifier) as typeof import("../src/server.ts");
  expect(copy.withImages).not.toBe(withImages);
  const gif = { data: "Ag==", mimeType: "image/gif" };
  let symbolProbes = 0;
  const handlers: Record<string, () => unknown> = {
    nullEntry: () => withImages(1, [null as never]),
    numberEntry: () => withImages(1, [5 as never]),
    emptyString: () => withImages(1, [{ ...gif, data: "" }]),
    emptyBytes: () => withImages(1, [{ ...gif, data: new Uint8Array(0) }]),
    foreign: () => copy.withImages(1, [gif]),
    spread: () => ({ ...withImages(1, [gif]), extra: 2 }),
    proxy: () => new Proxy({ a: 1 }, {
      getOwnPropertyDescriptor: (target, property) => {
        if (typeof property === "symbol") { symbolProbes++; throw new Error("symbol probe"); }
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
      get: (target, property, receiver) => {
        if (typeof property === "symbol") symbolProbes++;
        return Reflect.get(target, property, receiver);
      },
    }),
  };
  const request = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    ...Object.keys(handlers).map((name, index) => ({ jsonrpc: "2.0", id: index + 2, method: "tools/call", params: { name } })),
  ].map(item => JSON.stringify(item) + "\n").join("");
  const writes: string[] = [];
  const output = new Writable({ write(chunk, _encoding, callback) { writes.push(chunk.toString()); callback(); } });
  await serve({ name: "fixture", version: "1", input: Readable.from([request]), output,
    tools: Object.keys(handlers).map(name => ({ name, description: name, inputSchema: { type: "object", additionalProperties: false } })),
    handlers,
    failureText: error => (error as Error).message,
  });
  const [, ...results] = writes.map(line => JSON.parse(line).result);
  const failure = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
  expect(results).toEqual([
    failure("Pass { data, mimeType } objects to withImages"),
    failure("Pass { data, mimeType } objects to withImages"),
    failure("Pass non-empty image data to withImages"),
    failure("Pass non-empty image data to withImages"),
    { content: [{ type: "text", text: "1" }, { type: "image", data: "Ag==", mimeType: "image/gif" }] },
    { content: [{ type: "text", text: '{"extra":2}' }] },
    { content: [{ type: "text", text: '{"a":1}' }] },
  ]);
  expect(symbolProbes).toBe(0);
});

test("the package imports when the global object is not extensible", () => {
  const code = 'Object.preventExtensions(globalThis); const { withImages } = await import("./src/index.ts"); console.log(Object.isFrozen(withImages(1, [])));';
  const run = Bun.spawnSync([process.execPath, "-e", code], { cwd: new URL("..", import.meta.url).pathname });
  expect(run.stdout.toString().trim()).toBe("true");
  expect(run.exitCode).toBe(0);
});

// agent-decide has no schema validator, so its original admission is unconditional.
test("consumer schemas preserve recorded validator samples", async () => {
  const { samples, rows } = await Bun.file("test/schema-samples.json").json() as { samples: unknown[]; rows: { name: string; schema: unknown; results: boolean[]; accepted: unknown; originalAccepted: boolean }[] };
  for (const row of rows) {
    expect(samples.map(sample => validArguments(row.name.startsWith("agent-mem:") ? sample ?? {} : sample, row.schema)), row.name).toEqual(row.results);
    expect(row.originalAccepted, `${row.name}: original accepts sample`).toBe(true);
    expect(validArguments(row.accepted, row.schema), `${row.name}: accepted sample`).toBe(true);
  }
});

test("shared conformance uses consumer tools for protocol and fixture handlers for calls", async () => {
  const { runTranscripts, ResultTooLarge } = await import("../src/index.ts");
  const observed: string[] = [];
  const results = await runTranscripts({
    name: "consumer", version: "2", instructions: "fixture instructions",
    tools: [{ name: "special", description: "real tool", inputSchema: { type: "object", additionalProperties: false } }],
    handlers: { special: () => { throw Error("notification invoked a handler"); } },
    limits: { frameBytes: 1024, resultBytes: 128, toolFrameBytes: name => name === "special" ? 512 : undefined },
    failureText: error => error instanceof ResultTooLarge ? "limited" : (error as { code?: string }).code === "candidate_queue_full" ? "queue full" : undefined,
    onEmitted: name => { observed.push(name); },
  });
  for (const result of results) expect(result.actual, result.id).toBe(result.expected);
  expect(results.some(result => result.id === "tool-frame-bound")).toBe(true);
  expect(observed).toEqual(Array(8).fill("echo"));
});

test("exclusive minimum and unique arrays are enforced", () => {
  expect(validArguments(1, { type: "number", exclusiveMinimum: 0 })).toBe(true);
  expect(validArguments(0, { type: "number", exclusiveMinimum: 0 })).toBe(false);
  const schema = { type: "array", items: {}, uniqueItems: true };
  expect(validArguments(["a", "b"], schema)).toBe(true);
  expect(validArguments([{ a: 1, b: 2 }, { b: 2, a: 1 }], schema)).toBe(false);
});

test("invalid calls report the schema limit without echoing values", async () => {
  const { runTranscripts } = await import("../src/index.ts");
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const input = line({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} } }) + line({ jsonrpc: "2.0", method: "notifications/initialized" }) + line({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "secret" } } }) + line({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "missing" } });
  const expected = line({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "fixture", version: "1" } } }) + line({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "text: longer than 3" } }) + line({ jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Invalid tool name or arguments" } });
  const [result] = await runTranscripts([{ id: "limit", input, output: expected }], { name: "fixture", version: "1", tools: [{ name: "echo", description: "", inputSchema: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false } }], handlers: { echo: () => ({}) }, limits: { defaultStringLength: 3 } });
  expect(result.actual).toBe(expected);
  expect(result.actual).not.toContain("secret");
});

test("deep arguments and unexpected request failures do not end the session", async () => {
  const { serve, ERROR } = await import("../src/index.ts");
  let output = "";
  const writer = new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); callback(); } });
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const init = line({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} } }) + line({ jsonrpc: "2.0", method: "notifications/initialized" });
  const deep = '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo","arguments":{"v":' + "[".repeat(32_000) + "0" + "]".repeat(32_000) + '}}}\n';
  const crash = line({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "crash" } });
  const ping = line({ jsonrpc: "2.0", id: 4, method: "ping" });
  await serve({ name: "test", version: "1", input: Readable.from([init + deep + crash + ping]), output: writer,
    tools: [{ name: "echo", description: "", inputSchema: { type: "object", properties: { v: {} }, additionalProperties: false } }],
    handlers: { echo: () => true }, limits: { toolFrameBytes: name => { if (name === "crash") throw Error("private detail"); return undefined; } },
  });
  const messages = output.trim().split("\n").map(row => JSON.parse(row));
  expect(messages.find(item => item.id === 2).error).toEqual({ code: -32602, message: "v: nested deeper than 64" });
  expect(messages.find(item => item.id === 3).error).toEqual({ code: ERROR.INTERNAL_ERROR, message: "Internal error while handling the request; retry, and report it to the server maintainer if it persists" });
  expect(messages.find(item => item.id === 4).result).toEqual({});
  expect(output).not.toContain("private detail");
});

test("confirmed write failure rejects and closes the server", async () => {
  const { serve } = await import("../src/index.ts");
  const failure = Object.assign(new Error("write failed"), { code: "EPIPE" });
  let writes = 0, closed = false, observed = false;
  const output = new Writable({ write(_chunk, _encoding, callback) { writes++; callback(writes === 2 ? failure : undefined); } });
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const input = line({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} } }) + line({ jsonrpc: "2.0", method: "notifications/initialized" }) + line({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: {} } });
  await expect(serve({ name: "fixture", version: "1", input: Readable.from([input]), output,
    tools: [{ name: "echo", description: "", inputSchema: { type: "object", additionalProperties: false } }],
    handlers: { echo: () => ({ ok: true }) }, onEmitted: () => { observed = true; }, close: () => { closed = true; },
  })).rejects.toBe(failure);
  expect(closed).toBe(true);
  expect(observed).toBe(false);
  expect(writes).toBe(2);
});

test("unbounded result limit preserves large successful results", async () => {
  const { serve } = await import("../src/index.ts");
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const input = line({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} } }) + line({ jsonrpc: "2.0", method: "notifications/initialized" }) + line({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "large" } });
  let output = "";
  await serve({ name: "fixture", version: "1", input: Readable.from([input]), output: new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); callback(); } }), limits: { resultBytes: Infinity }, tools: [{ name: "large", description: "", inputSchema: { type: "object", additionalProperties: false } }], handlers: { large: () => "x".repeat(300_000) } });
  const result = JSON.parse(output.trim().split("\n")[1]).result;
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(result.content[0].text).length).toBe(300_000);
  expect(validArguments("abcd", { type: "string" }, 3)).toBe(false);
});

test("schemaError reports unsupported forms and nested paths", () => {
  const cases: [unknown, string, string][] = [
    [{ type: "string", format: "uri" }, '$["format"]', "supported keyword"],
    [{ type: ["array", "null"] }, "$.items", "add an item schema"],
    [{ oneOf: [] }, "$.oneOf", "1 to 16 schema objects"],
    [{ oneOf: [{}], type: "string" }, "$.oneOf", "no sibling keywords"],
    [{ oneOf: [false] }, "$.oneOf[0]", "expected a schema object"],
    [{ type: ["object", "null"] }, "$", "declare properties"],
    [{ type: "object", properties: { "a.b": { type: "object" } } }, '$.properties["a.b"]', "declare properties"],
    [{ type: "array", items: { type: "array" } }, "$.items.items", "add an item schema"],
    [{ type: "object", additionalProperties: { type: "object" } }, "$.additionalProperties", "declare properties"],
    [{ oneOf: [{ type: "object" }] }, "$.oneOf[0]", "declare properties"],
  ];
  for (const [schema, path, fix] of cases) {
    const error = schemaError(schema);
    expect(error?.startsWith(path + ":")).toBe(true);
    expect(error).toContain(fix);
  }
  for (const schema of [
    {},
    { type: "object", properties: { name: { type: "string" } } },
    { type: "object", additionalProperties: false },
    { type: "object", additionalProperties: true },
    { type: "object", additionalProperties: {} },
    { oneOf: [{ type: ["array", "null"], items: {} }, { type: "string" }] },
  ]) {
    expect(schemaError(schema)).toBeUndefined();
  }
});

test("schemaError rejects missing types and malformed keyword values", () => {
  const cases: [unknown, string, string][] = [
    [{ description: "x" }, "type", "supported type name"],
    [{ enum: ["a", "b"] }, "type", "supported type name"],
    [{ type: "int" }, "type", "supported type name"],
    [{ type: [] }, "type", "non-empty array"],
    [{ type: ["string", 1] }, "type", "supported type name"],
    [{ type: "string", pattern: 1 }, "pattern", "regular expression string"],
    [{ type: "string", pattern: "(" }, "pattern", "correct the pattern syntax"],
    [{ type: "object", properties: {}, required: "a" }, "required", "array of property names"],
    [{ type: "object", properties: {}, required: [1] }, "required", "array of property names"],
    [{ type: "string", enum: "a" }, "enum", "non-empty array"],
    [{ type: "string", enum: [] }, "enum", "non-empty array"],
    [{ type: "number", minimum: -Infinity }, "minimum", "finite number"],
    [{ type: "number", maximum: "2" }, "maximum", "finite number"],
    [{ type: "number", exclusiveMinimum: NaN }, "exclusiveMinimum", "finite number"],
    [{ type: "string", minLength: -1 }, "minLength", "non-negative integer"],
    [{ type: "string", maxLength: 1.5 }, "maxLength", "non-negative integer"],
    [{ type: "array", items: {}, minItems: "1" }, "minItems", "non-negative integer"],
    [{ type: "array", items: {}, maxItems: Infinity }, "maxItems", "non-negative integer"],
    [{ type: "object", properties: {}, minProperties: -1 }, "minProperties", "non-negative integer"],
    [{ type: "object", properties: {}, maxProperties: 1.5 }, "maxProperties", "non-negative integer"],
    [{ type: "array", items: {}, uniqueItems: "true" }, "uniqueItems", "true or false"],
  ];
  for (const [schema, keyword, fix] of cases) {
    const error = schemaError(schema);
    expect(error?.startsWith(`$.${keyword}:`), keyword).toBe(true);
    expect(error).toContain(fix);
  }
  expect(schemaError({
    type: ["string", "number", "object", "array"], enum: ["a", 1], pattern: "^a", required: [],
    minimum: -2.5, maximum: 2.5, exclusiveMinimum: 0, minLength: 0, maxLength: 2,
    items: {}, minItems: 0, maxItems: 2, uniqueItems: true, properties: {}, minProperties: 0, maxProperties: 2,
  })).toBeUndefined();
});

test("additionalProperties true uses empty-schema validation", () => {
  for (const additionalProperties of [true, {}]) {
    const schema = { type: "object", additionalProperties };
    expect(validArguments({ a: 1 }, schema)).toBe(true);
    expect(validArguments({ a: "\0" }, schema)).toBe(false);
    expect(validArguments({ ["a\0"]: 1 }, schema)).toBe(false);
    expect(validArguments({ a: { ["b\0"]: 1 } }, schema)).toBe(false);
    expect(validArguments({ ["__proto__"]: 1 }, schema)).toBe(false);
  }
});

test("serve rejects an invalid tool schema before reading or writing", async () => {
  const { serve } = await import("../src/index.ts");
  let reads = 0, writes = 0;
  const input = new Readable({ read() { reads++; this.push(null); } });
  const output = new Writable({ write(_chunk, _encoding, callback) { writes++; callback(); } });
  await expect(serve({
    name: "fixture", version: "1", input, output,
    tools: [
      { name: "valid", description: "", inputSchema: { type: "object", properties: {} } },
      { name: "invalid", description: "", inputSchema: { type: "object", properties: { arg: { type: "object" } } } },
    ],
    handlers: {},
  })).rejects.toThrow(/Tool "invalid" inputSchema at \$\.properties\["arg"\].*declare properties/);
  expect(reads).toBe(0);
  expect(writes).toBe(0);
});

test("stateless tool calls observe confirmed successes and shape handler failures", async () => {
  const { serve } = await import("../src/index.ts");
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const call = (id: number, name: string) => line({ jsonrpc: "2.0", id, method: "tools/call", params: {
    name, _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  } });
  const events: string[] = [];
  const responses: { id: number; result: unknown }[] = [];
  const output = new Writable({ write(chunk, _encoding, callback) {
    const message = JSON.parse(chunk.toString());
    responses.push(message);
    const confirm = () => { events.push(`write:${message.id}`); callback(); };
    if (message.id === 1) setImmediate(confirm);
    else confirm();
  } });
  await serve({
    name: "fixture", version: "1", input: Readable.from([call(1, "ok") + call(2, "fail")]), output,
    tools: ["ok", "fail"].map(name => ({ name, description: "", inputSchema: { type: "object", additionalProperties: false } })),
    handlers: { ok: () => ({ ok: true }), fail: () => { throw Error("internal detail"); } },
    failureText: () => "safe refusal",
    onEmitted: (_tool, id) => { events.push(`observed:${id}`); },
  });
  expect(events).toEqual(["write:1", "observed:1", "write:2"]);
  expect(responses[1]?.result).toEqual({
    resultType: "complete",
    isError: true,
    content: [{ type: "text", text: "safe refusal" }],
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } },
  });
});

test("serve checks output schemas before reading input", async () => {
  const { serve } = await import("../src/index.ts");
  let reads = 0;
  const input = new Readable({ read() { reads++; this.push(null); } });
  await expect(serve({
    name: "fixture", version: "1", input,
    tools: [{
      name: "invalid", description: "", inputSchema: { type: "object", additionalProperties: false },
      outputSchema: { type: "object", properties: { value: { type: "array" } } },
    }],
    handlers: {},
  })).rejects.toThrow(/Tool "invalid" outputSchema at \$\.properties\["value"\]\.items:.*add an item schema/);
  expect(reads).toBe(0);
});

test("structured output follows the revision and uses the same JSON as the text block", async () => {
  const { runTranscripts } = await import("../src/index.ts");
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const response = (id: number, result: unknown) => line({ jsonrpc: "2.0", id, result });
  const call = (id: number, name: string, meta?: unknown) => line({
    jsonrpc: "2.0", id, method: "tools/call", params: { name, ...(meta ? { _meta: meta } : {}) },
  });
  const info = { name: "fixture", version: "1" };
  const content = (value: unknown) => [{ type: "text", text: JSON.stringify(value) }];
  const value = { count: 2 };
  const legacy = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].map((protocolVersion, index) => ({
    id: protocolVersion,
    input: line({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: {} } })
      + line({ jsonrpc: "2.0", method: "notifications/initialized" }) + call(2, "object"),
    output: response(1, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: info })
      + response(2, { content: content(value), ...(index >= 2 ? { structuredContent: value } : {}) }),
  }));
  const stateless = {
    id: "stateless scalar",
    input: call(1, "scalar", {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {},
    }),
    output: response(1, {
      resultType: "complete", content: content(2), structuredContent: 2,
      _meta: { "io.modelcontextprotocol/serverInfo": info },
    }),
  };
  const inputSchema = { type: "object", additionalProperties: false };
  const results = await runTranscripts([...legacy, stateless], {
    ...info,
    tools: [
      { name: "object", description: "", inputSchema, outputSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] } },
      { name: "scalar", description: "", inputSchema, outputSchema: { type: "integer" } },
    ],
    handlers: { object: () => value, scalar: () => 2 },
  });
  for (const result of results) expect(result.actual, result.id).toBe(result.expected);
});

test("output mismatches use handler error shaping without notifying onEmitted", async () => {
  const { serve } = await import("../src/index.ts");
  const { OPAQUE_FAILURE } = await import("../src/messages.ts");
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const call = (id: number, name: string) => line({ jsonrpc: "2.0", id, method: "tools/call", params: {
    name, _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  } });
  for (const shape of [false, true]) {
    const observed: string[] = [];
    const results: { result: unknown }[] = [];
    const schema = { type: "object", additionalProperties: false };
    const outputSchema = { type: "object", properties: { count: { type: "integer" } }, required: ["count"] };
    const notices: string[] = [];
    await serve({
      name: "fixture", version: "1",
      input: Readable.from([call(1, "bad") + call(2, "good")]),
      output: new Writable({ write(chunk, _encoding, callback) { results.push(JSON.parse(chunk.toString())); callback(); } }),
      tools: ["bad", "good"].map(name => ({ name, description: "", inputSchema: schema, outputSchema })),
      handlers: {
        bad: () => ({ count: 2, toJSON: () => ({ count: "invalid" }) }),
        good: () => ({ count: 2 }),
      },
      onEmitted: name => { observed.push(name); },
      failureText: shape ? error => {
        if (error instanceof Error) notices.push(error.message);
        return "safe output refusal";
      } : undefined,
    });
    expect(observed).toEqual(["good"]);
    expect(results[0]?.result).toEqual({
      resultType: "complete", isError: true, content: [{ type: "text", text: shape ? "safe output refusal" : OPAQUE_FAILURE }],
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } },
    });
    if (shape) expect(notices).toEqual(["Tool result does not match outputSchema: output.count: expected integer"]);
  }
});

test("structured output uses declared limits independently of input safety limits", async () => {
  const { runTranscripts } = await import("../src/index.ts");
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const info = { name: "fixture", version: "1" };
  const response = (id: number, result: Record<string, unknown>) => line({
    jsonrpc: "2.0", id, result: { resultType: "complete", ...result, _meta: { "io.modelcontextprotocol/serverInfo": info } },
  });
  const call = (id: number, name: string) => line({
    jsonrpc: "2.0", id, method: "tools/call", params: {
      name, _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });
  const outputSchema = {
    type: "object", properties: {
      hits: { type: "array", items: { type: "integer" } },
      text: { type: "string" },
      constructor: { type: "string" },
      nested: {},
    },
  };
  const value = {
    hits: Array.from({ length: 100 }, (_, index) => index),
    text: "NUL\0in a result",
    constructor: "an output property",
    nested: { ["__proto__"]: "an output property", ["nul\0key"]: "nested\0value" },
    ...Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`extra${index}`, index])),
  };
  const shaped: string[] = [];
  const inputSchema = { type: "object", additionalProperties: false };
  const [result] = await runTranscripts([{
    id: "structured output limits",
    input: call(1, "unbounded") + call(2, "bounded"),
    output: response(1, { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value })
      + response(2, { isError: true, content: [{ type: "text", text: "output limit reached" }] }),
  }], {
    ...info,
    limits: { defaultStringLength: 2 },
    tools: [
      { name: "unbounded", description: "", inputSchema, outputSchema },
      { name: "bounded", description: "", inputSchema, outputSchema: { type: "array", items: {}, maxItems: 2 } },
    ],
    handlers: { unbounded: () => value, bounded: () => [1, 2, 3] },
    failureText: error => {
      if (error instanceof Error) shaped.push(error.message);
      return "output limit reached";
    },
  });
  expect(result.actual).toBe(result.expected);
  expect(shaped).toEqual(["Tool result does not match outputSchema: output: more than 2 items"]);
  expect(argumentError(value.hits, outputSchema.properties.hits)).toBe("arguments: more than 64 items");
  expect(argumentError(value.text, outputSchema.properties.text)).toBe("arguments: NUL is not allowed");
});
