# Binsight 系統架構與格式規格書

> **定位**：零依賴、完全離線的硬體暫存器、結構、大檔分頁與通訊協定二進位檢測工具（VS Code Custom Editor + 獨立 CLI / stdio MCP Server）。

---

## 1. 系統分層與雙產物邊界

```text
src/core/      純 Node.js 核心引擎（零 vscode 相依；VSIX 與 binsight-cli 共用）
src/cli/       獨立 CLI、AI 診斷與 stdio MCP Server（僅進 binsight-cli，排除於 VSIX）
src/vscode/    VS Code Extension Host 層（僅進 VSIX，排除於 binsight-cli）
media/         零框架 Vanilla HTML/CSS/JS 五模式前端（載入 src/core/codec.js）
schemas/       2 份離線 JSON Schema 驗證檔 + 10 份內建模式範本（雙產物共用）
```

- **前端五模式高度隔離**：`media/core.js` 與 `media/main.js` 集中處理全域廣播（`schemasLoaded`、`baselineLoaded`、`baselineCleared`、`workingCopySynced`）與頂部 HUD（Baseline Diff、UI Zoom `80%–150%` 內容區獨立縮放、Paste Scratchpad、`#pill-mode-status`），五個模式透過標準 Hook（`onActivate`、`onSave`、`onZoomChange`、`getStatusPill`、`openWithSchema`）與獨立樣式表（`base.css`、`modes.css`、`hex.css`、`trace-protocol.css`、`registers.css`、`components.css`）解耦；`Struct View` 與 `Registers` 分離使用專屬 `readStructSlice` / `readSegmentSlice` IPC 通道。
- **單一解碼核心（Isomorphic Codec）**：`src/core/codec.js` 同時匯出 CommonJS 與 `window.BinsightMath`，確保 Webview、CLI 與 MCP 對 `ascii`、IEEE-754 float16/32/64、`Q-format`、`formula`（CSP 安全遞迴下降直譯器）、`enum` 與 bitfield 解碼結果完全一致。
- **非同步大檔掃描**：`src/core/asyncScanner.js` + `src/core/scanWorker.js` 以 Node.js 內建 `worker_threads` 將 ≥ 4 MB 檔案的搜尋、Baseline Diff、Record Trace、Protocol 掃描與位元組統計移出主執行緒，並支援 `PieceTable` 序列化與 `AbortSignal` 取消。
- **安全預設值**：
  - Hex Editor 與 Registers 預設**嚴格唯讀**；Paste Scratchpad 與 `.hex` 文字檔存檔自動導向 `Save As...`，不覆寫 `/tmp` 暫存檔。
  - 工作區 AI Plugin（`binsight-ai.js` / `.binsight/ai-plugin.js`）預設封鎖，僅在明確傳入 `--allow-plugins`、`allowPlugins: true` 或 `BINSIGHT_ALLOW_PLUGINS=1` 時載入。

---

## 2. 五大檢視模式與對應範例

| 模式 (`mode`) | 適用場景 | 核心能力 | 範例檔案 (`samples/`) |
| :--- | :--- | :--- | :--- |
| **Hex Editor** | 原始記憶體位元組檢視與修補 | 虛擬捲動（1–128 B/行）、11 型別 Data Inspector（雙擊編修）、萬用字元／數值搜尋、範圍跳轉（`0x100..0x1FF` / `0x100+64`）、`PieceTable` 200 步 Undo/Redo 與 `.bak` 備份、Baseline Diff | 任意 `.bin` / `.raw` / `.dat` / `.hex` |
| **Struct View** (`struct-view`) | 固定大小韌體標頭、設定與遙測結構 | 單行條列清單、LE/BE 即時切換、表頭拖曳欄寬、欄位級 Baseline Diff | `struct-telemetry.bin`、`struct-telemetry-modified.hex` |
| **Record Trace** (`record-trace`) | 64 MB+ 分頁 Trace / Ring Buffer | `blockSize` 與 `entrySize` 對齊自動跳過 Padding、Discriminator 多型別切換、後端分頁、空槽隱藏與異常規則跳轉 | `trace-storage-72b-8k.bin` |
| **Protocol Analyze** (`protocol-analyze`) | 變長通訊協定封包流（如 UFS UPIU + SCSI CDB） | 256 KB 預讀視窗掃描（上限 50,000 筆）、32-bit 規格方塊圖、`subVariants` 展開、宣告式 `payloadSchemas` 與異常篩選 | `protocol-ufs-upiu.bin` |
| **Registers** (`registers`) | 硬體 IP 暫存器傾印、PMIC、感測器與多區段 Layout | 雙軌位址（HW Base + File Offset）、陣列展開（`count`/`stride`）、群組篩選、Pin 置頂、Bit Grid、偏離 Reset/Baseline 高亮與選配多區段 Layout | `reg-dma-engine.bin` |

---

## 3. Schema 與跨工具探索機制

- **檔案格式**：
  - 單一模式定義：`*.binsight.json`（離線驗證：`schemas/binsight-regmap.schema.json`），嚴格限定 `mode` 為 `struct-view`、`record-trace`、`protocol-analyze`、`registers` 四者之一。
  - 多區段佈局：`*.binsight-layout.json`（離線驗證：`schemas/binsight-layout.schema.json`）。
- **跨工具優先序（VS Code、CLI、MCP 共用）**：
  1. 工作區／目標檔案鄰近目錄（往上兩層內）
  2. 使用者全域目錄：`BINSIGHT_SCHEMA_PATH`（POSIX 以 `:`、Windows 以 `;` 分隔）與 `~/.config/binsight/schemas/`（Windows：`%APPDATA%\binsight\schemas`）
  3. 套件內建 `schemas/`（10 份範本）
- **VS Code 整合**：側邊欄同時列出工作區與使用者全域 Schema，提供 `Binsight: Create User Schema Template...`、`Binsight: Open User Schemas Folder`、`Binsight: Reopen Active File in Text Editor`，以及存檔 `*.binsight.json` 自動熱重載與動態右下角狀態列。
- **完整 Schema 規範與治理文件**：詳見 [docs/SCHEMA_GUIDE.md](./SCHEMA_GUIDE.md)（涵蓋四模式標準格式、三層管理策略、漸進式擴充模型與四層檢查規則）。

---

## 4. 獨立 CLI 與 MCP 介面（不依賴 VS Code）

單一指令 `binsight` 涵蓋全部 7 項操作與 stdio JSON-RPC MCP 模式（CLI 與 MCP 共用 `src/cli/actions.js`）：

| 子命令 | MCP 工具名稱 | 功能 |
| :--- | :--- | :--- |
| `binsight diagnose <file>` | `binsight_diagnose` | 自動匹配 Schema/Layout、以共用 Codec 解碼、異常摘要、位元組統計與可選 `--flow` 時間軸 |
| `binsight read <file>` | `binsight_read_hex` | 讀取指定 Offset 與長度的 Hex + ASCII 切片 |
| `binsight search <file> <query>` | `binsight_search` | 搜尋 Hex（支援 `??` 萬用字元）、文字或數值型別 |
| `binsight trace <file> --schema <id>` | `binsight_query_trace` | 分頁查詢 Record Trace 或篩選異常／區塊 |
| `binsight protocol <file> --schema <id>` | `binsight_scan_protocol` | 掃描協定封包流與異常封包 |
| `binsight diff <target> <baseline>` | `binsight_diff_baseline` | 雙檔差異位元組數與連續差異區間 |
| `binsight schemas [--show-dirs]` | `binsight_list_schemas` | 列出內建、使用者全域與工作區可用 Schema |
| `binsight mcp` | — | 啟動 stdio JSON-RPC MCP Server |

---

## 5. 打包、安裝與驗證指令

```bash
python3 scripts/verify-all.py      # 完整驗證：19 項後端/CLI/MCP/安全/Worker 測試 + Webview 測試 + 雙打包邊界 + E2E 實測
python3 scripts/vsix.py package    # 打包 binsight-<ver>.vsix（僅含 src/core, src/vscode, media, schemas, resources）
python3 scripts/vsix.py install    # 打包並安裝至 VS Code
python3 scripts/cli-pkg.py package # 打包 binsight-cli-<ver>.tgz（僅含 src/core, src/cli, schemas，零 vscode 相依）
python3 scripts/cli-pkg.py install # 免 VS Code / 免 npm 安裝至 ~/.local/share/binsight 與 ~/.local/bin/binsight
```
