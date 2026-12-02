import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { openPeerCredentials } from "./peercred.ts";
import { ERROR, newSessionContext, serveSession, validateServerOptions, type ServeOptions } from "./server.ts";
import { writeConfirmed } from "./write-confirmed.ts";

export type ListenOptions = Omit<ServeOptions, "input" | "output"> & { socket: string; idleExitMs?: number };
const helloKeys = ["v", "tool", "version", "cwd", "env", "pid"] as const;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function parseHello(line: Uint8Array, options: ListenOptions) {
  let decoded: string;
  try { decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line); }
  catch { throw new Error("Socket hello is not valid UTF-8. Send a UTF-8 JSON hello followed by a newline."); }
  let hello: unknown;
  try { hello = JSON.parse(decoded); }
  catch { throw new Error("Socket hello is not valid JSON. Send a JSON object followed by a newline."); }
  if (!object(hello) || Object.keys(hello).length !== helloKeys.length || !helloKeys.every(key => Object.hasOwn(hello, key))) {
    throw new Error("Socket hello has an invalid shape. Send exactly v, tool, version, cwd, env and pid.");
  }
  if (hello.v !== 1) throw new Error("Unsupported socket hello version. Send v: 1.");
  if (hello.tool !== options.name || hello.version !== options.version) {
    throw new Error(`Socket hello targets another tool or version. Connect to the intended backend or send tool ${JSON.stringify(options.name)} and version ${JSON.stringify(options.version)}.`);
  }
  if (typeof hello.cwd !== "string" || !isAbsolute(hello.cwd) || hello.cwd.includes("\0")) {
    throw new Error("Socket hello cwd is invalid. Send an absolute working directory path.");
  }
  if (!object(hello.env) || Object.values(hello.env).some(value => typeof value !== "string")) {
    throw new Error("Socket hello env is invalid. Send an object whose values are strings.");
  }
  if (typeof hello.pid !== "number" || !Number.isSafeInteger(hello.pid) || hello.pid <= 0) {
    throw new Error("Socket hello pid is invalid. Send a positive integer process ID.");
  }
  const env = Object.freeze(Object.assign(Object.create(null), hello.env));
  return newSessionContext(hello.cwd, env);
}

async function runConnection(options: ListenOptions, input: PassThrough, output: Writable) {
  const limit = options.limits?.frameBytes ?? 65_536;
  const chunks: Buffer[] = [];
  const incoming = input[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let size = 0;
  for (;;) {
    const next = await incoming.next();
    const chunk = next.done ? undefined : next.value;
    const newline = chunk?.indexOf(10) ?? -1;
    const part = newline < 0 ? chunk : chunk?.subarray(0, newline);
    size += part?.length ?? 0;
    let message: string | undefined;
    if (size > limit) message = `Socket hello exceeds the ${limit}-byte frame bound. Shorten the hello or raise limits.frameBytes.`;
    else if (!chunk) message = "Socket hello is incomplete. Send one JSON hello followed by a newline.";
    else if (part?.length) chunks.push(part);
    if (message === undefined && chunk && newline < 0) continue;
    if (message === undefined && chunk) {
      let context;
      try { context = parseHello(Buffer.concat(chunks, size), options); }
      catch (error) { message = detail(error); }
      if (context) {
        // Keep the rest of the first read, which can already contain MCP requests.
        const frames = async function* () {
          if (newline + 1 < chunk.length) yield chunk.subarray(newline + 1);
          for (;;) {
            const next = await incoming.next();
            if (next.done) return;
            yield next.value;
          }
        };
        await serveSession(options, context, frames(), output, true);
        return;
      }
    }
    await writeConfirmed(output, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: ERROR.INVALID_REQUEST, message } }) + "\n");
    return;
  }
}

interface Connection {
  input: PassThrough;
  output: Writable;
  flush(): void;
  disconnected(): void;
}

function createConnection(socket: Bun.Socket<Connection | undefined>): Connection {
  const input = new PassThrough();
  let pending: { bytes: Buffer; offset: number; done: (error?: Error | null) => void } | undefined;
  const output = new Writable({
    write(bytes: Buffer, _encoding, done) {
      pending = { bytes, offset: 0, done };
      flush();
    },
  });
  input.on("drain", () => socket.resume());
  // Socket errors are consumed by this session and must never become process errors.
  input.on("error", () => {});
  output.on("error", () => {});
  function flush() {
    const write = pending;
    if (!write) return;
    const sent = socket.write(write.bytes, write.offset, write.bytes.length - write.offset);
    if (sent >= 0) write.offset += sent;
    if (sent >= 0 && write.offset < write.bytes.length) return;
    pending = undefined;
    write.done(sent < 0 ? new Error("Socket closed before emission") : undefined);
  }
  return {
    input, output, flush,
    disconnected() {
      const write = pending;
      pending = undefined;
      write?.done(new Error("Socket closed before emission"));
      output.destroy();
      input.destroy();
    },
  };
}

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function code(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function socketIdentity(path: string) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) { if (code(error) !== "ENOENT") throw error; }
}

function unlinkOwnedSocket(path: string, bound: ReturnType<typeof socketIdentity>): void {
  const current = socketIdentity(path);
  if (bound && current?.isSocket() && current.dev === bound.dev && current.ino === bound.ino) unlinkSync(path);
}

export function bindAlias(path: string, bytes: (length: number) => Buffer = randomBytes): string {
  // Bun removes its bind path on stop even if the directory entry was replaced.
  // Give Bun a disposable name and publish the socket inode without overwriting the caller's path.
  const name = basename(path), parent = dirname(path);
  const length = Math.min(Buffer.byteLength(name), 12);
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = bytes(9).toString("base64url").slice(0, length);
    const alias = parent + "/" + candidate;
    if (candidate.toLowerCase() !== name.toLowerCase() && !socketIdentity(alias)) return alias;
  }
  throw new Error("Could not reserve a temporary socket name. Choose a socket path in a directory with room for another entry.");
}

/** Start listening, returning a promise for the listener lifetime once the path is ready. */
export async function startListener(options: ListenOptions, loadCredentials = openPeerCredentials) {
  if (!options.socket || options.socket.includes("\0")) {
    throw new Error("Invalid Unix socket path. Set socket to a nonempty filesystem path.");
  }
  const path = isAbsolute(options.socket) ? options.socket : process.cwd() + "/" + options.socket;
  await validateServerOptions(options);
  const localUid = process.getuid?.();
  if (localUid === undefined) throw new Error("The current platform cannot read the server user ID. Use stdio or run the socket server on macOS or Linux.");
  const idle = options.idleExitMs;
  if (idle !== undefined && (!Number.isSafeInteger(idle) || idle < 0 || idle > 2_147_483_647)) {
    throw new Error("idleExitMs is outside the timer range. Set it to an integer between 0 and 2147483647 milliseconds.");
  }
  let credentials;
  try { credentials = await loadCredentials(); }
  catch (error) {
    throw new Error(`Cannot load the socket peer credential reader (${detail(error)}). Use stdio or check that Bun can load the platform C library.`, { cause: error });
  }
  let listener: Bun.UnixSocketListener<Connection | undefined> | undefined;
  let bound: ReturnType<typeof socketIdentity>;
  let published = false;
  const closed = Promise.withResolvers<void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = 0;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    void (async () => {
      try {
        listener!.stop(true);
        unlinkOwnedSocket(path, bound);
      } finally {
        credentials.close();
        await options.close?.();
      }
    })().then(closed.resolve, error => closed.reject(new Error(
      `Could not finish socket shutdown (${detail(error)}). Check the socket path and the close callback before starting another listener.`, { cause: error })));
  };
  const stopWhenIdle = () => {
    if (idle !== undefined && active === 0 && !stopping) timer = setTimeout(stop, idle);
  };
  try {
    if (socketIdentity(path)) throw Object.assign(new Error("Socket path is already in use"), { code: "EADDRINUSE" });
    const alias = bindAlias(path);
    listener = Bun.listen<Connection | undefined>({
      unix: alias,
      allowHalfOpen: true,
      socket: {
        open(socket) {
          const fd = (socket as Bun.Socket & { readonly fd?: number }).fd;
          let peer: number | undefined;
          try { if (typeof fd === "number") peer = credentials.uid(fd); }
          catch { /* Reject the connection if credentials cannot be verified. */ }
          if (peer !== localUid) { socket.terminate(); return; }
          const connection = createConnection(socket);
          socket.data = connection;
          clearTimeout(timer);
          active++;
          void runConnection(options, connection.input, connection.output).then(
            () => socket.close(),
            () => socket.terminate(),
          );
        },
        data(socket, data) {
          if (socket.data && !socket.data.input.write(data)) socket.pause();
        },
        drain(socket) { socket.data?.flush(); },
        end(socket) { socket.data?.input.end(); },
        error(socket) { socket.terminate(); },
        close(socket) {
          const connection = socket.data;
          if (!connection) return;
          socket.data = undefined;
          connection.disconnected();
          active--;
          stopWhenIdle();
        },
      },
    });
    bound = socketIdentity(alias);
    if (!bound?.isSocket()) throw new Error("The bound socket path is unavailable");
    linkSync(alias, path);
    published = true;
    unlinkSync(alias);
  } catch (error) {
    listener?.stop();
    credentials.close();
    let cause = detail(error);
    if (published) {
      try { unlinkOwnedSocket(path, bound); }
      catch (cleanup) { cause += `. Could not remove the socket after the failed startup (${detail(cleanup)})`; }
    }
    const bindCode = code(error) === "EEXIST" ? "EADDRINUSE" : code(error);
    throw Object.assign(new Error(
      `Could not start the socket listener at ${JSON.stringify(options.socket)} (${cause}). Use an unused path in an existing writable directory and check for another listener.`,
      { cause: error }), { code: bindCode });
  }
  stopWhenIdle();
  return { closed: closed.promise, stop };
}

export async function listen(options: ListenOptions): Promise<void> {
  const listener = await startListener(options);
  await listener.closed;
}
