# Changelog

All notable changes to `@staix/mcp-stdio` are recorded here. The format follows Keep a Changelog. During 0.x, a breaking API change or a changed transcript is a minor release and anything else a patch. Starting with 1.0.0, a breaking API change or a change to an existing transcript requires a major release.

## [Unreleased]

## [1.4.1] - 2026-12-05

### Fixed

- `withImages` rejects an image entry that is not an object or has empty data with a message that names the fault, instead of a runtime TypeError or an empty image block. A `withImages` result is recognized when the handler and `serve` load different copies of the package, both 1.4.1 or newer and in the same realm, as long as the first copy could add the shared registry to the global object; it previously serialized as `{}` without images (#41).

## [1.4.0] - 2026-12-05

### Added

- `withImages(value, images)` appends MCP image blocks after a tool's JSON text. The result byte limit includes every image's Base64 bytes (#38).

## [1.3.0] - 2026-12-03

### Added

- `fixtures/v1/agent-review.jsonl` and `agent-review-protocol.jsonl`, recorded from the released `arev mcp` of `@staix/agent-review` 0.14.0 with `scripts/record-agent-review.ts`, so consumers that vendor transcripts by tag can replay arev (#35).

## [1.2.1] - 2026-12-02

### Fixed

- Reject temporary Unix socket aliases that differ from the requested name only by case, preventing intermittent listener startup failures on case-insensitive filesystems (#32).

## [1.2.0] - 2026-12-01

### Added

- `listen` serves independent MCP sessions over a Unix socket on macOS and Linux, verifies peer credentials, and supports idle shutdown (#24).
- Handlers, failure formatters, and emission callbacks receive a per-session context on both stdio and sockets. Transcript checks can replay either transport.

## [1.1.0] - 2026-12-01

### Added

- Optional `serve({ skills: { dir, extra } })` publishes static Agent Skills over MCP (SEP-2640) in both protocol eras. Hosts can enumerate skills, retrieve complete manifests, and read files with SHA-256 integrity metadata (#25).

## [1.0.0] - 2026-12-01

### Changed

- Promoted the shared stdio core to 1.0.0 after all four consumers migrated and added shared transcript coverage. The versions pinned at merge were:
  - [agent-mem #650](https://github.com/STAIxBWLB/agent-mem/pull/650) pinned `0.2.0`.
  - [vault-mem #333](https://github.com/STAIxBWLB/vault-mem/pull/333) pinned `0.4.0`.
  - [agent-research #210](https://github.com/STAIxBWLB/agent-research/pull/210) pinned `0.4.0`.
  - [agent-decide #26](https://github.com/STAIxBWLB/agent-decide/pull/26) pinned `0.4.0`.
- From 1.0.0 onward, breaking API changes and changes to existing transcripts require a major release. Backward-compatible additions require a minor release, and fixes that preserve the API and existing transcripts require a patch release.

## [0.6.0] - 2026-11-30

### Fixed

- The `server/discover` result and all four `-32022` error responses recorded in `fixtures/v1/2026-07-28.jsonl` now list only `2026-07-28` as a supported stateless revision (#26).
- The `2026-07-28-unsupported-version-then-initialize` transcript adds a stateless `tools/list` request (ID 4) at `2025-11-25`. The server returns `-32022` with `requested: "2025-11-25"` and `supported: ["2026-07-28"]`. The following `initialize` now requests `2099-01-01` and still negotiates `2025-11-25`.

### Added

- Stdio interoperability tests with the official TypeScript SDK client, pinned to 2.4.0 for development.

## [0.5.0] - 2026-11-29

### Fixed

- Unknown argument errors now list the accepted fields at the rejected object's schema level (#22). Consumers should rerun the shared transcripts against 0.5.0 because the recorded error text changed.

## [0.4.0] - 2026-11-29

### Changed

- Stateless requests select the era only after their metadata passes validation. Three new transcripts cover successful initialization after rejected requests.

### Fixed

- A stateless request with malformed metadata or an unsupported version no longer blocks later initialization. On an undecided process, an `initialize` carrying stateless metadata explains how to retry in either era (#20).
- Documented that `limits.toolFrameBytes` has no default and that the global frame limit applies when it returns no value (#19).

## [0.3.0] - 2026-11-28

### Changed

- The initialize-era `tools/list` metadata transcripts now expect a tool list for agent-mem, vault-mem, agent-research and agent-decide. Core transcripts cover integer and string progress tokens and rejection of non-object metadata.

### Fixed

- Initialize-era `tools/list` accepts plain-object `params._meta`, including the progress token sent by Codex (#13).

## [0.2.0] - 2026-11-26

### Added

- Stateless MCP `2026-07-28` over stdio. `server/discover` returns supported revisions and capabilities. Stateless requests supply version and client capabilities in `params._meta`, and results include `resultType: "complete"` and server identity. Discovery and pre-initialize `ping` leave the era undecided. Once selected, the era is fixed for the process. `ping` is available in the initialize era.
- `listCache` for stateless `tools/list`. Tool listings and discovery default to private caching with a zero TTL.
- Optional tool titles, icons, output schemas and annotation titles.
- `structuredContent` for tools with `outputSchema` under `2025-06-18`, `2025-11-25` and `2026-07-28`. The result carries the validated JSON alongside the existing text block. Output mismatches use the existing handler-failure response and `failureText` mapper.
- The exported `schemaError` checker. `additionalProperties: true` accepts extra fields under the same input safety rules as `additionalProperties: {}`.

### Changed

- `serve` rejects unsupported, malformed or ambiguous input and output schemas before reading input. Bare objects such as agent-decide's `question` and `request` (agent-decide#18) and the agent-research arguments tracked in agent-research#198 need explicit properties or an `additionalProperties` policy.
- `initialize` now prefers `2025-11-25` when the requested revision is unsupported. The exported `PROTOCOL_VERSIONS` starts with `2026-07-28`, the stateless revision.
- Sessions using `2025-11-25` or `2026-07-28` return schema validation failures as tool results with `isError: true` and a text diagnostic (SEP-1303). Earlier negotiated revisions keep JSON-RPC `-32602` for these failures. Unknown tools and malformed call parameters remain JSON-RPC errors.
- Stateless requests with missing required metadata receive `-32602` naming the field. Requests that supply an unsupported revision receive `-32022` with the supported revisions.
- Argument validation rejects NUL characters in property names, including names inside objects accepted by an empty schema.
- Consumer conformance includes the versioned transcripts. Prior recorded cases retain their responses. The harness expresses recorded bare object schemas as explicitly closed, so the generated `tools/list` case reflects that fixture policy. `tools/list` still returns the supplied tool table.

## [0.1.0] - 2026-11-22

First release: a zero-runtime-dependency MCP stdio server core for Bun 1.4.4 or later, extracted from the four copies of `src/mcp.ts` in agent-mem, vault-mem, agent-research and agent-decide (#1, #2).

### Added

- `serve(options)`: newline-delimited JSON-RPC on stdio with the `new` / `initializing` / `ready` phases, `ping`, `initialize` negotiation over `2025-06-18`, `2025-03-26` and `2024-11-05`, `tools/list` and `tools/call`.
  - Limits for frame bytes, result bytes, default string length and an optional per-tool frame bound (defaults 64 KiB, 256 KiB and 64 KiB; no per-tool default).
  - `failureText` maps a handler throw or `ResultTooLarge` to a content-free text; otherwise failures are opaque. The core never puts `Error.message` into a response on its own.
  - `onEmitted` runs only after the write callback confirms the response.
  - An unexpected exception while handling one request answers `-32603` and the session continues; a failed confirmed write still ends the session.
- `validArguments` and `argumentError`: one bounded validator with the union vocabulary of the four copies plus `uniqueItems` and `exclusiveMinimum`. Nesting is bounded to 64 levels, NUL and the keys `__proto__`, `prototype` and `constructor` are refused, and errors name a path and a limit, never a value.
- `writeConfirmed`, `PROTOCOL_VERSIONS`, `ERROR` and `ResultTooLarge`.
- Conformance transcripts in `fixtures/v1/*.jsonl` and `runTranscripts` / `runConformance`, so consumers run the shared cases with their own options. The generated cases are part of the versioned contract.

### Behaviour changes for consumers

- The core is strict, with no option to relax it: `initialize` requires `protocolVersion`, `capabilities` and `clientInfo`, every `tools/call` validates its arguments, and an unknown tool gets `-32602 Invalid tool name or arguments`.
- Each case where a copy behaves differently today is listed in `fixtures/v1/DIVERGENCES.md`. The README migration recipe covers the agent-decide limits.

### Release note

- 0.1.0 was published to npm from a local checkout, so it carries no provenance attestation. The tag-triggered workflow run stopped at publish because the version already existed; the registry tarball shasum `5668cc66acbd5eda3ebd55a376c7a223f40d472c` matches the one it built from the tag. Later versions publish through the workflow with npm trusted publishing.

[Unreleased]: https://github.com/STAIxBWLB/mcp-stdio/compare/v1.4.1...HEAD
[1.4.1]: https://github.com/STAIxBWLB/mcp-stdio/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/STAIxBWLB/mcp-stdio/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/STAIxBWLB/mcp-stdio/compare/v1.2.1...v1.3.0
[1.2.1]: https://github.com/STAIxBWLB/mcp-stdio/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/STAIxBWLB/mcp-stdio/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/STAIxBWLB/mcp-stdio/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/STAIxBWLB/mcp-stdio/compare/v0.6.0...v1.0.0
[0.6.0]: https://github.com/STAIxBWLB/mcp-stdio/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/STAIxBWLB/mcp-stdio/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/STAIxBWLB/mcp-stdio/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/STAIxBWLB/mcp-stdio/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/STAIxBWLB/mcp-stdio/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/STAIxBWLB/mcp-stdio/releases/tag/v0.1.0
