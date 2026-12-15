# AGENTS.md — Binsight Development Guide for Local AI Agents

This repository implements **Binsight**, a zero-dependency, offline-first binary inspector with a VS Code Custom Editor extension and a standalone single-command CLI / stdio MCP Server (`binsight` / `binsight mcp`).

## Schema Authoring Fast-Path (For AI Agents Extending `*.binsight.json`)
- When asked ONLY to add or edit a `*.binsight.json` schema, read [docs/AI_SCHEMA_AUTHORING.md](docs/AI_SCHEMA_AUTHORING.md) first (do NOT ingest the 4,200-line `schemas/protocol-ufs-upiu.binsight.json` as a template).
- When converting existing CSV register tables, CMSIS-SVD XML, or C struct headers into Schema 1.0, use the standalone offline script `node scripts/import-schema.js <input> --strict` first instead of hand-transcribing offsets.
- Always run strict validation before finishing: `binsight schemas validate <file> --strict` (or MCP tool `binsight_validate_schema` with `strict: true`), and verify decoding against a sample `.bin`/`.hex` with `binsight diagnose <sample>` when available.

## Hard Constraints
1. **Zero Runtime Dependencies**: Do NOT add npm `dependencies` or frontend frameworks/bundlers.
   - `src/core/` & `src/cli/` use Node.js built-in modules ONLY (strictly zero `vscode` imports).
   - `src/vscode/` uses Node.js built-ins + VS Code Extension API.
   - `media/` uses vanilla HTML, modular CSS (`--vscode-*` theme tokens), and IIFE-scoped JavaScript under `window.Binsight`.
2. **Offline-First**: No external network calls, CDNs, or remote fonts/schemas.
3. **Dual Packaging Boundary (VS Code vs Standalone CLI/MCP)**:
   - `scripts/vsix.py` packages `resources/`, `src/core/`, `src/vscode/`, `schemas/`, and `media/`. Keep `src/cli/`, `samples/`, `scripts/`, and `docs/` out of the VSIX.
   - `scripts/cli-pkg.py` packages/installs ONLY `src/core/`, `src/cli/`, and `schemas/` (zero `vscode` dependency) and exposes a single `binsight` command (`binsight mcp` for MCP).
4. **Zero Dynamic Code Execution**: Do NOT load or `eval` user/workspace JS files at runtime; all decoding and anomaly rules use pure declarative JSON + the CSP-safe expression parser in `src/core/codec.js`.

## Architecture Map
- **Shared Core Engine (`src/core/`)** — Pure Node.js, zero `vscode` dependency:
  - `codec.js`: Isomorphic field/bitfield/float/formula/Q-format/ASCII/UTF-16 codec + CSP-safe rule expression parser/evaluator (`evalRuleExpr`, `parseRuleExprIdentifiers`) shared by Node.js AND Webview (`window.BinsightMath`).
  - `schemaValidator.js`: Zero-dependency pure-in-memory Schema 1.0 validator (strict key whitelist + `x-*`, default-Error overlaps with `allowOverlap: true` opt-in, `when`/`formula` static syntax & field checks, `payloadRef`/`match.magic` checks).
  - `binaryIo.js` / `binaryAnalysis.js`: Bounded-LRU Intel HEX/text decoding, on-demand chunk I/O, patch overlay & save (`binaryIo.js`), plus search/diff/CRC32/entropy (`binaryAnalysis.js`).
  - `pieceTable.js`: O(pieces) in-memory editing + 200-step undo/redo + atomic `.bak` save.
  - `analyzer.js` / `configDiscovery.js` / `registerParser.js`: File analysis, 3-layer schema discovery with `raw.id` override (`Workspace > User > Built-in`), `loadErrors`, `match.magic`/`filePatterns` (unmatched → Hex Editor), strict Schema 1.0 parsing.
  - `recordTraceScanner.js` / `protocolScanner.js` / `traceAnalytics.js` / `protocolAnalytics.js` / `rules.js`: Paged block-aligned scanning, 256 KB read-ahead packet scanning, streaming ring-buffer wrap-around/seq-gap/ts-regression/latency analytics, protocol Tag correlation (`CMD↔DATA↔RESP`), and isomorphic declarative `rules.js` (`window.BinsightRules`) supporting `expect`/`checksum`/`rules`, `register.rules`, `when` expressions (`REG.FIELD`), `highlightFields`, `useEngineered`, and `{Field}` interpolation across all 5 modes & CLI/MCP.
  - `asyncScanner.js` / `scanWorker.js`: Non-blocking `worker_threads` offloading for large files (>= 4 MB) with `AbortSignal` cancellation and `PieceTable` overlay serialization.
- **Standalone CLI & MCP Layer (`src/cli/`)** — Pure Node.js, excluded from VSIX:
  - `diagnose.js`: Token-efficient AI diagnostic report engine (powered by `src/core/codec.js`).
  - `actions.js`: Unified 9-operation action layer (`diagnose`, `read`, `search`, `trace`, `protocol`, `context`, `diff`, `schemas`, `validateSchemas`), omitting raw byte dumps by default on trace/protocol queries.
  - `cli.js`: Single-entrypoint CLI (`binsight` + `binsight mcp`).
  - `mcpServer.js`: Thin stdio JSON-RPC MCP adapter (9 tools including `binsight_validate_schema` and `binsight_context_window`) invoked via `binsight mcp`.
- **VS Code Extension Layer (`src/vscode/`)** — Packaged in VSIX only:
  - `extension.js`: Activation, Custom Editor (`binsight.binaryPreview`), dynamic status bar, commands (`reopenAsText`, `createUserSchema`, `openUserSchemasFolder`).
  - `webviewSession.js`: Webview lifecycle, message router Map, async worker cancellation, `sourceKind` tracking (`binary`/`text-hex`/`scratchpad`), `*.binsight.json` hot-reload, temp cleanup.
  - `hexHandler.js`: Hex IPC + safe Save-As redirection for scratchpad/text-hex sources.
  - `sidebarProvider.js`: Workspace + User Global Schemas + `Schema Errors` tree explorer.
  - `schemaDiagnostics.js`: VS Code Problems panel (`DiagnosticCollection`) for `*.binsight.json` on open/save.
  - `webviewHtml.js`: Generates CSP-hardened HTML loading isomorphic `src/core/codec.js` + `src/core/rules.js`, modular CSS (`media/styles/*.css`), Webview scripts, and CSP-safe error fallback pages.
- **Webview Frontend (`media/`)**:
  - `webview.html` & `styles/` (`base.css`, `registers.css`, `modes.css`, `hex.css`, `trace-protocol.css`, `components.css`).
  - `core.js`, `core/protocolRenderer.js`, `core/ui.js`: Shared state persistence (`vscode.setState`), centralized broadcast/HUD sync (`handleGlobalMessage`, `syncModeStatusPill`), `openSchemaInTab`, `initResizableTableColumns`, content-only zoom (`80%–150%`), Paste Scratchpad modal, toasts.
  - `modes/`: `hex/` (`state.js`, `codec.js`, `render.js`, `actions.js`, `events.js`, `index.js`), `structView.js` (dedicated `readStructSlice` IPC), `recordTrace.js`, `protocol/` (`state.js`, `render.js`, `index.js`), `registers/` (`state.js`, `render.js`, `index.js`).
  - `main.js`: Initializes modes with standard lifecycle hooks (`onActivate`, `onSave`, `onZoomChange`, `getStatusPill`) and non-short-circuiting broadcast dispatch (`schemasLoaded`, `baselineLoaded`, `baselineCleared`, `workingCopySynced`).

## UI/UX & Code Conventions
- **Strict Read-Only**: Hex Editor and Registers default to `Read-Only` (`#btn-hex-edit-toggle`, `#btn-reg-edit-toggle`); edit banners only appear when `isDirty` / modified.
- **Keep DOM/CSS Clean**: Every static ID in `media/**/*.js` must exist in `media/webview.html`, and all `media/styles/*.css` files must remain brace-balanced.
- **Schemas & Test Hygiene**: Built-in templates live in `schemas/` prefixed by mode (`struct-*`, `trace-*`, `protocol-*`, `reg-*`). Tests generate dynamic fixtures in `os.tmpdir()` and must never mutate `samples/`.

## Commit Scopes & Verification Commands
- **Commit Scopes**: `core`, `cli`, `vscode`, `media`, `schemas`, `scripts`, `docs` (keep code and documentation in separate commits).

```bash
python3 scripts/verify-all.py    # Runs 24 backend/CLI/MCP/validator/worker suites + Webview + importer tests + VSIX/CLI packaging boundary + E2E install/validate/MCP smoke test
```

For complete system and schema specifications, see [docs/SPEC.md](docs/SPEC.md), [docs/SCHEMA_GUIDE.md](docs/SCHEMA_GUIDE.md), and [docs/AI_SCHEMA_AUTHORING.md](docs/AI_SCHEMA_AUTHORING.md).
