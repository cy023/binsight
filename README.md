**English** | [繁體中文](README.zh-TW.md)

# Binsight - Hardware Register, Struct & Protocol Binary Inspector (`v0.1.0`)

**Binsight** is a zero-dependency, offline-first VS Code extension for inspecting, decoding, and patching **Register Maps, Struct Lists, 64MB+ Paged Repeat Structs, and Communication Protocol Diagrams (e.g., UFS UPIU)** from raw binaries (`*.bin` / `*.raw` / `*.dat`) or text hex files (`*.hex` / text-hex `*.txt`, including Intel HEX and free-form hex dumps).

## Supported Parsing Modes

1. **Hex Editor**
   - Virtual-scrolling on-demand hex viewer (arbitrary `1–128` bytes per row) with **Find Hex / Text** (highlights all matches and distinguishes the active match), **`Go` offset & range syntax** (`0x100`, `+32`, `50%`, `0x100..0x1FF`, `0x100+64`), drag / `Shift+Click` selection, and **Data Inspector** (`LE`/`BE`, 11 types, double-click inline edit).
   - Single-click **`Read-Only` / `Editing`** toggle (`Insert` key) with strict Read-Only protection, automatic Hex/ASCII column input switching, `Ctrl+V` paste overwrite, 200-step Undo/Redo, **Baseline `.bin` / `.hex` diff highlighting**, context-aware **Copy / Paste / Delete**, and **`Open in <Tab> ↗`** schema jump from `View`.
2. **Struct View (`mode: "struct-view"`)**
   - Parses fixed binary headers or structs into a clean tabular member list with `LE`/`BE` toggle, **draggable persisted column widths**, and field-level Baseline diff.
3. **Record Trace (`mode: "record-trace"`)**
   - Designed for large files (64 MB+) with block/page padding (e.g., `72-byte` entries inside `8 KB` blocks, automatically skipping the `56-byte` remainder padding per block).
   - Supports polymorphic entry types via a `discriminator` field, type filtering, `View` (`Hide Empty`, `Edit JSON`), `Anomalies`, anomaly jump bar (`◀ Err` / `Err ▶`), `Block` jumping, **draggable column widths**, and an on-demand resizable side detail pane.
4. **Protocol Analyze (`mode: "protocol-analyze"`)**
   - Scans multi-packet streams (e.g., **UFS UPIU** with variable `Data Segment Length`) with pagination, `Packet #` stepper, packet type & `Anomalies` filtering, and anomaly jump bar (`◀ Err` / `Err ▶`).
   - Renders a centered, resizable **32-bit-wide JEDEC/RFC Specification Diagram** (`Byte +0..+3` / `Bit 31..0`) with field search and bidirectional Diagram ↔ Fields Table highlight sync.
5. **Registers (`mode: "registers"`)**
   - Multi-segment IP inspection (`+ Segment` to inspect multiple offsets/IPs side-by-side).
   - Dual addressing: **Hardware Base Address** (`HW 0x40000000`) + **File Offset** (`@0x0000`).
   - Supports `count`/`stride` arrays, repeating `groups` (e.g., `CH[0..3]`), LE/BE switching, `View` (`Hide RSVD`, `Bit Grid`), **Pin Registers** (`Pin` / `Pinned Only`), Reset/Baseline diffing, and single-click **`Read-Only` / `Editing`** toggle + Save As...

## UI/UX & Keyboard Shortcuts

- **Paste Hex / Text Scratchpad**: Click **`Paste`** in the top bar (or press `Ctrl+Shift+V` / run `Binsight: Paste Hex / Text`) to paste raw hex dumps, Intel HEX, or UTF-8 text with live byte counting, inspect across all 5 tabs, and export via **`Save...`** (`Ctrl+S`) to `.bin` or Intel HEX (`.hex`).
- **Global Baseline Diff**: Open the top-right **`⋯`** menu → **`Compare Baseline...`** from any tab to compare against a file or pasted hex/text, highlighting diffs across **Hex Editor**, **Struct View**, and **Registers**.
- **Smooth Content Zoom (`80%–150%`)**: Adjust content zoom via the **`⋯`** menu slider (`step="1"`) or `Ctrl+=` / `Ctrl+-` / `Ctrl+0` while keeping the top HUD bar and controls anchored at `100%`.
- **Cross-Tab Jump & Return**: Click any offset badge/link in **Registers**, **Struct View**, **Record Trace**, or **Protocol Analyze** to jump directly to the exact byte range in **Hex Editor**; click **↩ Back** (or press `Alt+←`) to return.
- **State Persistence**: Remembers the active tab, split-pane widths, zoom level, selected schemas, offsets, and filters across panel switches.
- **Keyboard Navigation**:
  - `1` – `5`: Switch between the 5 inspector tabs.
  - `/` or `Ctrl+F` (`Cmd+F`): Focus the active tab's search or jump input; `Esc` blurs or closes menus.
  - `Ctrl+Shift+V` / `Ctrl+S`: Open Paste Scratchpad / save edits or scratchpad.
  - `↑` / `↓`: Step through **Record Trace** entries or **Protocol Analyze** packets (across pages).
  - `←` / `→` / `↑` / `↓`: Move the cursor in **Hex Editor** (seamlessly crossing 4 KB page boundaries).

## VS Code Integration

- **Activity Bar Sidebar (`[0x] Binsight`)**: Browse and open workspace binary/hex files, workspace `*.binsight.json`, **User Global Schemas** (`~/.config/binsight/schemas/`), and any `Schema Errors`.
- **Direct Binary & HEX Open**: Clicking any `.bin` / `.raw` / `.dat` / `.hex` file opens directly in Binsight (`CustomReadonlyEditorProvider`); use the compact status bar (`Binsight · <Mode>`) or `Binsight: Reopen as Text` to switch views quickly.
- **5-Mode Schema Hot-Reload**: Clicking **`Edit JSON`** opens `*.binsight.json` in a side editor with offline IntelliSense; saving (`Ctrl+S`) broadcasts updates and hot-reloads across all 5 tabs.

## Offline Packaging & Installation

Single cross-platform command (packages `.vsix` and installs into VS Code):

```bash
# Windows
python scripts/vsix.py install

# Linux / macOS
python3 scripts/vsix.py install
```

Then in VS Code, run **Developer: Reload Window** (`Ctrl+Shift+P`).

## Standalone CLI & MCP Server (VS Code Independent)

Binsight ships a standalone, zero-dependency single-command CLI (`binsight`) with built-in stdio **MCP Server** (`binsight mcp`) that shares the core engine with zero VS Code dependency. All 9 operations (`diagnose`, `read`, `search`, `trace`, `protocol`, `context`, `diff`, `schemas`, `validate`) are available both as CLI subcommands and MCP tools:

```bash
# Offline install (no VS Code or npm required; installs to ~/.local/share/binsight & ~/.local/bin/binsight)
python3 scripts/cli-pkg.py install

# Or package an offline npm tarball (binsight-cli-0.1.0.tgz)
python3 scripts/cli-pkg.py package
# npm install -g ./binsight-cli-0.1.0.tgz
```

CLI usage examples:
```bash
binsight diagnose samples/reg-dma-engine.bin --pretty
binsight read samples/struct-telemetry.bin --offset 0x00 --length 16 --pretty
binsight search samples/struct-telemetry.bin "TELM" --mode text
binsight trace samples/trace-storage-72b-8k.bin --schema builtin-repeat-72b-8k --block 1 --hide-empty
binsight protocol samples/protocol-ufs-upiu.bin --schema builtin-protocol-ufs-upiu --anomalies
binsight context samples/protocol-ufs-upiu.bin --index 2 --before 3 --after 2 --pretty
binsight diff samples/struct-telemetry.bin samples/struct-telemetry-modified.hex
binsight schemas --show-dirs --verbose --pretty
binsight schemas validate schemas/ --strict --pretty
binsight mcp
```

Example MCP client configuration (stable across upgrades):
```json
{
  "mcpServers": {
    "binsight": {
      "command": "binsight",
      "args": ["mcp"]
    }
  }
}
```

### Shared User Schemas (VS Code + CLI + MCP)

Custom `*.binsight.json` files placed in the following locations are automatically discovered across VS Code, CLI, and MCP (precedence: workspace > user global > built-in):
- `~/.config/binsight/schemas/` (or `$XDG_CONFIG_HOME/binsight/schemas`, `%APPDATA%\binsight\schemas` on Windows)
- Any extra directories listed in `BINSIGHT_SCHEMA_PATH` (`:` delimited on POSIX, `;` on Windows)

### Offline Schema Importer (CSV / CMSIS-SVD / C Header)

Convert existing hardware register tables or C struct headers directly into strict-validated Schema 1.0 files using the standalone zero-dependency script (not packaged in VSIX or `binsight-cli`):

```bash
node scripts/import-schema.js regs.csv --base-address 0x40010000 --out reg-my-ip.binsight.json --strict
node scripts/import-schema.js soc.svd --peripheral SPI0 --out reg-spi0.binsight.json --strict
node scripts/import-schema.js soc.svd --out-dir ~/.config/binsight/schemas --strict
node scripts/import-schema.js telemetry.h --struct TelemetryHeader --out struct-telemetry.binsight.json --strict
```

## Verification & AI Continuation

```bash
python3 scripts/verify-all.py      # Full verification: 24 backend/CLI/MCP suites, Webview, importer, VSIX & CLI packaging + E2E MCP smoke test
npm test                           # Backend/CLI/MCP + Webview frontend checks
python3 scripts/vsix.py package    # Rebuild binsight-0.1.0.vsix
python3 scripts/cli-pkg.py package # Rebuild binsight-cli-0.1.0.tgz
```

For architecture details, schema governance, and development rules, see [AGENTS.md](AGENTS.md), [docs/SPEC.md](docs/SPEC.md), [docs/SCHEMA_GUIDE.md](docs/SCHEMA_GUIDE.md), and [docs/AI_SCHEMA_AUTHORING.md](docs/AI_SCHEMA_AUTHORING.md).

## Contributors

- [@cy023](https://github.com/cy023): Author and maintainer
- **Antigravity** (Google DeepMind): Architecture design, implementation, testing, and documentation collaboration (credited via `Co-authored-by` trailers)
