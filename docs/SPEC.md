# Binsight 系統架構與格式規格書

> **定位**：零依賴、完全離線的硬體暫存器、結構、大檔分頁與通訊協定二進位檢測工具（VS Code Custom Editor + 獨立 CLI / stdio MCP Server）。

---

## 1. 系統分層與雙產物邊界

```text
src/core/      純 Node.js 核心引擎（零 vscode 相依；VSIX 與 binsight-cli 共用）
src/cli/       獨立 CLI、AI 診斷與 stdio MCP Server（僅進 binsight-cli，排除於 VSIX）
src/vscode/    VS Code Extension Host 層（僅進 VSIX，排除於 binsight-cli）
media/         零框架 Vanilla HTML/CSS/JS 五模式前端（載入同構 src/core/codec.js + src/core/rules.js）
schemas/       1 份離線 JSON Schema 1.0 驗證檔 + 4 份內建模式範本（每模式 1 份，雙產物共用）
```

- **前端五模式高度隔離**：`media/core.js` 與 `media/main.js` 集中處理全域廣播（`schemasLoaded`、`baselineLoaded`、`baselineCleared`、`workingCopySynced`）與頂部 HUD（Baseline Diff、UI Zoom `80%–150%` 內容區獨立縮放、Paste Scratchpad、`#pill-mode-status`），五個模式透過標準 Hook（`onActivate`、`onSave`、`onZoomChange`、`getStatusPill`、`openWithSchema`）與獨立樣式表（`base.css`、`modes.css`、`hex.css`、`trace-protocol.css`、`registers.css`、`components.css`）解耦；`Struct View` 與 `Registers` 分離使用專屬 `readStructSlice` / `readSegmentSlice` IPC 通道。
- **單一同構核心（Isomorphic Codec & Rules）**：`src/core/codec.js`（`window.BinsightMath`）與 `src/core/rules.js`（`window.BinsightRules`）同時匯出 CommonJS 與 Webview 全域物件，確保 Webview 五大模式、CLI 與 MCP 對欄位解碼、型別還原、工程換算與欄位級異常標示完全一致，並由 `rules.js` 統一管理協定 `subVariant` / `payloadRef` 解析。
- **非同步大檔掃描**：`src/core/asyncScanner.js` + `src/core/scanWorker.js` 以 Node.js 內建 `worker_threads` 將 ≥ 4 MB 檔案的搜尋、Baseline Diff、Record Trace、Protocol 掃描與位元組統計移出主執行緒，並支援 `PieceTable` 序列化與 `AbortSignal` 取消。
- **安全預設值**：
  - Hex Editor 與 Registers 預設**嚴格唯讀**；Paste Scratchpad 與 `.hex` 文字檔存檔自動導向 `Save As...`，不覆寫 `/tmp` 暫存檔。
  - **零動態腳本執行**：所有欄位換算與異常判斷皆採純宣告式 JSON 與 `codec.js` CSP 安全直譯器，不在執行期載入外部／工作區 JS 外掛。

---

## 2. 五大檢視模式與對應範例

| 模式 (`mode`) | 適用場景 | 核心能力 | 範例檔案 (`samples/`) |
| :--- | :--- | :--- | :--- |
| **Hex Editor** | 原始記憶體位元組檢視與修補 | 虛擬捲動（1–128 B/行）、11 型別 Data Inspector（雙擊編修）、萬用字元／數值搜尋、範圍跳轉（`0x100..0x1FF` / `0x100+64`）、`PieceTable` 200 步 Undo/Redo 與 `.bak` 備份、Baseline Diff、Schema Overlay（含異常 byte 高亮） | 任意 `.bin` / `.raw` / `.dat` / `.hex` |
| **Struct View** (`struct-view`) | 固定大小韌體標頭、設定與遙測結構 | 單行條列清單、LE/BE 即時切換、表頭拖曳欄寬、欄位級 Baseline Diff、欄位級異常高亮與 `Anomalies` 篩選 | `struct-telemetry.bin`、`struct-telemetry-modified.hex` |
| **Record Trace** (`record-trace`) | 64 MB+ 分頁 Trace / Ring Buffer | `blockSize` 與 `entrySize` 對齊自動跳過 Padding、Discriminator 多型別切換、後端分頁、空槽隱藏、異常規則跳轉與 Detail 面板異常欄位高亮 | `trace-storage-72b-8k.bin` |
| **Protocol Analyze** (`protocol-analyze`) | 變長通訊協定封包流（如 UFS UPIU + SCSI CDB） | 256 KB 預讀視窗掃描（上限 50,000 筆）、32-bit 規格方塊圖（異常格高亮）、`subVariants` 展開、宣告式 `payloadSchemas`（Payload 異常列高亮）與異常篩選 | `protocol-ufs-upiu.bin` |
| **Registers** (`registers`) | 硬體 IP 暫存器傾印與多區段檢視 | 雙軌位址（HW Base + File Offset）、陣列展開（`count`/`stride`）、群組篩選、手動 `+ Segment`、Pin 置頂、Bit Grid（異常位元格高亮＋編輯即時重評）、偏離 Reset/Baseline/Anomalies 篩選 | `reg-dma-engine.bin` |

---

## 3. Schema 與跨工具探索機制

- **檔案格式（Schema 1.0）**：
  - 單一標準格式：`*.binsight.json`（離線驗證：`schemas/binsight.schema.json`），嚴格限定 `mode` 為 `struct-view`、`record-trace`、`protocol-analyze`、`registers` 四者之一，未知欄位視為 Error（僅開放 `x-*` 客製前綴），所有欄位／暫存器重疊預設為 Error（須顯式 `allowOverlap: true` 豁免）。
  - 宣告式異常規則：支援欄位 inline `expect`（正常範圍契約：`eq`/`min`/`max`/`in`）與 inline `rules[]`，以及外層 `rules[]`（含 CSP 安全 `when` 表達式、`REG.FIELD` 跨暫存器語法、`highlightFields` 精準歸屬、`useEngineered` 工程值比對與 `{Field}` 訊息插值），涵蓋全 5 種檢視模式與 CLI/MCP `diagnose`。
- **跨工具優先序與匹配（VS Code、CLI、MCP 共用）**：
  1. 工作區／目標檔案鄰近目錄（往上兩層內）
  2. 使用者全域目錄：`BINSIGHT_SCHEMA_PATH`（POSIX 以 `:`、Windows 以 `;` 分隔）與 `~/.config/binsight/schemas/`（Windows：`%APPDATA%\binsight\schemas`）
  3. 套件內建 `schemas/`（4 份核心範本，每模式 1 份）
  - 跨層同 `id` 依高優先層覆寫、同層重複 `id` 報 Warning；匹配優先序為 **`match.magic` > `match.filePatterns` > 檔名 Token**，無命中則預設開啟 **Hex Editor**。
- **VS Code 與 CLI 驗證**：VS Code 於開啟／存檔 `*.binsight.json` 時透過 `src/vscode/schemaDiagnostics.js` 即時標註語意錯誤至 Problems 面板，側邊欄同步列出 `Schema Errors`；CLI 提供 `binsight schemas validate [paths...] [--strict]` 與 `binsight schemas --verbose`。
- **完整 Schema 規範與治理文件**：詳見 [docs/SCHEMA_GUIDE.md](./SCHEMA_GUIDE.md)。

---

## 4. 獨立 CLI 與 MCP 介面（不依賴 VS Code）

單一指令 `binsight` 涵蓋全部 9 項操作與 stdio JSON-RPC MCP 模式（CLI 與 MCP 共用 `src/cli/actions.js`）：

| 子命令 | MCP 工具名稱 | 功能 |
| :--- | :--- | :--- |
| `binsight diagnose <file>` | `binsight_diagnose` | 自動匹配 Schema、以共用 Codec 解碼、異常摘要、Trace Wrap-around/延遲統計、Protocol 交易配對與可選 `--flow` |
| `binsight read <file>` | `binsight_read_hex` | 讀取指定 Offset 與長度的 Hex + ASCII 切片 |
| `binsight search <file> <query>` | `binsight_search` | 搜尋 Hex（支援 `??` 萬用字元）、文字或數值型別 |
| `binsight trace <file> --schema <id> [--analyze]` | `binsight_query_trace` | 分頁查詢解碼後的 Record Trace（預設省略 raw bytes 省 token，可選 Wrap-around／延遲分析） |
| `binsight protocol <file> --schema <id> [--correlate]` | `binsight_scan_protocol` | 掃描解碼後的協定封包流（預設省略 raw bytes，可選 `CMD↔DATA↔RESP` 交易配對） |
| `binsight context <file> [--index N \| --offset X]` | `binsight_context_window` | 取出異常封包／紀錄前後 `[before..target..after]` 的精簡解碼因果視窗 |
| `binsight diff <target> <baseline>` | `binsight_diff_baseline` | 雙檔差異位元組數與連續差異區間 |
| `binsight schemas [--show-dirs] [--verbose]` | `binsight_list_schemas` | 列出可用 Schema／載入錯誤 |
| `binsight schemas validate [path...] [--strict]` | `binsight_validate_schema` | 嚴格驗證磁碟 `*.binsight.json` 檔案／目錄或記憶體內 JSON 物件 |
| `binsight mcp` | — | 啟動 stdio JSON-RPC MCP Server（9 工具） |

---

## 5. 打包、安裝與驗證指令

```bash
python3 scripts/verify-all.py      # 完整驗證：24 項後端/CLI/MCP/驗證器/Worker 測試 + Webview 測試 + 雙打包邊界 + E2E 實測
python3 scripts/vsix.py package    # 打包 binsight-<ver>.vsix（僅含 src/core, src/vscode, media, schemas, resources）
python3 scripts/vsix.py install    # 打包並安裝至 VS Code
python3 scripts/cli-pkg.py package # 打包 binsight-cli-<ver>.tgz（僅含 src/core, src/cli, schemas，零 vscode 相依）
python3 scripts/cli-pkg.py install # 免 VS Code / 免 npm 安裝至 ~/.local/share/binsight 與 ~/.local/bin/binsight
```
