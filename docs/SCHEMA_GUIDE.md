# Binsight Schema 標準格式、管理、擴充與檢查規範

> **文件定位**：定義 Binsight `*.binsight.json` 與 `*.binsight-layout.json` 的標準格式、三層管理治理策略、漸進式擴充機制，以及四層規則檢查規範；同時盤點現行實作與目標規格之間的落差，作為後續升級與驗證器實作的依據。

---

## 1. Schema 標準格式（Canonical Format）

Binsight 採**雙檔案分工**：單一模式定義使用 `*.binsight.json`，多區段硬體佈局使用 `*.binsight-layout.json`。

### 1.1 `*.binsight.json` 共用表頭（Envelope）

所有 `*.binsight.json` 根層級必須為 JSON 物件，且共享以下標準欄位：

| 欄位 | 型別 | 必填 | 預設值 | 說明 |
| :--- | :--- | :---: | :--- | :--- |
| `$schema` | `string` | 建議 | — | 指向離線 JSON Schema（供 VS Code 即時自動補全與驗證） |
| `schemaVersion` | `string` | 建議 | `"2.0"` | 語意化版本（`MAJOR.MINOR`），用於相容性判斷與遷移 |
| `id` | `string` | 建議 | 自動推導 | 全域唯一識別碼（建議格式：`<scope>.<domain>.<name>`） |
| `mode` | `enum` | **是** | `"registers"` | 嚴格四選一：`struct-view` \| `record-trace` \| `protocol-analyze` \| `registers` |
| `name` | `string` | **是** | — | 顯示名稱（IP 區塊、結構、Trace 或協定名稱） |
| `description` | `string` | 否 | `""` | 人類與 AI 診斷共用的用途說明 |
| `endianness` | `enum` | 否 | `"little"` | 預設位元組序：`little` \| `big` |
| `baseAddress` | `hex\|int` | 否 | `0` | 硬體實體基底位址（顯示用，例如 `"0x40010000"`） |
| `rules` | `Rule[]` | 否 | `[]` | 全域宣告式異常規則（詳見第 3.2 節） |
| `aiSummary` | `object` | 否 | `null` | AI 診斷輸出過濾設定：`{ includeFields?: string[], excludeFields?: string[] }` |

> **數值表示慣例**：凡是位址、偏移量、遮罩與重設值（`offset`、`baseAddress`、`startOffset`、`stride`、`mask`、`resetValue`），皆支援十進位整數或 `"0x..."` 十六進位字串。

### 1.2 四大模式專屬結構

#### A. `struct-view`（固定結構／標頭）

```json
{
  "$schema": "./binsight-regmap.schema.json",
  "schemaVersion": "2.0",
  "id": "team.fw.telemetry-v1",
  "mode": "struct-view",
  "name": "TELEMETRY_PACKET",
  "endianness": "little",
  "structSize": 64,
  "fields": [
    { "name": "MAGIC", "offset": "0x00", "size": 4, "type": "ascii" },
    { "name": "TEMP_RAW", "offset": "0x04", "size": 2, "endianness": "big", "type": "int", "formula": "(x * 0.1) - 40", "unit": "°C" }
  ]
}
```

- 支援每欄位獨立覆寫 `endianness`（適合混合 LE/BE 結構）。
- 省略 `offset` 時自動沿用上一欄位尾端（`prev.offset + prev.size`）。

#### B. `record-trace`（大檔分頁重複紀錄／Ring Buffer）

```json
{
  "schemaVersion": "2.0",
  "mode": "record-trace",
  "name": "STORAGE_TRACE_72B",
  "blockSize": 8192,
  "entrySize": 72,
  "discriminator": { "offset": 0, "size": 1, "mask": "0xFF" },
  "variants": {
    "0x01": {
      "name": "CMD_SUBMIT",
      "summaryFields": ["SEQ", "TAG", "OPCODE"],
      "embeddedProtocol": { "schemaId": "builtin-protocol-ufs-upiu", "offset": 24, "length": 32 },
      "rules": [{ "name": "INVALID_TAG", "field": "TAG", "op": "gt", "value": 31, "severity": "error", "message": "Tag out of range" }],
      "fields": [ /* EntryField[] */ ]
    },
    "0xFF": { "name": "EMPTY_SLOT", "skip": true }
  },
  "defaultVariant": { "name": "UNKNOWN", "fields": [] }
}
```

- `blockSize > 0` 時，掃描器會以 `entriesPerBlock = floor(blockSize / entrySize)` 逐區塊切分並自動跳過區塊尾端 `paddingPerBlock = blockSize % entrySize`。
- `skip: true` 的變體可供前端與 CLI 一鍵過濾未使用的空白槽位（如 Flash 抹除值 `0xFF`）。

#### C. `protocol-analyze`（變長通訊協定封包流 + 32-bit 規格圖）

```json
{
  "schemaVersion": "2.0",
  "mode": "protocol-analyze",
  "name": "UFS_UPIU",
  "endianness": "big",
  "wordWidth": 4,
  "packetFraming": { "headerSize": 32, "ehsLenOffset": 8, "dataSegLenOffset": 9 },
  "discriminator": { "offset": 0, "size": 1, "mask": "0x3F" },
  "payloadSchemas": {
    "INQUIRY_DATA": { "name": "SCSI Inquiry", "endianness": "big", "fields": [] }
  },
  "variants": {
    "0x01": {
      "name": "COMMAND_UPIU",
      "rows": [
        { "row": 0, "fields": [{ "name": "TX_TYPE", "bits": "31:24", "type": "hex" }] }
      ],
      "payloadRef": "INQUIRY_DATA",
      "subVariants": {
        "discriminator": { "offset": 16, "size": 1, "mask": "0xFF" },
        "variants": { "0x12": { "name": "SCSI_INQUIRY", "rows": [] } }
      }
    }
  }
}
```

- 封包總長依 `packetFraming` 計算（標頭 + EHS + Data Segment），單次掃描採 256 KB 預讀視窗。
- `rows[]` 以 32-bit（`wordWidth = 4`）為列繪製規格書位元方塊圖，並可搭配 `subVariants` 做二層協定番號展開（例如 UPIU → SCSI CDB）。

#### D. `registers`（硬體 IP 暫存器映射）

```json
{
  "schemaVersion": "2.0",
  "mode": "registers",
  "name": "DMA_ENGINE",
  "endianness": "little",
  "baseAddress": "0x40020000",
  "registers": [
    {
      "name": "CTRL",
      "offset": "0x00",
      "size": 4,
      "access": "RW",
      "resetValue": "0x00000001",
      "fields": [
        { "name": "EN", "bits": "0", "type": "enum", "enums": { "0": "OFF", "1": "ON" } },
        { "name": "RSVD", "bits": "31:1", "reserved": true }
      ]
    }
  ],
  "groups": [
    { "name": "CH", "offset": "0x40", "count": 4, "stride": "0x20", "registers": [] }
  ]
}
```

- 單一暫存器支援 `count` / `stride` 展開為 `NAME[0..N-1]`；群組支援展開為 `GROUP[0..N-1].REG`。
- `access` 支援 `RW` \| `RO` \| `WO` \| `W1C` \| `RC`；`size` 限 `1 | 2 | 4 | 8`。

#### E. 共用欄位解碼型別（`src/core/codec.js` 同構引擎）

Webview、CLI 與 MCP 共用同一支 `src/core/codec.js`，支援以下 `type` 與工程值轉換（依優先序）：

1. `type: "float"`：IEEE-754 half（16-bit）/ float32 / float64。
2. `qFormat`：有號／無號定點數（格式 `^U?Q\d+\.\d+$`，如 `Q15.16`、`UQ8.8`）。
3. `formula`：CSP 安全遞迴下降運算式（變數 `x`，支援 `+ - * / % << >> & | ^ ~ ()`，不使用 `eval`）。
4. `scale` + `valueOffset`：線性換算 `x * scale + valueOffset`。
5. `type: "ascii"`：可列印 ASCII 解碼。
6. `enums`：數值對照表（`{ "0": "IDLE", "1": "BUSY" }`）與單位後綴 `unit`。
7. 基本進位：`uint`、`int`、`hex`、`bin`。

### 1.3 `*.binsight-layout.json` 多區段佈局檔

用於將同一份記憶體傾印檔內的多個不連續偏移量映射到不同 IP Schema 與硬體基底位址：

```json
{
  "$schema": "./binsight-layout.schema.json",
  "name": "SoC Crash Dump Layout",
  "description": "4-IP register dump mapping",
  "segments": [
    { "label": "SYS_CTRL", "startOffset": "0x0000", "hwBaseAddress": "0x40000000", "schema": "./reg-sys-ctrl.binsight.json", "endianness": "little" },
    { "label": "DMA_0", "startOffset": "0x0100", "hwBaseAddress": "0x40020000", "schema": "builtin-dma-engine" }
  ]
}
```

### 1.4 現行實作與標準格式的關鍵落差

對照 `src/core/registerParser.js` 與 `schemas/binsight-regmap.schema.json`，目前存在三處需收斂的落差：

1. **離線 JSON Schema 落後於實作**：`schemas/binsight-regmap.schema.json` 仍停留在 v1.1，僅定義了 `registers` 模式欄位，缺少 `id`、`structSize`、`fields`（根層）、`blockSize`、`entrySize`、`discriminator`、`variants`、`defaultVariant`、`embeddedProtocol`、`wordWidth`、`packetFraming`、`payloadSchemas`、`rules`、`aiSummary`，且未用 `allOf` + `if/then` 依 `mode` 分流驗證。
2. **歷史別名尚未正式退場**：解析器仍默默接受 `bitfields`（`fields` 別名）、`expr`（`formula` 別名），`src/cli/diagnose.js` 亦殘留 `f.values`（`enums` 舊別名）。新寫的 Schema 應一律採用標準欄位名，並由檢查器針對舊別名發出 Deprecated Warning。
3. **`schemaVersion` 尚未參與驗證**：目前 `registerParser.js` 未讀取 `schemaVersion`，未來應明確檢查主版號（Major mismatch 時拒絕載入並提示升級）。

---

## 2. Schema 管理方式（Lifecycle & Governance）

### 2.1 三層探索階層與優先序

VS Code 擴充套件、獨立 CLI 與 MCP Server 共用 `src/core/configDiscovery.js`，依下列優先序自動探索 `*.binsight.json` 與 `*.binsight-layout.json`：

```mermaid
flowchart LR
  L1["1. Workspace / 鄰近目錄\n(檔案目錄、上兩層、Workspace Roots\n深度 ≤ 3，排除 dotfiles & node_modules)"]
  L2["2. User Global / Team 共用\n(BINSIGHT_SCHEMA_PATH\n→ ~/.config/binsight/schemas)"]
  L3["3. Built-in 內建範本\n(套件 schemas/*.binsight.json)"]
  L1 -->|"最高優先"| L2 -->|"次優先"| L3
```

| 層級 | 存放位置 | 適用對象與治理方式 |
| :--- | :--- | :--- |
| **專案層（Workspace）** | 專案內 `schemas/` 或與 `.bin` 同層目錄 | 專案專屬韌體／晶片定義，隨專案 Git 版控，與測試樣本同步演進 |
| **團隊／個人共用層（User Global）** | `BINSIGHT_SCHEMA_PATH`（POSIX `:` / Windows `;`）與 `~/.config/binsight/schemas/`（Windows：`%APPDATA%\binsight\schemas`） | 跨專案通用 IP 與協定；團隊可維護獨立的 Schema Git Repo，成員以 `BINSIGHT_SCHEMA_PATH` 指向該目錄即可共用 |
| **內建範本層（Built-in）** | 套件 `schemas/`（10 份範本） | 官方範例與預設範本，唯讀；使用者可從中複製後於使用者層客製化 |

### 2.2 命名與識別碼（ID）規範

- **檔名前綴一致化**：依模式加上明確前綴，方便人工檢索與檔案清單分群：
  - `struct-<domain>.binsight.json`
  - `trace-<domain>.binsight.json`
  - `protocol-<domain>.binsight.json`
  - `reg-<ip>.binsight.json`
  - `<soc>-<dump>.binsight-layout.json`
- **ID 命名空間規範（建議升級目標）**：
  - `builtin.<mode>.<name>`：套件內建
  - `team.<org-or-ip>.<name>`：團隊共用倉儲
  - `user.<name>`：個人全域目錄
  - `local.<name>`：單一工作區私有

### 2.3 現行管理痛點與改善方向

| 面向 | 現行實作狀態 | 問題與風險 | 建議改善方案 |
| :--- | :--- | :--- | :--- |
| **ID 覆寫語意** | `loadSchemaFromFile` 強制把 `id` 設為 `file:<absPath>`，忽略檔案內的 `raw.id` | 無法用高優先層的同 ID Schema 覆寫內建版本；Layout 跨機器引用易受路徑影響 | 優先採用檔案內宣告的 `raw.id`（僅在未宣告時 fallback 為 `file:<absPath>`），同 ID 依「Workspace > User > Built-in」覆寫並標註來源 `source` |
| **自動匹配策略** | `matchBestConfigForFile` 僅拆解檔名 token 做分數比對 | 檔名不含關鍵字（如 `dump_001.bin`）時容易錯配不相關的 Schema | 在 Schema 根層新增選配 `match: { filePatterns?: string[], magic?: { offset, bytes } }`，優先度：**Magic 位元組簽章 > Glob 檔名規則 > Token 模糊比對** |
| **載入錯誤回報** | `discoverWorkspaceConfigs` 遇到格式錯誤的 JSON 以 `catch (_) {}` 靜默略過 | 使用者編輯壞掉的 Schema 後只看到「清單裡不見了」，除錯困難 | 回傳 `{ discoveredSchemas, discoveredLayouts, loadErrors }`，於 VS Code 側邊欄與 `binsight schemas --verbose` 明確列出失敗檔案與原因 |
| **編輯與熱重載** | 存檔 `*.binsight.json` 已透過全域廣播即時更新全部 5 種模式 | 僅在存檔時透過 toast 顯示錯誤，無法在編輯器內直接紅線標記語意錯 | 結合 VS Code `DiagnosticCollection` 與升級版離線 JSON Schema，在編輯當下即標示行號錯誤 |

---

## 3. Schema 擴充方式（Extensibility Model）

為了維持 Binsight 的**零依賴、離線優先、CSP 安全與雙產物一致（Webview / CLI / MCP）**特性，擴充設計採「**宣告式優先、受控腳本居後**」的四層漸進模型：

```mermaid
flowchart TD
  E1["Level 1：宣告式欄位與轉換\n(enums / scale / qFormat / formula / aiSummary)\n零程式碼 · Webview/CLI/MCP 全通用"]
  E2["Level 2：宣告式異常規則 (rules[])\n(跨欄位/位元遮罩/嚴重度/篩選)\n零程式碼 · 自動套用於 UI 與 AI 診斷"]
  E3["Level 3：跨模式組合與繼承\n(embeddedProtocol / subVariants / payloadSchemas / layout / 未來 extends)"]
  E4["Level 4：受控程式碼外掛 (Opt-in Plugin)\n(binsight-ai.js · 僅限 CLI/MCP 診斷後處理，預設封鎖)"]
  E1 --> E2 --> E3 --> E4
```

### 3.1 Level 1 — 宣告式欄位與轉換擴充（推薦首選）

- **已具備能力**：`enums`、`scale` + `valueOffset`、`unit`、`qFormat`、`formula`（遞迴下降直譯器）、`aiSummary`。
- **建議擴充能力**：
  1. **私有中繼資料命名空間 `x-*`**：允許團隊或外部程式碼產生器（如 SVD / SystemRDL 轉檔腳本）在任意節點附加 `x-vendor`、`x-svd-path`、`x-doc-url` 等欄位，不觸發 Schema 未知欄位錯誤，同時避免未來與官方欄位撞名。
  2. **檔案自動匹配宣告 `match`**：透過 `filePatterns`（如 `["*upiu*.bin", "*.upiu"]`）與 `magic`（如 `{ "offset": 0, "hex": "42494E53" }`）精準綁定格式。
  3. **條件欄位顯示 `when`**（未來）：針對 union 或版本化標頭，依前置欄位值決定欄位解讀方式（例如 `{ "field": "VERSION", "op": "gte", "value": 2 }`）。

### 3.2 Level 2 — 宣告式異常規則擴充（`rules[]`）

- **現行能力（`src/core/rules.js`）**：
  - 支援掛載在 `schema.rules` 或 `variant.rules`，用於 `record-trace` 與 `protocol-analyze`。
  - 運算子：`eq`、`ne`、`gt`、`gte`、`lt`、`lte`、`bitmask_any`、`bitmask_all`。
  - 嚴重度：`error`（rank 3）>`warn`（rank 2）>`info`（rank 1）。
- **建議擴充方向**：
  1. **全模式覆蓋**：將 `evaluateEntryRules` 擴展至 `struct-view`（標頭欄位檢查，如 Magic 不符、CRC 版本異常）與 `registers`（硬體錯誤旗標、危險組合狀態提示）。
  2. **補齊 64-bit `BigInt` 運算**：目前 `rules.js` 使用 JS `Number` 與 32-bit 位元位移（`>>>` / `&`），針對超過 32-bit 的欄位可能失準，應改由 `codec.readWordBigInt` + `BigInt` 運算統一處理。
  3. **擴充運算子與複合條件**：
     - 新增 `in` / `not_in`（值域集合）、`between`（閉區間 `[min, max]`）、`regex`（針對 `ascii` 欄位）。
     - 新增邏輯組合 `allOf` / `anyOf`（例如：`STATUS != 0` **且** `ERR_MASK & 0x04 != 0`）。
     - 支援右值參照另一欄位（`valueField`），例如檢查 `DATA_LEN > MAX_MTU`。

### 3.3 Level 3 — 跨模式組合與模組化複用

- **已具備能力**：
  - `record-trace` → `embeddedProtocol` 內嵌 `protocol-analyze` 規格圖。
  - `protocol-analyze` → `subVariants` 雙層協定解碼 + `payloadSchemas` 攜帶結構體負載。
  - `*.binsight-layout.json` → 組合多個獨立 IP 暫存器 Schema。
- **建議擴充方向**：
  - **宣告式繼承 `extends`**：允許新版本晶片 Schema 繼承基底檔（例如 `"extends": "./reg-dma-v1.binsight.json"`），只覆寫或新增差異暫存器／欄位，減少團隊維護多代 IC 時的複製貼上。
  - **共用定義檔引用**：允許 `payloadRef` 與 `embeddedProtocol.schemaId` 除了內建 ID 外，也能解析相對路徑或使用者全域層 ID。

### 3.4 Level 4 — 受控程式碼擴充（Opt-in AI Plugin）

- **現行機制（`src/cli/diagnose.js`）**：工作區根目錄可放置 `binsight-ai.js` 或 `.binsight/ai-plugin.js`，透過 `registerModeSummarizer(mode, fn)` 與 `registerAiPostProcessor(fn)` 擴充 CLI / MCP 診斷報告。
- **安全邊界（不可放寬）**：
  - 預設**完全封鎖**，必須顯式指定 `--allow-plugins`、`allowPlugins: true` 或 `BINSIGHT_ALLOW_PLUGINS=1`。
  - 程式碼外掛**僅限 Node.js CLI / MCP 層**，嚴禁在 VS Code Webview 動態載入或執行使用者 JS，以維持嚴格 CSP 與防供應鏈攻擊邊界。

---

## 4. 擴充規則檢查（Validation & Linting 規範）

為了確保使用者與團隊擴充的 Schema 與規則「寫錯立刻報、不會靜默失效」，建議建立**四層檢查漏斗**，明確區分 **Error（阻斷載入／CI 失敗）** 與 **Warning（允許載入但明確警示）**。

```mermaid
flowchart LR
  V1["Layer 1\nJSON Schema 靜態結構\n(編輯器即時紅線與補全)"]
  V2["Layer 2\n語意與位址邊界檢查\n(位寬/重疊/公式預檢)"]
  V3["Layer 3\n宣告式規則與擴充檢查\n(op/field 參照/x-* 白名單)"]
  V4["Layer 4\nCLI & CI 自動化閘門\n(binsight schemas validate\n+ verify-all.py)"]
  V1 --> V2 --> V3 --> V4
```

### 4.1 Layer 1 — 靜態結構檢查（JSON Schema Draft-07）

將 `schemas/binsight-regmap.schema.json`（或正式更名為 `schemas/binsight.schema.json` 並保留相容別名）升級為 v2.0，依 `mode` 使用 `allOf` + `if/then` 嚴格驗證：

- **必填檢查**：`mode` 必為四選一、`name` 為非空字串；`registers` 須至少有 `registers` 或 `groups`、`struct-view` 須有 `fields`、`record-trace` 須有 `entrySize`、`protocol-analyze` 須有 `variants`。
- **未知欄位防呆**：除官方白名單屬性外，僅透過 `patternProperties: { "^x-": {} }` 放行客製擴充欄位，其他未知屬性一律標記錯誤，第一時間抓出拼字錯誤（例如把 `endianness` 拼成 `endianess`）。

### 4.2 Layer 2 — 語意與邊界檢查（零依賴純 JS 驗證器）

建立獨立模組 `src/core/schemaValidator.js`（純 Node.js，回傳 `{ valid, errors, warnings }`），涵蓋以下規則：

| 檢查對象 | 規則代碼 | 層級 | 檢查內容 |
| :--- | :--- | :---: | :--- |
| **通用** | `SCHEMA_VERSION_MAJOR` | Error | `schemaVersion` 主版號高於目前支援版本（`2.x`） |
| **通用** | `DEPRECATED_ALIAS` | Warn | 使用已廢棄別名（`bitfields`、`expr`、`values`），提示標準欄位名 |
| **通用** | `ENUM_KEY_OUT_OF_RANGE` | Warn | `enums` 的鍵值超出欄位位寬可表示範圍（`< 0` 或 `>= 2^width`） |
| **編解碼** | `FLOAT_INVALID_WIDTH` | Error | `type === "float"` 但欄位寬度非 `16` / `32` / `64` bit |
| **編解碼** | `QFORMAT_INVALID` | Error | `qFormat` 不符合 `^U?Q\d+\.\d+$`，或 `intBits + fracBits > fieldWidth` |
| **編解碼** | `FORMULA_SYNTAX_ERROR` | Error | 以 `codec.evalFieldExpr(formula, 1)` 預檢語法失敗（含括號不配對、非法字元） |
| **`registers`** | `REG_SIZE_INVALID` | Error | 暫存器 `size` 非 `1 | 2 | 4 | 8` |
| **`registers`** | `BITFIELD_OUT_OF_BOUNDS` | Error | `lsb < 0` 或 `msb >= size * 8` |
| **`registers`** | `BITFIELD_OVERLAP` | Error | 同一個暫存器內兩個非 union bitfield 的位元區間重疊 |
| **`registers`** | `REG_OFFSET_OVERLAP` | Warn | 同 Schema 展開後的兩個暫存器位址區間重疊 |
| **`registers`** | `RESET_VALUE_OVERFLOW` | Warn | `resetValue` 數值超過 `size * 8` 位元上限 |
| **`registers`** | `STRIDE_TOO_SMALL` | Error | `stride < size`（單暫存器陣列）或 `stride < groupSpan`（群組陣列） |
| **`struct-view`** | `FIELD_EXCEEDS_STRUCT` | Error | 當明確宣告 `structSize` 時，有欄位 `offset + size > structSize` |
| **`struct-view`** | `FIELD_OFFSET_OVERLAP` | Warn | 兩欄位位元組區間重疊（未顯式標記重疊意圖） |
| **`record-trace`** | `BLOCK_SMALLER_THAN_ENTRY` | Error | `blockSize > 0` 但 `blockSize < entrySize` |
| **`record-trace`** | `DISC_OUT_OF_BOUNDS` | Error | `discriminator.offset + discriminator.size > entrySize` |
| **`record-trace`** | `EMBEDDED_PROTO_OOB` | Error | `embeddedProtocol.offset + length > entrySize`，或 `schemaId` 解析不到目標協定 |
| **`record-trace`** | `SUMMARY_FIELD_MISSING` | Warn | `summaryFields[]` 列出不存在於該變體 `fields[]` 的欄位名 |
| **`protocol-analyze`** | `FRAMING_OOB` | Error | `ehsLenOffset` 或 `dataSegLenOffset` 超出 `packetFraming.headerSize` |
| **`protocol-analyze`** | `PROTO_BITFIELD_OVERLAP` | Error | 同一 `row` 內的 bitfield 越界（`>= wordWidth * 8`）或彼此重疊 |
| **`protocol-analyze`** | `PAYLOAD_REF_MISSING` | Error | `variant.payloadRef` 指向不存在於 `payloadSchemas` 的鍵名 |
| **`layout`** | `LAYOUT_SCHEMA_NOT_FOUND` | Error | `segment.schema` 無法解析為存在的檔案或內建 ID |
| **`layout`** | `LAYOUT_CIRCULAR_EXTENDS` | Error | `extends` 或跨檔參照形成循環依賴 |

### 4.3 Layer 3 — 宣告式規則（`rules[]`）專項檢查

針對目前 `src/core/rules.js` 容易「寫錯但靜默不觸發」的盲點，強制加入以下檢查：

| 規則代碼 | 層級 | 檢查內容 |
| :--- | :---: | :--- |
| `RULE_UNKNOWN_OP` | Error | `rule.op` 不在允許白名單內（禁止靜默回傳 `false`） |
| `RULE_INVALID_SEVERITY` | Warn | `rule.severity` 非 `error` \| `warn` \| `info` |
| `RULE_TARGET_MISSING` | Error | 未指定 `rule.field` 也未指定 `rule.offset` |
| `RULE_FIELD_NOT_FOUND` | Error | `rule.field` 在對應 `variant.fields` / `variant.rows` / `schema.fields` 中找不到 |
| `RULE_VALUE_INVALID` | Error | `rule.value` 無法解析為合法數值（或對應運算子所需型別） |
| `RULE_BITRANGE_INVALID` | Error | 顯式指定的 `rule.msb` / `rule.lsb` 顛倒或超過 `size * 8` |
| `RULE_32BIT_MASK_RISK` | Warn | 在尚未全面切換 BigInt 前，對 `size > 4` 欄位使用 `bitmask_any` / `bitmask_all` |
| `AI_SUMMARY_FIELD_UNKNOWN` | Warn | `aiSummary.includeFields` / `excludeFields` 包含 Schema 中不存在的欄位／暫存器名 |

### 4.4 Layer 4 — 工具鏈與 CI 落地方式

1. **CLI 驗證指令（規劃）**：新增 `binsight schemas validate [file-or-dir...]`（支援 `--strict` 將 Warning 視為失敗、支援 `--json` 供 CI 解析），可在 Git pre-commit hook 與 CI pipeline 中直接把關團隊 Schema Repo。
2. **本專案驗證閘門（`scripts/verify-all.py`）**：將所有內建 `schemas/*.binsight.json` 納入 `validateBinsightSchema()` 自動測試，確保每次改動核心解析器或範本時零退化。
3. **VS Code 即時診斷**：於 `src/vscode/` 註冊 `DiagnosticCollection`，在開啟與存檔 `*.binsight.json` / `*.binsight-layout.json` 時執行 Layer 2 + Layer 3 語意檢查，直接把錯誤與警告呈現在 VS Code **Problems** 面板，而非僅靠隱藏或彈窗提示。

---

## 5. 建議分階段實作路線

| 階段 | 交付內容 | 效益 |
| :--- | :--- | :--- |
| **Phase A（高優先）** | 升級 `schemas/binsight-regmap.schema.json` 至 v2.0（補齊 4 模式 `if/then` + `rules` + `aiSummary` + `x-*`） | VS Code 編輯所有 4 種模式立即獲得完整自動補全與結構防呆 |
| **Phase B（高優先）** | 實作 `src/core/schemaValidator.js`（Layer 2 + Layer 3）並接入 `binsight schemas validate` 與 `scripts/verify-all.py` | 徹底消除規則寫錯靜默失效、位元重疊、公式語法錯與參照斷裂 |
| **Phase C（中優先）** | 改善 `configDiscovery.js`：支援 `raw.id` 覆寫語意、回報 `loadErrors[]`、新增 `match`（`filePatterns` + `magic`）與 VS Code `DiagnosticCollection` | 團隊跨專案管理與自動偵測準確率大幅提升 |
| **Phase D（按需）** | 擴充 `rules.js` 至全 4 模式 + 64-bit `BigInt` + 複合條件，並視需求加入 `extends` 繼承 | 支援更複雜的次世代硬體與多版本晶片規格演進 |
