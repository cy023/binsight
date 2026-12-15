# Binsight Schema 1.0 標準格式、管理、擴充與檢查規範

> **文件定位**：定義 Binsight 唯一設定格式 `*.binsight.json`（離線驗證：`schemas/binsight.schema.json`）的 **Schema 1.0** 標準格式、三層管理治理、輕量擴充機制與四層規則檢查實作。

---

## 1. Schema 1.0 標準格式（Canonical Format）

Binsight 統一使用單一標準設定檔 `*.binsight.json` 涵蓋全部 4 種解析模式（移除過往多區段 Layout 檔與所有歷史別名 `bitfields`、`expr`、欄位層 `values`）。未知屬性一律視為 **Error**，僅開放 `x-*` 前綴作為客製中繼資料。

### 1.1 `*.binsight.json` 共用表頭（Envelope）

| 欄位 | 型別 | 必填 | 預設值 | 說明 |
| :--- | :--- | :---: | :--- | :--- |
| `$schema` | `string` | 建議 | — | 指向離線 JSON Schema（`./schemas/binsight.schema.json`） |
| `schemaVersion` | `string` | 建議 | `"1.0"` | 格式版本（僅接受 `1.x`，主版號非 `1` 將拒絕載入） |
| `id` | `string` | 建議 | 檔名／路徑 | 全域唯一識別碼，用於跨層覆寫（Workspace > User > Built-in） |
| `mode` | `enum` | **是** | `"registers"` | 嚴格四選一：`struct-view` \| `record-trace` \| `protocol-analyze` \| `registers` |
| `name` | `string` | **是** | — | 顯示名稱（IP 區塊、結構、Trace 或協定名稱） |
| `description` | `string` | 否 | `""` | 人類與 AI 診斷共用的用途說明 |
| `endianness` | `enum` | 否 | `"little"` | 預設位元組序：`little` \| `big` |
| `baseAddress` | `hex\|int` | 否 | `0` | 硬體實體基底位址（顯示用，例如 `"0x40010000"`） |
| `allowOverlap` | `boolean` | 否 | `false` | 顯式允許此 Schema 內的欄位／暫存器重疊（預設所有重疊皆為 **Error**） |
| `match` | `object` | 否 | `null` | 檔案自動匹配規則：`{ magic?: { offset?, hex }, filePatterns?: string[] }` |
| `rules` | `Rule[]` | 否 | `[]` | 全域宣告式異常規則（支援 `field/op/value` 與 `when` 安全運算式） |
| `aiSummary` | `object` | 否 | `null` | AI 診斷輸出過濾：`{ includeFields?: string[], excludeFields?: string[] }` |
| `x-*` | `any` | 否 | — | 客製化／外部工具私有中繼資料前綴（允許附加於任何物件節點） |

> **數值表示慣例**：凡是位址、偏移量、遮罩與重設值（`offset`、`baseAddress`、`startOffset`、`stride`、`mask`、`resetValue`），皆支援十進位整數或 `"0x..."` 十六進位字串。

### 1.2 四大模式專屬結構

#### A. `struct-view`（固定結構／標頭）

```json
{
  "$schema": "./binsight.schema.json",
  "schemaVersion": "1.0",
  "id": "team.fw.telemetry",
  "mode": "struct-view",
  "name": "TELEMETRY_PACKET",
  "endianness": "little",
  "structSize": 64,
  "match": {
    "magic": { "offset": 0, "hex": "54454C4D" },
    "filePatterns": ["*telemetry*.bin"]
  },
  "fields": [
    { "name": "MAGIC", "offset": "0x00", "size": 4, "type": "ascii" },
    { "name": "TEMP_RAW", "offset": "0x04", "size": 2, "endianness": "big", "type": "int", "formula": "(x * 0.1) - 40", "unit": "°C" }
  ]
}
```

#### B. `record-trace`（大檔分頁重複紀錄／Ring Buffer）

```json
{
  "schemaVersion": "1.0",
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
      "rules": [
        { "name": "INVALID_TAG", "when": "TAG > 31", "severity": "error", "message": "Tag out of range: {TAG}" }
      ],
      "fields": []
    },
    "0xFF": { "name": "EMPTY_SLOT", "skip": true }
  },
  "defaultVariant": { "name": "UNKNOWN", "fields": [] }
}
```

#### C. `protocol-analyze`（變長通訊協定封包流 + 32-bit 規格圖）

```json
{
  "schemaVersion": "1.0",
  "mode": "protocol-analyze",
  "name": "UFS_UPIU",
  "endianness": "big",
  "wordWidth": 4,
  "packetFraming": { "headerSize": 32, "ehsLenOffset": 8, "dataSegLenOffset": 9 },
  "discriminator": { "offset": 0, "size": 1, "mask": "0x3F" },
  "payloadSchemas": {
    "desc-health": {
      "name": "UFS Health Descriptor (IDN 0x09)",
      "endianness": "big",
      "rules": [
        {
          "name": "UFS_PRE_EOL_ALERT",
          "when": "bPreEOLInfo >= 2 || bDeviceLifeTimeEstA >= 0x09 || bDeviceLifeTimeEstB >= 0x09",
          "severity": "warn",
          "message": "UFS Health alert: bPreEOLInfo={bPreEOLInfo}, LifeA={bDeviceLifeTimeEstA}"
        }
      ],
      "fields": []
    }
  },
  "variants": {
    "0x01": {
      "name": "COMMAND_UPIU",
      "rows": [{ "row": 0, "fields": [{ "name": "TX_TYPE", "bits": "31:24", "type": "hex" }] }],
      "subVariants": {
        "discriminator": { "offset": 16, "size": 1, "mask": "0xFF" },
        "variants": {
          "0x2A": { "name": "SCSI_WRITE_10", "rows": [], "rules": [] }
        }
      }
    }
  }
}
```

- `payloadRef` 支援兩種格式：單一字串鍵名（`"desc-health"`），或條件對應物件 `{ match?: { offset, values }, byByte: { offset, map } }`。
- `rules[]` 同時支援掛載在 `schema`、`variant`、`subVariant`（如 SCSI CDB）與 `payloadSchemas.*`（如 UFS Health Descriptor），掃描器會自動合併評估。

#### D. `registers`（硬體 IP 暫存器映射）

- 支援 `registers[]`（含 `count` / `stride` / `access` / `resetValue` / `allowOverlap` / `fields[]` bitfields）與 `groups[]`（多通道群組展開）。
- `access`：`RW` \| `RO` \| `WO` \| `W1C` \| `RC`；`size` 限 `1 | 2 | 4 | 8`。

#### E. 同構欄位解碼與規則引擎（`src/core/codec.js` + `src/core/rules.js`）

Webview、CLI 與 MCP 共用同一組同構核心模組：
- `src/core/codec.js`：支援型別 `uint`、`int`、`hex`、`bin`、`float`（IEEE-754 16/32/64-bit）、`fixed`（`qFormat`: `Q`/`UQ`）、`scaled`（`scale` + `valueOffset`）、`ascii`、`utf16be`、`utf16le`、`enum`，以及 CSP 安全遞迴下降 `formula`（無 `eval`）。
- `src/core/rules.js`：全 5 種檢視模式共用的異常規則評估器（`Struct View`、`Record Trace`、`Protocol Analyze`、`Registers` 及 `Hex Editor` Schema Overlay），並輸出欄位級歸屬（`fields[]`）供 UI 直接標亮異常欄位、位元格與 Byte 區段。

##### 規則撰寫方式（純宣告式、容易插入）

1. **欄位 inline `expect`（正常值契約，偏離即報異常）**：直接寫在任何 `entryField` 或 `bitField` 上，支援 `eq`、`min`、`max`、`in`，以及選填 `severity`（預設 `warn`）、`message`、`useEngineered`（`true` 時比對 `formula`/`scale`/`qFormat` 換算後數值）：
   ```json
   {
     "name": "VCC_RAIL_V",
     "offset": "0x1C",
     "size": 4,
     "type": "float",
     "expect": { "min": 3.0, "max": 3.6, "severity": "warn", "message": "VCC out of range ({VCC_RAIL_V} V)" }
   }
   ```
2. **欄位 inline `checksum`（校驗和驗證）**：直接寫在 `entryField` 上，支援 `crc32`、`crc16_ccitt`、`crc16_modbus`、`sum8`、`sum16`、`xor8`（可選 `start`、`end`/`length`、`severity`、`message`，省略範圍時預設驗算 `[0 .. field.offset)`），不符時自動標亮該欄位。
3. **欄位 inline `rules[]`（異常觸發，自動綁定所屬欄位）**：與外層 `rules[]` 同語法，可省略 `field`。
4. **外層 `rules[]`（跨欄位／暫存器／封包條件）**：
   - 掛載層級：`schema`、`register`（`registers` 模式自動套用至每個 `count/stride` 與 `groups[]` 實例）、`variant`、`subVariant`、`payloadSchemas.*`。
   - 支援 `when` 表達式（含 `registers` 跨暫存器 `REG.FIELD` 點號語法）、選填 `highlightFields: [...]` 精準指定高亮欄位（避免前置守衛條件欄位一併標紅），以及 `useEngineered: true`。
5. **協定交易關聯（`correlation`）**：在 `protocol-analyze` 根層級可選填 `correlation`（`tagOffset`、`tagSize`、`requestTypes`、`responseTypes`、`dataTypes`），供核心 `protocolAnalytics` 執行 `CMD↔DATA↔RESP` 交易配對與孤兒請求偵測（省略時預設套用 UFS UPIU 規則）。

---

## 2. Schema 管理方式（三層探索與自動匹配）

### 2.1 三層優先序（VS Code / CLI / MCP 共用 `src/core/configDiscovery.js`）

```mermaid
flowchart LR
  L1["1. Workspace / 鄰近目錄\n(深度 ≤ 3，排除 dotfiles & node_modules)"]
  L2["2. User Global / Team 共用\n(BINSIGHT_SCHEMA_PATH\n→ ~/.config/binsight/schemas)"]
  L3["3. Built-in 內建範本\n(套件 schemas/ 4 份核心範本)"]
  L1 -->|"跨層同 id 覆寫"| L2 -->|"跨層同 id 覆寫"| L3
```

- **ID 覆寫與重複處理**：
  - 檔案內宣告 `id` 時採用該 `id`（省略則 fallback 為 `file:<absPath>`）。
  - **跨層同 `id`**：高優先層自動覆寫低優先層（`Workspace > User Global > Built-in`）。
  - **同層重複 `id`**：記錄 `DUPLICATE_SCHEMA_ID` Warning 並保留先掃描到的檔案。
  - **驗證失敗的檔案**：拒絕載入選單，並明確回報於 `loadErrors[]`、VS Code 側邊欄 **`Schema Errors`** 節點、Problems 面板與 `binsight schemas --verbose`。

### 2.2 自動匹配優先序（`matchBestConfigForFile`）

1. **Magic 位元組簽章**（`match.magic`: `{ offset, hex }`）
2. **檔名 Glob 樣式**（`match.filePatterns`: 如 `["*upiu*.bin"]`）
3. **檔名 Token 打分**（需 `score > 0`）
4. **無任何命中**：回傳 `null`，預設開啟 **Hex Editor**（不再誤套第一個 Schema）。

---

## 3. 輕量擴充方式（純宣告式、零動態腳本）

| 層級 | 擴充機制 | 適用情境 |
| :--- | :--- | :--- |
| **L1. 宣告式欄位與轉換** | `enums`、`scale`/`valueOffset`、`qFormat`、`formula`、`unit`、`aiSummary`、`x-*` 私有中繼資料 | 單位換算、狀態對照、外部轉檔工具（SVD / SystemRDL）標註 |
| **L2. 宣告式異常規則（`expect` / `checksum` / `rules[]`）** | 欄位 inline `expect`（正常範圍契約）、`checksum`（CRC/Sum/XOR）、欄位 inline `rules[]`，以及外層 `{ field/offset, op, value }` 與 CSP 安全條件運算式 `{ when: "..." }`（支援 `REG.FIELD`、`highlightFields`、`useEngineered` 與 `{Field}` 訊息插值） | 全 5 模式統一標示異常欄位：單欄位範圍、校驗和、多欄位 `&&`/`||`、跨暫存器檢查、位元遮罩（`BigInt`）、SCSI CDB（`subVariant.rules`）與 Payload（`payloadSchemas.*.rules`） |
| **L3. 跨模式組合與流分析** | `embeddedProtocol`、`subVariants`、`payloadSchemas`、`correlation` | 巢狀協定、複合封包負載，以及 `traceAnalytics`（Ring Buffer Wrap-around／延遲分位數）與 `protocolAnalytics`（`CMD↔DATA↔RESP` 交易關聯） |

> **刻意取捨（保持極致輕量與安全）**：不載入工作區動態 JS 外掛、不引入巢狀 JSON 規則語法（以 `when` 取代）、不在單筆 `rules[]` 引擎內建可程式化跨封包狀態機（固定模式的流分析由內建 `traceAnalytics` / `protocolAnalytics` 處理，更複雜的因果推論則透過 CLI `context`／MCP `binsight_context_window` 交由 AI Agent 分析）、不做執行期多檔 `extends` 繼承與獨立 Layout 檔。

---

## 4. 四層規則檢查與工具鏈（`src/core/schemaValidator.js`）

| 層級 | 實作元件 | 觸發時機 | 檢查重點 |
| :--- | :--- | :--- | :--- |
| **Layer 1** | `schemas/binsight.schema.json` | VS Code 編輯器打字即時提示 | JSON Schema Draft-07 結構、`mode` 分流必填、自動補全、`x-*` 放行 |
| **Layer 2** | `src/core/schemaValidator.js` | 載入／開檔／存檔／CLI | `schemaVersion`（限 `1.x`）、未知屬性（`UNKNOWN_PROPERTY`）、舊別名（`LEGACY_ALIAS_REMOVED`）、**所有重疊預設 Error**（`BITFIELD_OVERLAP` / `REG_OFFSET_OVERLAP` / `FIELD_OFFSET_OVERLAP` / `PROTO_BITFIELD_OVERLAP`，僅 `allowOverlap: true` 豁免）、越界、`float` 位寬、`qFormat` 寬度、`formula` 編譯預檢、`payloadRef` 存在性、`match.magic` 十六進位格式 |
| **Layer 3** | `src/core/schemaValidator.js`（規則專項） | 載入／開檔／存檔／CLI | `when` 語法預檢（`RULE_EXPR_SYNTAX_ERROR`）、`when` 與 `field` 參照欄位存在性（`RULE_FIELD_NOT_FOUND`）、`op` 白名單（`RULE_UNKNOWN_OP`）、`{Field}` 訊息插值警告（`RULE_MSG_FIELD_UNKNOWN`）、`aiSummary` 欄位警告 |
| **Layer 4** | `binsight schemas validate` + `src/vscode/schemaDiagnostics.js` + `scripts/verify-all.py` | CLI / CI / VS Code 開啟與存檔 | CLI 回傳非 0 exit code（支援 `--strict` 將 Warning 視為失敗）；VS Code 於開啟／存檔時標註精確行號至 Problems 面板並在側邊欄顯示 `Schema Errors`；CI 自動嚴格驗證全部內建範本 |

### 常用驗證與規格匯入指令

```bash
binsight schemas validate schemas/ --strict --pretty   # 驗證指定檔案或目錄（CI 閘門）
binsight schemas --verbose --show-dirs --pretty        # 檢視已載入清單、載入失敗錯誤與重複 ID 警告

# 離線規格匯入（獨立腳本，轉換後自動執行 Schema 1.0 驗證）
node scripts/import-schema.js regs.csv --base-address 0x40010000 --out reg-ip.binsight.json --strict
node scripts/import-schema.js soc.svd --peripheral SPI0 --out reg-spi0.binsight.json --strict
node scripts/import-schema.js header.h --struct TelemetryHeader --out struct-telemetry.binsight.json --strict
```
