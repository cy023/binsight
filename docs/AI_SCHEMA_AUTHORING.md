# AI Schema Authoring Guide（供 AI 模型與工程師擴充 `*.binsight.json` 速查）

> **讀這份就夠**：新增或擴充 `*.binsight.json` 時，**不要**整份讀取超過 4,000 行的 `schemas/protocol-ufs-upiu.binsight.json` 當範本，直接依下方 4 種最小範本與規則撰寫，並強制跑完驗證迴圈。

---

## 1. 強制工作流（寫完必驗，不可跳過）

1. **命名與放置**：
   - 檔名一律為 `<mode-prefix>-<slug>.binsight.json`（前綴：`struct-`、`reg-`、`trace-`、`protocol-`）。
   - `id` 建議採穩定命名（如 `myteam-<device>-v1`），避免與同層其他檔案衝突（跨層優先序：`Workspace > BINSIGHT_SCHEMA_PATH / ~/.config/binsight/schemas > Built-in`）。
2. **靜態嚴格驗證（二選一，必須 `valid: true` 且 0 錯誤 0 警告）**：
   - CLI：`binsight schemas validate <path-to-schema.binsight.json> --strict --pretty`
   - MCP：呼叫 `binsight_validate_schema`（可直接傳 `schema` 物件做寫檔前預檢，或傳 `paths` 檢查磁碟檔案，加 `strict: true`）。
3. **實檔解碼核對（防盲寫）**：
   - 搭配最小 `.bin` / `.hex` 樣本執行 `binsight diagnose <sample>` 或 MCP `binsight_diagnose`，確認欄位偏移、大小端、enum 與異常規則命中皆符合規格書。

---

## 2. 硬性規範與引擎邊界（勿腦補不支援的語法）

- **Schema 1.0 嚴格白名單**：`schemaVersion` 固定 `"1.0"`；未知屬性一律報 `UNKNOWN_PROPERTY` Error（自訂註記必須加 `x-` 前綴）。禁止使用已移除的舊別名（`bitfields` → `fields`、`expr` → `formula`、`values` → `enums`）。
- **重疊預設為 Error**：任何位元或位元組重疊都會失敗；若屬聯集／刻意重疊，須顯式設定 `"allowOverlap": true`。
- **支援型別**：`uint`、`int`、`hex`、`bin`、`float`（僅限 16/32/64-bit）、`fixed`（`qFormat`: `Q`/`UQ`）、`scaled`（`scale` + `valueOffset`）、`ascii`、`utf16be`、`utf16le`、`enum`；`enums` 的 key 支援十進位字串（`"40"`）或十六進位字串（`"0x28"`）。
- **不支援項目（刻意維持輕量）**：
  - `struct-view` 僅支援扁平 `fields[]`（不支援巢狀子 struct、`count`/`stride` 或 bitfield；需要 bitfield 或陣列展開請用 `registers`）。
  - `protocol-analyze` 的 `packetFraming` 為固定標頭＋選擇性 `ehsLenOffset`（單位 4B）與 `dataSegLenOffset`（Big-Endian 2B）；不支援任意 TLV 或 4-byte Little-Endian 長度欄位。
  - 規則引擎僅做**單筆／單快照 O(1) 檢查**，不支援跨封包／跨紀錄狀態機（例如比較前一筆時間戳）。
- **Bit 編號慣例**：
  - `registers`：`bits` 以該暫存器寬度為準（`0` 為 LSB，`size*8 - 1` 為 MSB）。
  - `protocol-analyze`：`rows[].fields` 的 `bits` 以整個 `wordWidth`（預設 32-bit Big-Endian，Bit `31:24` = Byte `+0`、Bit `7:0` = Byte `+3`）編號。

---

## 3. 異常檢查規則撰寫速查（優先用 `expect` 與 `when`）

- **單欄位正常契約（最推薦）**：直接寫在欄位上，偏離即觸發異常並自動高亮該欄位。
  - `"expect": { "eq": 0, "severity": "error", "message": "非預期值 ({FIELD})" }`
  - `"expect": { "min": 3.0, "max": 3.6, "severity": "warn" }`（`float` / 有號 `int` 會自動依型別還原）
  - `"expect": { "min": -10, "max": 85, "useEngineered": true, "severity": "error" }`（`useEngineered: true` 比對 `formula`/`scale`/`qFormat` 換算後數值）
  - `"expect": { "in": [0, 1, 2], "severity": "warn" }`
- **單欄位校驗和檢查（`checksum`）**：在 `entryField` 加上 `"checksum": { "algo": "crc32", "start": 0, "end": "0x20" }`（省略 `end`/`length` 時預設驗算 `[0 .. field.offset)`），支援 `crc32`、`crc16_ccitt`、`crc16_modbus`、`sum8`、`sum16`、`xor8`；不符時自動標亮該欄位。
- **協定交易配對（`correlation`）**：在 `protocol-analyze` 根層級可選填 `"correlation": { "tagOffset": 3, "tagSize": 1, "requestTypes": ["0x01"], "responseTypes": ["0x21"], "dataTypes": ["0x22"] }` 啟用自訂協定的 `CMD↔DATA↔RESP` 關聯（省略時預設套用 UFS UPIU 規則）。
- **單欄位異常觸發**：直接在欄位上寫 `"rules": [{ "name": "...", "op": "bitmask_any", "value": "0x80", "severity": "error" }]`（可省略 `field`）。
  - 合法 `op`：`eq`、`ne`、`gt`、`gte`、`lt`、`lte`、`bitmask_any`、`bitmask_all`。
- **多欄位／跨暫存器條件**：寫在外層 `rules[]`（`schema`、`register`、`variant`、`subVariant`、`payloadSchemas.*`）：
  - `"when": "CMD == 0x28 && LBA_CNT == 0"`（支援 `|| && | ^ & == != < <= > >= << >> + - * / % ! ~ ()`、`0x`/`0b`/小數）。
  - 用 `"highlightFields": ["LBA_CNT"]` 只標亮罪魁禍首，避免把前置守衛欄位（`CMD`）一起標紅。
  - `registers` 模式：`register.rules[]` 直接寫該暫存器內的 bitfield 名稱（自動套用於 `count`/`stride` 與 `groups[]` 所有實例）；頂層 `schema.rules[]` 支援 `REG.FIELD`（展開陣列／群組請用底線別名如 `CH_0_CFG.CH_EN`）。

---

## 4. 四大模式最小可驗證範本

### A. `struct-view`（固定標頭／遙測結構）
```json
{
  "id": "example-demo-header-v1",
  "schemaVersion": "1.0",
  "mode": "struct-view",
  "name": "DEMO_HEADER",
  "endianness": "little",
  "structSize": 16,
  "match": { "magic": { "offset": 0, "hex": "44454D4F" }, "filePatterns": ["*demo_hdr*.bin"] },
  "fields": [
    { "name": "MAGIC", "offset": "0x00", "size": 4, "type": "ascii" },
    { "name": "TEMP_RAW", "offset": "0x04", "size": 2, "type": "int", "formula": "x * 0.1", "unit": "C",
      "expect": { "min": -20, "max": 85, "useEngineered": true, "severity": "error" } },
    { "name": "STATUS", "offset": "0x06", "size": 2, "type": "enum", "enums": { "0x00": "OK", "0x01": "ERR" },
      "expect": { "eq": 0, "severity": "error", "message": "Header status error ({STATUS})" } },
    { "name": "VCC_V", "offset": "0x08", "size": 4, "type": "float", "unit": "V",
      "expect": { "min": 3.0, "max": 3.6, "severity": "warn" } }
  ]
}
```

### B. `registers`（硬體 IP 暫存器映射）
```json
{
  "id": "example-demo-ip-v1",
  "schemaVersion": "1.0",
  "mode": "registers",
  "name": "DEMO_IP",
  "baseAddress": "0x40000000",
  "endianness": "little",
  "registers": [
    {
      "name": "CTRL", "offset": "0x00", "size": 4, "access": "RW", "resetValue": "0x00000000",
      "fields": [
        { "name": "EN", "bits": "0", "type": "uint" },
        { "name": "LEN", "bits": "15:8", "type": "uint" },
        { "name": "ERR", "bits": "31:24", "type": "hex", "expect": { "eq": 0, "severity": "error" } }
      ],
      "rules": [
        { "name": "EN_ZERO_LEN", "when": "EN == 1 && LEN == 0", "severity": "warn", "highlightFields": ["LEN"] }
      ]
    }
  ]
}
```

### C. `record-trace`（固定長度分頁紀錄／Ring Buffer）
```json
{
  "id": "example-demo-trace-v1",
  "schemaVersion": "1.0",
  "mode": "record-trace",
  "name": "DEMO_TRACE",
  "endianness": "little",
  "blockSize": 4096,
  "entrySize": 16,
  "discriminator": { "offset": 0, "size": 1, "mask": "0xFF" },
  "variants": {
    "0x01": {
      "name": "IO_DONE",
      "summaryFields": ["TAG", "STATUS", "LAT_US"],
      "fields": [
        { "name": "TYPE", "offset": 0, "size": 1, "type": "hex" },
        { "name": "STATUS", "offset": 1, "size": 1, "type": "hex", "expect": { "eq": 0, "severity": "error" } },
        { "name": "TAG", "offset": 2, "size": 2, "type": "uint" },
        { "name": "LAT_US", "offset": 4, "size": 4, "type": "uint", "unit": "us",
          "expect": { "max": 5000, "severity": "warn", "message": "High latency {LAT_US} us" } }
      ]
    },
    "0xFF": { "name": "EMPTY", "skip": true, "fields": [{ "name": "TYPE", "offset": 0, "size": 1, "type": "hex" }] }
  }
}
```

### D. `protocol-analyze`（變長協定封包＋32-bit 規格圖）
```json
{
  "id": "example-demo-proto-v1",
  "schemaVersion": "1.0",
  "mode": "protocol-analyze",
  "name": "DEMO_PROTO",
  "endianness": "big",
  "wordWidth": 4,
  "packetFraming": { "headerSize": 8, "dataSegLenOffset": 6 },
  "discriminator": { "offset": 0, "size": 1, "mask": "0xFF" },
  "variants": {
    "0x02": {
      "name": "RESP_PKT",
      "rows": [
        { "row": 0, "fields": [
          { "name": "TYPE", "bits": "31:24", "type": "hex" },
          { "name": "STATUS", "bits": "23:16", "type": "hex", "expect": { "eq": 0, "severity": "error" } },
          { "name": "TAG", "bits": "15:0", "type": "hex" }
        ]},
        { "row": 1, "fields": [
          { "name": "FLAGS", "bits": "31:16", "type": "hex" },
          { "name": "DATA_LEN", "bits": "15:0", "type": "uint" }
        ]}
      ]
    }
  }
}
```
