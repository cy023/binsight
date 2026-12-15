[English](README.md) | **繁體中文**

# Binsight - 硬體暫存器、結構與通訊協定二進位檢測工具 (`v0.1.0`)

**Binsight** 是一款零相依、完全離線的 VS Code 擴充套件，可從原始二進位檔（`*.bin` / `*.raw` / `*.dat`）或文字 Hex 檔（`*.hex` / 文字 Hex `*.txt`，含 Intel HEX 與自由格式 Hex Dump）檢視、解碼與修補 **暫存器映射、結構清單、64MB+ 分頁重複結構，以及通訊協定圖（例如 UFS UPIU）**。

## 支援的解析模式

1. **Hex Editor**
   - 虛擬捲動、按需載入的 Hex 檢視器（每行可設定 `1–128` 位元組），支援 **Find Hex / Text**（高亮所有命中並區分目前命中）、**`Go` 位移與範圍語法**（`0x100`、`+32`、`50%`、`0x100..0x1FF`、`0x100+64`）、拖曳／`Shift+Click` 選取，以及 **Data Inspector**（`LE`/`BE`、11 種型別、雙擊行內編輯）。
   - 單鍵 **`Read-Only` / `Editing`** 切換（`Insert` 鍵），具備嚴格唯讀保護、Hex/ASCII 欄位輸入自動切換、`Ctrl+V` 貼上覆寫、200 步 Undo/Redo、**Baseline `.bin` / `.hex` 差異高亮**、依情境的 **Copy / Paste / Delete**，以及從 `View` 以 **`Open in <Tab> ↗`** 跳轉至 Schema。
2. **Struct View (`mode: "struct-view"`)**
   - 將固定的二進位標頭或結構解析為清楚的表格成員清單，支援 `LE`/`BE` 切換、**可拖曳並持久化的欄寬**，以及欄位級 Baseline 差異。
3. **Record Trace (`mode: "record-trace"`)**
   - 專為大型檔案（64 MB+）設計，支援區塊／分頁填充（例如 `8 KB` 區塊內放 `72-byte` 項目，自動略過每個區塊尾端 `56-byte` 的填充）。
   - 支援以 `discriminator` 欄位區分多型別項目、型別篩選、`View`（`Hide Empty`、`Edit JSON`）、`Anomalies`、異常跳轉列（`◀ Err` / `Err ▶`）、`Block` 跳轉、**可拖曳欄寬**，以及可依需求開啟、可調整大小的側邊明細面板。
4. **Protocol Analyze (`mode: "protocol-analyze"`)**
   - 掃描多封包串流（例如具變長 `Data Segment Length` 的 **UFS UPIU**），支援分頁、`Packet #` 步進器、封包類型與 `Anomalies` 篩選，以及異常跳轉列（`◀ Err` / `Err ▶`）。
   - 繪製置中且可調整大小的 **32-bit 寬 JEDEC/RFC 規格圖**（`Byte +0..+3` / `Bit 31..0`），具備欄位搜尋，以及圖面與欄位表之間的雙向高亮同步。
5. **Registers (`mode: "registers"`)**
   - 多區段 IP 檢視（以 `+ Segment` 並排檢視多個位移／IP）。
   - 雙軌位址：**硬體基底位址**（`HW 0x40000000`）+ **檔案位移**（`@0x0000`）。
   - 支援 `count`/`stride` 陣列、重複 `groups`（例如 `CH[0..3]`）、LE/BE 切換、`View`（`Hide RSVD`、`Bit Grid`）、**Pin Registers**（`Pin` / `Pinned Only`）、Reset/Baseline 差異比對，以及單鍵 **`Read-Only` / `Editing`** 切換 + Save As...

## UI/UX 與鍵盤快捷鍵

- **Paste Hex / Text Scratchpad**：點擊上方列的 **`Paste`**（或按 `Ctrl+Shift+V` / 執行 `Binsight: Paste Hex / Text`），貼上原始 Hex Dump、Intel HEX 或 UTF-8 文字，即時顯示位元組數，並可在全部 5 個分頁檢視，再透過 **`Save...`**（`Ctrl+S`）匯出為 `.bin` 或 Intel HEX（`.hex`）。
- **Global Baseline Diff**：在任一分頁開啟右上角 **`⋯`** 選單 → **`Compare Baseline...`**，與檔案或貼上的 Hex／文字比對，並在 **Hex Editor**、**Struct View** 與 **Registers** 高亮差異。
- **平滑內容縮放（`80%–150%`）**：以 **`⋯`** 選單滑桿（`step="1"`）或 `Ctrl+=` / `Ctrl+-` / `Ctrl+0` 調整內容縮放，頂部 HUD 列與控制項固定維持 `100%`。
- **跨分頁跳轉與返回**：點擊 **Registers**、**Struct View**、**Record Trace** 或 **Protocol Analyze** 中任何位移標記／連結，即可直接跳到 **Hex Editor** 的精確位元組範圍；點擊 **↩ Back**（或按 `Alt+←`）返回。
- **狀態持久化**：切換面板時會記住目前分頁、分割窗格寬度、縮放比例、已選 Schema、位移與篩選條件。
- **鍵盤導覽**：
  - `1` – `5`：切換 5 個檢測分頁。
  - `/` 或 `Ctrl+F`（`Cmd+F`）：聚焦目前分頁的搜尋或跳轉輸入框；`Esc` 失焦或關閉選單。
  - `Ctrl+Shift+V` / `Ctrl+S`：開啟 Paste Scratchpad／儲存編輯或 Scratchpad。
  - `↑` / `↓`：逐筆瀏覽 **Record Trace** 項目或 **Protocol Analyze** 封包（可跨頁）。
  - `←` / `→` / `↑` / `↓`：在 **Hex Editor** 移動游標（可無縫跨越 4 KB 分頁邊界）。

## VS Code 整合

- **Activity Bar 側邊欄（`[0x] Binsight`）**：瀏覽並開啟工作區的二進位／Hex 檔、工作區 `*.binsight.json`、**使用者全域 Schema**（`~/.config/binsight/schemas/`）與任何 `Schema Errors`。
- **直接開啟二進位與 HEX**：點擊任何 `.bin` / `.raw` / `.dat` / `.hex` 檔會直接以 Binsight 開啟（`CustomReadonlyEditorProvider`）；可透過精簡狀態列（`Binsight · <Mode>`）或 `Binsight: Reopen as Text` 快速切換檢視。
- **5 模式 Schema 熱重載**：點擊 **`Edit JSON`** 會在側邊編輯器開啟 `*.binsight.json`（具離線 IntelliSense）；存檔（`Ctrl+S`）後會廣播更新並於全部 5 個分頁熱重載。

## 離線打包與安裝

單一跨平台指令（打包 `.vsix` 並安裝至 VS Code）：

```bash
# Windows
python scripts/vsix.py install

# Linux / macOS
python3 scripts/vsix.py install
```

接著在 VS Code 執行 **Developer: Reload Window**（`Ctrl+Shift+P`）。

## 獨立 CLI 與 MCP Server（不依賴 VS Code）

Binsight 提供獨立、零相依的單一指令 CLI（`binsight`），內建 stdio **MCP Server**（`binsight mcp`），與核心引擎共用且完全不依賴 VS Code。全部 9 項操作（`diagnose`、`read`、`search`、`trace`、`protocol`、`context`、`diff`、`schemas`、`validate`）皆同時提供 CLI 子命令與 MCP 工具：

```bash
# Offline install (no VS Code or npm required; installs to ~/.local/share/binsight & ~/.local/bin/binsight)
python3 scripts/cli-pkg.py install

# Or package an offline npm tarball (binsight-cli-0.1.0.tgz)
python3 scripts/cli-pkg.py package
# npm install -g ./binsight-cli-0.1.0.tgz
```

CLI 使用範例：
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

MCP 用戶端設定範例（跨版本升級皆穩定）：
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

### 共用使用者 Schema（VS Code + CLI + MCP）

放在下列位置的自訂 `*.binsight.json` 會在 VS Code、CLI 與 MCP 間自動被探索（優先序：工作區 > 使用者全域 > 內建）：
- `~/.config/binsight/schemas/`（或 `$XDG_CONFIG_HOME/binsight/schemas`，Windows 為 `%APPDATA%\binsight\schemas`）
- `BINSIGHT_SCHEMA_PATH` 列出的任何額外目錄（POSIX 以 `:` 分隔，Windows 以 `;` 分隔）

### 離線 Schema 匯入腳本（CSV / CMSIS-SVD / C Header）

使用獨立的零相依轉換腳本（不包進 VSIX 與 `binsight-cli`），直接把既有暫存器表或 C struct 標頭檔轉成通過嚴格驗證的 Schema 1.0 檔案：

```bash
node scripts/import-schema.js regs.csv --base-address 0x40010000 --out reg-my-ip.binsight.json --strict
node scripts/import-schema.js soc.svd --peripheral SPI0 --out reg-spi0.binsight.json --strict
node scripts/import-schema.js soc.svd --out-dir ~/.config/binsight/schemas --strict
node scripts/import-schema.js telemetry.h --struct TelemetryHeader --out struct-telemetry.binsight.json --strict
```

## 驗證與 AI 接續開發

```bash
python3 scripts/verify-all.py      # 完整驗證：24 項後端／CLI／MCP 測試、Webview、匯入腳本、VSIX 與 CLI 打包＋E2E MCP 實測
npm test                           # Backend/CLI/MCP + Webview frontend checks
python3 scripts/vsix.py package    # Rebuild binsight-0.1.0.vsix
python3 scripts/cli-pkg.py package # Rebuild binsight-cli-0.1.0.tgz
```

架構細節、Schema 治理與開發規則請見 [AGENTS.md](AGENTS.md)、[docs/SPEC.md](docs/SPEC.md)、[docs/SCHEMA_GUIDE.md](docs/SCHEMA_GUIDE.md) 與 [docs/AI_SCHEMA_AUTHORING.md](docs/AI_SCHEMA_AUTHORING.md)。

## 貢獻者

- [@cy023](https://github.com/cy023)：作者與維護者
- **Antigravity**（Google DeepMind）：架構設計、實作、測試與文件協作（以 `Co-authored-by` 標註於 commit）
