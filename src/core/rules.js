/**
 * Isomorphic declarative rule evaluator & protocol spec resolver (Zero-Dependency).
 * Shared directly between Node.js Core/CLI/MCP/Workers (CommonJS) and VS Code Webview (window.BinsightRules).
 *
 * Supports all 4 schema modes (struct-view, record-trace, protocol-analyze, registers) with:
 *  - Inline field `expect` (positive contract: eq, min, max, in) & inline field `rules[]`
 *  - Outer `rules[]` on schema, register, variant, subVariant, and payloadSchema
 *  - Typed numeric decoding (int signed, float IEEE 754, optional `useEngineered: true`)
 *  - Field-level anomaly attribution (`fields[]`, optional `highlightFields` override)
 *  - `{FieldName}` / `{REG.FIELD}` message interpolation
 */
(function(root) {
const codec = (typeof require === 'function' && typeof module === 'object' && module.exports) ?
    require('./codec') :
    (root && root.BinsightMath);

const {
  readWordBigInt,
  extractBitfield,
  toSignedBigInt,
  decodeTypedFieldNumber,
  computeChecksum,
  evalRuleExpr,
  parseRuleExprIdentifiers
} = codec;

const VALID_RULE_OPS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'bitmask_any', 'bitmask_all']);

const SEVERITY_RANK = {
  error: 3,
  warn: 2,
  info: 1
};

function sanitizeRegAlias(name) {
  return String(name || '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
}

function parseRuleNumber(rawVal) {
  if (typeof rawVal === 'bigint') return Number(rawVal);
  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) return rawVal;
  if (typeof rawVal === 'string') {
    const s = rawVal.trim();
    if (/^-?0x[0-9a-f]+$/i.test(s)) {
      return s.startsWith('-') ? -parseInt(s.slice(1), 16) : parseInt(s, 16);
    }
    if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  }
  return null;
}

function parseRuleExpectedBig(rawVal) {
  if (typeof rawVal === 'bigint') return rawVal;
  if (typeof rawVal === 'number' && Number.isFinite(rawVal) && Number.isInteger(rawVal)) return BigInt(rawVal);
  if (typeof rawVal === 'string') {
    const s = rawVal.trim();
    if (/^-?0x[0-9a-f]+$/i.test(s)) {
      return s.startsWith('-') ? -BigInt(s.slice(1)) : BigInt(s);
    }
    if (/^-?\d+$/.test(s)) return BigInt(s);
  }
  return null;
}

function resolveProtocolSubVariant(headerBytes, variant) {
  if (!variant?.subVariants?.variants || !Array.isArray(headerBytes)) return null;
  const subDisc = variant.subVariants.discriminator || {offset: 16, size: 1, mask: 0xff};
  const off = Number(subDisc.offset) || 0;
  const sz = Math.max(1, Math.min(4, Number(subDisc.size) || 1));
  if (off < 0 || off + sz > headerBytes.length) return null;
  let val = 0;
  for (let i = 0; i < sz; i++) val = (val << 8) | (headerBytes[off + i] & 0xff);
  val = (val & (subDisc.mask ?? 0xff)) >>> 0;
  const hexKey = '0x' + val.toString(16).toUpperCase().padStart(2, '0');
  return variant.subVariants.variants[hexKey] || null;
}

function resolveProtocolPayloadSchema(headerBytes, variant, schema) {
  const ref = variant?.payloadRef;
  const map = schema?.payloadSchemas;
  if (!ref || !map || !Array.isArray(headerBytes)) return null;
  if (typeof ref === 'string') return map[ref] || null;
  if (typeof ref === 'object') {
    if (ref.match && typeof ref.match === 'object') {
      const mOff = Number(ref.match.offset) || 0;
      if (mOff < 0 || mOff >= headerBytes.length) return null;
      const actual = headerBytes[mOff] & 0xff;
      const allowed = (ref.match.values || []).map((v) =>
          typeof v === 'string' && /^0x/i.test(v) ? parseInt(v, 16) : Number(v));
      if (!allowed.includes(actual)) return null;
    }
    if (ref.byByte && typeof ref.byByte === 'object') {
      const bOff = Number(ref.byByte.offset) || 0;
      if (bOff < 0 || bOff >= headerBytes.length) return null;
      const byteVal = headerBytes[bOff] & 0xff;
      const hexKey = '0x' + byteVal.toString(16).toUpperCase().padStart(2, '0');
      const key = ref.byByte.map?.[hexKey] || ref.byByte.map?.[String(byteVal)];
      return key ? (map[key] || null) : null;
    }
  }
  return null;
}

function resolveProtocolPacketSpec(bytes, protoSch) {
  if (!Array.isArray(bytes) || !protoSch) return null;
  const disc = protoSch.discriminator || {offset: 0, size: 1, mask: 0x3f};
  const dOff = disc.offset || 0;
  const dSize = disc.size || 1;
  let raw = 0;
  for (let i = 0; i < dSize && dOff + i < bytes.length; i++) {
    raw |= bytes[dOff + i] << (i * 8);
  }
  const typeHex = '0x' + ((raw & (disc.mask ?? 0x3f)) >>> 0).toString(16).toUpperCase().padStart(2, '0');
  const variant = protoSch.variants && protoSch.variants[typeHex];
  if (!variant) return {typeHex, variant: null, subVariant: null, title: `UNKNOWN (${typeHex})`, activeRows: []};

  let activeRows = variant.rows || [];
  let subLabel = '';
  const subVar = resolveProtocolSubVariant(bytes, variant);
  if (subVar) {
    subLabel = ` — ${subVar.name}`;
    const byRow = new Map(activeRows.map((r) => [r.row, r]));
    for (const sr of subVar.rows || []) byRow.set(sr.row, sr);
    activeRows = Array.from(byRow.values()).sort((a, b) => a.row - b.row);
  }
  return {typeHex, variant, subVariant: subVar, title: `${variant.name}${subLabel}`, activeRows};
}

function hasFieldRules(fields) {
  return Array.isArray(fields) &&
      fields.some((f) => Boolean(f && (f.expect || f.checksum || (Array.isArray(f.rules) && f.rules.length > 0))));
}

function hasRowsFieldRules(rows) {
  return Array.isArray(rows) && rows.some((r) => hasFieldRules(r?.fields));
}

function collectInlineRulesFromFields(fields, scope) {
  const out = [];
  for (const f of fields || []) {
    if (!f?.name) continue;
    if (f.expect && typeof f.expect === 'object') {
      out.push({
        rule: {
          name: `${f.name}_EXPECT`,
          field: f.name,
          _expect: f.expect,
          severity: f.expect.severity || 'warn',
          message: f.expect.message || null,
          useEngineered: Boolean(f.expect.useEngineered),
          highlightFields: [f.name]
        },
        scope
      });
    }
    if (f.checksum && typeof f.checksum === 'object' && f.checksum.algo) {
      out.push({
        rule: {
          name: `${f.name}_CHECKSUM`,
          field: f.name,
          _checksum: f.checksum,
          severity: f.checksum.severity || 'error',
          message: f.checksum.message || null,
          highlightFields: [f.name]
        },
        scope
      });
    }
    if (Array.isArray(f.rules)) {
      for (const r of f.rules) {
        if (!r || typeof r !== 'object') continue;
        out.push({
          rule: {
            ...r,
            field: r.field || (r.when ? undefined : f.name),
            _implicitField: f.name
          },
          scope
        });
      }
    }
  }
  return out;
}

function collectInlineRulesFromRows(rows, scope) {
  const out = [];
  for (const r of rows || []) {
    for (const item of collectInlineRulesFromFields(r?.fields, scope)) out.push(item);
  }
  return out;
}

function collectFieldSpecs(variant, subVariant, payloadSchema, wordWidth = 4) {
  const specs = new Map();
  const addEntryFields = (fields, source, endianOverride = null) => {
    for (const f of fields || []) {
      if (!f?.name) continue;
      specs.set(f.name, {
        name: f.name,
        source,
        offset: f.offset,
        size: f.size || 4,
        msb: null,
        lsb: null,
        endianness: f.endianness || endianOverride,
        type: f.type || 'uint',
        scale: f.scale ?? null,
        valueOffset: f.valueOffset ?? 0,
        qFormat: f.qFormat || null,
        formula: f.formula || null,
        enums: f.enums || null
      });
    }
  };
  const addRows = (rows, source) => {
    for (const r of rows || []) {
      for (const f of r.fields || []) {
        if (!f?.name) continue;
        specs.set(f.name, {
          name: f.name,
          source,
          offset: (r.row || 0) * wordWidth,
          size: wordWidth,
          msb: f.msb,
          lsb: f.lsb,
          endianness: null,
          type: f.type || 'uint',
          scale: f.scale ?? null,
          valueOffset: f.valueOffset ?? 0,
          qFormat: f.qFormat || null,
          formula: f.formula || null,
          enums: f.enums || null
        });
      }
    }
  };

  if (variant?.fields) addEntryFields(variant.fields, 'entry');
  if (variant?.rows) addRows(variant.rows, 'entry');
  if (subVariant?.rows) addRows(subVariant.rows, 'entry');
  if (payloadSchema?.fields) addEntryFields(payloadSchema.fields, 'payload', payloadSchema.endianness || null);
  return specs;
}

function readSpecValueBig(spec, entryBytes, payloadBytes, defaultEndian) {
  const buf = spec.source === 'payload' ? payloadBytes : entryBytes;
  if (!Array.isArray(buf)) return null;
  if (spec.offset === undefined || spec.offset === null || spec.offset < 0 || spec.offset + spec.size > buf.length) {
    return null;
  }
  let valBig = readWordBigInt(buf, spec.offset, spec.size, spec.endianness || defaultEndian);
  if (spec.msb !== null && spec.msb !== undefined && spec.lsb !== null && spec.lsb !== undefined) {
    valBig = extractBitfield(valBig, spec.msb, spec.lsb);
  }
  return valBig;
}

function compareRuleOpBig(actualBig, op, expectedBig) {
  switch (op) {
    case 'eq': return actualBig === expectedBig;
    case 'ne': return actualBig !== expectedBig;
    case 'gt': return actualBig > expectedBig;
    case 'gte': return actualBig >= expectedBig;
    case 'lt': return actualBig < expectedBig;
    case 'lte': return actualBig <= expectedBig;
    case 'bitmask_any': return (actualBig & expectedBig) !== 0n;
    case 'bitmask_all': return (actualBig & expectedBig) === expectedBig;
    default: return false;
  }
}

function compareRuleOpNum(actualNum, op, expectedNum) {
  if (!Number.isFinite(actualNum) || !Number.isFinite(expectedNum)) return false;
  switch (op) {
    case 'eq': return Math.abs(actualNum - expectedNum) <= 1e-6;
    case 'ne': return Math.abs(actualNum - expectedNum) > 1e-6;
    case 'gt': return actualNum > expectedNum;
    case 'gte': return actualNum >= expectedNum;
    case 'lt': return actualNum < expectedNum;
    case 'lte': return actualNum <= expectedNum;
    default: return false;
  }
}

function compareFieldValue(actualBig, spec, op, rawExpected, useEngineered) {
  if (op === 'bitmask_any' || op === 'bitmask_all') {
    const expBig = parseRuleExpectedBig(rawExpected);
    return expBig !== null ? compareRuleOpBig(actualBig, op, expBig) : false;
  }
  const normType = String(spec?.type || 'uint').toLowerCase();
  const expBig = parseRuleExpectedBig(rawExpected);
  const expNum = parseRuleNumber(rawExpected);
  if (normType === 'float' || useEngineered || expBig === null) {
    if (expNum === null) return false;
    const actualNum = decodeTypedFieldNumber(actualBig, spec, Boolean(useEngineered));
    return compareRuleOpNum(actualNum, op, expNum);
  }
  if (normType === 'int') {
    const width = (spec?.msb !== null && spec?.msb !== undefined && spec?.lsb !== null && spec?.lsb !== undefined) ?
        (spec.msb - spec.lsb + 1) :
        ((spec?.size || 4) * 8);
    return compareRuleOpBig(toSignedBigInt(actualBig, width), op, expBig);
  }
  return compareRuleOpBig(actualBig, op, expBig);
}

function evaluateExpectViolation(actualBig, spec, expect, fieldName) {
  const useEng = Boolean(expect.useEngineered);
  if (expect.eq !== undefined && compareFieldValue(actualBig, spec, 'ne', expect.eq, useEng)) {
    return {
      violated: true,
      defaultMsg: `${fieldName} expected ${expect.eq}, got {${fieldName}}`
    };
  }
  const hasMin = expect.min !== undefined;
  const hasMax = expect.max !== undefined;
  if (hasMin && hasMax) {
    if (compareFieldValue(actualBig, spec, 'lt', expect.min, useEng) ||
        compareFieldValue(actualBig, spec, 'gt', expect.max, useEng)) {
      return {
        violated: true,
        defaultMsg: `${fieldName} out of expected range [${expect.min}..${expect.max}] ({${fieldName}})`
      };
    }
  } else if (hasMin && compareFieldValue(actualBig, spec, 'lt', expect.min, useEng)) {
    return {
      violated: true,
      defaultMsg: `${fieldName} below expected min ${expect.min} ({${fieldName}})`
    };
  } else if (hasMax && compareFieldValue(actualBig, spec, 'gt', expect.max, useEng)) {
    return {
      violated: true,
      defaultMsg: `${fieldName} above expected max ${expect.max} ({${fieldName}})`
    };
  }
  if (Array.isArray(expect.in) && expect.in.length > 0) {
    const matched = expect.in.some((v) => compareFieldValue(actualBig, spec, 'eq', v, useEng));
    if (!matched) {
      return {
        violated: true,
        defaultMsg: `${fieldName} not in expected set [${expect.in.join(', ')}] ({${fieldName}})`
      };
    }
  }
  return {violated: false, defaultMsg: ''};
}

function formatSingleVar(valBig, spec, useEngineered = false) {
  if (spec) {
    const normType = String(spec.type || 'uint').toLowerCase();
    if (useEngineered || normType === 'float') {
      const n = decodeTypedFieldNumber(valBig, spec, useEngineered);
      return Number.isFinite(n) ? String(Number(n.toPrecision(7))) : String(n);
    }
    if (normType === 'int') {
      const width = (spec.msb !== null && spec.msb !== undefined && spec.lsb !== null && spec.lsb !== undefined) ?
          (spec.msb - spec.lsb + 1) :
          ((spec.size || 4) * 8);
      return toSignedBigInt(valBig, width).toString(10);
    }
    if (normType === 'hex' || normType === 'enum') {
      return '0x' + valBig.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return valBig.toString(10);
}

function formatRuleMessage(template, varsBig, specs, useEngineered = false) {
  return String(template || '').replace(/\{([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\}/g, (m, name) => {
    if (!Object.prototype.hasOwnProperty.call(varsBig, name)) return m;
    return formatSingleVar(varsBig[name], specs.get(name), useEngineered);
  });
}

function resolveAttributedFields(rule, specs = null, scope = 'entry', endian = 'little') {
  if (Array.isArray(rule.highlightFields) && rule.highlightFields.length > 0) {
    return rule.highlightFields.slice();
  }
  if (rule._implicitField) return [rule._implicitField];
  if (rule.field) return [rule.field];
  if (typeof rule.when === 'string' && rule.when.trim()) {
    const parsed = parseRuleExprIdentifiers(rule.when);
    if (parsed.ok && Array.isArray(parsed.identifiers)) return parsed.identifiers;
  }
  if (rule.offset !== undefined && specs) {
    const rStart = Number(rule.offset);
    const rSize = Math.max(1, Number(rule.size) || 1);
    const rEnd = rStart + rSize;
    const matched = [];
    for (const [name, spec] of specs.entries()) {
      if (scope === 'payload' && spec.source !== 'payload') continue;
      if (scope !== 'payload' && spec.source === 'payload') continue;
      const sStart = Number(spec.offset);
      const sSize = Math.max(1, Number(spec.size) || 1);
      const sEnd = sStart + sSize;
      if (rStart >= sEnd || rEnd <= sStart) continue;
      if (spec.msb !== null && spec.msb !== undefined && spec.lsb !== null && spec.lsb !== undefined) {
        const effEndian = spec.endianness || endian;
        let bitLow = 0;
        let bitHigh = sSize * 8 - 1;
        if (rStart >= sStart && rEnd <= sEnd) {
          if (effEndian === 'big') {
            bitHigh = (sEnd - rStart) * 8 - 1;
            bitLow = (sEnd - rEnd) * 8;
          } else {
            bitLow = (rStart - sStart) * 8;
            bitHigh = (rEnd - sStart) * 8 - 1;
          }
        }
        if (spec.msb < bitLow || spec.lsb > bitHigh) continue;
      }
      matched.push(name);
    }
    return matched;
  }
  return [];
}

function buildFieldAnomalyMap(ruleHits, sourceFilter = null) {
  const map = new Map();
  for (const hit of ruleHits || []) {
    if (!hit) continue;
    if (sourceFilter && hit.source && hit.source !== sourceFilter) continue;
    const sev = SEVERITY_RANK[hit.severity] ? hit.severity : 'warn';
    const rank = SEVERITY_RANK[sev];
    for (const fName of hit.fields || []) {
      const cur = map.get(fName);
      if (!cur) {
        map.set(fName, {severity: sev, hits: [hit]});
      } else {
        cur.hits.push(hit);
        if (rank > SEVERITY_RANK[cur.severity]) cur.severity = sev;
      }
    }
  }
  return map;
}

function runRulesOnSpecs(ruleEntries, specs, primaryBytes, payloadBytes, defaultEndian, payloadEndian = null) {
  if (!ruleEntries || ruleEntries.length === 0) {
    return {severity: null, counts: {error: 0, warn: 0, info: 0}, ruleHits: []};
  }

  let varsBig = null;
  let varsNumRaw = null;
  let varsNumEng = null;

  const ensureVars = (useEng = false) => {
    if (!varsBig) {
      varsBig = {};
      varsNumRaw = {};
      for (const [name, spec] of specs.entries()) {
        const valBig = readSpecValueBig(spec, primaryBytes, payloadBytes, defaultEndian);
        if (valBig !== null) {
          varsBig[name] = valBig;
          varsNumRaw[name] = decodeTypedFieldNumber(valBig, spec, false);
        }
      }
    }
    if (useEng && !varsNumEng) {
      varsNumEng = {};
      for (const [name, spec] of specs.entries()) {
        if (Object.prototype.hasOwnProperty.call(varsBig, name)) {
          varsNumEng[name] = decodeTypedFieldNumber(varsBig[name], spec, true);
        }
      }
    }
    return useEng ? varsNumEng : varsNumRaw;
  };

  const hits = [];
  const counts = {error: 0, warn: 0, info: 0};
  let maxRank = 0;
  let maxSev = null;

  for (const {rule, scope} of ruleEntries) {
    const useEng = Boolean(rule.useEngineered);
    let triggered = false;
    let defaultMsg = '';
    let fallbackTarget = rule.field || rule._implicitField || rule.name || 'RULE';

    if (rule._checksum) {
      const spec = specs.get(rule.field);
      if (!spec || typeof computeChecksum !== 'function') continue;
      const targetBuf = (spec.source === 'payload' || scope === 'payload') ? payloadBytes : primaryBytes;
      const actualBig = readSpecValueBig(spec, primaryBytes, payloadBytes, defaultEndian);
      if (!Array.isArray(targetBuf) || actualBig === null) continue;
      const start = Number(rule._checksum.start) || 0;
      const end = rule._checksum.end !== undefined && rule._checksum.end !== null ?
          Number(rule._checksum.end) :
          (rule._checksum.length !== undefined ? start + Number(rule._checksum.length) : spec.offset);
      if (start < 0 || end <= start || end > targetBuf.length) continue;
      const computed = computeChecksum(targetBuf, rule._checksum.algo, start, end);
      if (computed === null) continue;
      const computedBig = BigInt(computed >>> 0);
      if (actualBig !== computedBig) {
        triggered = true;
        const padHex = Math.max(2, (spec.size || 2) * 2);
        const actHex = '0x' + actualBig.toString(16).toUpperCase().padStart(padHex, '0');
        const cmpHex = '0x' + computedBig.toString(16).toUpperCase().padStart(padHex, '0');
        defaultMsg = `${rule.field} ${rule._checksum.algo} mismatch: stored ${actHex}, computed ${cmpHex} (0x${
            start.toString(16).toUpperCase()}..0x${(end - 1).toString(16).toUpperCase()})`;
      }
    } else if (rule._expect) {
      const spec = specs.get(rule.field);
      if (!spec) continue;
      const actualBig = readSpecValueBig(spec, primaryBytes, payloadBytes, defaultEndian);
      if (actualBig === null) continue;
      const expRes = evaluateExpectViolation(actualBig, spec, rule._expect, rule.field);
      triggered = expRes.violated;
      defaultMsg = expRes.defaultMsg;
    } else if (typeof rule.when === 'string' && rule.when.trim()) {
      const vars = ensureVars(useEng);
      const res = evalRuleExpr(rule.when, vars);
      triggered = Boolean(res.ok && res.value);
      fallbackTarget = rule.name || rule.when;
      defaultMsg = rule.when;
    } else {
      const targetFieldName = rule.field || rule._implicitField;
      const spec = targetFieldName ? specs.get(targetFieldName) : null;
      const targetBuf = (spec?.source === 'payload' || scope === 'payload') ? payloadBytes : primaryBytes;
      const offset = rule.offset !== undefined ? Number(rule.offset) : spec?.offset;
      const size = rule.size !== undefined ? Number(rule.size) : (spec?.size || 4);
      if (!Array.isArray(targetBuf) || offset === undefined || offset === null || offset < 0 ||
          offset + size > targetBuf.length) {
        continue;
      }
      const effEndian = spec?.endianness || (scope === 'payload' && payloadEndian) || defaultEndian;
      let actualBig = readWordBigInt(targetBuf, offset, size, effEndian);
      const msb = rule.msb !== undefined ? Number(rule.msb) : spec?.msb;
      const lsb = rule.lsb !== undefined ? Number(rule.lsb) : spec?.lsb;
      if (msb !== null && msb !== undefined && lsb !== null && lsb !== undefined) {
        actualBig = extractBitfield(actualBig, msb, lsb);
      }
      const effSpec = spec || {size, msb, lsb, type: 'uint'};
      triggered = compareFieldValue(actualBig, effSpec, rule.op || 'eq', rule.value, useEng);
      fallbackTarget = targetFieldName || `@0x${offset.toString(16)}`;
      defaultMsg = `${fallbackTarget} ${rule.op || 'eq'} ${rule.value}`;
    }

    if (triggered) {
      const sev = SEVERITY_RANK[rule.severity] ? rule.severity : 'warn';
      let msgText = rule.message || defaultMsg || fallbackTarget;
      if (msgText.includes('{')) {
        ensureVars(useEng);
        msgText = formatRuleMessage(msgText, varsBig, specs, useEng);
      }
      hits.push({
        severity: sev,
        name: rule.name || rule.field || rule._implicitField || 'RULE',
        message: msgText,
        fields: resolveAttributedFields(rule, specs, scope, scope === 'payload' && payloadEndian ? payloadEndian : defaultEndian),
        source: scope
      });
      counts[sev] = (counts[sev] || 0) + 1;
      if (SEVERITY_RANK[sev] > maxRank) {
        maxRank = SEVERITY_RANK[sev];
        maxSev = sev;
      }
    }
  }

  return {severity: maxSev, counts, ruleHits: hits};
}

function evaluateEntryRules(bytes, variant, schema, endian = 'little', extra = {}) {
  const subVariant = extra.subVariant || null;
  const payloadSchema = extra.payloadSchema || null;
  const payloadBytes = Array.isArray(extra.payloadBytes) ? extra.payloadBytes : null;

  const ruleEntries = [
    ...(Array.isArray(schema?.rules) ? schema.rules.map((r) => ({rule: r, scope: 'entry'})) : []),
    ...(Array.isArray(variant?.rules) ? variant.rules.map((r) => ({rule: r, scope: 'entry'})) : []),
    ...collectInlineRulesFromFields(variant?.fields, 'entry'),
    ...collectInlineRulesFromRows(variant?.rows, 'entry'),
    ...(Array.isArray(subVariant?.rules) ? subVariant.rules.map((r) => ({rule: r, scope: 'entry'})) : []),
    ...collectInlineRulesFromRows(subVariant?.rows, 'entry'),
    ...(Array.isArray(payloadSchema?.rules) ? payloadSchema.rules.map((r) => ({rule: r, scope: 'payload'})) : []),
    ...collectInlineRulesFromFields(payloadSchema?.fields, 'payload')
  ];
  if (ruleEntries.length === 0) return {severity: null, ruleHits: []};

  const wordWidth = Number(schema?.wordWidth) || 4;
  const specs = collectFieldSpecs(variant, subVariant, payloadSchema, wordWidth);
  const res = runRulesOnSpecs(ruleEntries, specs, bytes, payloadBytes, endian, payloadSchema?.endianness || null);
  return {severity: res.severity, ruleHits: res.ruleHits};
}

function evaluateStructRules(bytes, schema, endian = null) {
  if (!schema || !Array.isArray(bytes)) {
    return {severity: null, counts: {error: 0, warn: 0, info: 0}, ruleHits: [], fieldMap: new Map()};
  }
  const fields = Array.isArray(schema.fields) ? schema.fields : [];
  const ruleEntries = [
    ...collectInlineRulesFromFields(fields, 'struct'),
    ...(Array.isArray(schema.rules) ? schema.rules.map((r) => ({rule: r, scope: 'struct'})) : [])
  ];
  if (ruleEntries.length === 0) {
    return {severity: null, counts: {error: 0, warn: 0, info: 0}, ruleHits: [], fieldMap: new Map()};
  }
  const specs = new Map();
  for (const f of fields) {
    if (!f?.name) continue;
    specs.set(f.name, {
      name: f.name,
      source: 'struct',
      offset: f.offset || 0,
      size: f.size || 4,
      msb: null,
      lsb: null,
      endianness: f.endianness || null,
      type: f.type || 'uint',
      scale: f.scale ?? null,
      valueOffset: f.valueOffset ?? 0,
      qFormat: f.qFormat || null,
      formula: f.formula || null,
      enums: f.enums || null
    });
  }
  const effEndian = endian || schema.endianness || 'little';
  const res = runRulesOnSpecs(ruleEntries, specs, bytes, null, effEndian);
  return {...res, fieldMap: buildFieldAnomalyMap(res.ruleHits)};
}

function evaluateRegistersRules(bytes, schema, endian = null) {
  const empty = {
    severity: null,
    counts: {error: 0, warn: 0, info: 0},
    ruleHits: [],
    regMap: new Map(),
    bitfieldMap: new Map()
  };
  if (!schema || !Array.isArray(schema.registers) || !Array.isArray(bytes)) return empty;

  const effEndian = endian || schema.endianness || 'little';
  const allHits = [];
  const counts = {error: 0, warn: 0, info: 0};
  const regMap = new Map();
  const bitfieldMap = new Map();
  let maxRank = 0;
  let maxSev = null;

  const addToMap = (map, key, hit) => {
    const cur = map.get(key);
    if (!cur) {
      map.set(key, {severity: hit.severity, hits: [hit]});
    } else {
      cur.hits.push(hit);
      if (SEVERITY_RANK[hit.severity] > SEVERITY_RANK[cur.severity]) cur.severity = hit.severity;
    }
  };

  const recordHit = (hit, regName, bfNames = []) => {
    allHits.push(hit);
    counts[hit.severity] = (counts[hit.severity] || 0) + 1;
    if (SEVERITY_RANK[hit.severity] > maxRank) {
      maxRank = SEVERITY_RANK[hit.severity];
      maxSev = hit.severity;
    }
    if (regName) addToMap(regMap, regName, hit);
    for (const bfName of bfNames) {
      if (regName && bfName) addToMap(bitfieldMap, `${regName}::${bfName}`, hit);
    }
  };

  // 1. Per-register bitfield inline expect/rules & register.rules[]
  for (const reg of schema.registers) {
    const regSize = reg.size || 4;
    const regOff = reg.offset || 0;
    if (regOff + regSize > bytes.length) continue;

    const regRules = [
      ...collectInlineRulesFromFields(reg.fields, 'register'),
      ...(Array.isArray(reg.rules) ? reg.rules.map((r) => ({rule: r, scope: 'register'})) : [])
    ];
    if (regRules.length === 0) continue;

    const regSpecs = new Map();
    regSpecs.set(reg.name, {
      name: reg.name,
      source: 'register',
      offset: regOff,
      size: regSize,
      msb: null,
      lsb: null,
      endianness: effEndian,
      type: 'hex'
    });
    for (const bf of reg.fields || []) {
      if (!bf?.name) continue;
      regSpecs.set(bf.name, {
        name: bf.name,
        source: 'register',
        offset: regOff,
        size: regSize,
        msb: bf.msb,
        lsb: bf.lsb,
        endianness: effEndian,
        type: bf.type || 'uint',
        scale: bf.scale ?? null,
        valueOffset: bf.valueOffset ?? 0,
        qFormat: bf.qFormat || null,
        formula: bf.formula || null,
        enums: bf.enums || null
      });
    }
    const res = runRulesOnSpecs(regRules, regSpecs, bytes, null, effEndian);
    for (const h of res.ruleHits) {
      const enriched = {...h, registerName: reg.name};
      const bfNames = (h.fields || []).filter((fn) => fn !== reg.name);
      recordHit(enriched, reg.name, bfNames);
    }
  }

  // 2. Schema-level cross-register rules[] (supports REG, REG.FIELD, and sanitized aliases)
  if (Array.isArray(schema.rules) && schema.rules.length > 0) {
    const globalSpecs = new Map();
    const aliasToTarget = new Map();

    for (const reg of schema.registers) {
      const regSize = reg.size || 4;
      const regOff = reg.offset || 0;
      if (regOff + regSize > bytes.length) continue;
      const regAlias = sanitizeRegAlias(reg.name);
      const regSpec = {
        name: reg.name,
        source: 'register',
        offset: regOff,
        size: regSize,
        msb: null,
        lsb: null,
        endianness: effEndian,
        type: 'hex'
      };
      globalSpecs.set(reg.name, regSpec);
      aliasToTarget.set(reg.name, {regName: reg.name, bfName: null});
      if (regAlias && regAlias !== reg.name) {
        globalSpecs.set(regAlias, regSpec);
        aliasToTarget.set(regAlias, {regName: reg.name, bfName: null});
      }
      for (const bf of reg.fields || []) {
        if (!bf?.name) continue;
        const bfSpec = {
          name: bf.name,
          source: 'register',
          offset: regOff,
          size: regSize,
          msb: bf.msb,
          lsb: bf.lsb,
          endianness: effEndian,
          type: bf.type || 'uint',
          scale: bf.scale ?? null,
          valueOffset: bf.valueOffset ?? 0,
          qFormat: bf.qFormat || null,
          formula: bf.formula || null,
          enums: bf.enums || null
        };
        const dotKey = `${reg.name}.${bf.name}`;
        globalSpecs.set(dotKey, bfSpec);
        aliasToTarget.set(dotKey, {regName: reg.name, bfName: bf.name});
        if (regAlias && regAlias !== reg.name) {
          const aliasDot = `${regAlias}.${bf.name}`;
          globalSpecs.set(aliasDot, bfSpec);
          aliasToTarget.set(aliasDot, {regName: reg.name, bfName: bf.name});
        }
        if (!globalSpecs.has(bf.name)) {
          globalSpecs.set(bf.name, bfSpec);
          aliasToTarget.set(bf.name, {regName: reg.name, bfName: bf.name});
        }
      }
    }

    const res = runRulesOnSpecs(
        schema.rules.map((r) => ({rule: r, scope: 'register'})), globalSpecs, bytes, null, effEndian);
    for (const h of res.ruleHits) {
      const touchedRegs = new Set();
      const touchedBfs = [];
      for (const fn of h.fields || []) {
        const tgt = aliasToTarget.get(fn);
        if (tgt) {
          touchedRegs.add(tgt.regName);
          if (tgt.bfName) touchedBfs.push(tgt);
        }
      }
      allHits.push(h);
      counts[h.severity] = (counts[h.severity] || 0) + 1;
      if (SEVERITY_RANK[h.severity] > maxRank) {
        maxRank = SEVERITY_RANK[h.severity];
        maxSev = h.severity;
      }
      for (const rn of touchedRegs) addToMap(regMap, rn, h);
      for (const {regName, bfName} of touchedBfs) addToMap(bitfieldMap, `${regName}::${bfName}`, h);
    }
  }

  return {severity: maxSev, counts, ruleHits: allHits, regMap, bitfieldMap};
}

const api = {
  VALID_RULE_OPS,
  SEVERITY_RANK,
  resolveProtocolSubVariant,
  resolveProtocolPayloadSchema,
  resolveProtocolPacketSpec,
  hasFieldRules,
  hasRowsFieldRules,
  buildFieldAnomalyMap,
  evaluateEntryRules,
  evaluateStructRules,
  evaluateRegistersRules
};

if (typeof module === 'object' && module.exports) {
  module.exports = api;
}
if (root && typeof root === 'object') {
  root.BinsightRules = api;
}
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
