/**
 * Shared declarative rule evaluator for Record Trace & Protocol Analyze entries.
 * Supports rules attached to schema, variant, subVariant (e.g. SCSI CDB), and payloadSchema.
 * Rule formats:
 *   1. Simple:     { name?, field?, offset?, size?, msb?, lsb?, op, value, severity, message? }
 *   2. Expression: { name?, when: "Status == 0x02 && DataSegLen == 0", severity, message? }
 * Message strings support {FieldName} interpolation.
 */

const {readWordBigInt, extractBitfield, evalRuleExpr} = require('./codec');

const VALID_RULE_OPS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'bitmask_any', 'bitmask_all']);

const SEVERITY_RANK = {
  error: 3,
  warn: 2,
  info: 1
};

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
        type: f.type || 'uint'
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
          type: f.type || 'uint'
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

function parseRuleExpectedBig(rawVal) {
  if (typeof rawVal === 'bigint') return rawVal;
  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) return BigInt(Math.trunc(rawVal));
  if (typeof rawVal === 'string') {
    const s = rawVal.trim();
    if (/^0x/i.test(s)) return BigInt(s);
    if (/^-?\d+$/.test(s)) return BigInt(s);
  }
  return null;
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

function formatRuleMessage(template, varsBig, specs) {
  return String(template || '').replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => {
    if (!Object.prototype.hasOwnProperty.call(varsBig, name)) return m;
    const v = varsBig[name];
    const spec = specs.get(name);
    if (spec && (spec.type === 'hex' || spec.type === 'enum')) {
      return '0x' + v.toString(16).toUpperCase().padStart(2, '0');
    }
    return v.toString(10);
  });
}

function evaluateEntryRules(bytes, variant, schema, endian = 'little', extra = {}) {
  const subVariant = extra.subVariant || null;
  const payloadSchema = extra.payloadSchema || null;
  const payloadBytes = Array.isArray(extra.payloadBytes) ? extra.payloadBytes : null;

  const rules = [
    ...(Array.isArray(schema?.rules) ? schema.rules.map((r) => ({rule: r, scope: 'entry'})) : []),
    ...(Array.isArray(variant?.rules) ? variant.rules.map((r) => ({rule: r, scope: 'entry'})) : []),
    ...(Array.isArray(subVariant?.rules) ? subVariant.rules.map((r) => ({rule: r, scope: 'entry'})) : []),
    ...(Array.isArray(payloadSchema?.rules) ? payloadSchema.rules.map((r) => ({rule: r, scope: 'payload'})) : [])
  ];
  if (rules.length === 0) return {severity: null, ruleHits: []};

  const wordWidth = Number(schema?.wordWidth) || 4;
  const specs = collectFieldSpecs(variant, subVariant, payloadSchema, wordWidth);
  let varsNum = null;
  let varsBig = null;

  const ensureVars = () => {
    if (varsNum) return;
    varsNum = {};
    varsBig = {};
    for (const [name, spec] of specs.entries()) {
      const valBig = readSpecValueBig(spec, bytes, payloadBytes, endian);
      if (valBig !== null) {
        varsBig[name] = valBig;
        varsNum[name] = Number(valBig);
      }
    }
  };

  const hits = [];
  let maxRank = 0;
  let maxSev = null;

  for (const {rule, scope} of rules) {
    let triggered = false;
    let fallbackTarget = rule.field || rule.name || 'RULE';

    if (typeof rule.when === 'string' && rule.when.trim()) {
      ensureVars();
      const res = evalRuleExpr(rule.when, varsNum);
      triggered = Boolean(res.ok && res.value);
      fallbackTarget = rule.name || rule.when;
    } else {
      const spec = rule.field ? specs.get(rule.field) : null;
      const targetBuf = (spec?.source === 'payload' || scope === 'payload') ? payloadBytes : bytes;
      const offset = rule.offset !== undefined ? Number(rule.offset) : spec?.offset;
      const size = rule.size !== undefined ? Number(rule.size) : (spec?.size || 4);
      if (!Array.isArray(targetBuf) || offset === undefined || offset === null || offset < 0 ||
          offset + size > targetBuf.length) {
        continue;
      }
      const effEndian = spec?.endianness || (scope === 'payload' && payloadSchema?.endianness) || endian;
      let actualBig = readWordBigInt(targetBuf, offset, size, effEndian);
      const msb = rule.msb !== undefined ? Number(rule.msb) : spec?.msb;
      const lsb = rule.lsb !== undefined ? Number(rule.lsb) : spec?.lsb;
      if (msb !== null && msb !== undefined && lsb !== null && lsb !== undefined) {
        actualBig = extractBitfield(actualBig, msb, lsb);
      }
      const expectedBig = parseRuleExpectedBig(rule.value);
      if (expectedBig === null) continue;
      triggered = compareRuleOpBig(actualBig, rule.op || 'eq', expectedBig);
      fallbackTarget = rule.field || `@0x${offset.toString(16)}`;
    }

    if (triggered) {
      const sev = SEVERITY_RANK[rule.severity] ? rule.severity : 'warn';
      let msgText = rule.message ||
          (rule.when ? rule.when : `${fallbackTarget} ${rule.op || 'eq'} ${rule.value}`);
      if (msgText.includes('{')) {
        ensureVars();
        msgText = formatRuleMessage(msgText, varsBig, specs);
      }
      hits.push({
        severity: sev,
        name: rule.name || rule.field || 'RULE',
        message: msgText
      });
      if (SEVERITY_RANK[sev] > maxRank) {
        maxRank = SEVERITY_RANK[sev];
        maxSev = sev;
      }
    }
  }

  return {severity: maxSev, ruleHits: hits};
}

module.exports = {
  VALID_RULE_OPS,
  resolveProtocolSubVariant,
  resolveProtocolPayloadSchema,
  evaluateEntryRules
};
