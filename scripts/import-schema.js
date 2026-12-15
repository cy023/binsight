#!/usr/bin/env node
/**
 * Standalone zero-dependency offline Schema 1.0 importer for Binsight.
 * Converts CSV register tables, CMSIS-SVD XML files, and C struct headers
 * into strict-validated *.binsight.json files.
 *
 * Strictly kept in scripts/ — excluded from both VSIX and binsight-cli packages.
 */

const fs = require('fs');
const path = require('path');
const {validateBinsightSchema} = require('../src/core/schemaValidator');

const VALID_FIELD_TYPES =
    new Set(['uint', 'int', 'hex', 'bin', 'float', 'fixed', 'scaled', 'ascii', 'utf16be', 'utf16le', 'enum']);

const USAGE = `Binsight Offline Schema 1.0 Importer

Usage:
  node scripts/import-schema.js <input-file> [options]

Options:
  --format <auto|csv|svd|c-header>   Input format (default: auto by extension)
  --out <file>                       Write single *.binsight.json output file
  --out-dir <dir>                    Write one or more <mode>-<slug>.binsight.json files
  --peripheral <name>                CMSIS-SVD: select a specific peripheral (case-insensitive)
  --struct <name>                    C header: select a specific struct name
  --name <name>                      Override schema display name
  --id <id>                          Override schema id
  --base-address <hex|int>           Override baseAddress (registers mode)
  --endianness <little|big>          Byte order (default: little)
  --packed                           C header: force 1-byte packing (no alignment padding)
  --strict                           Treat Schema 1.0 warnings as fatal (non-zero exit)
  --help, -h                         Show this help message
`;

function slugify(str) {
  return String(str || 'imported')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'imported';
}

function sanitizeIdent(str, fallback = 'FIELD') {
  const cleaned = String(str || '').trim().replace(/\s+/g, '_').replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function parseIntFlexible(raw, fallback = null) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.trunc(raw);
  let s = String(raw).trim().replace(/_/g, '');
  if (!s) return fallback;
  if (/^#([01]+)$/i.test(s)) return parseInt(s.slice(1), 2);
  if (/^0b([01]+)$/i.test(s)) return parseInt(s.slice(2), 2);
  if (/^0x([0-9a-f]+)$/i.test(s)) return parseInt(s.slice(2), 16);
  if (/^[+-]?\d+$/.test(s)) return parseInt(s, 10);
  return fallback;
}

function parseBigIntFlexible(raw, fallback = null) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'bigint') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw) && Number.isInteger(raw)) return BigInt(raw);
  let s = String(raw).trim().replace(/_/g, '');
  if (!s) return fallback;
  if (/^#([01]+)$/i.test(s)) return BigInt('0b' + s.slice(1));
  if (/^0b([01]+)$/i.test(s)) return BigInt(s);
  if (/^0x([0-9a-f]+)$/i.test(s)) return BigInt(s);
  if (/^-?\d+$/.test(s)) return BigInt(s);
  return fallback;
}

function formatHex(num, minDigits = 2) {
  const bi = typeof num === 'bigint' ? num : BigInt(Math.max(0, Math.trunc(num || 0)));
  const hex = (bi < 0n ? 0n : bi).toString(16).toUpperCase().padStart(minDigits, '0');
  return '0x' + hex;
}

function normalizeAccess(raw) {
  if (!raw) return 'RW';
  const s = String(raw).trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (s === 'ro' || s === 'r' || s === 'readonly') return 'RO';
  if (s === 'wo' || s === 'w' || s === 'writeonly' || s === 'writeonce') return 'WO';
  if (s === 'w1c' || s === 'rw1c' || s === 'write1toclear' || s === 'onetoclear') return 'W1C';
  if (s === 'rc' || s === 'rclr' || s === 'readclear' || s === 'clearonread') return 'RC';
  if (s === 'rw' || s === 'readwrite' || s === 'readwriteonce') return 'RW';
  return 'RW';
}

function normalizeRegSizeBytes(raw, isBitsColumn = false) {
  const n = parseIntFlexible(raw);
  if (n === null || n <= 0) return 4;
  if (isBitsColumn || n > 8) {
    const bytes = Math.ceil(n / 8);
    if (bytes === 1 || bytes === 2 || bytes === 4 || bytes === 8) return bytes;
    return 4;
  }
  if (n === 1 || n === 2 || n === 4 || n === 8) return n;
  return 4;
}

function normalizeBitsRange(raw) {
  if (raw === undefined || raw === null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  s = s.replace(/^\[|\]$/g, '').trim();
  const rangeMatch = s.match(/^(\d+)\s*(?::|\.\.|-)\s*(\d+)$/);
  if (rangeMatch) {
    const a = parseInt(rangeMatch[1], 10);
    const b = parseInt(rangeMatch[2], 10);
    const hi = Math.max(a, b);
    const lo = Math.min(a, b);
    return hi === lo ? String(lo) : `${hi}:${lo}`;
  }
  const singleMatch = s.match(/^(\d+)$/);
  if (singleMatch) return singleMatch[1];
  return null;
}

function parseEnumsShorthand(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.startsWith('{') && s.endsWith('}')) {
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const out = {};
        for (const [k, v] of Object.entries(obj)) {
          const n = parseIntFlexible(k);
          out[n !== null ? String(n) : String(k)] = String(v);
        }
        return Object.keys(out).length ? out : null;
      }
    } catch (_) {}
  }
  const out = {};
  const parts = s.split(/[;|,]+/);
  for (const part of parts) {
    const p = part.trim();
    if (!p) continue;
    const m = p.match(/^([^:=]+)\s*[:=]\s*(.+)$/);
    if (!m) continue;
    const kNum = parseIntFlexible(m[1].trim());
    const key = kNum !== null ? String(kNum) : m[1].trim();
    out[key] = m[2].trim();
  }
  return Object.keys(out).length ? out : null;
}

function normalizeFieldType(raw, hasEnums = false) {
  if (!raw || !String(raw).trim()) return hasEnums ? 'enum' : 'uint';
  const s = String(raw).trim().toLowerCase();
  if (VALID_FIELD_TYPES.has(s)) return s;
  if (s === 'unsigned' || s === 'u' || s === 'dec' || s === 'decimal') return 'uint';
  if (s === 'signed' || s === 'i') return 'int';
  if (s === 'str' || s === 'string' || s === 'char') return 'ascii';
  if (s === 'bool' || s === 'bit' || s === 'flag') return hasEnums ? 'enum' : 'uint';
  return hasEnums ? 'enum' : 'uint';
}

function isReservedName(name) {
  return /^(rsvd|reserved)(_?\d+)?$/i.test(String(name || '').trim());
}

function detectFormat(filePath, explicitFormat = 'auto') {
  if (explicitFormat && explicitFormat !== 'auto') return explicitFormat.toLowerCase();
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.csv' || ext === '.tsv') return 'csv';
  if (ext === '.svd' || ext === '.xml') return 'svd';
  if (ext === '.h' || ext === '.hpp' || ext === '.hh' || ext === '.c') return 'c-header';
  throw new Error(`Cannot auto-detect format for "${filePath}". Pass --format csv|svd|c-header.`);
}

// ============================================================================
// 1. CSV Register Table Importer -> mode: "registers"
// ============================================================================

function parseCsvRows(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== '') && !r[0].trim().startsWith('#'));
}

const CSV_HEADER_ALIASES = {
  register: 'register',
  reg: 'register',
  regname: 'register',
  registername: 'register',
  offset: 'offset',
  addressoffset: 'offset',
  regoffset: 'offset',
  address: 'offset',
  addr: 'offset',
  size: 'size',
  bytes: 'size',
  regsize: 'size',
  width: 'bitwidth',
  bitwidth: 'bitwidth',
  regwidth: 'bitwidth',
  access: 'access',
  rw: 'access',
  permission: 'access',
  reset: 'reset',
  resetvalue: 'reset',
  default: 'reset',
  count: 'count',
  stride: 'stride',
  regdescription: 'regDesc',
  regdesc: 'regDesc',
  field: 'field',
  fieldname: 'field',
  bitfield: 'field',
  bits: 'bits',
  bitrange: 'bits',
  bit: 'bits',
  msb: 'msb',
  lsb: 'lsb',
  bitoffset: 'bitOffset',
  fieldwidth: 'fieldWidth',
  type: 'type',
  fieldtype: 'type',
  unit: 'unit',
  scale: 'scale',
  valueoffset: 'valueOffset',
  qformat: 'qFormat',
  formula: 'formula',
  enums: 'enums',
  values: 'enums',
  reserved: 'reserved',
  description: 'description',
  desc: 'description',
  comment: 'description'
};

function importCsvRegisters(text, opts = {}) {
  const rows = parseCsvRows(text);
  if (rows.length < 2) {
    throw new Error('CSV must contain a header row and at least one data row.');
  }

  const headerMap = {};
  rows[0].forEach((h, idx) => {
    const key = h.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (CSV_HEADER_ALIASES[key]) {
      headerMap[CSV_HEADER_ALIASES[key]] = idx;
    }
  });

  if (headerMap.register === undefined || headerMap.offset === undefined) {
    throw new Error('CSV header must include at least "register" and "offset" columns.');
  }

  const getCell = (r, key) => (headerMap[key] !== undefined && headerMap[key] < r.length ? r[headerMap[key]].trim() : '');

  const regOrder = [];
  const regByKey = new Map();
  let lastReg = null;

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const regNameRaw = getCell(r, 'register');
    const offsetRaw = getCell(r, 'offset');

    let reg = null;
    if (regNameRaw) {
      const offsetNum = parseIntFlexible(offsetRaw);
      const mapKey = offsetNum !== null ? `${regNameRaw}@${offsetNum}` : regNameRaw;
      reg = regByKey.get(mapKey);
      if (!reg) {
        if (offsetNum === null) {
          throw new Error(`CSV row ${i + 1}: register "${regNameRaw}" is missing a valid numeric offset.`);
        }
        const sizeRaw = getCell(r, 'size') || getCell(r, 'bitwidth');
        const isBitsCol = !getCell(r, 'size') && Boolean(getCell(r, 'bitwidth'));
        const sizeBytes = normalizeRegSizeBytes(sizeRaw, isBitsCol);
        const access = normalizeAccess(getCell(r, 'access'));
        const resetBi = parseBigIntFlexible(getCell(r, 'reset'));
        const countNum = parseIntFlexible(getCell(r, 'count'));
        const strideNum = parseIntFlexible(getCell(r, 'stride'));
        const regDesc = getCell(r, 'regDesc') || (!getCell(r, 'field') ? getCell(r, 'description') : '');

        reg = {
          name: sanitizeIdent(regNameRaw, `REG_${i}`),
          offset: formatHex(offsetNum, 2),
          size: sizeBytes,
          access
        };
        if (countNum !== null && countNum > 1) {
          reg.count = countNum;
          reg.stride = formatHex(strideNum !== null ? strideNum : sizeBytes, 2);
        }
        if (resetBi !== null) {
          reg.resetValue = formatHex(resetBi, sizeBytes * 2);
        }
        if (regDesc) {
          reg.description = regDesc;
        }
        reg.fields = [];
        regByKey.set(mapKey, reg);
        regOrder.push(reg);
      }
      lastReg = reg;
    } else if (lastReg) {
      reg = lastReg;
    } else {
      throw new Error(`CSV row ${i + 1}: missing register name before any register was defined.`);
    }

    const fieldNameRaw = getCell(r, 'field');
    if (!fieldNameRaw) continue;

    let bits = normalizeBitsRange(getCell(r, 'bits'));
    if (!bits) {
      const msb = parseIntFlexible(getCell(r, 'msb'));
      const lsb = parseIntFlexible(getCell(r, 'lsb'));
      if (msb !== null && lsb !== null) {
        bits = msb === lsb ? String(lsb) : `${Math.max(msb, lsb)}:${Math.min(msb, lsb)}`;
      } else {
        const bitOff = parseIntFlexible(getCell(r, 'bitOffset'));
        const fWidth = parseIntFlexible(getCell(r, 'fieldWidth'));
        if (bitOff !== null && fWidth !== null && fWidth > 0) {
          bits = fWidth === 1 ? String(bitOff) : `${bitOff + fWidth - 1}:${bitOff}`;
        }
      }
    }
    if (!bits) {
      throw new Error(`CSV row ${i + 1}: field "${fieldNameRaw}" is missing valid "bits" (or msb/lsb).`);
    }

    const enums = parseEnumsShorthand(getCell(r, 'enums'));
    const type = normalizeFieldType(getCell(r, 'type'), Boolean(enums));
    const field = {
      name: sanitizeIdent(fieldNameRaw, `FIELD_${reg.fields.length}`),
      bits,
      type
    };

    const reservedCell = getCell(r, 'reserved').toLowerCase();
    if (reservedCell === 'true' || reservedCell === '1' || reservedCell === 'yes' || isReservedName(field.name)) {
      field.reserved = true;
    }
    const scaleVal = getCell(r, 'scale');
    if (scaleVal && !Number.isNaN(Number(scaleVal))) field.scale = Number(scaleVal);
    const valOff = getCell(r, 'valueOffset');
    if (valOff && !Number.isNaN(Number(valOff))) field.valueOffset = Number(valOff);
    const unit = getCell(r, 'unit');
    if (unit) field.unit = unit;
    const qFormat = getCell(r, 'qFormat');
    if (qFormat) field.qFormat = qFormat;
    const formula = getCell(r, 'formula');
    if (formula) field.formula = formula;
    const desc = getCell(r, 'description');
    if (desc) field.description = desc;
    if (enums) field.enums = enums;

    reg.fields.push(field);
  }

  for (const reg of regOrder) {
    if (reg.fields.length === 0) delete reg.fields;
  }

  const baseName = opts.name || path.basename(opts.inputPath || 'registers', path.extname(opts.inputPath || '')) || 'IMPORTED_REGISTERS';
  const baseAddr = parseBigIntFlexible(opts.baseAddress, 0n);

  return {
    schemaVersion: '1.0',
    id: opts.id || `reg-${slugify(baseName)}`,
    mode: 'registers',
    name: baseName,
    description: `Imported from CSV register table${opts.inputPath ? ` (${path.basename(opts.inputPath)})` : ''}`,
    endianness: opts.endianness === 'big' ? 'big' : 'little',
    baseAddress: formatHex(baseAddr, 8),
    registers: regOrder
  };
}

// ============================================================================
// 2. CMSIS-SVD XML Importer -> mode: "registers"
// ============================================================================

function decodeXmlEntities(str) {
  return String(str || '')
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
}

function parseXmlMinimal(xml) {
  const clean = String(xml || '')
      .replace(/^\uFEFF/, '')
      .replace(/<\?[\s\S]*?\?>/g, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<!DOCTYPE[\s\S]*?>/gi, '');

  const root = {tag: '#root', attrs: {}, children: [], text: ''};
  const stack = [root];
  const tokenRe = /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/)?([A-Za-z_][\w:.-]*)((?:\s+[^<>]*?)?)(\/)?>|([^<]+)/g;
  let m;

  while ((m = tokenRe.exec(clean)) !== null) {
    const parent = stack[stack.length - 1];
    if (m[1] !== undefined) {
      parent.text += m[1];
      continue;
    }
    if (m[6] !== undefined) {
      parent.text += decodeXmlEntities(m[6]);
      continue;
    }
    const isClose = Boolean(m[2]);
    const tag = m[3];
    const attrStr = m[4] || '';
    const isSelfClose = Boolean(m[5]);

    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const attrs = {};
    const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      attrs[am[1]] = decodeXmlEntities(am[2] !== undefined ? am[2] : am[3]);
    }
    const node = {tag, attrs, children: [], text: ''};
    parent.children.push(node);
    if (!isSelfClose) stack.push(node);
  }
  return root;
}

function xmlChild(node, tag) {
  if (!node || !node.children) return null;
  return node.children.find((c) => c.tag === tag) || null;
}

function xmlChildren(node, tag) {
  if (!node || !node.children) return [];
  return node.children.filter((c) => c.tag === tag);
}

function xmlText(node, tag) {
  const c = xmlChild(node, tag);
  if (!c) return null;
  const t = c.text.trim().replace(/\s+/g, ' ');
  return t || null;
}

function parseSvdField(fNode) {
  const name = sanitizeIdent(xmlText(fNode, 'name') || 'FIELD');
  let bits = normalizeBitsRange(xmlText(fNode, 'bitRange'));
  if (!bits) {
    const lsb = parseIntFlexible(xmlText(fNode, 'lsb'));
    const msb = parseIntFlexible(xmlText(fNode, 'msb'));
    if (lsb !== null && msb !== null) {
      bits = msb === lsb ? String(lsb) : `${Math.max(msb, lsb)}:${Math.min(msb, lsb)}`;
    } else {
      const bitOffset = parseIntFlexible(xmlText(fNode, 'bitOffset'));
      const bitWidth = parseIntFlexible(xmlText(fNode, 'bitWidth'));
      if (bitOffset !== null && bitWidth !== null && bitWidth > 0) {
        bits = bitWidth === 1 ? String(bitOffset) : `${bitOffset + bitWidth - 1}:${bitOffset}`;
      }
    }
  }
  if (!bits) return null;

  const enums = {};
  const evContainers = xmlChildren(fNode, 'enumeratedValues');
  for (const evc of evContainers) {
    for (const ev of xmlChildren(evc, 'enumeratedValue')) {
      if (xmlText(ev, 'isDefault') === 'true') continue;
      const valStr = xmlText(ev, 'value');
      if (!valStr || /x/i.test(valStr.replace(/^0x/i, ''))) continue;
      const valNum = parseIntFlexible(valStr);
      if (valNum === null) continue;
      const evName = xmlText(ev, 'name') || xmlText(ev, 'description') || `VAL_${valNum}`;
      enums[String(valNum)] = evName;
    }
  }
  const hasEnums = Object.keys(enums).length > 0;

  const field = {
    name,
    bits,
    type: hasEnums ? 'enum' : 'uint'
  };
  if (isReservedName(name)) field.reserved = true;
  const desc = xmlText(fNode, 'description');
  if (desc) field.description = desc;
  if (hasEnums) field.enums = enums;
  return field;
}

function parseSvdRegister(rNode, defaults, baseOffset = 0, namePrefix = '') {
  const rawName = xmlText(rNode, 'name') || 'REG';
  const dim = parseIntFlexible(xmlText(rNode, 'dim'));
  const dimInc = parseIntFlexible(xmlText(rNode, 'dimIncrement'));
  const cleanedName = rawName.replace(/\[?%s\]?/g, '').replace(/_+$/, '');
  const fullName = sanitizeIdent(namePrefix ? `${namePrefix}_${cleanedName}` : cleanedName, 'REG');

  const addrOff = parseIntFlexible(xmlText(rNode, 'addressOffset'), 0);
  const sizeBits = parseIntFlexible(xmlText(rNode, 'size'), defaults.sizeBits);
  const sizeBytes = normalizeRegSizeBytes(sizeBits, true);
  const access = normalizeAccess(xmlText(rNode, 'access') || defaults.access);
  const resetBi = parseBigIntFlexible(xmlText(rNode, 'resetValue'), defaults.resetValue);
  const desc = xmlText(rNode, 'description');

  const reg = {
    name: fullName,
    offset: formatHex(baseOffset + addrOff, 2),
    size: sizeBytes,
    access
  };
  if (dim !== null && dim > 1) {
    reg.count = dim;
    reg.stride = formatHex(dimInc !== null && dimInc > 0 ? dimInc : sizeBytes, 2);
  }
  if (resetBi !== null) {
    reg.resetValue = formatHex(resetBi, sizeBytes * 2);
  }
  if (desc) reg.description = desc;

  const fieldsNode = xmlChild(rNode, 'fields');
  if (fieldsNode) {
    const fields = [];
    for (const fNode of xmlChildren(fieldsNode, 'field')) {
      const f = parseSvdField(fNode);
      if (f) fields.push(f);
    }
    if (fields.length > 0) reg.fields = fields;
  }
  return reg;
}

function collectSvdRegistersAndGroups(regsContainer, defaults) {
  const registers = [];
  const groups = [];
  if (!regsContainer) return {registers, groups};

  const regNodeByName = new Map();
  for (const child of regsContainer.children) {
    if (child.tag === 'register') {
      const n = xmlText(child, 'name');
      if (n) regNodeByName.set(n, child);
    }
  }

  for (const child of regsContainer.children) {
    if (child.tag === 'register') {
      const derived = child.attrs.derivedFrom;
      let reg;
      if (derived && regNodeByName.has(derived)) {
        const baseReg = parseSvdRegister(regNodeByName.get(derived), defaults);
        const ovReg = parseSvdRegister(child, defaults);
        reg = Object.assign({}, baseReg, ovReg);
        if (!ovReg.fields && baseReg.fields) reg.fields = JSON.parse(JSON.stringify(baseReg.fields));
      } else {
        reg = parseSvdRegister(child, defaults);
      }
      registers.push(reg);
    } else if (child.tag === 'cluster') {
      const cName = sanitizeIdent((xmlText(child, 'name') || 'GRP').replace(/\[?%s\]?/g, ''), 'GRP');
      const cOff = parseIntFlexible(xmlText(child, 'addressOffset'), 0);
      const cDim = parseIntFlexible(xmlText(child, 'dim'));
      const cStride = parseIntFlexible(xmlText(child, 'dimIncrement'));
      const cDesc = xmlText(child, 'description');
      const cRegs = [];
      for (const cr of xmlChildren(child, 'register')) {
        cRegs.push(parseSvdRegister(cr, defaults, 0, ''));
      }
      if (cDim !== null && cDim > 1 && cStride !== null && cStride > 0 && cRegs.length > 0) {
        const grp = {
          name: cName,
          offset: formatHex(cOff, 2),
          count: cDim,
          stride: formatHex(cStride, 2),
          registers: cRegs
        };
        if (cDesc) grp.description = cDesc;
        groups.push(grp);
      } else {
        for (const cr of xmlChildren(child, 'register')) {
          registers.push(parseSvdRegister(cr, defaults, cOff, cName));
        }
      }
    }
  }
  return {registers, groups};
}

function importSvdRegisters(text, opts = {}) {
  const root = parseXmlMinimal(text);
  const device = xmlChild(root, 'device');
  if (!device) {
    throw new Error('Invalid CMSIS-SVD XML: missing <device> root element.');
  }

  const deviceDefaults = {
    sizeBits: parseIntFlexible(xmlText(device, 'size'), 32),
    access: xmlText(device, 'access') || 'read-write',
    resetValue: parseBigIntFlexible(xmlText(device, 'resetValue'), null)
  };
  const cpuNode = xmlChild(device, 'cpu');
  const svdEndian = xmlText(cpuNode, 'endian');
  const defaultEndian = opts.endianness || (svdEndian === 'big' ? 'big' : 'little');

  const peripheralsNode = xmlChild(device, 'peripherals');
  const pNodes = xmlChildren(peripheralsNode, 'peripheral');
  if (pNodes.length === 0) {
    throw new Error('Invalid CMSIS-SVD XML: no <peripheral> elements found.');
  }

  const pByName = new Map();
  for (const p of pNodes) {
    const pName = xmlText(p, 'name');
    if (pName) pByName.set(pName, p);
  }

  const buildPeripheralSchema = (pNode) => {
    const pName = xmlText(pNode, 'name') || 'PERIPHERAL';
    const derivedFrom = pNode.attrs.derivedFrom;
    const baseNode = derivedFrom ? pByName.get(derivedFrom) : null;

    const baseAddr = parseBigIntFlexible(
        opts.baseAddress || xmlText(pNode, 'baseAddress') || (baseNode ? xmlText(baseNode, 'baseAddress') : null), 0n);
    const pDefaults = {
      sizeBits: parseIntFlexible(xmlText(pNode, 'size') || (baseNode ? xmlText(baseNode, 'size') : null), deviceDefaults.sizeBits),
      access: xmlText(pNode, 'access') || (baseNode ? xmlText(baseNode, 'access') : null) || deviceDefaults.access,
      resetValue: parseBigIntFlexible(
          xmlText(pNode, 'resetValue') || (baseNode ? xmlText(baseNode, 'resetValue') : null), deviceDefaults.resetValue)
    };
    const regsContainer = xmlChild(pNode, 'registers') || (baseNode ? xmlChild(baseNode, 'registers') : null);
    const {registers, groups} = collectSvdRegistersAndGroups(regsContainer, pDefaults);
    const desc = xmlText(pNode, 'description') || (baseNode ? xmlText(baseNode, 'description') : null) ||
        `Imported from CMSIS-SVD (${pName})`;

    const displayName = opts.name || pName;
    const schema = {
      schemaVersion: '1.0',
      id: opts.id || `reg-${slugify(displayName)}`,
      mode: 'registers',
      name: displayName,
      description: desc,
      endianness: defaultEndian === 'big' ? 'big' : 'little',
      baseAddress: formatHex(baseAddr, 8),
      registers
    };
    if (groups.length > 0) schema.groups = groups;
    return schema;
  };

  if (opts.all) {
    return pNodes.map((p) => buildPeripheralSchema(p));
  }
  if (opts.peripheral) {
    const target = opts.peripheral.trim().toLowerCase();
    const match = pNodes.find((p) => (xmlText(p, 'name') || '').toLowerCase() === target);
    if (!match) {
      const avail = pNodes.map((p) => xmlText(p, 'name')).filter(Boolean).join(', ');
      throw new Error(`Peripheral "${opts.peripheral}" not found in SVD. Available: ${avail}`);
    }
    return buildPeripheralSchema(match);
  }
  if (pNodes.length === 1) {
    return buildPeripheralSchema(pNodes[0]);
  }
  const avail = pNodes.map((p) => xmlText(p, 'name')).filter(Boolean).join(', ');
  throw new Error(
      `SVD contains ${pNodes.length} peripherals (${avail}). Specify --peripheral <name> or --out-dir <dir>.`);
}

// ============================================================================
// 3. C Header Struct Importer -> mode: "struct-view"
// ============================================================================

const C_TYPE_TABLE = {
  uint8_t: {size: 1, align: 1, type: 'uint'},
  u8: {size: 1, align: 1, type: 'uint'},
  'unsigned char': {size: 1, align: 1, type: 'uint'},
  bool: {size: 1, align: 1, type: 'uint'},
  _bool: {size: 1, align: 1, type: 'uint'},
  int8_t: {size: 1, align: 1, type: 'int'},
  s8: {size: 1, align: 1, type: 'int'},
  'signed char': {size: 1, align: 1, type: 'int'},
  char: {size: 1, align: 1, type: 'int', arrayType: 'ascii'},
  uint16_t: {size: 2, align: 2, type: 'uint'},
  u16: {size: 2, align: 2, type: 'uint'},
  'unsigned short': {size: 2, align: 2, type: 'uint'},
  int16_t: {size: 2, align: 2, type: 'int'},
  s16: {size: 2, align: 2, type: 'int'},
  short: {size: 2, align: 2, type: 'int'},
  'signed short': {size: 2, align: 2, type: 'int'},
  uint32_t: {size: 4, align: 4, type: 'uint'},
  u32: {size: 4, align: 4, type: 'uint'},
  'unsigned int': {size: 4, align: 4, type: 'uint'},
  int32_t: {size: 4, align: 4, type: 'int'},
  s32: {size: 4, align: 4, type: 'int'},
  int: {size: 4, align: 4, type: 'int'},
  'signed int': {size: 4, align: 4, type: 'int'},
  uint64_t: {size: 8, align: 8, type: 'uint'},
  u64: {size: 8, align: 8, type: 'uint'},
  'unsigned long long': {size: 8, align: 8, type: 'uint'},
  int64_t: {size: 8, align: 8, type: 'int'},
  s64: {size: 8, align: 8, type: 'int'},
  'long long': {size: 8, align: 8, type: 'int'},
  'signed long long': {size: 8, align: 8, type: 'int'},
  float: {size: 4, align: 4, type: 'float'},
  double: {size: 8, align: 8, type: 'float'}
};

function stripMultiLineBlockComments(src) {
  return String(src || '').replace(/\/\*[\s\S]*?\*\//g, (match) => (match.includes('\n') ? match.replace(/[^\n]/g, ' ') : match));
}

function parseCStructDefinitions(text) {
  const src = stripMultiLineBlockComments(String(text || '').replace(/\r\n/g, '\n'));
  const packStack = [null];
  let currentPack = null;

  const structs = [];
  const lines = src.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const pragmaPush = line.match(/^\s*#\s*pragma\s+pack\s*\(\s*push\s*(?:,\s*(\d+))?\s*\)/i);
    if (pragmaPush) {
      packStack.push(currentPack);
      if (pragmaPush[1]) currentPack = parseInt(pragmaPush[1], 10);
      i++;
      continue;
    }
    const pragmaPop = line.match(/^\s*#\s*pragma\s+pack\s*\(\s*pop\s*\)/i);
    if (pragmaPop) {
      currentPack = packStack.length > 1 ? packStack.pop() : null;
      i++;
      continue;
    }
    const pragmaSet = line.match(/^\s*#\s*pragma\s+pack\s*\(\s*(\d*)\s*\)/i);
    if (pragmaSet) {
      currentPack = pragmaSet[1] ? parseInt(pragmaSet[1], 10) : null;
      i++;
      continue;
    }

    const startMatch = line.match(/^\s*(typedef\s+)?struct\b([^;{}]*)\{/);
    if (!startMatch) {
      i++;
      continue;
    }

    const isTypedef = Boolean(startMatch[1]);
    const headerPart = startMatch[2] || '';
    let braceDepth = 0;
    const blockLines = [];
    let j = i;
    let tail = '';
    for (; j < lines.length; j++) {
      const l = lines[j];
      const codeOnly = l.replace(/\/\/.*$/, '').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const ch of codeOnly) {
        if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth--;
      }
      blockLines.push(l);
      if (braceDepth <= 0) {
        const closeIdx = codeOnly.lastIndexOf('}');
        tail = closeIdx >= 0 ? codeOnly.slice(closeIdx + 1) : '';
        // Consume trailing alias/attribute lines until ';'
        while (!tail.includes(';') && j + 1 < lines.length) {
          j++;
          tail += ' ' + lines[j].replace(/\/\/.*$/, '').replace(/\/\*[\s\S]*?\*\//g, '');
        }
        break;
      }
    }

    const fullBlock = blockLines.join('\n');
    const firstBrace = fullBlock.indexOf('{');
    const lastBrace = fullBlock.lastIndexOf('}');
    const body = fullBlock.slice(firstBrace + 1, lastBrace);

    const packedAttr = /__attribute__\s*\(\(\s*[^)]*packed[^)]*\)\)/i.test(headerPart + ' ' + tail);
    const cleanHeader = headerPart.replace(/__attribute__\s*\(\([^)]*\)\)/g, '').trim();
    const cleanTail = tail.replace(/__attribute__\s*\(\([^)]*\)\)/g, '').replace(/;.*$/, '').trim();
    const structName = (isTypedef && cleanTail) ? cleanTail.split(/\s+/)[0] : (cleanHeader.split(/\s+/)[0] || cleanTail);

    if (structName) {
      structs.push({
        name: structName,
        body,
        packAlign: packedAttr ? 1 : currentPack
      });
    }
    i = j + 1;
  }
  return structs;
}

function buildStructSchemaFromDef(def, opts = {}) {
  const packAlign = opts.packed ? 1 : def.packAlign;
  const fields = [];
  const warnings = [];
  let offset = 0;
  let maxAlign = 1;

  for (const rawLine of def.body.split('\n')) {
    let comment = '';
    let code = rawLine;
    const lineCommentIdx = code.indexOf('//');
    if (lineCommentIdx >= 0) {
      comment = code.slice(lineCommentIdx + 2).trim();
      code = code.slice(0, lineCommentIdx);
    }
    const blockCommentMatch = code.match(/\/\*([\s\S]*?)\*\//);
    if (blockCommentMatch) {
      if (!comment) comment = blockCommentMatch[1].replace(/^\*+|\*+$/g, '').trim();
      code = code.replace(/\/\*[\s\S]*?\*\//g, ' ');
    }
    code = code.trim();
    if (!code || code.startsWith('#')) continue;

    // Split multiple declarations on one line by ';'
    for (const stmtRaw of code.split(';')) {
      const stmt = stmtRaw.trim();
      if (!stmt) continue;
      if (stmt.includes(':')) {
        warnings.push(`Skipped C bitfield "${stmt}" in struct ${def.name} (use registers mode for bitfields).`);
        continue;
      }
      if (stmt.includes('*')) {
        warnings.push(`Skipped pointer field "${stmt}" in struct ${def.name}.`);
        continue;
      }

      const declMatch = stmt.match(/^(?:const\s+|volatile\s+)*([A-Za-z_][\w\s]*?)\s+([A-Za-z_]\w*)(?:\s*\[\s*([^\]]+)\s*\])?$/);
      if (!declMatch) {
        warnings.push(`Skipped unsupported declaration "${stmt}" in struct ${def.name}.`);
        continue;
      }

      const typeKey = declMatch[1].trim().replace(/\s+/g, ' ').toLowerCase();
      const fieldName = declMatch[2].trim();
      const arrLenRaw = declMatch[3];
      const info = C_TYPE_TABLE[typeKey];
      if (!info) {
        warnings.push(`Skipped unknown C type "${declMatch[1].trim()}" for field "${fieldName}" in struct ${def.name}.`);
        continue;
      }

      const arrLen = arrLenRaw !== undefined ? parseIntFlexible(arrLenRaw) : null;
      if (arrLenRaw !== undefined && (arrLen === null || arrLen <= 0)) {
        warnings.push(`Skipped non-constant array size "[${arrLenRaw}]" for field "${fieldName}" in struct ${def.name}.`);
        continue;
      }

      const effAlign = packAlign ? Math.min(packAlign, info.align) : info.align;
      if (effAlign > 1 && offset % effAlign !== 0) {
        offset += effAlign - (offset % effAlign);
      }
      if (effAlign > maxAlign) maxAlign = effAlign;

      if (arrLen !== null) {
        if (typeKey === 'char') {
          const f = {name: fieldName, offset: formatHex(offset, 2), size: arrLen, type: 'ascii'};
          if (comment) f.description = comment;
          fields.push(f);
          offset += arrLen;
        } else if (typeKey === 'uint8_t' || typeKey === 'u8' || typeKey === 'unsigned char') {
          const f = {name: fieldName, offset: formatHex(offset, 2), size: arrLen, type: 'hex'};
          if (comment) f.description = comment;
          fields.push(f);
          offset += arrLen;
        } else {
          for (let idx = 0; idx < arrLen; idx++) {
            const f = {
              name: `${fieldName}_${idx}`,
              offset: formatHex(offset, 2),
              size: info.size,
              type: info.type
            };
            if (comment && idx === 0) f.description = comment;
            fields.push(f);
            offset += info.size;
          }
        }
      } else {
        const f = {name: fieldName, offset: formatHex(offset, 2), size: info.size, type: info.type};
        if (comment) f.description = comment;
        fields.push(f);
        offset += info.size;
      }
    }
  }

  if (maxAlign > 1 && offset % maxAlign !== 0) {
    offset += maxAlign - (offset % maxAlign);
  }

  const displayName = opts.name || def.name;
  const schema = {
    schemaVersion: '1.0',
    id: opts.id || `struct-${slugify(displayName)}`,
    mode: 'struct-view',
    name: displayName,
    description: `Imported from C struct ${def.name}${opts.inputPath ? ` (${path.basename(opts.inputPath)})` : ''}`,
    endianness: opts.endianness === 'big' ? 'big' : 'little',
    structSize: offset,
    fields
  };
  return {schema, warnings};
}

function importCHeaderStruct(text, opts = {}) {
  const defs = parseCStructDefinitions(text);
  if (defs.length === 0) {
    throw new Error('No C struct definitions found in input header.');
  }

  if (opts.all) {
    return defs.map((d) => buildStructSchemaFromDef(d, opts));
  }
  if (opts.struct) {
    const target = opts.struct.trim();
    const match = defs.find((d) => d.name === target) || defs.find((d) => d.name.toLowerCase() === target.toLowerCase());
    if (!match) {
      const avail = defs.map((d) => d.name).join(', ');
      throw new Error(`Struct "${opts.struct}" not found. Available: ${avail}`);
    }
    return buildStructSchemaFromDef(match, opts);
  }
  if (defs.length === 1) {
    return buildStructSchemaFromDef(defs[0], opts);
  }
  const avail = defs.map((d) => d.name).join(', ');
  throw new Error(`Header contains ${defs.length} structs (${avail}). Specify --struct <name> or --out-dir <dir>.`);
}

// ============================================================================
// Unified Importer & CLI Entrypoint
// ============================================================================

function importSchemaFromText(text, opts = {}) {
  const fmt = detectFormat(opts.inputPath || '', opts.format || 'auto');
  if (fmt === 'csv') {
    const schema = importCsvRegisters(text, opts);
    return [{schema, warnings: [], format: 'csv'}];
  }
  if (fmt === 'svd') {
    const res = importSvdRegisters(text, opts);
    const list = Array.isArray(res) ? res : [res];
    return list.map((schema) => ({schema, warnings: [], format: 'svd'}));
  }
  if (fmt === 'c-header' || fmt === 'c' || fmt === 'h') {
    const res = importCHeaderStruct(text, opts);
    const list = Array.isArray(res) ? res : [res];
    return list.map((item) => ({schema: item.schema, warnings: item.warnings, format: 'c-header'}));
  }
  throw new Error(`Unsupported format "${fmt}". Expected: auto, csv, svd, c-header.`);
}

function parseCliArgs(argv) {
  const opts = {format: 'auto', strict: false, packed: false};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--help' || tok === '-h') {
      opts.help = true;
    } else if (tok === '--strict') {
      opts.strict = true;
    } else if (tok === '--packed') {
      opts.packed = true;
    } else if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      let key, val;
      if (eq >= 0) {
        key = tok.slice(2, eq);
        val = tok.slice(eq + 1);
      } else {
        key = tok.slice(2);
        val = argv[++i];
      }
      const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      opts[camel] = val;
    } else {
      positionals.push(tok);
    }
  }
  opts.inputPath = positionals[0] || null;
  return opts;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help || !opts.inputPath) {
    process.stdout.write(USAGE);
    return opts.help ? 0 : 2;
  }

  const absInput = path.resolve(opts.inputPath);
  if (!fs.existsSync(absInput)) {
    process.stderr.write(`Error: input file not found: ${absInput}\n`);
    return 1;
  }

  const text = fs.readFileSync(absInput, 'utf8');
  if (opts.outDir && !opts.peripheral && !opts.struct) {
    opts.all = true;
  }

  let items;
  try {
    items = importSchemaFromText(text, opts);
  } catch (err) {
    process.stderr.write(`Import error: ${err.message}\n`);
    return 1;
  }

  if (opts.out && items.length > 1) {
    process.stderr.write(`Error: --out cannot write ${items.length} schemas; use --out-dir or select one with --peripheral/--struct.\n`);
    return 1;
  }

  let exitCode = 0;
  for (const item of items) {
    const val = validateBinsightSchema(item.schema);
    const hasErr = val.errors.length > 0;
    const hasWarn = val.warnings.length > 0 || item.warnings.length > 0;
    if (hasErr || (opts.strict && hasWarn)) {
      exitCode = 1;
    }

    const jsonText = JSON.stringify(item.schema, null, 2) + '\n';
    if (opts.outDir) {
      const outDir = path.resolve(opts.outDir);
      fs.mkdirSync(outDir, {recursive: true});
      const prefix = item.schema.mode === 'registers' ? 'reg' : 'struct';
      const outFile = path.join(outDir, `${prefix}-${slugify(item.schema.name)}.binsight.json`);
      fs.writeFileSync(outFile, jsonText, 'utf8');
      process.stderr.write(
          `Wrote ${outFile} (${item.format} -> ${item.schema.mode}, errors=${val.errors.length}, warnings=${val.warnings.length})\n`);
    } else if (opts.out) {
      const outFile = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(outFile), {recursive: true});
      fs.writeFileSync(outFile, jsonText, 'utf8');
      process.stderr.write(
          `Wrote ${outFile} (${item.format} -> ${item.schema.mode}, errors=${val.errors.length}, warnings=${val.warnings.length})\n`);
    } else {
      process.stdout.write(jsonText);
      process.stderr.write(
          `Validated ${item.schema.id} (${item.format} -> ${item.schema.mode}, errors=${val.errors.length}, warnings=${val.warnings.length})\n`);
    }

    for (const w of item.warnings) process.stderr.write(`  [import warn] ${w}\n`);
    for (const e of val.errors) process.stderr.write(`  [schema error] ${e.code} (${e.path}): ${e.message}\n`);
    for (const w of val.warnings) process.stderr.write(`  [schema warn] ${w.code} (${w.path}): ${w.message}\n`);
  }

  return exitCode;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  importCsvRegisters,
  importSvdRegisters,
  importCHeaderStruct,
  importSchemaFromText,
  parseCsvRows,
  parseXmlMinimal,
  parseCStructDefinitions
};
