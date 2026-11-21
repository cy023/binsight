# Binsight 完整功能與 UI/UX 規格文件（現況基準）

> **版本**：v0.1.0  
> **文件目的**：完整記錄目前實作中的架構、UI/UX 控制項、互動組合、快捷鍵、Schema 格式、CLI 與 MCP 工具規格，作為後續討論下一步實作規格的基準文件。  
> **技術特性**：VS Code Extension（Node.js 後端）+ 離線 Webview（原生 HTML/CSS/JS），**零外部執行期依賴（Zero Runtime Dependencies）**。

---

## 1. 專案架構與檔案配置

| 層級 | 檔案路徑 | 職責說明 |
| :--- | :--- | :--- |
| **Extension 入口** | [package.json](file:///home/cy023/project/binsight/package.json) | 定義指令、Custom Editor、Explorer/Editor 右鍵選單、Sidebar View、JSON Schema 關聯 |
| | [src/extension.js](file:///home/cy023/project/binsight/src/extension.js) | `activate()`、Custom Editor Provider、Webview 建立與生命週期、Baseline / Schema / Layout / Paste IPC 路由、`*.binsight.json` 存檔熱重載 |
| | [src/sidebarProvider.js](file:///home/cy023/project/binsight/src/sidebarProvider.js) | Activity Bar 側邊欄樹狀視圖，掃描工作區（深度 3）的 Binary / Schema / Layout 檔案 |
| | [src/webviewHtml.js](file:///home/cy023/project/binsight/src/webviewHtml.js) | 載入 [webview.html](file:///home/cy023/project/binsight/media/webview.html)，注入 CSP Nonce、樣式、依序載入前端腳本與精簡版 `report`（自動剔除 `schemas[].sourceText` 以縮減體積） |
| **後端核心與掃描** | [src/binaryIo.js](file:///home/cy023/project/binsight/src/binaryIo.js) | 切片讀取（`readFileChunk`）、`.hex`/`.txt` 文字轉二進位快取、Intel HEX 解析、MD5/SHA-1/SHA-256、搜尋（`searchFilePattern`）、位元組統計/Entropy/CRC-32（`analyzeByteStats`）、雙檔 Diff（`scanBaselineDiffs`） |
| | [src/pieceTable.js](file:///home/cy023/project/binsight/src/pieceTable.js) | O(pieces) 記憶體編輯結構，支援 `insert`/`delete`/`overwrite`、200 步 Undo/Redo、原子覆寫存檔與 `.bak` 備份 |
| | [src/hexHandler.js](file:///home/cy023/project/binsight/src/hexHandler.js) | 處理 Hex Editor 的 `loadHexPage`、`hexEditOp`、`readBlockRange`、`findInBinary`、`saveBinaryInPlace`、`savePatchedBinaryAsNew` |
| | [src/registerParser.js](file:///home/cy023/project/binsight/src/registerParser.js) | 解析並驗證 4 種 Schema Mode 與 `*.binsight-layout.json`，讀取 `schemas/*.binsight.json` 內建範本 |
| | [src/configDiscovery.js](file:///home/cy023/project/binsight/src/configDiscovery.js) | 工作區設定探索、Layout 水合（`hydrateLayoutFromFile`）、依檔名自動匹配最佳 Mode/Schema |
| | [src/analyzer.js](file:///home/cy023/project/binsight/src/analyzer.js) | 統一門面：執行初始檔案分析並決定 `initialMode` 與初始資料 |
| | [src/recordTraceScanner.js](file:///home/cy023/project/binsight/src/recordTraceScanner.js) | `record-trace` 區塊對齊分頁掃描（支援 O(1) 無篩選直讀與 1MB 區塊掃描） |
| | [src/protocolScanner.js](file:///home/cy023/project/binsight/src/protocolScanner.js) | `protocol-analyze` 變長封包掃描（256KB Read-Ahead，單次最多掃描 50,000 筆封包） |
| | [src/rules.js](file:///home/cy023/project/binsight/src/rules.js) | 共用宣告式異常規則引擎（`evaluateEntryRules`） |
| **CLI / MCP / AI** | [src/diagnose.js](file:///home/cy023/project/binsight/src/diagnose.js) | AI/自動化診斷報告產生器，支援工作區外掛（`.binsight/ai-plugin.js`、`binsight-ai.js`） |
| | [src/cli.js](file:///home/cy023/project/binsight/src/cli.js) | 命令列介面 `binsight-cli` |
| | [src/mcpServer.js](file:///home/cy023/project/binsight/src/mcpServer.js) | MCP Server（提供 7 個工具給 AI Agent 呼叫） |
| **前端核心與樣式** | [media/webview.html](file:///home/cy023/project/binsight/media/webview.html) | 主畫面 DOM 結構、5 分頁工具列、右鍵選單、Modal（Paste、Shortcuts） |
| | [media/main.css](file:///home/cy023/project/binsight/media/main.css) | VS Code 主題變數整合、RWD、Hex 網格、Bitfield、Diagram、Toast 樣式 |
| | [media/core.js](file:///home/cy023/project/binsight/media/core.js) | Webview 狀態持久化（`vscode.setState`）、分頁切換、Jump-to-Hex、`↩ Back`、Toast、全域快捷鍵 |
| | [media/core/math.js](file:///home/cy023/project/binsight/media/core/math.js) | 64-bit BigInt 位元組讀寫、IEEE 754（16/32/64-bit）、Q-Format、CSP-safe 公式求值器 |
| | [media/core/ui.js](file:///home/cy023/project/binsight/media/core/ui.js) | Split Resizer、Zoom 縮放、Rule Hits 渲染、Anomaly Bar、Paste Modal |
| | [media/core/protocolRenderer.js](file:///home/cy023/project/binsight/media/core/protocolRenderer.js) | 32-bit 寬度規格方塊圖渲染與 `subVariants` 解析 |
| | | [media/main.js](file:///home/cy023/project/binsight/media/main.js) | 依 `report.initialMode` 初始化各 Mode，非預設分頁採延遲渲染（切換至該分頁 `onActivate()` 時才建構 DOM） |
| **五大視圖模組** | [media/modes/hex/](file:///home/cy023/project/binsight/media/modes/hex/index.js) | Hex Editor（拆分 `state.js`、`codec.js`、`render.js`、`actions.js`、`index.js`） |
| | [media/modes/structView.js](file:///home/cy023/project/binsight/media/modes/structView.js) | Struct View 視圖 |
| | [media/modes/recordTrace.js](file:///home/cy023/project/binsight/media/modes/recordTrace.js) | Record Trace 視圖 |
| | [media/modes/protocolAnalyze.js](file:///home/cy023/project/binsight/media/modes/protocolAnalyze.js) | Protocol Analyze 視圖 |
| | [media/modes/registers/](file:///home/cy023/project/binsight/media/modes/registers/index.js) | Registers 視圖（拆分 `state.js`、`render.js`、`index.js`） |

---

## 2. VS Code 整合與入口方式

### 2.1 開啟檔案的 4 種路徑
1. **左鍵直接開啟（Custom Editor）**：
   - `binsight.binaryPreview`（`priority: "default"`）綁定 `*.bin`、`*.raw`、`*.dat`、`*.hex`。
   - 在檔案總管點擊上述副檔名時直接以 Binsight Webview 開啟。
2. **右鍵選單開啟**：
   - `explorer/context`（`navigation@10`）與 `editor/title/context`（`1_modification`）註冊指令 `binsight.inspectFile`，顯示名稱為 **`Open with Binsight`**（[package.json](file:///home/cy023/project/binsight/package.json#L34-L38)）。
3. **Activity Bar 側邊欄（`BinsightSidebarProvider`）**：
   - 顯示工作區內（掃描深度最多 3 層，略過 `.` 開頭目錄與 `node_modules`）的：
     - `Open Binary / Hex File...`（開啟檔案挑選器）
     - `Inspect Pasted Hex / Text...`（直接貼上 Hex 或純文字建立暫存檔開啟）
     - `Binary / Hex Files (.bin / .raw / .dat / .hex)` 清單
     - `Schemas (*.binsight.json)` 清單（點擊以 VS Code 編輯器開啟）
     - `Layout Profiles (*.binsight-layout.json)` 清單（點擊以 VS Code 編輯器開啟）
   - 支援標題列重新整理按鈕（`binsight.refreshSidebar`）。
4. **Command Palette 指令**：
   - `Binsight: Open with Binsight`（`binsight.inspectFile`）
   - `Binsight: Inspect Active File`（`binsight.inspectActiveFile`，可對目前開啟中的文字/二進位分頁直接檢測）
   - `Binsight: Inspect Pasted Hex / Text`（`binsight.inspectPastedHex`）
   - `Binsight: Refresh Binsight Explorer`（`binsight.refreshSidebar`）

### 2.2 智慧自動匹配與熱重載
* **自動匹配邏輯**（`matchBestConfigForFile`）：
  1. 先比對檔名與工作區 `*.binsight-layout.json` 檔名（完全相同或前綴包含）→ 若符合，進入 `registers` 模式並載入所有區段。
  2. 否則以檔名拆詞比對所有工作區及內建 `*.binsight.json` 的名稱與描述；未匹配時預設進入 `hex-editor`（並於前端預設顯示 `tab-hex`）。
* **`.hex` / `.txt` 透明解碼**：`resolveBinaryPath()` 支援 Intel HEX（含 `0x00`/`0x01`/`0x02`/`0x04` 記錄）與自由格式 Hex Dump（可含 `0x` 前綴、`//` 或 `#` 註解、位址前綴 `0x0000:`），並依 `mtimeMs` 快取解碼後的暫存 `.bin`。
* **Schema 熱重載**：編輯並儲存任意 `*.binsight.json` 時，`onDidSaveTextDocument` 會即時驗證並推送 `schemasLoaded` 至開啟中的 Binsight 面板刷新解碼結果；若格式有誤則跳出警告。

---

## 3. 全域 HUD 與跨分頁共用功能

### 3.1 頂部 HUD 列（`.hud-bar`）
* **左側分頁列（`tab-btn`）**：
  1. `Hex Editor`（預設 `active`，快捷鍵 `1`）
  2. `Struct View`（快捷鍵 `2`）
  3. `Record Trace`（快捷鍵 `3`）
  4. `Protocol Analyze`（快捷鍵 `4`）
  5. `Registers`（快捷鍵 `5`）
  - 含未儲存修改的分頁會顯示 `.dirty` 標記。
* **中央檔名與狀態徽章**：顯示 `fileName`、`formattedSize`、載入 Baseline 時顯示 `baseline-chip`、Register 編輯狀態徽章 `pill-mode-status`。
* **右側功能區（`.hud-right`）**：
  - `✕ Clear Diff`（有載入 Baseline 時顯示）
  - `?` 按鈕：開啟 **Keyboard Shortcuts** 快捷鍵總覽視窗
  - **`⋯` Overflow 選單**：
    - `Paste Hex / Text...`：將剪貼簿或輸入的 Hex / UTF-8 純文字重新載入全 5 個分頁（建立暫存 `.bin`，關閉面板時自動清除）。
    - `Compare Baseline...`：選擇本地檔案或貼上 Hex / Text 作為 Golden Baseline 進行雙檔比對。
    - `UI Zoom`：`60%`–`200%`（`5%` 步進滑桿 + `−`/`+` 微調 + 一鍵重置百分比膠囊，同步支援 `Ctrl+=` / `Ctrl+-` / `Ctrl+0`）。
    - `Keyboard Shortcuts (?)`：同 `?` 按鈕。

### 3.2 跨分頁聯動與狀態持久化
* **Jump to Hex Editor**：在 `Struct View`、`Record Trace`、`Protocol Analyze`、`Registers` 點擊任何帶有 `@0x...` 的位址連結（`data-jump-file-offset`），會自動切換至 `Hex Editor`、捲動到該 Offset 並選取對應位元組長度。
* **`↩ Back` 返回**：從其他分頁跳轉進入 `Hex Editor` 後，工具列左側會出現 `↩ <原分頁名稱>` 按鈕，點擊或按 `Alt+←` 可返回原分頁。
* **狀態持久化（`vscode.setState()`）**：記憶當前分頁 `activeTab`、UI Zoom `uiScale`、Split Resizer 拖曳寬度 `splits`、以及各模式獨立的 Schema / Offset / Endianness / Filter / BytesPerRow / GroupSize / Inspector 開關狀態。

### 3.3 全域快捷鍵一覽
| 快捷鍵 | 作用範圍 | 功能 |
| :--- | :--- | :--- |
| `1` – `5` | 全域（非輸入框焦點） | 切換對應分頁 |
| `/` 或 `Ctrl+F` | 全域 | 聚焦目前分頁的主要搜尋／跳轉輸入框 |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | 全域 | UI Zoom 放大 / 縮小 / 重置 100% |
| `?` | 全域（非輸入框焦點） | 開啟快捷鍵說明視窗 |
| `Esc` | 全域 | 關閉 Modal / 右鍵選單 / Toolbar 下拉選單，或使輸入框失焦 |
| `Alt+←` | Hex Editor | 從其他分頁跳轉過來時，返回來源分頁 |

---

## 4. 五大視圖模式：完整功能與 UI/UX 操作組合

### 4.1 Hex Editor（`tab-hex`）

#### 版面結構
* **工具列（`.hex-toolbar`）**：位於 `.hex-workspace` 上方，分左右兩區（導覽／跳轉／搜尋靠左；編輯開關／Undo／Redo／Diff／Inspector 靠右），切換 Inspector 不影響工具列排版。
* **主區域（`.hex-main`）**：（有未儲存修改時顯示）Edit Banner → 表頭與 Hex/ASCII 虛擬捲動網格（`.hex-grid-wrap`）+ 右側比例捲軸（`#hex-scrollbar`）→ 底部狀態列（`#hex-status-bar`）。
* **右側面板（`#hex-inspector`）**：可透過 `Inspector` 按鈕或 `i` 鍵開關的 Data Inspector 面板。
* **底部摺疊區（`#hash-box`）**：可收合的 File Hashes（`MD5`、`SHA-1`、`SHA-256`，單鍵 `COPY`；檔案超過 `64 MB` 時自動略過以維持秒開效能）。

#### 工具列控制項與互動組合
1. **檢視與導覽群組**：
   - `↩ Back`（僅跨分頁跳轉後出現）
   - `#page-indicator`：顯示目前可視範圍（如 `0x00000000 .. 0x0000018F`）
   - `View ▾` 下拉選單：
     - `Bytes/Row`（`1`–`128`，預設 `16`）：調整每列位元組數；表頭與內容共用水平捲動容器 `.hex-grid-scroll`，設定較大值（如 `72`）時可水平捲動完整檢視，右側垂直捲軸保持固定。
     - `Group`（`1 B` / `2 B` / `4 B` / `8 B`）：控制 Hex 欄位群組空白間隔。
     - `Schema` 與 `Base`：選擇 `*.binsight.json` 並指定基底 Offset（如 `0x0000`），在 Hex/ASCII 網格上以彩色底線標示欄位範圍（`schema-hit`），Hover 顯示欄位名稱；另提供 **`Open in <Mode> ↗`** 按鈕一鍵帶入 Schema 與 Base 跳轉至對應分頁解析。
   - `Inspector` 按鈕（快捷鍵 `i`）：切換右側 Data Inspector 面板。
2. **位址跳轉與範圍選取群組（`#jump-input` + `Go`）**：
   - 支援單點跳轉與範圍選取語法（`parseJumpOrRangeExpression`）：
     - 十六進位 / 十進位：`0x100`、`256`
     - 相對位移：`+0x20`、`-16`（相對於目前選取游標 `selStartAbs`）
     - 百分比：`50%`
     - 區間選取：`0x100..0x1FF`（起訖位址）或 `0x100+64`（起始位址 + 長度）；按 `Ctrl+Shift+G` 或點擊底部狀態列 `Sel: N B` 可自動預填 `<游標>+`。
   - 按 `Enter` 或點擊 `Go` 跳轉／選取；快捷鍵 `Ctrl+G` 快速聚焦。
3. **搜尋群組（`#hex-find-input` + `Find`）**：
   - **Hex / Text 整合自動判斷**（`inferFindQueryAndMode`）：
     - 輸入 `DE AD BE EF`、`0x1234`、`DE ?? EF`（含 `??` 萬用字元）或純偶數長度 Hex 字串 → 自動以 **Hex 模式**搜尋。
     - 輸入一般文字（如 `Hello`）或以引號包裹（如 `"dead"`、`"42"`）或 `text:...` 前綴 → 以 **Text 模式**搜尋。
   - **預設 Highlight All + 當前命中標註**：每次搜尋都會高亮所有符合位置（`.search-hit`，上限 2000 筆），並以顯著色塊與外框（`.search-hit-current`）標註當前跳轉的匹配項。
   - **前後切換互動**：
     - 下一筆：`Enter`（搜尋框內）、`F3`、點擊 `Find`
     - 上一筆：`Shift+Enter`（搜尋框內）、`Shift+F3`、`Shift+Click` 點擊 `Find`
4. **編輯與復原群組**：
   - **單擊 Edit 切換鈕（嚴格唯讀）**：`#btn-hex-edit-toggle`（`Read-Only` ↔ `Editing`，快捷鍵 `Insert` 切換）；`Read-Only` 模式下封鎖直接輸入、貼上、刪除與 Inspector 雙擊修改並顯示提醒。
   - **欄位自動切換輸入模式**：點擊 Hex 欄自動切為 `Hex Nibbles`，點擊 ASCII 欄自動切為 `ASCII Text`（亦可用 `Tab` 切換）。
   - **寫入與刪除行為**：
     - 在 `Editing` 模式下直接輸入 Hex Nibbles、ASCII 文字、或 `Ctrl+V` 貼上，一律採用 **覆寫（Overwrite）**，避免意外位移後方 Offset。
     - 在 `Editing` 模式下按 `Delete` / `Backspace` 可直接刪除選取或游標前一位元組。
   - **Undo / Redo**：工具列於有歷史紀錄或修改時顯示 `Undo`（`Ctrl+Z`）與 `Redo`（`Ctrl+Y` / `Ctrl+Shift+Z`），後端由 `PieceTable` 支援最多 200 步操作。
   - **Edit Banner（`#hex-edit-banner`）**：僅於實際有未儲存修改（`isDirty`）時顯示，避免切換模式時推擠畫面，提供 `Discard`、`Save (Ctrl+S)` 與 `Save As...`。
5. **Baseline Diff 群組（`#hex-diff-bar`）**：
   - 載入 Baseline 後顯示總差異位元組數徽章與 `◀ Diff` / `Diff ▶` 跨區段跳轉按鈕；網格中差異位元組以紅底標示，Hover 顯示原值與現值對照。

#### 網格互動與右鍵選單
* **滑鼠選取**：點擊選取單一 byte、拖曳選取連續範圍、`Shift+Click` 延伸選取、`Ctrl+A` 全選可視範圍。
* **鍵盤導覽**：`↑`/`↓`/`←`/`→` 移動游標（自動跨頁）、`Shift+方向鍵` 擴展選取、`PgUp`/`PgDn`/`Home`/`End`（`Ctrl+Home` / `Ctrl+End` 跳至檔頭/檔尾）。
* **視覺輔助**：
  - Hex ↔ ASCII 分隔線、偶數列淡斑馬紋、滑鼠 Hover 時 Hex 與 ASCII 對應 byte 同步高亮（`.hover-sync`）。
  - 依位元組屬性著色（`byte-zero`、`byte-ff`、`byte-ascii`、`byte-ctrl`）。
* **右鍵選單（`#hex-context-menu`）**：
  - 兩模式顯示一致項目，唯讀模式下不支援的編輯項目反灰停用：
    - `Copy Hex` / `Copy ASCII`（依游標所在欄位自動切換；支援超過單頁 16KB 的選取區段，透過 `readBlockRange` 安全讀取最多 4 MB；快捷鍵 `c` / `Ctrl+C`）
    - `Paste`（`Ctrl+V`，唯讀模式下停用）
    - `Delete`（`Del`，唯讀模式下停用）

#### 右側 Data Inspector（`#hex-inspector`）
* 支援切換 `LE`（Little-Endian）/ `BE`（Big-Endian）。
* 即時解碼游標處最多 16 bytes，支援 11 種型別：`uint8`、`int8`、`uint16`、`int16`、`uint32`、`int32`、`uint64`、`int64`、`float32`、`Binary`（`0000 0000`）、`ASCII`。
* **互動**：單擊任一列即可複製數值；**雙擊可編輯列**（點狀底線提示）可直接在欄位內修改數值並以覆寫方式寫回檔案。

#### 底部狀態列（`#hex-status-bar`）
* 即時顯示：`Offset: 0x... (十進位)` · `Sel: N B` · `0xXX | Dec | Binary` · `Read-Only / Edit (Hex/Text · Modified)` · `檔案總大小`。

---

### 4.2 Struct View（`tab-struct-view`）
* **工具列**：Schema 選單（`struct-view`）、Base Offset 輸入框、Endianness 單擊切換鈕（`LE` / `BE`）、`Edit JSON`、Member 關鍵字篩選框。
* **內容區**：單行條列清單顯示 `Offset`（可點擊 `@0x....` 跳轉連結，相對位移於 Tooltip 顯示）、`Size`、`Member`、`Raw Hex`、`Decoded Value`、`Description`；所有欄位表頭支援**左右拖曳調整欄寬**（雙擊重置）並持久化記憶。
* **Diff 支援**：載入 Baseline 時自動比對每個欄位的 `Raw Hex` 與 `Decoded Value`，差異列以高亮與 `diff-badge` 顯示前後值。
* **空狀態引導**：無定義欄位或搜尋無結果時顯示操作按鈕（`Edit Schema JSON` / `Open Hex Editor` / `Clear Filter`）。

---

### 4.3 Record Trace（`tab-record-trace`）
* **工具列**：
  - Schema 選單（`record-trace`）+ `Edit JSON`
  - Start Offset 輸入框
  - Type 篩選（依 `discriminator` + `variants` 產生）
  - `View ▾`（`Hide Empty`、`Edit JSON`）
  - `Anomalies` 核取方塊（僅顯示觸發 `rules` 異常的項目）
  - `Block` 輸入框（直接跳轉／過濾指定 Block 編號）
  - 幾何資訊徽章（如 `8192B blk · 72B`）與異常統計列（`◀ Err` / `Err ▶` 跨頁跳轉）
  - 分頁控制（每頁 100 筆，後端支援 64MB+ 區塊對齊略過 Padding）；主清單欄位支援**左右拖曳調整欄寬**（雙擊重置）
* **主從分割視圖**：
  - 預設全寬緊湊清單；點擊任一 Entry 後於右側展開明細面板（可拖曳中線調整寬度並記憶）。
  - 右側明細顯示：Rule Hits 警告框、所有欄位解碼值（單一可點擊 `@0x...` 跳轉 Hex，相對位移於 Tooltip 顯示）、以及支援 `embeddedProtocol`（在 Record Entry 內嵌渲染 32-bit 協定方塊圖，例如在 Trace Entry 中直接解析 UFS UPIU）。

---

### 4.4 Protocol Analyze（`tab-protocol-analyze`）
* **工具列**：
  - Schema 選單（`protocol-analyze`）+ `Edit JSON`
  - Start Offset 輸入框
  - Packet Type 篩選、`Anomalies` 篩選、`Hide Reserved`（隱藏保留位元）、`Show Details`
  - `Packet #` 跳轉輸入框、異常統計列（`◀ Err` / `Err ▶`）
  - 欄位名稱搜尋（`proto-field-search`）：高亮規格方塊圖中符合名稱的欄位
  - 分頁控制（每頁 100 筆，單次最高掃描 50,000 筆變長封包）
* **50/50 分割視圖**：
  - 左側：封包清單（Index、File Offset、Type、長度/EHS/DataSeg、Task Tag、LUN、異常標記）。
  - 右側：**32-bit 寬度規格方塊圖**（`renderProtocolSpecDiagram`）：
    - 依 `subVariants` 動態展開次結構（例如 `COMMAND UPIU` 依 `CDB[0]` 展開 15 種 SCSI CDB 定義）。
    - 點擊方塊圖中的位元欄位可查看詳細解碼（Hex / Dec / Bin / Enum / 工程單位 / Bit Range）並支援跳轉至 Hex Editor。
    - 支援宣告式 `payloadSchemas`（依固定匹配或 `byByte` 對應解碼 Payload，如 Sense Data / UFS Descriptors）+ 可摺疊 Raw Payload Hex/ASCII 檢視。

---

### 4.5 Registers（`tab-registers`）
* **工具列**：
  - `+ Segment` 新增區段、`Tools ▾`（`Layout` 下拉選單、`Open` / `Save`、`Export .txt`）、`View ▾`（`Hide RSVD`、`Bit Grid`）
  - `Pinned Only`、單擊切換鈕 `Read-Only` / `Editing`（`#btn-reg-edit-toggle`）
  - Diff 篩選：`All` / `Non-Reset Only` / `Baseline Diff Only` / `Both Diffs`
  - Search 篩選（暫存器或位元欄位名稱）
* **多區段與雙軌位址**：
  - Quick Segment Nav Bar 快速跳轉區段。
  - 每個區段卡片支援獨立編輯：Label、File Offset、HW Base Address（自動計算每個 Register 的 HW Addr 與 File Offset）、Schema 選單（支援 `Load *.binsight.json File...`）、Endianness（`LE`/`BE`）、`Edit JSON` 熱重載、`Reload`、刪除區段。
* **暫存器與 Bitfield 互動**：
  - 支援 `count` / `stride` 陣列展開與 `groups` 通道篩選。
  - **Pin 釘選**：常用暫存器可釘選置頂並搭配 `Pinned Only` 專注檢視。
  - **數值檢視與編輯**：點擊數值膠囊循環切換格式；切換為 `Editing`（`#btn-reg-edit-toggle`）時可點擊 Bit Grid 個別位元翻轉 `0`/`1`，或雙擊數值輸入新值（會即時透過 `applyWorkingPatches` 同步到後端 `PieceTable` 與其他分頁），並於實際有修改時顯示 `#reg-edit-banner` 提供 `Discard Changes` 與 `Save As...`。

---

## 5. 資料運算與 Schema 格式能力

### 5.1 支援的欄位型別與運算（[math.js](file:///home/cy023/project/binsight/media/core/math.js)、[registerParser.js](file:///home/cy023/project/binsight/src/registerParser.js)）
* **型別（`type`）**：`uint`、`int`、`hex`、`bin`、`float`（IEEE 754 `16/32/64-bit`）、`ascii`、`enum`（搭配 `enums` 對照表）。
* **工程單位換算（依優先序）**：
  1. `qFormat`：定點數格式 `UQm.n` / `Qm.n`（如 `Q8.8`、`UQ16.16`）。
  2. `formula` / `expr`：CSP-safe 算術與位元運算式（變數 `x`，支援 `+ - * / % << >> & ^ | ~ ()` 與 `0x` 常數）。
  3. `scale` + `valueOffset`：線性換算 `val * scale + valueOffset`，搭配 `unit` 顯示單位。

### 5.2 宣告式異常規則引擎（[rules.js](file:///home/cy023/project/binsight/src/rules.js)）
* 可附掛於 Schema 頂層（`schema.rules`）或特定 Variant（`variant.rules`）。
* 支援欄位定位：`field`（自動查找 `fields` 或 32-bit `rows` 中的位元組/位元範圍）或手動指定 `offset` / `size` / `msb` / `lsb`。
* 支援比較運算子：`eq`、`ne`、`gt`、`gte`、`lt`、`lte`、`bitmask_any`、`bitmask_all`。
* 嚴重度分級：`error`、`warn`、`info`。

### 5.3 內建 Schema 範本（`schemas/`）
| 檔案 | Mode | 用途說明 |
| :--- | :--- | :--- |
| [struct-fw-header.binsight.json](file:///home/cy023/project/binsight/schemas/struct-fw-header.binsight.json) | `struct-view` | 韌體 Header 結構範例 |
| [struct-telemetry.binsight.json](file:///home/cy023/project/binsight/schemas/struct-telemetry.binsight.json) | `struct-view` | NVMe Telemetry 結構範例 |
| [trace-storage-72b-8k.binsight.json](file:///home/cy023/project/binsight/schemas/trace-storage-72b-8k.binsight.json) | `record-trace` | 8KB Block 內含 72B Entry（含 56B Padding 與多型別） |
| [trace-ufs-ringbuf.binsight.json](file:///home/cy023/project/binsight/schemas/trace-ufs-ringbuf.binsight.json) | `record-trace` | UFS Ring Buffer Trace（含內嵌 UPIU） |
| [protocol-ufs-upiu.binsight.json](file:///home/cy023/project/binsight/schemas/protocol-ufs-upiu.binsight.json) | `protocol-analyze` | UFS UPIU + 15 種 SCSI CDB + Sense/Descriptor Payload |
| [reg-sys-ctrl.binsight.json](file:///home/cy023/project/binsight/schemas/reg-sys-ctrl.binsight.json) | `registers` | SoC System Control 暫存器 |
| [reg-pcie-phy.binsight.json](file:///home/cy023/project/binsight/schemas/reg-pcie-phy.binsight.json) | `registers` | PCIe PHY 暫存器 |
| [reg-dma-engine.binsight.json](file:///home/cy023/project/binsight/schemas/reg-dma-engine.binsight.json) | `registers` | DMA Engine 多通道暫存器 |
| [reg-sensor-be.binsight.json](file:///home/cy023/project/binsight/schemas/reg-sensor-be.binsight.json) | `registers` | Big-Endian 感測器暫存器（含 `scale` / `qFormat` / `formula`） |
| [reg-pmic.binsight.json](file:///home/cy023/project/binsight/schemas/reg-pmic.binsight.json) | `registers` | PMIC 電源管理暫存器 |

---

## 6. 自動化介面：CLI、MCP Server 與 AI Plugin

### 6.1 命令列工具（[src/cli.js](file:///home/cy023/project/binsight/src/cli.js)）
```bash
node src/cli.js <filePath> [--baseline <baselinePath>] [--max-anomalies <N>] [--flow] [--pretty]
```
* 輸出 JSON 診斷報告（自動匹配 Schema/Layout、非 Reset 暫存器、Baseline Diff、Trace/Protocol 異常摘要、可選 `flowTimeline` 與位元組統計）。

### 6.2 MCP Server（[src/mcpServer.js](file:///home/cy023/project/binsight/src/mcpServer.js)）
提供 7 個 MCP Tool（`npm run mcp`）：
1. `binsight_diagnose`：綜合診斷（自動偵測模式、解碼、異常清單、統計與可選 `flowTimeline`）
2. `binsight_read_hex`：讀取指定 Offset 與長度（上限 4096 B）的 Hex + ASCII
3. `binsight_search`：搜尋二進位樣式（`hex` 含 `??`、`text`、`text-nocase`、`uint32le`、`uint32be`、`float32le`）
4. `binsight_query_trace`：分頁或過濾查詢 `record-trace`
5. `binsight_scan_protocol`：掃描與過濾 `protocol-analyze` 封包
6. `binsight_diff_baseline`：雙檔差異位元組數與區段列表
7. `binsight_list_schemas`：列出內建與工作區 `*.binsight.json`

### 6.3 工作區 AI Plugin（[src/diagnose.js](file:///home/cy023/project/binsight/src/diagnose.js)）
* 自動偵測並載入工作區中的 `.binsight/ai-plugin.js` 或 `binsight-ai.js`，提供 `registerModeSummarizer(mode, fn)` 與 `registerAiPostProcessor(fn)` 擴充診斷輸出。

---

## 7. 後端核心機制與 IPC 通訊摘要

* **稀疏修改疊加與 Undo/Redo**：所有在 `Hex Editor`（覆寫/插入/刪除/填充/轉換）與 `Registers`（位元修改）產生的變更，皆即時寫入後端 `PieceTable` 工作複本，不直接修改磁碟原檔，且 5 個分頁透過 `workingCopySynced` / `readSegmentSlice` 共享同一份最新狀態，直到使用者明確執行 `Save`（原子暫存檔置換，可選 `.bak`）或 `Save As...`。
* **主要 Webview ↔ Extension Host IPC 訊息**：
  - Hex Editor：`loadHexPage` → `hexPageData`、`hexEditOp` → `hexDocUpdated`、`readBlockRange` → `blockRangeResult`、`findInBinary` → `findInBinaryResult`、`saveBinaryInPlace`、`savePatchedBinaryAsNew`
  - Schema / Layout / Baseline：`readSegmentSlice` → `segmentSliceData`、`loadBaselineBin` / `loadBaselinePasted` / `clearBaselineBin` → `baselineLoaded` / `baselineCleared`、`openSchemaInEditor`、`loadSchemaFromFile` → `schemasLoaded`、`saveLayoutProfile`、`loadLayoutProfileFromFile` / `applyDiscoveredLayout` → `layoutProfileHydrated`
  - Trace / Protocol：`queryRepeatEntries` → `repeatEntriesResult`、`scanProtocolPackets` → `protocolPacketsResult`
  - 共用：`loadPastedHex`、`applyWorkingPatches` / `revertWorkingCopy` → `workingCopySynced`、`saveRegisterReport`、`copyText`
