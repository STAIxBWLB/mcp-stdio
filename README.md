# @staix/mcp-stdio

A zero-runtime-dependency MCP stdio server core for Bun 1.4.4 or later. Messages are newline-delimited JSON-RPC and requests are handled sequentially.

```ts
import { serve } from "@staix/mcp-stdio";

await serve({
  name: "example", version: "1.0.0",
  tools: [{ name: "echo", description: "Return a message", inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"], additionalProperties: false } }],
  handlers: { echo: args => args },
});
```

`serve` accepts `instructions`, input/output streams, a close callback and limits for frame bytes, result bytes and default string length. The defaults are 64 KiB for frames, 256 KiB for results, and 65,536 UTF-16 code units for strings. `limits.toolFrameBytes(name)` has no default. The global frame limit always applies. When this function returns a value, `tools/call` also enforces that per-tool bound. `failureText` can map a thrown error or `ResultTooLarge` to client-facing text. The consumer decides what is safe to disclose. The default response is opaque. `onEmitted` observes successful calls only after the output callback confirms the write.

`validArguments(value, schema)` and `argumentError(value, schema)` validate the bounded schema vocabulary. `writeConfirmed(output, text)`, `PROTOCOL_VERSIONS`, `ERROR` and `ResultTooLarge` are also exported. `runTranscripts(options)` runs the shared protocol cases against the consumer tool table and the handler-dependent cases with fixture tools, retaining the consumer options. `runTranscripts(cases, options)` replays recorded input/output streams and returns exact comparison results.

To return an application-defined refusal in the tool result's text block, pass the following `failureText` mapper to `serve` and throw `ToolRefusal` from the handler. Use a trusted error type for messages intended for clients and bound the length before serializing. Other errors retain the default opaque message.

```ts
class ToolRefusal extends Error {}

const failureText = (error: unknown) => error instanceof ToolRefusal
  ? JSON.stringify({ refused: true, issues: [error.message.slice(0, 200)] })
  : undefined;
```

## Contract

Changes to the package follow these rules:

1. `tools/call` validates arguments against the advertised `inputSchema` under the rules in Tool input schemas and the configured limits. `serve` refuses the unsupported and malformed schema forms listed there at startup.
2. Behaviour added for a newer protocol revision is gated on that revision. Sessions on older revisions keep their existing responses.
3. Transcripts are per protocol version. Supporting a new MCP revision adds transcript files and leaves existing ones unchanged. An existing expected response changes only for a bug fix, which the CHANGELOG records and which is released under the versioning rule below.
4. New `ServeOptions` and `Tool` fields are optional, and their defaults keep current behaviour. A breaking API change is released under the versioning rule below.

## Protocol negotiation

`2025-11-25` is the preferred initialize-era revision. The server also negotiates `2025-06-18`, `2025-03-26`, and `2024-11-05` when requested. Under `2025-11-25`, arguments that fail a tool's input schema produce a tool result with `isError: true` and a text diagnostic ([SEP-1303](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#error-handling)). Unknown tools and malformed `tools/call` parameters use JSON-RPC `-32602`. Earlier negotiated revisions also use `-32602` for schema validation failures, and treat an explicit `arguments: null` as omitted arguments.

| Revision | stdio entry | Schema validation failure |
| --- | --- | --- |
| `2026-07-28` | Per-request metadata, with optional `server/discover` | Tool result with `isError: true` |
| `2025-11-25` | `initialize` and `notifications/initialized` | Tool result with `isError: true` |
| `2025-06-18`, `2025-03-26`, `2024-11-05` | `initialize` and `notifications/initialized` | JSON-RPC `-32602` |

For `2026-07-28`, send `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in `params._meta` on every request. A request is stateless when its `_meta` carries either field or the process is already in the stateless era. Stateless requests are checked in this order. On a process already in the initialize era, the request gets `-32602` naming that era. An `initialize` request gets `-32601` naming the supported versions. A missing or malformed field (a version that is not a string, capabilities that are not an object) gets `-32602`. An unsupported version gets `-32022` with the requested revision and supported stateless revisions. `server/discover` also lists only supported stateless revisions. Before the era is decided, a request with neither field gets initialize-era handling: `initialize` and `ping` are answered, and any other request gets `-32002` until `notifications/initialized` follows a successful `initialize`. `server/discover` and pre-initialize legacy `ping` leave the era undecided. A successful `initialize` selects the initialize era. A stateless request other than `server/discover` selects the stateless era only after it passes the checks above. A stateless request rejected by those checks leaves an undecided process undecided. The stateless era has no `ping`; use `server/discover` to query server information.

Stateless results include `resultType: "complete"` and server identity in `_meta`. Discovery and listings default to `ttlMs: 0` and `cacheScope: "private"`. Set `listCache` to change those values for stateless `tools/list`, `skills/list` and `resources/list`.

Tool definitions can include `title`, `icons`, `outputSchema`, and annotations with a display title and boolean hints.

## Official SDK

The stdio tests use the official TypeScript SDK client pinned to `@modelcontextprotocol/client@2.4.0` as a dev dependency. They exercise default negotiation at `2025-11-25` and auto negotiation at `2026-07-28`.

| Behaviour | This package | Official SDK server 2.4.0 |
| --- | --- | --- |
| `tools.listChanged` | `false` because the tool list is fixed | `true` |
| `inputSchema` | Advertised as supplied | Adds `$schema` |
| Argument error text | Package diagnostic | Schema-library diagnostic |
| Invalid arguments at `2024-11-05` | JSON-RPC `-32602` | Tool result with `isError` |
| Unknown revision on a stateless request | JSON-RPC `-32022` per the specification | Answers the request |
| `initialize` after selecting the stateless era | `-32601`, with the supported revision in the message | `-32022`, with the revision in `data` |
| Scope | Tools over stdio, with no runtime dependencies | Also supports resources, prompts, HTTP and tasks |

## Tool input schemas

`serve` checks every tool's `inputSchema` before reading stdio. It rejects unsupported keywords, arrays without an `items` schema, malformed `oneOf` (use 1 to 16 schema objects as the sole keyword), and object schemas that omit both `properties` and `additionalProperties`. Use a supported `type` (or an array of supported types) for every schema other than `{}` and standalone `oneOf`. Keyword values must have the expected shape, including valid regular expression strings, finite numeric bounds, and non-negative integer counts. Startup errors identify the tool, schema location and correction. Use `schemaError(schema)` to check a tool table before startup. It returns the first diagnostic or `undefined`.

An object with `properties` and no `additionalProperties` accepts only declared keys. Unknown argument errors name the rejected key and list accepted keys at that object level in schema order. The list shows up to 12 names and 512 UTF-16 code units, with `...` for omitted names. An object with no declared keys reports that it accepts no arguments. Use `additionalProperties: false` to express this explicitly, a schema to validate extra values, or `additionalProperties: true` (equivalent to `{}`) to accept extra values subject to empty-schema safety checks.

## Structured tool results

Declare `outputSchema` to return the handler's JSON value in `structuredContent` as well as the existing JSON text block. This applies to `2025-06-18`, `2025-11-25` and `2026-07-28`. The two initialize-era revisions require a JSON object for structured content. The stateless revision supports any JSON value allowed by the schema.

`serve` checks output schemas at startup with the same schema rules as input schemas. A handler result that fails output validation uses the existing tool failure response and `failureText` mapper. Output validation uses the bounds declared in the output schema. As in JSON Schema, omitted `additionalProperties` allows extra output fields. The configured result byte limit still applies to the serialized handler value.

Wrap a handler's value with `withImages(value, images)` to append image blocks after the JSON text block.

```ts
import { withImages } from "@staix/mcp-stdio";

const render = (png: Uint8Array) => withImages({ pages: 1 }, [{ data: png, mimeType: "image/png" }]);
```

Pass up to 32 images as `Uint8Array` values or canonical Base64 strings. Supported MIME types are `image/png`, `image/jpeg`, `image/webp` and `image/gif`. `limits.resultBytes` counts the UTF-8 bytes of the JSON text plus the Base64 bytes of all images. Invalid images, including an entry that is not an object or has empty data, use the handler failure path, and exceeding the limit raises `ResultTooLarge` through that same path. Output validation, `structuredContent` and `onEmitted` use the wrapped JSON value. From 1.4.1, a result from `withImages` is recognized even when the handler and `serve` load different copies of the package, as long as both copies are 1.4.1 or newer and run in the same JavaScript realm. Copies share a registry kept on the global object. A copy that finds it there reuses it, even if the global was frozen afterwards. A copy that finds none and cannot add one (because the global object is frozen, sealed or otherwise non-extensible) keeps a registry of its own, and its results are recognized only by that copy.

To migrate a consumer, keep its tool definitions and handlers, pass its existing name, version, limits, instructions and safe failure mapping to `serve`, and remove its local loop and validator. Run the shared transcripts and preserve tests for the consumer's own tool behavior. For agent-decide, pass `limits: { resultBytes: Infinity }` to keep its current unbounded result behavior, and change the nested `question` and `request` schemas to include `additionalProperties: {}` so their existing fields remain accepted. Agent-mem can preserve its previous opaque wording through `failureText`. Review `fixtures/v1/DIVERGENCES.md` and the strict initialization and validation contract before migrating.

## Shared Unix socket sessions

A tool's `mcp --listen <socket>` command calls `listen({ ...options, socket })`. The optional `--idle-exit-ms <n>` sets `idleExitMs`, and plain `mcp` calls `serve` over stdio. The package binds the supplied Unix socket, verifies each peer's user ID, and refuses an occupied path. The caller provides the directory and its permissions.

A same-user shim first sends a newline-terminated JSON hello with exactly `v: 1`, `tool`, `version`, absolute `cwd`, string-valued `env`, and positive integer `pid`. The tool and version must match the backend. The hello uses the server's frame limit. A valid hello gets no response, so the shim can relay MCP frames immediately after it. Each connection negotiates its own MCP revision.

Tool handlers, `onEmitted`, and `failureText` receive a trailing `SessionContext` with `sessionId`, `cwd`, and `env`. A stdio session uses the server process's working directory and environment. A socket session uses the hello's working directory and environment. Each session handles requests in order and other sessions can make progress while it awaits an asynchronous handler.

With `idleExitMs`, the listener exits after that many milliseconds without an open connection, removes its socket, and calls `close` once. A connection waiting to send its hello counts as open. Run the transcript checks over real socket sessions with `runTranscripts(cases, options, "socket")` or `runConformance(options, "socket")`.

## Serve Agent Skills

Set `skills: { dir: "/absolute/path/to/skills" }` in `serve` to publish Agent Skills over MCP (SEP-2640). Each visible child directory with a `SKILL.md` becomes a skill. Use `extra: { "references/adapter.md": "/absolute/path/to/adapter.md" }` to add a shared file to every skill.

Both protocol eras support `skills/list`, `skills/get`, `resources/list`, `resources/templates/list` and `resources/read`. Each entry lists its files with raw byte lengths and SHA-256 digests. Subsequent requests see filesystem edits. Each skill can have up to 512 files and 16 MiB of raw content. Each read payload also respects `limits.resultBytes`, measured in UTF-8 bytes for text and Base64 bytes for binary content.

The cases generated by `runConformance` are part of the versioned transcript contract alongside `fixtures/v1`. Starting with 1.0.0, breaking API changes and changes to existing transcripts require a major release. Backward-compatible additions, such as new optional fields or schema keywords, require a minor release. Fixes that preserve the API and existing transcripts require a patch release. Publishing uses npm trusted publishing, after registration and release consent. After the npm publish succeeds, the release workflow creates the tag's GitHub release with that version's CHANGELOG section as its notes.

Each JSONL record contains an `id`, an input stream and its recorded output. Repeated overflow input is represented by a repeated string, count and suffix and expanded by the helper. A `packageOutput` field marks an intentional recorded divergence; the helper compares against that field when present. Consumer-specific recordings use the recorded tool table and frame limit for that case; the core cases use the fixture tools shown in the tests.
