/**
 * Zero-dependency semantic & rule validator for *.binsight.json (v1.0).
 * Shared by configDiscovery (load gate), VS Code Problems panel, CLI `binsight schemas validate`, and CI.
 */

const {evalFieldExpr, parseRuleExprIdentifiers} = require('./codec');
const {VALID_RULE_OPS} = require('./rules');

const VALID_MODES = new Set(['registers', 'struct-view', 'record-trace', 'protocol-analyze']);
const VALID_FIELD_TYPES =
    new Set(['uint', 'int', 'hex', 'bin', 'float', 'fixed', 'scaled', 'ascii', 'utf16be', 'utf16le', 'enum']);
const VALID_ACCESS = new Set(['RW', 'RO', 'WO', 'W1C', 'RC']);
const VALID_SEVERITIES = new Set(['error', 'warn', 'info']);
const VALID_CHECKSUM_ALGOS = new Set(['crc32', 'crc16_ccitt', 'crc16_modbus', 'sum8', 'sum16', 'xor8']);

const LEGACY_ALIAS_MAP = {
  bitfields: 'fields',
  expr: 'formula',
  values: 'enums'
};

const ALLOWED_ROOT_COMMON = [
  '$schema', 'schemaVersion', 'id', 'mode', 'name', 'description', 'endianness', 'baseAddress',
  'allowOverlap', 'match', 'rules', 'aiSummary'
];
const ALLOWED_ROOT_BY_MODE = {
  registers: new Set([...ALLOWED_ROOT_COMMON, 'registers', 'groups']),
  'struct-view': new Set([...ALLOWED_ROOT_COMMON, 'structSize', 'fields']),
  'record-trace': new Set([...ALLOWED_ROOT_COMMON, 'blockSize', 'entrySize', 'discriminator', 'variants', 'defaultVariant']),
  'protocol-analyze': new Set([
    ...ALLOWED_ROOT_COMMON, 'wordWidth', 'packetFraming', 'correlation', 'discriminator', 'payloadSchemas', 'variants'
  ])
};

const ALLOWED_MATCH = new Set(['filePatterns', 'magic']);
const ALLOWED_MAGIC = new Set(['offset', 'hex']);
const ALLOWED_AI_SUMMARY = new Set(['includeFields', 'excludeFields']);
const ALLOWED_RULE = new Set([
  'name', 'when', 'field', 'offset', 'size', 'msb', 'lsb', 'op', 'value', 'severity', 'message', 'highlightFields',
  'useEngineered'
]);
const ALLOWED_EXPECT = new Set(['eq', 'min', 'max', 'in', 'severity', 'message', 'useEngineered']);
const ALLOWED_CHECKSUM = new Set(['algo', 'start', 'end', 'length', 'severity', 'message']);
const ALLOWED_CORRELATION = new Set(['tagOffset', 'tagSize', 'requestTypes', 'responseTypes', 'dataTypes']);
const ALLOWED_BITFIELD = new Set([
  'name', 'bits', 'type', 'reserved', 'allowOverlap', 'scale', 'valueOffset', 'unit', 'qFormat', 'formula', 'description',
  'enums', 'expect', 'rules'
]);
const ALLOWED_ENTRY_FIELD = new Set([
  'name', 'offset', 'size', 'endianness', 'type', 'allowOverlap', 'scale', 'valueOffset', 'unit', 'qFormat', 'formula',
  'description', 'enums', 'expect', 'checksum', 'rules'
]);
const ALLOWED_REGISTER = new Set([
  'name', 'offset', 'size', 'count', 'stride', 'access', 'resetValue', 'allowOverlap', 'type', 'description', 'fields',
  'rules'
]);
const ALLOWED_GROUP = new Set(['name', 'offset', 'count', 'stride', 'allowOverlap', 'description', 'registers']);
const ALLOWED_DISC = new Set(['offset', 'size', 'mask']);
const ALLOWED_TRACE_VARIANT = new Set([
  'name', 'description', 'skip', 'allowOverlap', 'summaryFields', 'embeddedProtocol', 'rules', 'fields'
]);
const ALLOWED_EMBEDDED_PROTO = new Set(['schemaId', 'offset', 'length']);
const ALLOWED_FRAMING = new Set(['headerSize', 'ehsLenOffset', 'dataSegLenOffset']);
const ALLOWED_PROTO_ROW = new Set(['row', 'allowOverlap', 'fields']);
const ALLOWED_PAYLOAD_SCHEMA = new Set(['name', 'description', 'endianness', 'allowOverlap', 'rules', 'fields']);
const ALLOWED_PAYLOAD_REF_OBJ = new Set(['match', 'byByte']);
const ALLOWED_PROTO_SUBVARIANTS = new Set(['discriminator', 'variants']);
const ALLOWED_PROTO_SUBVARIANT = new Set(['name', 'description', 'allowOverlap', 'rules', 'rows']);
const ALLOWED_PROTO_VARIANT = new Set(['name', 'description', 'allowOverlap', 'rows', 'rules', 'payloadRef', 'subVariants']);

function parseNumStrict(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const s = val.trim();
    if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16);
    if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  }
  return null;
}

function parseBigStrict(val) {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number' && Number.isFinite(val) && Number.isInteger(val)) return BigInt(val);
  if (typeof val === 'string') {
    const s = val.trim();
    if (/^0x[0-9a-f]+$/i.test(s)) return BigInt(s);
    if (/^-?\d+$/.test(s)) return BigInt(s);
  }
  return null;
}

function parseRuleNumStrict(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const s = val.trim();
    if (/^-?0x[0-9a-f]+$/i.test(s)) {
      return s.startsWith('-') ? -parseInt(s.slice(1), 16) : parseInt(s, 16);
    }
    if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  }
  return null;
}

function sanitizeRegAlias(name) {
  return String(name || '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
}

function validateFieldExpect(expect, locPath, fieldName, rep) {
  if (expect === undefined || expect === null) return;
  if (typeof expect !== 'object' || Array.isArray(expect)) {
    rep.error('EXPECT_INVALID', locPath, fieldName || 'expect', `"expect" on "${fieldName || locPath}" must be an object.`);
    return;
  }
  checkAllowedKeys(expect, ALLOWED_EXPECT, locPath, rep);
  const hasEq = expect.eq !== undefined;
  const hasMin = expect.min !== undefined;
  const hasMax = expect.max !== undefined;
  const hasIn = expect.in !== undefined;
  if (!hasEq && !hasMin && !hasMax && !hasIn) {
    rep.error(
        'EXPECT_EMPTY', locPath, fieldName || 'expect',
        `"expect" on "${fieldName || locPath}" must define at least one of: eq, min, max, in.`);
  }
  if (expect.severity !== undefined && !VALID_SEVERITIES.has(String(expect.severity))) {
    rep.warn(
        'RULE_INVALID_SEVERITY', `${locPath}.severity`, String(expect.severity),
        `Unknown expect severity "${expect.severity}"; expected error, warn, or info.`);
  }
  if (hasEq && parseRuleNumStrict(expect.eq) === null) {
    rep.error('EXPECT_VALUE_INVALID', `${locPath}.eq`, fieldName || 'eq', `"expect.eq" on "${fieldName || locPath}" must be a number or hex string.`);
  }
  const minVal = hasMin ? parseRuleNumStrict(expect.min) : null;
  const maxVal = hasMax ? parseRuleNumStrict(expect.max) : null;
  if (hasMin && minVal === null) {
    rep.error('EXPECT_VALUE_INVALID', `${locPath}.min`, fieldName || 'min', `"expect.min" on "${fieldName || locPath}" must be a number or hex string.`);
  }
  if (hasMax && maxVal === null) {
    rep.error('EXPECT_VALUE_INVALID', `${locPath}.max`, fieldName || 'max', `"expect.max" on "${fieldName || locPath}" must be a number or hex string.`);
  }
  if (minVal !== null && maxVal !== null && minVal > maxVal) {
    rep.error(
        'EXPECT_RANGE_INVALID', locPath, fieldName || 'min',
        `"expect" range on "${fieldName || locPath}" has min (${minVal}) > max (${maxVal}).`);
  }
  if (hasIn) {
    if (!Array.isArray(expect.in) || expect.in.length === 0 || expect.in.some((v) => parseRuleNumStrict(v) === null)) {
      rep.error(
          'EXPECT_VALUE_INVALID', `${locPath}.in`, fieldName || 'in',
          `"expect.in" on "${fieldName || locPath}" must be a non-empty array of numbers or hex strings.`);
    }
  }
}

function validateFieldChecksum(cs, locPath, fieldName, fieldOffset, maxByteSpan, rep) {
  if (cs === undefined || cs === null) return;
  if (typeof cs !== 'object' || Array.isArray(cs)) {
    rep.error('CHECKSUM_INVALID', locPath, fieldName || 'checksum', `"checksum" on "${fieldName || locPath}" must be an object.`);
    return;
  }
  checkAllowedKeys(cs, ALLOWED_CHECKSUM, locPath, rep);
  const algo = String(cs.algo || '').toLowerCase();
  if (!VALID_CHECKSUM_ALGOS.has(algo)) {
    rep.error(
        'CHECKSUM_ALGO_INVALID', `${locPath}.algo`, String(cs.algo || 'algo'),
        `Unsupported checksum algo "${cs.algo}". Expected one of: ${[...VALID_CHECKSUM_ALGOS].join(', ')}.`);
  }
  if (cs.severity !== undefined && !VALID_SEVERITIES.has(String(cs.severity))) {
    rep.warn(
        'RULE_INVALID_SEVERITY', `${locPath}.severity`, String(cs.severity),
        `Unknown checksum severity "${cs.severity}"; expected error, warn, or info.`);
  }
  const start = cs.start !== undefined ? parseNumStrict(cs.start) : 0;
  if (start === null || start < 0) {
    rep.error('CHECKSUM_RANGE_INVALID', `${locPath}.start`, fieldName || 'start', `"checksum.start" must be a non-negative integer.`);
    return;
  }
  let end;
  if (cs.length !== undefined) {
    const len = parseNumStrict(cs.length);
    if (len === null || len < 1) {
      rep.error('CHECKSUM_RANGE_INVALID', `${locPath}.length`, fieldName || 'length', `"checksum.length" must be a positive integer.`);
      return;
    }
    end = start + len;
  } else if (cs.end !== undefined) {
    end = parseNumStrict(cs.end);
    if (end === null || end <= start) {
      rep.error('CHECKSUM_RANGE_INVALID', `${locPath}.end`, fieldName || 'end', `"checksum.end" must be greater than start (${start}).`);
      return;
    }
  } else {
    end = fieldOffset;
    if (end <= start) {
      rep.error(
          'CHECKSUM_RANGE_INVALID', locPath, fieldName || 'checksum',
          `Default checksum range [${start}..${end}) is empty; specify "end" or "length".`);
      return;
    }
  }
  if (maxByteSpan !== null && maxByteSpan > 0 && end > maxByteSpan) {
    rep.error(
        'CHECKSUM_RANGE_INVALID', locPath, fieldName || 'checksum',
        `Checksum range [${start}..${end}) exceeds container size (${maxByteSpan}B).`);
  }
}

function parseBitSpec(bits) {
  if (typeof bits === 'number' && Number.isInteger(bits)) return {msb: bits, lsb: bits};
  if (typeof bits !== 'string') return null;
  const s = bits.trim().replace(/^\[|\]$/g, '');
  if (/^\d+$/.test(s)) {
    const b = parseInt(s, 10);
    return {msb: b, lsb: b};
  }
  const m = s.match(/^(\d+)\s*:\s*(\d+)$/);
  if (!m) return null;
  const a = parseInt(m[1], 10);
  const b = parseInt(m[2], 10);
  return {msb: Math.max(a, b), lsb: Math.min(a, b)};
}

function createReporter() {
  const errors = [];
  const warnings = [];
  const push = (severity, code, locPath, key, message) => {
    const item = {code, severity, path: locPath, key: key || '', message};
    if (severity === 'error') errors.push(item);
    else warnings.push(item);
  };
  return {
    errors,
    warnings,
    error: (code, locPath, key, message) => push('error', code, locPath, key, message),
    warn: (code, locPath, key, message) => push('warn', code, locPath, key, message)
  };
}

function checkAllowedKeys(obj, allowed, locPath, rep, allowValuesKey = false) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  for (const k of Object.keys(obj)) {
    if (k.startsWith('x-')) continue;
    if (allowed.has(k)) continue;
    if (Object.prototype.hasOwnProperty.call(LEGACY_ALIAS_MAP, k) && !(allowValuesKey && k === 'values')) {
      rep.error(
          'LEGACY_ALIAS_REMOVED', `${locPath}.${k}`, k,
          `Legacy alias "${k}" is removed in Schema 1.0; use "${LEGACY_ALIAS_MAP[k]}" instead.`);
    } else {
      rep.error(
          'UNKNOWN_PROPERTY', `${locPath}.${k}`, k,
          `Unknown property "${k}" at ${locPath} (use "x-*" prefix for custom metadata).`);
    }
  }
}

function validateCodecProps(f, widthBits, locPath, rep) {
  if (f.type !== undefined && !VALID_FIELD_TYPES.has(String(f.type).toLowerCase())) {
    rep.error('INVALID_FIELD_TYPE', `${locPath}.type`, String(f.type), `Unsupported field type "${f.type}".`);
  }
  const normType = String(f.type || '').toLowerCase();
  if (normType === 'float' && widthBits !== 16 && widthBits !== 32 && widthBits !== 64) {
    rep.error(
        'FLOAT_INVALID_WIDTH', `${locPath}.type`, f.name || 'float',
        `Float field "${f.name || locPath}" must be 16, 32, or 64 bits wide (got ${widthBits} bits).`);
  }
  if (f.qFormat !== undefined && f.qFormat !== null) {
    const m = String(f.qFormat).match(/^(U?)Q(\d+)\.(\d+)$/i);
    if (!m) {
      rep.error('QFORMAT_INVALID', `${locPath}.qFormat`, String(f.qFormat), `Invalid qFormat "${f.qFormat}".`);
    } else {
      const total = parseInt(m[2], 10) + parseInt(m[3], 10);
      if (total > widthBits) {
        rep.error(
            'QFORMAT_INVALID', `${locPath}.qFormat`, String(f.qFormat),
            `qFormat "${f.qFormat}" requires ${total} bits, exceeding field width (${widthBits} bits).`);
      }
    }
  }
  if (f.formula !== undefined && f.formula !== null && String(f.formula).trim() !== '') {
    const res = evalFieldExpr(String(f.formula), 1);
    if (!res.ok) {
      rep.error(
          'FORMULA_SYNTAX_ERROR', `${locPath}.formula`, String(f.formula),
          `Invalid formula "${f.formula}" in "${f.name || locPath}": ${res.error}`);
    }
  }
  if (f.enums && typeof f.enums === 'object' && widthBits > 0 && widthBits <= 53) {
    const maxVal = Math.pow(2, widthBits) - 1;
    for (const ek of Object.keys(f.enums)) {
      const n = parseNumStrict(ek);
      if (n !== null && (n < 0 || n > maxVal)) {
        rep.warn(
            'ENUM_KEY_OUT_OF_RANGE', `${locPath}.enums`, ek,
            `Enum key "${ek}" in "${f.name || locPath}" exceeds ${widthBits}-bit unsigned range (0..${maxVal}).`);
      }
    }
  }
}

function validateBitFieldList(fields, maxBits, locPath, parentAllowOverlap, rep, overlapCode = 'BITFIELD_OVERLAP') {
  if (!Array.isArray(fields)) return;
  const spans = [];
  fields.forEach((bf, idx) => {
    const p = `${locPath}[${idx}]`;
    if (!bf || typeof bf !== 'object') {
      rep.error('INVALID_ITEM', p, 'fields', `Bitfield at ${p} must be an object.`);
      return;
    }
    checkAllowedKeys(bf, ALLOWED_BITFIELD, p, rep);
    if (!bf.name || typeof bf.name !== 'string') {
      rep.error('MISSING_REQUIRED', p, 'name', `Bitfield at ${p} requires a non-empty "name".`);
    }
    const spec = parseBitSpec(bf.bits);
    if (!spec) {
      rep.error('BITFIELD_OUT_OF_BOUNDS', `${p}.bits`, String(bf.bits), `Invalid bit range "${bf.bits}".`);
      return;
    }
    if (spec.lsb < 0 || spec.msb >= maxBits) {
      rep.error(
          'BITFIELD_OUT_OF_BOUNDS', `${p}.bits`, bf.name || String(bf.bits),
          `Bitfield "${bf.name || p}" [${spec.msb}:${spec.lsb}] exceeds ${maxBits}-bit container (0..${maxBits - 1}).`);
    } else {
      spans.push({name: bf.name || `#${idx}`, msb: spec.msb, lsb: spec.lsb, allow: Boolean(bf.allowOverlap), path: p});
    }
    validateCodecProps(bf, spec.msb - spec.lsb + 1, p, rep);
    validateFieldExpect(bf.expect, `${p}.expect`, bf.name, rep);
    if (bf.rules !== undefined) {
      const bfScope = bf.name ? new Set([bf.name]) : null;
      validateRulesList(bf.rules, `${p}.rules`, bfScope, rep, {implicitField: bf.name || null});
    }
  });

  spans.sort((a, b) => a.lsb - b.lsb || a.msb - b.msb);
  for (let i = 0; i < spans.length; i++) {
    for (let j = i + 1; j < spans.length; j++) {
      const a = spans[i];
      const b = spans[j];
      if (b.lsb > a.msb) break;
      if (parentAllowOverlap || a.allow || b.allow) continue;
      rep.error(
          overlapCode, b.path, b.name,
          `Bitfield "${b.name}" [${b.msb}:${b.lsb}] overlaps "${a.name}" [${a.msb}:${a.lsb}] (set "allowOverlap": true if intentional).`);
    }
  }
}

function validateEntryFields(fields, locPath, maxByteSpan, parentAllowOverlap, rep, collectNames = null) {
  if (!Array.isArray(fields)) return;
  let cursor = 0;
  const spans = [];
  fields.forEach((f, idx) => {
    const p = `${locPath}[${idx}]`;
    if (!f || typeof f !== 'object') {
      rep.error('INVALID_ITEM', p, 'fields', `Field at ${p} must be an object.`);
      return;
    }
    checkAllowedKeys(f, ALLOWED_ENTRY_FIELD, p, rep);
    if (!f.name || typeof f.name !== 'string') {
      rep.error('MISSING_REQUIRED', p, 'name', `Field at ${p} requires a non-empty "name".`);
    } else if (collectNames) {
      collectNames.add(f.name);
    }
    const off = f.offset !== undefined ? parseNumStrict(f.offset) : cursor;
    const size = f.size !== undefined ? parseNumStrict(f.size) : 4;
    if (off === null || off < 0) {
      rep.error('INVALID_OFFSET', `${p}.offset`, f.name || 'offset', `Invalid offset "${f.offset}" on "${f.name || p}".`);
      return;
    }
    if (size === null || size < 1) {
      rep.error('INVALID_SIZE', `${p}.size`, f.name || 'size', `Invalid size "${f.size}" on "${f.name || p}".`);
      return;
    }
    cursor = off + size;
    if (maxByteSpan !== null && maxByteSpan > 0 && off + size > maxByteSpan) {
      rep.error(
          'FIELD_EXCEEDS_STRUCT', p, f.name || 'offset',
          `Field "${f.name || p}" (@0x${off.toString(16)}, ${size}B) exceeds container size (${maxByteSpan}B).`);
    }
    spans.push({name: f.name || `#${idx}`, start: off, end: off + size, allow: Boolean(f.allowOverlap), path: p});
    validateCodecProps(f, size * 8, p, rep);
    validateFieldExpect(f.expect, `${p}.expect`, f.name, rep);
    validateFieldChecksum(f.checksum, `${p}.checksum`, f.name, off, maxByteSpan, rep);
    if (f.rules !== undefined) {
      const fScope = f.name ? new Set([f.name]) : null;
      validateRulesList(f.rules, `${p}.rules`, fScope, rep, {implicitField: f.name || null});
    }
  });

  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 0; i < spans.length; i++) {
    for (let j = i + 1; j < spans.length; j++) {
      const a = spans[i];
      const b = spans[j];
      if (b.start >= a.end) break;
      if (parentAllowOverlap || a.allow || b.allow) continue;
      rep.error(
          'FIELD_OFFSET_OVERLAP', b.path, b.name,
          `Field "${b.name}" [0x${b.start.toString(16)}..0x${(b.end - 1).toString(16)}] overlaps "${a.name}" [0x${a.start.toString(16)}..0x${(a.end - 1).toString(16)}] (set "allowOverlap": true if intentional).`);
    }
  }
}

function validateRulesList(rules, locPath, knownFields, rep, opts = {}) {
  if (!Array.isArray(rules)) return;
  const implicitField = opts.implicitField || null;
  rules.forEach((rule, idx) => {
    const p = `${locPath}[${idx}]`;
    if (!rule || typeof rule !== 'object') {
      rep.error('INVALID_ITEM', p, 'rules', `Rule at ${p} must be an object.`);
      return;
    }
    checkAllowedKeys(rule, ALLOWED_RULE, p, rep);
    if (rule.severity !== undefined && !VALID_SEVERITIES.has(String(rule.severity))) {
      rep.warn(
          'RULE_INVALID_SEVERITY', `${p}.severity`, String(rule.severity),
          `Unknown rule severity "${rule.severity}"; expected error, warn, or info.`);
    }

    if (rule.when !== undefined) {
      if (typeof rule.when !== 'string' || !rule.when.trim()) {
        rep.error('RULE_EXPR_SYNTAX_ERROR', `${p}.when`, 'when', `Rule "when" at ${p} must be a non-empty string.`);
      } else {
        const parsed = parseRuleExprIdentifiers(rule.when);
        if (!parsed.ok) {
          rep.error('RULE_EXPR_SYNTAX_ERROR', `${p}.when`, rule.when, `Invalid rule expression "${rule.when}": ${parsed.error}`);
        } else if (knownFields) {
          for (const id of parsed.identifiers) {
            if (!knownFields.has(id)) {
              rep.error(
                  'RULE_FIELD_NOT_FOUND', `${p}.when`, id,
                  `Rule expression "${rule.when}" references unknown field "${id}".`);
            }
          }
        }
      }
    } else {
      const targetField = rule.field || implicitField;
      if (!targetField && rule.offset === undefined) {
        rep.error('RULE_TARGET_MISSING', p, rule.name || 'rules', `Rule at ${p} must specify "when", "field", or "offset".`);
      }
      if (rule.op !== undefined && !VALID_RULE_OPS.has(String(rule.op))) {
        rep.error(
            'RULE_UNKNOWN_OP', `${p}.op`, String(rule.op),
            `Unsupported rule op "${rule.op}". Expected one of: ${[...VALID_RULE_OPS].join(', ')}.`);
      }
      if (rule.value === undefined || parseRuleNumStrict(rule.value) === null) {
        rep.error('RULE_VALUE_INVALID', `${p}.value`, String(rule.value), `Rule at ${p} requires a numeric or hex "value".`);
      }
      if (targetField && knownFields && !knownFields.has(targetField)) {
        rep.error('RULE_FIELD_NOT_FOUND', `${p}.field`, targetField, `Rule references unknown field "${targetField}".`);
      }
      if (rule.msb !== undefined || rule.lsb !== undefined) {
        const sz = parseNumStrict(rule.size) || 4;
        const msb = parseNumStrict(rule.msb);
        const lsb = parseNumStrict(rule.lsb);
        if (msb === null || lsb === null || lsb < 0 || msb < lsb || msb >= sz * 8) {
          rep.error('RULE_BITRANGE_INVALID', p, 'msb', `Invalid rule bit range [${rule.msb}:${rule.lsb}] for ${sz}B target.`);
        }
      }
    }

    if (rule.highlightFields !== undefined) {
      if (!Array.isArray(rule.highlightFields) ||
          rule.highlightFields.some((hf) => typeof hf !== 'string' || !hf.trim())) {
        rep.error(
            'RULE_HIGHLIGHT_INVALID', `${p}.highlightFields`, 'highlightFields',
            `Rule "highlightFields" at ${p} must be an array of non-empty field names.`);
      } else if (knownFields) {
        for (const hf of rule.highlightFields) {
          if (!knownFields.has(hf)) {
            rep.error(
                'RULE_FIELD_NOT_FOUND', `${p}.highlightFields`, hf,
                `Rule highlightFields references unknown field "${hf}".`);
          }
        }
      }
    }

    if (typeof rule.message === 'string' && knownFields) {
      for (const m of rule.message.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\}/g)) {
        if (!knownFields.has(m[1])) {
          rep.warn(
              'RULE_MSG_FIELD_UNKNOWN', `${p}.message`, m[1],
              `Rule message placeholder "{${m[1]}}" does not match any field in scope.`);
        }
      }
    }
  });
}

function validateMatchBlock(match, rep) {
  if (match === undefined || match === null) return;
  if (typeof match !== 'object' || Array.isArray(match)) {
    rep.error('INVALID_MATCH', '$.match', 'match', '"match" must be an object.');
    return;
  }
  checkAllowedKeys(match, ALLOWED_MATCH, '$.match', rep);
  if (match.filePatterns !== undefined) {
    if (!Array.isArray(match.filePatterns) || match.filePatterns.some((x) => typeof x !== 'string' || !x.trim())) {
      rep.error('INVALID_MATCH', '$.match.filePatterns', 'filePatterns', '"match.filePatterns" must be an array of non-empty strings.');
    }
  }
  if (match.magic !== undefined && match.magic !== null) {
    if (typeof match.magic !== 'object' || Array.isArray(match.magic)) {
      rep.error('MATCH_MAGIC_INVALID', '$.match.magic', 'magic', '"match.magic" must be an object.');
      return;
    }
    checkAllowedKeys(match.magic, ALLOWED_MAGIC, '$.match.magic', rep);
    const cleaned = String(match.magic.hex || '').replace(/^0x/i, '').replace(/\s+/g, '');
    if (!cleaned || cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
      rep.error(
          'MATCH_MAGIC_INVALID', '$.match.magic.hex', String(match.magic.hex || 'hex'),
          '"match.magic.hex" must be an even-length hex byte string (e.g. "42494E53").');
    }
    if (match.magic.offset !== undefined) {
      const off = parseNumStrict(match.magic.offset);
      if (off === null || off < 0) {
        rep.error('MATCH_MAGIC_INVALID', '$.match.magic.offset', 'offset', '"match.magic.offset" must be a non-negative integer.');
      }
    }
  }
}

function validateBinsightSchema(raw) {
  const rep = createReporter();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    rep.error('INVALID_ROOT', '$', '', 'Schema root must be a JSON object.');
    return {valid: false, errors: rep.errors, warnings: rep.warnings};
  }

  if (raw.schemaVersion !== undefined) {
    const m = String(raw.schemaVersion).trim().match(/^(\d+)\.(\d+)$/);
    if (!m || parseInt(m[1], 10) !== 1) {
      rep.error(
          'SCHEMA_VERSION_MAJOR', '$.schemaVersion', String(raw.schemaVersion),
          `Unsupported schemaVersion "${raw.schemaVersion}". Expected "1.x" (e.g. "1.0").`);
    }
  }

  const mode = String(raw.mode || 'registers').toLowerCase();
  if (!VALID_MODES.has(mode)) {
    rep.error(
        'INVALID_MODE', '$.mode', String(raw.mode),
        `Unsupported Binsight schema mode "${raw.mode}". Expected one of: ${[...VALID_MODES].join(', ')}.`);
    return {valid: false, errors: rep.errors, warnings: rep.warnings};
  }

  checkAllowedKeys(raw, ALLOWED_ROOT_BY_MODE[mode], '$', rep);

  if (!raw.name || typeof raw.name !== 'string' || !raw.name.trim()) {
    rep.error('MISSING_REQUIRED', '$.name', 'name', 'Schema requires a non-empty "name".');
  }
  if (raw.endianness !== undefined && !['little', 'big'].includes(String(raw.endianness).toLowerCase())) {
    rep.error('INVALID_ENDIANNESS', '$.endianness', String(raw.endianness), '"endianness" must be "little" or "big".');
  }

  validateMatchBlock(raw.match, rep);
  const rootAllowOverlap = Boolean(raw.allowOverlap);
  const allKnownFieldOrRegNames = new Set();

  if (mode === 'registers') {
    const rawRegs = Array.isArray(raw.registers) ? raw.registers : [];
    const rawGroups = Array.isArray(raw.groups) ? raw.groups : [];
    if (rawRegs.length === 0 && rawGroups.length === 0) {
      rep.error('MISSING_REQUIRED', '$', 'registers', 'Registers schema must define non-empty "registers" or "groups".');
    }
    const expandedSpans = [];
    let autoOffset = 0;

    const checkRegisterObj = (reg, p, absOff, size, itemName, parentAllow) => {
      if (![1, 2, 4, 8].includes(size)) {
        rep.error('REG_SIZE_INVALID', `${p}.size`, itemName, `Register "${itemName}" size must be 1, 2, 4, or 8 (got ${reg.size}).`);
        return;
      }
      if (reg.access !== undefined && !VALID_ACCESS.has(String(reg.access).toUpperCase())) {
        rep.warn('INVALID_ACCESS', `${p}.access`, String(reg.access), `Unknown access mode "${reg.access}" on "${itemName}".`);
      }
      if (reg.resetValue !== undefined && reg.resetValue !== null) {
        const rv = parseBigStrict(reg.resetValue);
        const maxBig = (1n << BigInt(size * 8)) - 1n;
        if (rv === null || rv < 0n || rv > maxBig) {
          rep.warn(
              'RESET_VALUE_OVERFLOW', `${p}.resetValue`, itemName,
              `resetValue "${reg.resetValue}" on "${itemName}" exceeds ${size * 8}-bit range.`);
        }
      }
      allKnownFieldOrRegNames.add(itemName);
      const alias = sanitizeRegAlias(itemName);
      if (alias) allKnownFieldOrRegNames.add(alias);
      for (const bf of reg.fields || []) {
        if (bf?.name) {
          allKnownFieldOrRegNames.add(bf.name);
          allKnownFieldOrRegNames.add(`${itemName}.${bf.name}`);
          if (alias) allKnownFieldOrRegNames.add(`${alias}.${bf.name}`);
        }
      }
      expandedSpans.push({
        name: itemName,
        start: absOff,
        end: absOff + size,
        allow: Boolean(parentAllow || reg.allowOverlap),
        path: p
      });
    };

    rawRegs.forEach((reg, idx) => {
      const p = `$.registers[${idx}]`;
      if (!reg || typeof reg !== 'object') {
        rep.error('INVALID_ITEM', p, 'registers', `Register at ${p} must be an object.`);
        return;
      }
      checkAllowedKeys(reg, ALLOWED_REGISTER, p, rep);
      const size = reg.size !== undefined ? parseNumStrict(reg.size) : 4;
      const baseOff = reg.offset !== undefined && reg.offset !== null ? parseNumStrict(reg.offset) : autoOffset;
      const count = reg.count !== undefined ? parseNumStrict(reg.count) : 1;
      const stride = reg.stride !== undefined ? parseNumStrict(reg.stride) : size;
      if (baseOff === null || baseOff < 0) {
        rep.error('INVALID_OFFSET', `${p}.offset`, reg.name || 'offset', `Invalid offset "${reg.offset}".`);
        return;
      }
      if (count === null || count < 1) {
        rep.error('INVALID_COUNT', `${p}.count`, reg.name || 'count', `Invalid count "${reg.count}".`);
        return;
      }
      if (size !== null && stride !== null && count > 1 && stride < size) {
        rep.error('STRIDE_TOO_SMALL', `${p}.stride`, reg.name || 'stride', `Register "${reg.name}" stride (${stride}B) < size (${size}B).`);
      }
      if ([1, 2, 4, 8].includes(size)) {
        validateBitFieldList(reg.fields, size * 8, `${p}.fields`, rootAllowOverlap || Boolean(reg.allowOverlap), rep);
      }
      if (reg.rules !== undefined) {
        const regBfNames = new Set((reg.fields || []).map((bf) => bf?.name).filter(Boolean));
        if (reg.name) regBfNames.add(reg.name);
        validateRulesList(reg.rules, `${p}.rules`, regBfNames, rep);
      }
      for (let c = 0; c < count; c++) {
        const off = baseOff + c * (stride || size || 4);
        autoOffset = off + (size || 4);
        const itemName = count > 1 ? `${reg.name || `REG_${idx}`}[${c}]` : (reg.name || `REG_${idx}`);
        checkRegisterObj(reg, p, off, size, itemName, rootAllowOverlap);
      }
    });

    rawGroups.forEach((grp, gIdx) => {
      const gp = `$.groups[${gIdx}]`;
      if (!grp || typeof grp !== 'object') {
        rep.error('INVALID_ITEM', gp, 'groups', `Group at ${gp} must be an object.`);
        return;
      }
      checkAllowedKeys(grp, ALLOWED_GROUP, gp, rep);
      const gOff = parseNumStrict(grp.offset);
      const gCount = grp.count !== undefined ? parseNumStrict(grp.count) : 1;
      const gRegs = Array.isArray(grp.registers) ? grp.registers : [];
      if (gOff === null || gOff < 0) {
        rep.error('INVALID_OFFSET', `${gp}.offset`, grp.name || 'offset', `Invalid group offset "${grp.offset}".`);
        return;
      }
      let relCur = 0;
      let singleSpan = 0;
      gRegs.forEach((reg, rIdx) => {
        const rp = `${gp}.registers[${rIdx}]`;
        if (!reg || typeof reg !== 'object') return;
        checkAllowedKeys(reg, ALLOWED_REGISTER, rp, rep);
        const rOff = reg.offset !== undefined ? parseNumStrict(reg.offset) : relCur;
        const rSize = reg.size !== undefined ? parseNumStrict(reg.size) : 4;
        if (rOff !== null && rSize !== null) {
          relCur = rOff + rSize;
          if (relCur > singleSpan) singleSpan = relCur;
        }
        if ([1, 2, 4, 8].includes(rSize)) {
          validateBitFieldList(
              reg.fields, rSize * 8, `${rp}.fields`,
              rootAllowOverlap || Boolean(grp.allowOverlap) || Boolean(reg.allowOverlap), rep);
        }
        if (reg.rules !== undefined) {
          const regBfNames = new Set((reg.fields || []).map((bf) => bf?.name).filter(Boolean));
          if (reg.name) regBfNames.add(reg.name);
          validateRulesList(reg.rules, `${rp}.rules`, regBfNames, rep);
        }
      });
      const gStride = grp.stride !== undefined ? parseNumStrict(grp.stride) : Math.max(4, singleSpan);
      if (gCount > 1 && gStride !== null && gStride < singleSpan) {
        rep.error(
            'STRIDE_TOO_SMALL', `${gp}.stride`, grp.name || 'stride',
            `Group "${grp.name}" stride (${gStride}B) is smaller than its registers span (${singleSpan}B).`);
      }
      for (let inst = 0; inst < (gCount || 1); inst++) {
        let inner = 0;
        const instBase = gOff + inst * (gStride || Math.max(4, singleSpan));
        gRegs.forEach((reg, rIdx) => {
          const rp = `${gp}.registers[${rIdx}]`;
          const relOff = reg.offset !== undefined ? parseNumStrict(reg.offset) : inner;
          const rSize = reg.size !== undefined ? parseNumStrict(reg.size) : 4;
          if (relOff === null) return;
          inner = relOff + (rSize || 4);
          checkRegisterObj(
              reg, rp, instBase + relOff, rSize, `${grp.name || `GRP_${gIdx}`}[${inst}].${reg.name || `REG_${rIdx}`}`,
              rootAllowOverlap || Boolean(grp.allowOverlap));
        });
      }
    });

    expandedSpans.sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 0; i < expandedSpans.length; i++) {
      for (let j = i + 1; j < expandedSpans.length; j++) {
        const a = expandedSpans[i];
        const b = expandedSpans[j];
        if (b.start >= a.end) break;
        if (a.allow || b.allow) continue;
        rep.error(
            'REG_OFFSET_OVERLAP', b.path, b.name,
            `Register "${b.name}" [0x${b.start.toString(16)}..0x${(b.end - 1).toString(16)}] overlaps "${a.name}" [0x${a.start.toString(16)}..0x${(a.end - 1).toString(16)}] (set "allowOverlap": true if intentional).`);
      }
    }
    validateRulesList(raw.rules, '$.rules', allKnownFieldOrRegNames, rep);
  } else if (mode === 'struct-view') {
    if (!Array.isArray(raw.fields)) {
      rep.error('MISSING_REQUIRED', '$.fields', 'fields', 'struct-view schema requires a "fields" array.');
    } else {
      const maxSpan = raw.structSize !== undefined ? parseNumStrict(raw.structSize) : null;
      if (raw.structSize !== undefined && (maxSpan === null || maxSpan < 1)) {
        rep.error('INVALID_SIZE', '$.structSize', 'structSize', `Invalid structSize "${raw.structSize}".`);
      }
      validateEntryFields(raw.fields, '$.fields', maxSpan, rootAllowOverlap, rep, allKnownFieldOrRegNames);
    }
    validateRulesList(raw.rules, '$.rules', allKnownFieldOrRegNames, rep);
  } else if (mode === 'record-trace') {
    const entrySize = parseNumStrict(raw.entrySize);
    if (entrySize === null || entrySize < 1) {
      rep.error('MISSING_REQUIRED', '$.entrySize', 'entrySize', 'record-trace schema requires positive "entrySize".');
    }
    const blockSize = raw.blockSize !== undefined ? parseNumStrict(raw.blockSize) : 0;
    if (blockSize !== null && blockSize > 0 && entrySize && blockSize < entrySize) {
      rep.error('BLOCK_SMALLER_THAN_ENTRY', '$.blockSize', 'blockSize', `blockSize (${blockSize}) < entrySize (${entrySize}).`);
    }
    if (raw.discriminator) {
      checkAllowedKeys(raw.discriminator, ALLOWED_DISC, '$.discriminator', rep);
      const dOff = parseNumStrict(raw.discriminator.offset) ?? 0;
      const dSz = parseNumStrict(raw.discriminator.size) ?? 1;
      if (entrySize && (dOff < 0 || dSz < 1 || dOff + dSz > entrySize)) {
        rep.error('DISC_OUT_OF_BOUNDS', '$.discriminator', 'discriminator', `Discriminator [${dOff}..${dOff + dSz - 1}] exceeds entrySize (${entrySize}).`);
      }
    }

    const checkTraceVariant = (v, vp) => {
      if (!v || typeof v !== 'object') return;
      checkAllowedKeys(v, ALLOWED_TRACE_VARIANT, vp, rep);
      const vFields = new Set();
      validateEntryFields(v.fields || [], `${vp}.fields`, entrySize, rootAllowOverlap || Boolean(v.allowOverlap), rep, vFields);
      for (const n of vFields) allKnownFieldOrRegNames.add(n);
      if (Array.isArray(v.summaryFields)) {
        for (const sf of v.summaryFields) {
          if (!vFields.has(sf)) {
            rep.warn('SUMMARY_FIELD_MISSING', `${vp}.summaryFields`, sf, `summaryFields entry "${sf}" is not defined in ${vp}.fields.`);
          }
        }
      }
      if (v.embeddedProtocol) {
        checkAllowedKeys(v.embeddedProtocol, ALLOWED_EMBEDDED_PROTO, `${vp}.embeddedProtocol`, rep);
        const eOff = parseNumStrict(v.embeddedProtocol.offset) ?? 0;
        const eLen = parseNumStrict(v.embeddedProtocol.length) ?? 32;
        if (entrySize && (eOff < 0 || eLen < 1 || eOff + eLen > entrySize)) {
          rep.error(
              'EMBEDDED_PROTO_OOB', `${vp}.embeddedProtocol`, 'embeddedProtocol',
              `embeddedProtocol [${eOff}..${eOff + eLen - 1}] exceeds entrySize (${entrySize}).`);
        }
      }
      validateRulesList(v.rules, `${vp}.rules`, vFields, rep);
    };

    if (raw.variants && typeof raw.variants === 'object') {
      for (const [vk, v] of Object.entries(raw.variants)) checkTraceVariant(v, `$.variants.${vk}`);
    }
    if (raw.defaultVariant) checkTraceVariant(raw.defaultVariant, '$.defaultVariant');
    validateRulesList(raw.rules, '$.rules', allKnownFieldOrRegNames.size > 0 ? allKnownFieldOrRegNames : null, rep);
  } else if (mode === 'protocol-analyze') {
    const wordWidth = raw.wordWidth !== undefined ? parseNumStrict(raw.wordWidth) : 4;
    if (![1, 2, 4, 8].includes(wordWidth)) {
      rep.error('INVALID_SIZE', '$.wordWidth', 'wordWidth', `wordWidth must be 1, 2, 4, or 8 (got ${raw.wordWidth}).`);
    }
    const maxRowBits = (wordWidth || 4) * 8;
    let headerSize = 32;
    if (raw.packetFraming) {
      checkAllowedKeys(raw.packetFraming, ALLOWED_FRAMING, '$.packetFraming', rep);
      headerSize = parseNumStrict(raw.packetFraming.headerSize) ?? 32;
      if (headerSize < 4) {
        rep.error('FRAMING_OOB', '$.packetFraming.headerSize', 'headerSize', `packetFraming.headerSize must be >= 4.`);
      }
      const ehsOff = parseNumStrict(raw.packetFraming.ehsLenOffset);
      if (ehsOff !== null && ehsOff >= headerSize) {
        rep.error('FRAMING_OOB', '$.packetFraming.ehsLenOffset', 'ehsLenOffset', `ehsLenOffset (${ehsOff}) >= headerSize (${headerSize}).`);
      }
      const dsOff = parseNumStrict(raw.packetFraming.dataSegLenOffset);
      if (dsOff !== null && dsOff >= 0 && dsOff + 1 >= headerSize) {
        rep.error('FRAMING_OOB', '$.packetFraming.dataSegLenOffset', 'dataSegLenOffset', `dataSegLenOffset (${dsOff}) exceeds headerSize (${headerSize}).`);
      }
    }
    if (raw.discriminator) {
      checkAllowedKeys(raw.discriminator, ALLOWED_DISC, '$.discriminator', rep);
    }
    if (raw.correlation && typeof raw.correlation === 'object') {
      checkAllowedKeys(raw.correlation, ALLOWED_CORRELATION, '$.correlation', rep);
    }

    const payloadSchemaKeys = new Set();
    const payloadFieldsByKey = new Map();
    if (raw.payloadSchemas && typeof raw.payloadSchemas === 'object') {
      for (const [pk, ps] of Object.entries(raw.payloadSchemas)) {
        const pp = `$.payloadSchemas.${pk}`;
        payloadSchemaKeys.add(pk);
        if (!ps || typeof ps !== 'object') continue;
        checkAllowedKeys(ps, ALLOWED_PAYLOAD_SCHEMA, pp, rep);
        const psFields = new Set();
        validateEntryFields(ps.fields || [], `${pp}.fields`, null, rootAllowOverlap || Boolean(ps.allowOverlap), rep, psFields);
        payloadFieldsByKey.set(pk, psFields);
        for (const n of psFields) allKnownFieldOrRegNames.add(n);
        validateRulesList(ps.rules, `${pp}.rules`, psFields, rep);
      }
    }

    const checkRows = (rows, rp, allowOverlap, collectSet) => {
      if (!Array.isArray(rows)) return;
      rows.forEach((r, rIdx) => {
        const rowPath = `${rp}[${rIdx}]`;
        if (!r || typeof r !== 'object') return;
        checkAllowedKeys(r, ALLOWED_PROTO_ROW, rowPath, rep);
        validateBitFieldList(
            r.fields, maxRowBits, `${rowPath}.fields`, allowOverlap || Boolean(r.allowOverlap), rep, 'PROTO_BITFIELD_OVERLAP');
        for (const f of r.fields || []) {
          if (f?.name) {
            collectSet.add(f.name);
            allKnownFieldOrRegNames.add(f.name);
          }
        }
      });
    };

    if (!raw.variants || typeof raw.variants !== 'object' || Object.keys(raw.variants).length === 0) {
      rep.error('MISSING_REQUIRED', '$.variants', 'variants', 'protocol-analyze schema requires non-empty "variants".');
    } else {
      for (const [vk, v] of Object.entries(raw.variants)) {
        const vp = `$.variants.${vk}`;
        if (!v || typeof v !== 'object') continue;
        checkAllowedKeys(v, ALLOWED_PROTO_VARIANT, vp, rep);
        const vAllow = rootAllowOverlap || Boolean(v.allowOverlap);
        const vFields = new Set();
        checkRows(v.rows, `${vp}.rows`, vAllow, vFields);
        validateRulesList(v.rules, `${vp}.rules`, vFields, rep);

        if (v.payloadRef !== undefined && v.payloadRef !== null) {
          if (typeof v.payloadRef === 'string') {
            if (!payloadSchemaKeys.has(v.payloadRef)) {
              rep.error('PAYLOAD_REF_MISSING', `${vp}.payloadRef`, v.payloadRef, `payloadRef "${v.payloadRef}" not found in payloadSchemas.`);
            }
          } else if (typeof v.payloadRef === 'object') {
            checkAllowedKeys(v.payloadRef, ALLOWED_PAYLOAD_REF_OBJ, `${vp}.payloadRef`, rep);
            if (v.payloadRef.match) {
              checkAllowedKeys(v.payloadRef.match, new Set(['offset', 'values']), `${vp}.payloadRef.match`, rep, true);
            }
            if (v.payloadRef.byByte) {
              checkAllowedKeys(v.payloadRef.byByte, new Set(['offset', 'map']), `${vp}.payloadRef.byByte`, rep);
              for (const [bk, targetKey] of Object.entries(v.payloadRef.byByte.map || {})) {
                if (!payloadSchemaKeys.has(targetKey)) {
                  rep.error(
                      'PAYLOAD_REF_MISSING', `${vp}.payloadRef.byByte.map.${bk}`, String(targetKey),
                      `payloadRef map target "${targetKey}" not found in payloadSchemas.`);
                }
              }
            }
          }
        }

        if (v.subVariants && typeof v.subVariants === 'object') {
          checkAllowedKeys(v.subVariants, ALLOWED_PROTO_SUBVARIANTS, `${vp}.subVariants`, rep);
          if (v.subVariants.discriminator) {
            checkAllowedKeys(v.subVariants.discriminator, ALLOWED_DISC, `${vp}.subVariants.discriminator`, rep);
          }
          for (const [sk, sv] of Object.entries(v.subVariants.variants || {})) {
            const svp = `${vp}.subVariants.variants.${sk}`;
            if (!sv || typeof sv !== 'object') continue;
            checkAllowedKeys(sv, ALLOWED_PROTO_SUBVARIANT, svp, rep);
            const svFields = new Set(vFields);
            checkRows(sv.rows, `${svp}.rows`, vAllow || Boolean(sv.allowOverlap), svFields);
            validateRulesList(sv.rules, `${svp}.rules`, svFields, rep);
          }
        }
      }
    }
    validateRulesList(raw.rules, '$.rules', allKnownFieldOrRegNames.size > 0 ? allKnownFieldOrRegNames : null, rep);
  }

  if (raw.aiSummary && typeof raw.aiSummary === 'object') {
    checkAllowedKeys(raw.aiSummary, ALLOWED_AI_SUMMARY, '$.aiSummary', rep);
    const checkList = (arr, prop) => {
      if (!Array.isArray(arr)) return;
      for (const name of arr) {
        if (allKnownFieldOrRegNames.size > 0 && !allKnownFieldOrRegNames.has(name)) {
          rep.warn('AI_SUMMARY_FIELD_UNKNOWN', `$.aiSummary.${prop}`, name, `aiSummary.${prop} references unknown field/register "${name}".`);
        }
      }
    };
    checkList(raw.aiSummary.includeFields, 'includeFields');
    checkList(raw.aiSummary.excludeFields, 'excludeFields');
  }

  return {valid: rep.errors.length === 0, errors: rep.errors, warnings: rep.warnings};
}

function formatValidationIssues(result, maxItems = 5) {
  const errs = result?.errors || [];
  const shown = errs.slice(0, maxItems).map((e) => `[${e.code}] ${e.message}`);
  if (errs.length > maxItems) shown.push(`... and ${errs.length - maxItems} more error(s)`);
  return shown.join('; ');
}

module.exports = {
  validateBinsightSchema,
  formatValidationIssues
};
