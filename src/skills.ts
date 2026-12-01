import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";

export interface SkillsOptions {
  dir: string;
  extra?: Record<string, string>;
}

export const SKILL_CAPABILITIES = { resources: {}, extensions: { "io.modelcontextprotocol/skills": {} } };
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 512;
const MANIFEST = "SKILL.md";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const mimeTypes: Record<string, string> = {
  md: "text/markdown", markdown: "text/markdown", txt: "text/plain", json: "application/json",
  yaml: "application/yaml", yml: "application/yaml", py: "text/x-python", sh: "application/x-sh",
  bash: "application/x-sh", js: "text/javascript", mjs: "text/javascript", ts: "text/typescript",
  html: "text/html", css: "text/css", csv: "text/csv", xml: "application/xml", svg: "image/svg+xml",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  pdf: "application/pdf",
};

interface Resource {
  uri: string;
  digest: string;
  size: number;
}
interface File extends Resource {
  mimeType: string;
  payload: { text: string } | { blob: string };
}
interface Entry {
  uri: string;
  frontmatter: Record<string, unknown> & { name: string; description: string };
  resources: Resource[];
}

function order(a: { uri: string }, b: { uri: string }): number {
  return a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0;
}

function frontmatter(payload: File["payload"], name: string): Entry["frontmatter"] {
  const text = "text" in payload ? payload.text.replace(/^﻿/, "").replaceAll("\r\n", "\n") : "";
  const header = /^---\n([\s\S]*?)^---[\t ]*$/m.exec(text);
  if (!header || header.index !== 0) throw new Error("SKILL.md must begin with YAML frontmatter. Add the name and description between opening and closing --- lines.");
  let data: unknown;
  try {
    data = Bun.YAML.parse(header[1]!);
  } catch (error) {
    throw new Error(`SKILL.md frontmatter contains invalid YAML (${errorMessage(error)}). Fix the YAML between the --- lines.`, { cause: error });
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("frontmatter must contain name and description. Add both fields as YAML strings.");
  const { name: declared, description } = data as Record<string, unknown>;
  if (typeof declared !== "string" || declared.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(declared)) {
    throw new Error("frontmatter name must contain 1–64 lowercase letters, digits and single hyphens. Set name to a valid skill directory name.");
  }
  if (declared !== name) throw new Error(`frontmatter name ${JSON.stringify(declared)} must match the directory name ${JSON.stringify(name)}. Set name to ${JSON.stringify(name)} in SKILL.md.`);
  if (typeof description !== "string" || !description || [...description].length > 1024) {
    throw new Error("frontmatter description must contain 1–1024 characters. Set description to a string within that limit.");
  }
  const { compatibility, metadata } = data as Record<string, unknown>;
  if (compatibility !== undefined && (typeof compatibility !== "string" || !compatibility || [...compatibility].length > 500)) {
    throw new Error("frontmatter compatibility must contain 1–500 characters. Shorten compatibility or remove the field.");
  }
  if (metadata !== undefined && (!metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
      Object.values(metadata).some(value => typeof value !== "string"))) {
    throw new Error("frontmatter metadata must map strings to strings. Quote non-string values or remove them.");
  }
  const fields = { ...data, name: declared, description };
  try {
    JSON.stringify(fields);
  } catch (error) {
    throw new Error(`SKILL.md frontmatter cannot be converted to JSON (${errorMessage(error)}). Fix the YAML between the --- lines.`, { cause: error });
  }
  return fields;
}

async function readFilePayload(path: string, relative: string, uri: string, remaining: number, resultBytes: number): Promise<File> {
  if (!(await lstat(path)).isFile()) throw new Error(`${relative} must be a regular file without a symbolic link. Replace it with a regular file.`);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(`${relative} must be a regular file. Replace it with a regular file.`);
    if (stat.size > remaining) throw new Error("skill exceeds 16 MiB. Remove files or split the skill.");
    if (stat.size > resultBytes) throw new Error(`${relative} read payload exceeds resultBytes (${resultBytes}). Shrink the file or raise limits.resultBytes.`);
    const buffer = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) throw new Error(`${relative} changed while being read. Retry after the write finishes.`);
    const bytes = buffer.subarray(0, size);
    let payload: File["payload"];
    try { payload = { text: utf8.decode(bytes) }; }
    catch {
      if (4 * Math.ceil(size / 3) > resultBytes) throw new Error(`${relative} Base64 read payload exceeds resultBytes (${resultBytes}). Shrink the file or raise limits.resultBytes.`);
      payload = { blob: bytes.toString("base64") };
    }
    const extension = extname(relative).slice(1).toLowerCase();
    const mimeType = Object.hasOwn(mimeTypes, extension) ? mimeTypes[extension]! : "application/octet-stream";
    return { uri, digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), size, mimeType, payload };
  } finally {
    await file.close();
  }
}

function filesystemError(error: unknown, subject: string, guidance: string): unknown {
  if (!(error instanceof Error) || !("code" in error)) return error;
  const cause = error.code === "ENOENT" ? "is missing" :
    error.code === "EACCES" || error.code === "EPERM" ? "cannot be read because permission was denied" : "is unreadable";
  return new Error(`${subject} ${cause} (${error.message}). ${guidance}`, { cause: error });
}

async function readSkillFile(path: string, relative: string, uri: string, remaining: number, resultBytes: number, extra = false) {
  try {
    return await readFilePayload(path, relative, uri, remaining, resultBytes);
  } catch (error) {
    const subject = extra ? `skills.extra entry ${JSON.stringify(relative)} source file` : `Skill file ${JSON.stringify(relative)}`;
    const guidance = extra ? `Set skills.extra[${JSON.stringify(relative)}] to an existing readable file.` :
      "Check that the file exists and is readable.";
    throw filesystemError(error, subject, guidance);
  }
}

async function listSkillDirectory(path: string, label: string, guidance: string) {
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error(`${label} must be a directory without a symbolic link. ${guidance}`);
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    throw filesystemError(error, label, guidance);
  }
}

function parentPaths(relative: string): string[] {
  const parts = relative.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

function extraDestination(relative: string, source: string): void {
  if (!isAbsolute(source) || isAbsolute(relative) || relative.includes("\\") ||
      relative.split("/").some(part => !part || part.startsWith(".") || part.includes("\0"))) {
    throw new Error(`invalid extra path ${JSON.stringify(relative)} or non-absolute source file. Use a visible relative destination and an absolute source file.`);
  }
  if (relative !== MANIFEST && basename(relative) === MANIFEST) throw new Error(`nested extra ${relative}. Skills are served one level deep. Move it into its own skill directory.`);
}

// Match the SDK's URL path spelling for characters that need percent encoding.
function toUri(name: string, path: string): string {
  return `skill://${name}/${path.replaceAll(/[^\w!$&'()*+,.:;=@[\]|~/-]/gu, encodeURIComponent)}`;
}

async function readSkill(root: string, children: Awaited<ReturnType<typeof listSkillDirectory>>, name: string, extra: Record<string, string>, resultBytes: number, retain?: string) {
  const files = new Map<string, Omit<File, "payload"> & { payload?: File["payload"] }>();
  const directories = new Set<string>();
  let bytes = 0;
  const add = async (relative: string, path: string, isExtra = false) => {
    if (files.has(relative) || directories.has(relative) ||
        parentPaths(relative).some(parent => files.has(parent))) {
      throw new Error(`extra path ${relative} collides with a skill path. Remove ${relative} from the skill or from extra.`);
    }
    if (files.size === MAX_FILES) throw new Error("skill exceeds 512 files. Remove files or split the skill.");
    const uri = toUri(name, relative);
    const { payload, ...file } = await readSkillFile(path, relative, uri, MAX_BYTES - bytes, resultBytes, isExtra);
    bytes += file.size;
    files.set(relative, { ...file, ...(relative === MANIFEST || uri === retain ? { payload } : {}) });
  };
  const walk = async (entries: Awaited<ReturnType<typeof listSkillDirectory>>, dir: string, prefix: string) => {
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      const relative = prefix + entry.name;
      if (entry.isSymbolicLink()) throw new Error(`${relative} is a symbolic link. Replace it with a regular file.`);
      if (relative !== MANIFEST && entry.name === MANIFEST) throw new Error(`nested ${relative}. Skills are served one level deep. Move it into its own skill directory.`);
      if (entry.isDirectory()) {
        directories.add(relative);
        const children = await listSkillDirectory(path, `Skill directory ${JSON.stringify(relative)}`, "Check that it exists and is readable without a symbolic link.");
        await walk(children, path, relative + "/");
      } else await add(relative, path);
    }
  };
  await walk(children, root, "");
  for (const [relative, path] of Object.entries(extra)) {
    extraDestination(relative, path);
    await add(relative, path, true);
    for (const parent of parentPaths(relative)) directories.add(parent);
  }
  const manifest = files.get(MANIFEST);
  if (!manifest?.payload) throw new Error("missing SKILL.md. Restore a SKILL.md file at the root of the skill directory.");
  const entry: Entry = {
    uri: manifest.uri,
    frontmatter: frontmatter(manifest.payload, name),
    resources: Array.from(files.values(), ({ uri, digest, size }) => ({ uri, digest, size })).sort(order),
  };
  const { description } = entry.frontmatter;
  const listing = { uri: manifest.uri, name, description, mimeType: manifest.mimeType, size: manifest.size };
  const file = retain === undefined ? undefined : Array.from(files.values()).find(item => item.uri === retain);
  return { entry, listing, contents: file?.payload && { uri: file.uri, mimeType: file.mimeType, ...file.payload } };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function scanSkills(options: SkillsOptions, resultBytes: number, strict: boolean, uri?: string) {
  const skills: Awaited<ReturnType<typeof readSkill>>[] = [];
  let items;
  try {
    if (!isAbsolute(options.dir)) throw new Error("skills.dir must be an absolute path. Set it to the full path of the skills directory.");
    items = await listSkillDirectory(options.dir, "skills.dir", "Set skills.dir to an existing readable directory without a symbolic link.");
  } catch (error) {
    if (strict) throw new Error(`Skills directory: ${errorMessage(error)}`, { cause: error });
    return skills;
  }
  for (const item of items) {
    if (item.name.startsWith(".")) continue;
    const root = join(options.dir, item.name);
    try {
      if (item.isSymbolicLink()) throw new Error("is a symbolic link. Replace it with a regular directory or remove it.");
      if (!item.isDirectory() || (uri !== undefined && !uri.startsWith(`skill://${item.name}/`))) continue;
      const children = await listSkillDirectory(root, "Skill directory", "Check that it exists and is readable without a symbolic link.");
      if (!children.some(entry => entry.name === MANIFEST)) continue;
      skills.push(await readSkill(root, children, item.name, options.extra ?? {}, resultBytes, uri));
    } catch (error) {
      if (strict) throw new Error(`Skill ${JSON.stringify(item.name)}: ${errorMessage(error)}`, { cause: error });
    }
  }
  if (strict && skills.length === 0) {
    try {
      for (const [relative, source] of Object.entries(options.extra ?? {})) {
        extraDestination(relative, source);
        await readSkillFile(source, relative, "", MAX_BYTES, resultBytes, true);
      }
    } catch (error) {
      throw new Error(`Skills directory: ${errorMessage(error)}`, { cause: error });
    }
  }
  return skills.sort((a, b) => order(a.entry, b.entry));
}
