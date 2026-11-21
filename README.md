# Binsight - Hardware Register, Struct & Protocol Binary Inspector (`v0.1.0`)

**Binsight** is a zero-dependency, offline-first VS Code extension for inspecting, decoding, and patching **Register Maps, Struct Lists, 64MB+ Paged Repeat Structs, and Communication Protocol Diagrams (e.g., UFS UPIU)** from raw binaries (`*.bin` / `*.raw` / `*.dat`) or text hex files (`*.hex` / text-hex `*.txt`, including Intel HEX and free-form hex dumps).

## Supported Parsing Modes

1. **Hex Editor**
   - Virtual-scrolling on-demand hex viewer (arbitrary `1–128` bytes per row) with **Find Hex / Text** (highlights all matches and distinguishes the active match), **`Go` offset & range syntax** (`0x100`, `+32`, `50%`, `0x100..0x1FF`, `0x100+64`), drag / `Shift+Click` selection, **Data Inspector** (`LE`/`BE`, 11 types, double-click inline edit), and collapsible SHA-256 / MD5 checksums.
   - Single-click **`Read-Only` / `Editing`** toggle (`Insert` key) with strict Read-Only protection, automatic Hex/ASCII column input switching, `Ctrl+V` paste overwrite, 200-step Undo/Redo, **Baseline `.bin` diff highlighting**, context-aware **Copy / Paste / Delete**, and **`Open in <Tab> ↗`** schema jump from `View ▾`.
2. **Struct View (`mode: "struct-view"`)**
   - Parses fixed binary headers or structs into a clean tabular member list with `LE`/`BE` toggle and **draggable, persisted column widths**.
3. **Record Trace (`mode: "record-trace"`)**
   - Designed for large files (64 MB+) with block/page padding (e.g., `72-byte` entries inside `8 KB` blocks, automatically skipping the `56-byte` remainder padding per block).
   - Supports polymorphic entry types via a `discriminator` field, type filtering, `View ▾` (`Hide Empty`, `Edit JSON`), `Anomalies`, anomaly jump bar (`◀ Err` / `Err ▶`), `Block` jumping, **draggable column widths**, and an on-demand resizable side detail pane.
4. **Protocol Analyze (`mode: "protocol-analyze"`)**
   - Scans multi-packet streams (e.g., **UFS UPIU** with variable `Data Segment Length`) with pagination, `Packet #` stepper, packet type & `Anomalies` filtering, and anomaly jump bar (`◀ Err` / `Err ▶`).
   - Renders a centered, resizable **32-bit-wide JEDEC/RFC Specification Diagram** (`Byte +0..+3` / `Bit 31..0`) with field search and bidirectional Diagram ↔ Fields Table highlight sync.
5. **Registers (`mode: "registers"`)**
   - Multi-segment non-contiguous IP inspection with `*.binsight-layout.json` profiles.
   - Dual addressing: **Hardware Base Address** (`HW 0x40000000`) + **File Offset** (`@0x0000`).
   - Supports `count`/`stride` arrays, repeating `groups` (e.g., `CH[0..3]`), LE/BE switching, `View ▾` (`Hide RSVD`, `Bit Grid`), **Pin Registers** (`Pin` / `Pinned Only`), Reset/Baseline diffing, and single-click **`Read-Only` / `Editing`** toggle + Save As...

## UI/UX & Keyboard Shortcuts

- **Global Baseline Diff**: Click **Compare** in the top bar from any tab to highlight differences across **Registers** and **Hex Editor**.
- **Cross-Tab Jump & Return**: Click any offset badge/link in **Registers**, **Struct View**, **Record Trace**, or **Protocol Analyze** to jump directly to the exact byte range in **Hex Editor**; click **↩ Back** (or press `Alt+←`) to return.
- **State Persistence**: Remembers the active tab, split-pane widths, selected schemas, offsets, and filters across panel switches.
- **Keyboard Navigation**:
  - `1` – `5`: Switch between the 5 inspector tabs.
  - `/` or `Ctrl+F` (`Cmd+F`): Focus the active tab's search or jump input; `Esc` blurs or closes menus.
  - `↑` / `↓`: Step through **Record Trace** entries or **Protocol Analyze** packets (across pages).
  - `←` / `→` / `↑` / `↓`: Move the cursor in **Hex Editor** (seamlessly crossing 4 KB page boundaries).

## VS Code Integration

- **Activity Bar Sidebar (`[0x] Binsight`)**: Browse and open workspace `.bin` / `.raw` / `.dat` files, `*.binsight.json` schemas, and `*.binsight-layout.json` profiles.
- **Direct Binary Open**: Left-clicking any `.bin` / `.raw` / `.dat` file opens directly in Binsight (`CustomReadonlyEditorProvider`).
- **Schema Hot-Reload**: Clicking **`Edit JSON`** opens `*.binsight.json` in a side editor with offline IntelliSense; saving (`Ctrl+S`) automatically hot-reloads the Binsight view.

## Offline Packaging & Installation

Single cross-platform command (packages `.vsix` and installs into VS Code):

```bash
# Windows
python scripts/install-vsix.py

# Linux / macOS
python3 scripts/install-vsix.py
```

Then in VS Code, run **Developer: Reload Window** (`Ctrl+Shift+P`).

## CLI & MCP Server (AI Agent Integration)

Binsight includes a standalone CLI and a zero-dependency stdio **MCP Server** exposing 7 tools (`binsight_diagnose`, `binsight_read_hex`, `binsight_search`, `binsight_query_trace`, `binsight_scan_protocol`, `binsight_diff_baseline`, `binsight_list_schemas`):

```bash
# CLI diagnostic report
node src/cli.js samples/scenario1_soc_crash.bin --pretty

# Start stdio MCP Server
npm run mcp
```

Example MCP client configuration:
```json
{
  "mcpServers": {
    "binsight": {
      "command": "node",
      "args": ["/path/to/binsight/src/mcpServer.js"]
    }
  }
}
```

## Verification & AI Continuation

```bash
npm test                     # Backend, CLI, MCP & Webview frontend checks
python3 scripts/package-vsix.py  # Rebuild binsight-0.1.0.vsix
```

For local AI coding agents continuing development on this repo, see [AGENTS.md](file:///home/cy023/project/binsight/AGENTS.md), [docs/CURRENT_SPEC.md](file:///home/cy023/project/binsight/docs/CURRENT_SPEC.md), and [DESIGN.md](file:///home/cy023/project/binsight/DESIGN.md).
