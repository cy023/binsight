# AGENTS.md — Binsight Development Guide for Local AI Agents

This repository implements **Binsight**, a zero-dependency, offline-first VS Code extension for inspecting, decoding, and patching hardware registers, structs, large paged traces, and communication protocols.

## Hard Constraints
1. **Zero Runtime Dependencies**: Do NOT add npm `dependencies` or frontend frameworks/bundlers.
   - `src/` uses Node.js built-in modules + VS Code Extension API only.
   - `media/` uses vanilla HTML, CSS (`--vscode-*` theme tokens), and IIFE-scoped JavaScript under `window.Binsight`.
2. **Offline-First**: No external network calls, CDNs, or remote fonts/schemas.
3. **VSIX Packaging Boundary**: `scripts/package-vsix.py` packages `resources/`, `src/` (excluding `cli.js` and `mcpServer.js`), `schemas/`, and `media/`. Keep `samples/`, `scripts/`, and `docs/` out of the VSIX.

## Architecture Map
- **Extension Host (`src/`)**:
  - `extension.js`: Activation, Custom Editor (`binsight.binaryPreview`), Webview lifecycle, IPC routing, `*.binsight.json` hot-reload.
  - `analyzer.js` / `configDiscovery.js` / `registerParser.js`: File analysis, workspace schema/layout discovery, strict 4-mode schema parsing.
  - `binaryIo.js` / `pieceTable.js` / `hexHandler.js`: On-demand chunk I/O, O(pieces) in-memory editing + 200-step undo/redo, Hex IPC.
  - `recordTraceScanner.js` / `protocolScanner.js` / `rules.js`: Paged block-aligned scanning, 256 KB read-ahead packet scanning, declarative anomaly rules.
  - `diagnose.js` / `cli.js` / `mcpServer.js`: Diagnostics, CLI (`npm run cli`), and stdio MCP server (`npm run mcp`, 7 tools: `binsight_diagnose`, `binsight_read_hex`, `binsight_search`, `binsight_query_trace`, `binsight_scan_protocol`, `binsight_diff_baseline`, `binsight_list_schemas`).
- **Webview Frontend (`media/`)**:
  - `webview.html` & `main.css`: DOM skeleton and VS Code-themed styles (`.cmd-strip`, `26px` control height, `4px`/`6px`/`8px` corner tiers).
  - `core.js`, `core/math.js`, `core/protocolRenderer.js`, `core/ui.js`: Shared state persistence (`vscode.setState`), `openSchemaInTab`, `initResizableTableColumns`, zoom (`60%–200%`), modals, toasts.
  - `modes/`: `hex/` (`state.js`, `codec.js`, `render.js`, `actions.js`, `index.js`), `structView.js`, `recordTrace.js`, `protocolAnalyze.js`, `registers/` (`state.js`, `render.js`, `index.js`).
  - `main.js`: Initializes modes; non-default tabs use lazy rendering on first `onActivate()`.

## UI/UX & Code Conventions
- **Strict Read-Only**: Hex Editor and Registers default to `Read-Only` (`#btn-hex-edit-toggle`, `#btn-reg-edit-toggle`); edit banners only appear when `isDirty` / modified.
- **Keep DOM/CSS Clean**: Every static ID in `media/**/*.js` must exist in `media/webview.html`, and avoid leaving orphaned CSS selectors in `media/main.css`.
- **Schemas**: Built-in templates live in `schemas/` prefixed by mode (`struct-*`, `trace-*`, `protocol-*`, `reg-*`).

## Verification Commands
Always run both suites after any edit:
```bash
npm test                     # Runs scripts/test-analyzer.js (13 backend/CLI/MCP suites) + scripts/test-webview.js (DOM/CSS/5-tab init)
python3 scripts/package-vsix.py  # Rebuilds binsight-0.1.0.vsix
```

For full UI, IPC, Schema, CLI, and MCP details, read `docs/CURRENT_SPEC.md`, `DESIGN.md`, and `SPECIFICATION.md`.
