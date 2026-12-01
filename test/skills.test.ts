import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { runConformance, serve } from "../src/index.ts";

const fixture = resolve(import.meta.dir, "../fixtures/v1/skills");
const options = { name: "fixture", version: "1", tools: [], handlers: {} };
const extra = { "references/adapter.md": join(fixture, "_shared/adapter.md") };
const entryUri = "skill://alpha/SKILL.md";
const server = (dir: string, shared?: typeof extra) => `
import { serve } from "./src/index.ts";
await serve(${JSON.stringify({ ...options, skills: { dir, extra: shared } })});
`;
const oracle = `
import { McpServer } from "@modelcontextprotocol/server";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
const mcp = new McpServer({ name: "fixture", version: "1" });
(await loadSkills(${JSON.stringify(fixture)})).attach(mcp);
await mcp.connect(new StdioServerTransport());
`;

function transport(script: string, cwd = resolve(import.meta.dir, "..")) {
  return new StdioClientTransport({ command: process.execPath, args: ["--eval", script], cwd, stderr: "inherit" });
}

async function withFixture(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "mcp-stdio-skills-"));
  try {
    await cp(join(fixture, "alpha"), join(dir, "alpha"), { recursive: true });
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test.each(["default", "auto"] as const)("SDK SkillsClient verifies all files in %s mode", async mode => {
  const client = new Client({ name: "reader", version: "1" },
    mode === "auto" ? { versionNegotiation: { mode: "auto" } } : undefined);
  try {
    await client.connect(transport(server(fixture, extra)));
    expect(client.getProtocolEra()).toBe(mode === "auto" ? "modern" : "legacy");
    const skills = new SkillsClient(client);
    expect(skills.supported).toBe(true);
    const { skills: entries } = await skills.list();
    expect(entries.map(entry => entry.frontmatter.name)).toEqual(["alpha-b", "alpha"]);
    for (const entry of entries) {
      expect((await skills.get(entry.uri)).skill).toEqual(entry);
      expect(Array.isArray(entry.resources)).toBe(true);
      if (entry.resources === "dynamic") throw new Error("expected a static manifest");
      for (const resource of entry.resources) {
        const file = await skills.read(entry, resource.uri);
        expect(file.verified).toBe(true);
        if (resource.uri.endsWith("adapter.md")) expect(file.text).toBe("Shared adapter fixture.\n");
      }
      expect(entry.resources.some(file => file.uri.endsWith("adapter.md"))).toBe(true);
    }
  } finally {
    await client.close();
  }
});

const line = (value: unknown) => JSON.stringify(value) + "\n";
const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};
function request(id: number, method: string, params?: object) {
  return line({ jsonrpc: "2.0", id, method, params });
}
const initialize = request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} }) +
  line({ jsonrpc: "2.0", method: "notifications/initialized" });

async function exchange(script: string, input: string, cwd = resolve(import.meta.dir, "..")) {
  const expected = input.trimEnd().split("\n").filter(row => Object.hasOwn(JSON.parse(row), "id")).length;
  const child = Bun.spawn([process.execPath, "--eval", script], { cwd, stdin: "pipe", stdout: "pipe", stderr: "inherit", timeout: 4000 });
  const decoder = new TextDecoder();
  const out = child.stdout.getReader();
  let output = "";
  try {
    child.stdin.write(input);
    await child.stdin.flush();
    while (output.split("\n").length <= expected) {
      const { done, value } = await out.read();
      if (done) break;
      output += decoder.decode(value, { stream: true });
    }
  } finally {
    child.stdin.end();
    out.releaseLock();
    expect(await child.exited).toBe(0);
  }
  expect(output.trimEnd().split("\n")).toHaveLength(expected);
  return output;
}

test("skills are opt-in and stateless list caching follows the server option", async () => {
  const send = (id: number, method: string, params?: object) => request(id, method, { ...params, _meta: meta });
  const input = send(1, "server/discover") + send(2, "skills/list");
  const off = await exchange(`
    import { serve } from "./src/index.ts";
    await serve(${JSON.stringify(options)});
  `, input);
  const [discover, list] = off.trimEnd().split("\n").map(row => JSON.parse(row));
  expect(discover.result.capabilities).toEqual({ tools: { listChanged: false } });
  expect(list.error.code).toBe(-32601);

  const cache = { ttlMs: 500, cacheScope: "public" };
  const on = await exchange(`
    import { serve } from "./src/index.ts";
    await serve(${JSON.stringify({ ...options, skills: { dir: fixture }, listCache: cache })});
  `, input + send(3, "resources/list") + send(4, "skills/get", { uri: entryUri }) + send(5, "resources/read", { uri: entryUri }) +
    send(6, "skills/get", { uri: 42 }) + send(7, "skills/list", { unexpected: true }));
  const [, skills, resources, get, read, invalidGet, invalidList] = on.trimEnd().split("\n").map(row => JSON.parse(row));
  for (const message of [skills, resources]) expect(message.result).toMatchObject(cache);
  for (const message of [get, read]) expect(message.result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
  expect(invalidGet.error).toMatchObject({ code: -32602, message: "Invalid skills/get parameters. Send uri as a string and optional _meta as an object." });
  expect(invalidList.error).toMatchObject({ code: -32602, message: "Invalid skills/list parameters. Omit params or send only _meta as an object." });
});

test.each(["2025-11-25", "2026-07-28"])("matches SDK catalog and read results in %s", async version => {
  const modern = version === "2026-07-28";
  const send = (id: number, method: string, params?: object) => request(id, method, modern ? { ...params, _meta: meta } : params);
  const setup = modern ? send(1, "server/discover") : initialize;
  const listing = send(2, "skills/list") + send(3, "resources/list") + send(4, "resources/templates/list");
  const parse = (output: string) => output.trimEnd().split("\n").map(row => JSON.parse(row));
  const [, list] = parse(await exchange(server(fixture), setup + listing));
  let reads = "", id = 5;
  for (const entry of list.result.skills) {
    reads += send(id++, "skills/get", { uri: entry.uri });
    for (const file of entry.resources) reads += send(id++, "resources/read", { uri: file.uri });
  }
  const payload = (output: string) => parse(output).filter(message => message.id !== 1).sort((a, b) => a.id - b.id).map(({ id, result, error }) => {
    expect(error).toBeUndefined();
    const { resultType, ttlMs, cacheScope, _meta, ...value } = result;
    if (!modern) expect([resultType, ttlMs, cacheScope]).toEqual([undefined, undefined, undefined]);
    return { id, value };
  });
  const [actual, expected] = await Promise.all([
    exchange(server(fixture), setup + listing + reads),
    exchange(oracle, setup + listing + reads),
  ]);
  expect(payload(actual)).toEqual(payload(expected));
});

test("consumer conformance verifies the live catalog", async () => {
  const results = await runConformance({ ...options, skills: { dir: fixture, extra } });
  expect(results.filter(result => !result.passed)).toEqual([]);
  expect(results.filter(result => result.id.startsWith("skills-read:"))).toHaveLength(10);
});

test("list order and bytes are independent of the working directory", async () => {
  const script = server(fixture).replace("./src/index.ts", resolve(import.meta.dir, "../src/index.ts"));
  const input = initialize + request(2, "skills/list");
  const [a, b] = await Promise.all([exchange(script, input), exchange(script, input, fixture)]);
  expect(a).toBe(b);
  const list = JSON.parse(a.trimEnd().split("\n")[1]!).result.skills;
  expect(list.map((item: { uri: string }) => item.uri)).toEqual(["skill://alpha-b/SKILL.md", entryUri]);
});

test("live edits refresh digests, and invalid skills disappear until repaired", async () => {
  await withFixture(async dir => {
    const note = join(dir, "alpha/note.txt");
    await writeFile(note, "before");
    const client = new Client({ name: "reader", version: "1" });
    try {
      await client.connect(transport(server(dir)));
      const skills = new SkillsClient(client);
      const before = (await skills.get(entryUri)).skill;
      await writeFile(note, "after");
      const after = (await skills.get(entryUri)).skill;
      expect(after.resources).not.toEqual(before.resources);
      expect((await skills.read(after, "note.txt")).text).toBe("after");
      await symlink("note.txt", join(dir, "alpha/link"));
      expect((await skills.list()).skills).toEqual([]);
      await expect(skills.get(entryUri)).rejects.toMatchObject({
        code: -32602,
        message: expect.stringContaining("the skill may have become invalid"),
      });
      await rm(join(dir, "alpha/link"));
      expect((await skills.list()).skills).toEqual([after]);
    } finally {
      await client.close();
    }
  });
});

type StartupCase = {
  label: string;
  prep?: (path: string) => Promise<unknown>;
  extra?: (dir: string) => Record<string, string>;
  resultBytes?: number;
  message: string | RegExp;
};
const startupCases: StartupCase[] = [
  { label: "missing frontmatter", prep: root => writeFile(join(root, "SKILL.md"), "# alpha"), message: "YAML frontmatter" },
  {
    label: "invalid YAML",
    prep: root => writeFile(join(root, "SKILL.md"), "---\nname: [alpha\n---\n"),
    message: "SKILL.md frontmatter contains invalid YAML (YAML Parse error: Unexpected token). Fix the YAML between the --- lines.",
  },
  {
    label: "cyclic YAML",
    prep: root => writeFile(join(root, "SKILL.md"), "---\nname: alpha\ndescription: Test\ncycle: &c { back: *c }\n---\n"),
    message: "SKILL.md frontmatter cannot be converted to JSON (JSON.stringify cannot serialize cyclic structures.). Fix the YAML between the --- lines.",
  },
  { label: "missing name", prep: root => writeFile(join(root, "SKILL.md"), "---\ndescription: Test\n---\n"), message: "frontmatter name" },
  { label: "missing description", prep: root => writeFile(join(root, "SKILL.md"), "---\nname: alpha\n---\n"), message: "frontmatter description" },
  { label: "invalid name", prep: root => writeFile(join(root, "SKILL.md"), "---\nname: Alpha\ndescription: Test\n---\n"), message: "lowercase" },
  { label: "mismatched name", prep: root => writeFile(join(root, "SKILL.md"), "---\nname: beta\ndescription: Test\n---\n"), message: 'frontmatter name "beta" must match the directory name "alpha". Set name to "alpha" in SKILL.md.' },
  { label: "symbolic link", prep: root => symlink("SKILL.md", join(root, "link")), message: "link is a symbolic link. Replace it with a regular file." },
  { label: "nested skill", prep: async root => { await mkdir(join(root, "nested")); await writeFile(join(root, "nested/SKILL.md"), ""); }, message: "nested nested/SKILL.md. Skills are served one level deep. Move it into its own skill directory." },
  { label: "file count", prep: async root => { for (let i = 0; i < 512; i++) await writeFile(join(root, String(i)), ""); }, message: "skill exceeds 512 files. Remove files or split the skill." },
  { label: "total bytes", prep: async root => { const path = join(root, "sparse"); await writeFile(path, ""); await truncate(path, 16 * 1024 * 1024 + 1); }, message: "skill exceeds 16 MiB. Remove files or split the skill." },
  { label: "text payload", prep: root => writeFile(join(root, "note.txt"), "a".repeat(257)), resultBytes: 256, message: "note.txt read payload exceeds resultBytes (256). Shrink the file or raise limits.resultBytes." },
  { label: "Base64 payload", prep: root => writeFile(join(root, "binary"), Buffer.alloc(193, 255)), resultBytes: 256, message: "binary Base64 read payload exceeds resultBytes (256). Shrink the file or raise limits.resultBytes." },
  { label: "extra collision", extra: () => ({ "SKILL.md": extra["references/adapter.md"] }), message: "extra path SKILL.md collides with a skill path. Remove SKILL.md from the skill or from extra." },
  { label: "absolute extra destination", extra: () => ({ "/adapter.md": extra["references/adapter.md"] }), message: "invalid extra path" },
  { label: "parent extra destination", extra: () => ({ "refs/../adapter.md": extra["references/adapter.md"] }), message: "invalid extra path" },
  { label: "hidden extra destination", extra: () => ({ "refs/.hidden/adapter.md": extra["references/adapter.md"] }), message: "invalid extra path" },
  { label: "relative extra source", extra: () => ({ "adapter.md": "adapter.md" }), message: "non-absolute" },
  { label: "missing extra source", extra: dir => ({ "adapter.md": join(dir, "missing") }), message: /skills\.extra entry "adapter\.md" source file is missing \(ENOENT:[^\n]+\)\. Set skills\.extra\["adapter\.md"\] to an existing readable file\./ },
  { label: "extra source directory", extra: dir => ({ "adapter.md": dir }), message: "adapter.md must be a regular file without a symbolic link. Replace it with a regular file." },
  { label: "extra Base64 payload", prep: root => writeFile(join(root, "../binary"), Buffer.alloc(193, 255)), extra: dir => ({ binary: join(dir, "binary") }), resultBytes: 256, message: "binary Base64 read payload exceeds resultBytes (256). Shrink the file or raise limits.resultBytes." },
];

test.each(startupCases)("refuses $label before reading stdio", async ({ prep, extra: extraFor, resultBytes, message }) => {
  await withFixture(async dir => {
    await prep?.(join(dir, "alpha"));
    const result = serve({ ...options, skills: { dir, extra: extraFor?.(dir) }, limits: { resultBytes } });
    await expect(result).rejects.toThrow(/^Skill "alpha": (?!Error:)/);
    await expect(result).rejects.toThrow(message);
  });
});


test("startup faults with the root use the directory prefix", async () => {
  await expect(serve({ ...options, skills: { dir: "relative" } }))
    .rejects.toThrow(/^Skills directory: skills.dir must be an absolute path\./);
});
