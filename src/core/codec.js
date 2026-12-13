/**
 * Binsight Isomorphic Field & Bitfield Codec (Zero-Dependency).
 * Shared directly between Node.js Core/CLI/MCP (CommonJS) and VS Code Webview (window.BinsightMath).
 */
(function(root) {
function readWordBigInt(byteArray, relOffset, size, endian) {
  let val = 0n;
  for (let i = 0; i < size; i++) {
    const idx = relOffset + i;
    const b = BigInt(idx >= 0 && idx < byteArray.length ? (byteArray[idx] & 0xff) : 0);
    val = endian === 'big' ? (val << 8n) | b : val | (b << BigInt(i * 8));
  }
  return val;
}

function extractBitfield(regValBig, msb, lsb) {
  const width = BigInt(msb - lsb + 1);
  return (regValBig >> BigInt(lsb)) & ((1n << width) - 1n);
}

function replaceBitfield(regValBig, msb, lsb, newFieldValBig) {
  const width = BigInt(msb - lsb + 1);
  const fieldMask = (1n << width) - 1n;
  return (regValBig & ~(fieldMask << BigInt(lsb))) | ((newFieldValBig & fieldMask) << BigInt(lsb));
}

function toSignedBigInt(uValBig, bitWidth) {
  if (bitWidth <= 0) return 0n;
  const signBit = 1n << BigInt(bitWidth - 1);
  return (uValBig & signBit) !== 0n ? uValBig - (1n << BigInt(bitWidth)) : uValBig;
}

function decodeFloatFromBits(uValBig, bitWidth) {
  if (bitWidth === 32) {
    const dv = new DataView(new ArrayBuffer(4));
    dv.setUint32(0, Number(uValBig & 0xffffffffn), true);
    const f = dv.getFloat32(0, true);
    return Number.isFinite(f) ? Number(f.toPrecision(7)).toString() : String(f);
  }
  if (bitWidth === 64) {
    const dv = new DataView(new ArrayBuffer(8));
    dv.setBigUint64(0, uValBig, true);
    const d = dv.getFloat64(0, true);
    return Number.isFinite(d) ? Number(d.toPrecision(10)).toString() : String(d);
  }
  if (bitWidth === 16) {
    const h = Number(uValBig & 0xffffn);
    const s = (h & 0x8000) >> 15;
    const e = (h & 0x7c00) >> 10;
    const f = h & 0x03ff;
    if (e === 0) return ((s ? -1 : 1) * Math.pow(2, -14) * (f / 1024)).toPrecision(4);
    if (e === 0x1f) return f ? 'NaN' : s ? '-Infinity' : 'Infinity';
    return ((s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024)).toPrecision(5);
  }
  return null;
}

function decodeAsciiFromBits(uValBig, bitWidth, endian) {
  const byteCount = Math.ceil(bitWidth / 8);
  const chars = [];
  for (let i = 0; i < byteCount; i++) {
    const b = Number((uValBig >> BigInt(i * 8)) & 0xffn);
    chars.push(b >= 32 && b <= 126 ? String.fromCharCode(b) : '.');
  }
  if (endian === 'big') chars.reverse();
  return `"${chars.join('')}"`;
}

/**
 * CSP-safe arithmetic & bitwise expression evaluator for variable `x`.
 * Supports +, -, *, /, %, <<, >>, &, ^, |, unary +/-/~, parentheses, and hex/decimal literals.
 */
function evalFieldExpr(exprStr, xNum) {
  const src = String(exprStr || '').trim();
  if (!src) return {ok: true, value: null};
  if (!Number.isFinite(xNum)) return {ok: false, error: 'Non-numeric value'};

  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '<<' || two === '>>') {
      tokens.push({t: 'op', v: two});
      i += 2;
      continue;
    }
    if ('+-*/%&^|()~'.includes(ch)) {
      tokens.push({t: ch === '(' || ch === ')' ? ch : 'op', v: ch});
      i++;
      continue;
    }
    if (ch === 'x' || ch === 'X') {
      if (i + 1 < src.length && /[a-zA-Z0-9_]/.test(src[i + 1])) return {ok: false, error: 'Unknown identifier'};
      tokens.push({t: 'num', v: xNum});
      i++;
      continue;
    }
    const numMatch = src.slice(i).match(/^(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?|\.\d+)/);
    if (numMatch) {
      const raw = numMatch[0];
      const val = raw.toLowerCase().startsWith('0x') ? parseInt(raw, 16) : parseFloat(raw);
      tokens.push({t: 'num', v: val});
      i += raw.length;
      continue;
    }
    return {ok: false, error: `Unexpected "${ch}"`};
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const eat = () => tokens[pos++];

  function parseOr() {
    let left = parseXor();
    while (peek()?.t === 'op' && peek().v === '|') {
      eat();
      left = (left | parseXor()) >>> 0;
    }
    return left;
  }
  function parseXor() {
    let left = parseAnd();
    while (peek()?.t === 'op' && peek().v === '^') {
      eat();
      left = (left ^ parseAnd()) >>> 0;
    }
    return left;
  }
  function parseAnd() {
    let left = parseShift();
    while (peek()?.t === 'op' && peek().v === '&') {
      eat();
      left = (left & parseShift()) >>> 0;
    }
    return left;
  }
  function parseShift() {
    let left = parseAdd();
    while (peek()?.t === 'op' && (peek().v === '<<' || peek().v === '>>')) {
      const op = eat().v;
      const right = parseAdd();
      left = op === '<<' ? (left << right) : (left >> right);
    }
    return left;
  }
  function parseAdd() {
    let left = parseMul();
    while (peek()?.t === 'op' && (peek().v === '+' || peek().v === '-')) {
      const op = eat().v;
      const right = parseMul();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }
  function parseMul() {
    let left = parseUnary();
    while (peek()?.t === 'op' && (peek().v === '*' || peek().v === '/' || peek().v === '%')) {
      const op = eat().v;
      const right = parseUnary();
      if ((op === '/' || op === '%') && right === 0) throw new Error('Div by 0');
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  }
  function parseUnary() {
    if (peek()?.t === 'op' && (peek().v === '+' || peek().v === '-' || peek().v === '~')) {
      const op = eat().v;
      const v = parseUnary();
      return op === '+' ? +v : op === '-' ? -v : ~v;
    }
    if (peek()?.t === '(') {
      eat();
      const v = parseOr();
      if (peek()?.t !== ')') throw new Error('Missing )');
      eat();
      return v;
    }
    if (peek()?.t === 'num') return eat().v;
    throw new Error('Syntax error');
  }

  try {
    if (tokens.length === 0) return {ok: true, value: null};
    const val = parseOr();
    if (pos < tokens.length) return {ok: false, error: 'Trailing tokens'};
    if (!Number.isFinite(val)) return {ok: false, error: 'Invalid result'};
    return {ok: true, value: Number.isInteger(val) ? val : Number(val.toPrecision(8))};
  } catch (err) {
    return {ok: false, error: err.message};
  }
}

function decodeTypedFieldNumber(uValBig, fieldSpec, useEngineered = false) {
  const f = fieldSpec || {};
  const width = (f.msb !== null && f.msb !== undefined && f.lsb !== null && f.lsb !== undefined) ?
      (f.msb - f.lsb + 1) :
      ((f.size || 4) * 8);
  const normType = String(f.type || 'uint').toLowerCase();
  const sValBig = toSignedBigInt(uValBig, width);

  let baseNum;
  if (normType === 'float') {
    const fltStr = decodeFloatFromBits(uValBig, width);
    baseNum = fltStr !== null ? Number(fltStr) : Number(uValBig);
  } else if (normType === 'int') {
    baseNum = Number(sValBig);
  } else {
    baseNum = Number(uValBig);
  }

  if (!useEngineered) return baseNum;

  if (f.qFormat) {
    const m = String(f.qFormat).match(/^(U?)Q(\d+)\.(\d+)$/i);
    if (m) {
      const rawNum = m[1].toUpperCase() === 'U' ? Number(uValBig) : Number(sValBig);
      return Number((rawNum / Math.pow(2, parseInt(m[3], 10))).toFixed(6));
    }
  }
  if (f.formula) {
    const exprRes = evalFieldExpr(f.formula, baseNum);
    if (exprRes.ok && exprRes.value !== null && Number.isFinite(exprRes.value)) {
      return exprRes.value;
    }
  }
  if (f.scale !== null && f.scale !== undefined) {
    return Number((baseNum * Number(f.scale) + Number(f.valueOffset || 0)).toFixed(6));
  }
  return baseNum;
}

function computeFieldRepresentations(uValBig, bf, endian) {
  const width = bf.msb - bf.lsb + 1;
  const hexStr = '0x' + uValBig.toString(16).toUpperCase().padStart(Math.ceil(width / 4), '0');
  const uintStr = uValBig.toString(10);
  const sValBig = toSignedBigInt(uValBig, width);
  const intStr = sValBig.toString(10);
  const binStr = '0b' + uValBig.toString(2).padStart(width, '0');
  const fltRaw = decodeFloatFromBits(uValBig, width);

  let enumName = null;
  if (bf.enums) {
    const uNum = Number(uValBig);
    if (Object.prototype.hasOwnProperty.call(bf.enums, uNum)) {
      enumName = bf.enums[uNum];
    } else {
      const hexLower = '0x' + uValBig.toString(16);
      const hexUpper = '0x' + uValBig.toString(16).toUpperCase();
      const hexPad2 = '0x' + uValBig.toString(16).toUpperCase().padStart(2, '0');
      if (Object.prototype.hasOwnProperty.call(bf.enums, hexUpper)) enumName = bf.enums[hexUpper];
      else if (Object.prototype.hasOwnProperty.call(bf.enums, hexPad2)) enumName = bf.enums[hexPad2];
      else if (Object.prototype.hasOwnProperty.call(bf.enums, hexLower)) enumName = bf.enums[hexLower];
      else if (Object.prototype.hasOwnProperty.call(bf.enums, hexPad2.toLowerCase())) {
        enumName = bf.enums[hexPad2.toLowerCase()];
      }
    }
  }

  let engineeredStr = null;
  const unitSuffix = bf.unit ? ` ${bf.unit}` : '';
  if (bf.type === 'float' && fltRaw !== null) engineeredStr = `${fltRaw}${unitSuffix}`;

  if (!engineeredStr && bf.qFormat) {
    const m = bf.qFormat.match(/^(U?)Q(\d+)\.(\d+)$/i);
    if (m) {
      const rawNum = m[1].toUpperCase() === 'U' ? Number(uValBig) : Number(sValBig);
      engineeredStr = `${Number((rawNum / Math.pow(2, parseInt(m[3], 10))).toFixed(6))} (${bf.qFormat}${unitSuffix})`;
    }
  }

  if (!engineeredStr && bf.formula) {
    const baseNum = bf.type === 'int' ? Number(sValBig) :
        bf.type === 'float' && fltRaw !== null ? parseFloat(fltRaw) :
                                                 Number(uValBig);
    const exprRes = evalFieldExpr(bf.formula, baseNum);
    if (exprRes.ok && exprRes.value !== null) {
      engineeredStr = `${exprRes.value}${unitSuffix}`;
    }
  }

  if (!engineeredStr && bf.scale !== null && bf.scale !== undefined) {
    const baseNum = bf.type === 'int' ? Number(sValBig) : Number(uValBig);
    engineeredStr = `${Number((baseNum * Number(bf.scale) + Number(bf.valueOffset || 0)).toFixed(4))}${unitSuffix}`;
  }

  if (!engineeredStr && bf.type === 'ascii') engineeredStr = decodeAsciiFromBits(uValBig, width, endian);
  if (!engineeredStr && bf.unit && (bf.scale === null || bf.scale === undefined)) {
    engineeredStr = `${bf.type === 'int' ? intStr : uintStr}${unitSuffix}`;
  }

  return {hexStr, uintStr, intStr, binStr, fltRaw, enumName, engineeredStr};
}

function decodeEntryFieldValue(byteArr, field, endian) {
  const size = field.size || 4;
  const effEndian = field.endianness || endian;
  if (field.type === 'utf16be' || field.type === 'utf16le') {
    const slice = Array.from(byteArr.slice(field.offset, field.offset + size));
    let str = '';
    for (let i = 0; i + 1 < slice.length; i += 2) {
      const code = field.type === 'utf16be' ? ((slice[i] & 0xff) << 8) | (slice[i + 1] & 0xff) :
                                              ((slice[i + 1] & 0xff) << 8) | (slice[i] & 0xff);
      if (code === 0) break;
      str += code >= 32 && code <= 126 ? String.fromCharCode(code) : '.';
    }
    return {
      hex: '0x' + slice.slice(0, 8).map((b) => (b & 0xff).toString(16).toUpperCase().padStart(2, '0')).join('') +
          (slice.length > 8 ? '...' : ''),
      decoded: `"${str}"`
    };
  }
  if (field.type === 'ascii') {
    const slice = Array.from(byteArr.slice(field.offset, field.offset + size));
    return {
      hex: '0x' + slice.map((b) => (b & 0xff).toString(16).toUpperCase().padStart(2, '0')).join(''),
      decoded: '"' + slice.map((b) => ((b & 0xff) >= 32 && (b & 0xff) <= 126 ? String.fromCharCode(b & 0xff) : '.')).join('') + '"'
    };
  }
  if (size <= 8) {
    const valBig = readWordBigInt(byteArr, field.offset, size, effEndian);
    const rep = computeFieldRepresentations(valBig, {...field, msb: size * 8 - 1, lsb: 0}, effEndian);
    const primary = field.type === 'bin' ? rep.binStr :
        rep.enumName || rep.engineeredStr ||
        (field.type === 'int'      ? rep.intStr :
             field.type === 'uint' ? rep.uintStr :
                                     rep.hexStr);
    return {hex: rep.hexStr, decoded: primary};
  }
  const slice = Array.from(byteArr.slice(field.offset, field.offset + Math.min(size, 8)));
  return {
    hex: slice.map((b) => (b & 0xff).toString(16).toUpperCase().padStart(2, '0')).join(' ') + (size > 8 ? ' ...' : ''),
    decoded: `${size} bytes`
  };
}

/**
 * CSP-safe boolean/arithmetic rule expression parser & evaluator over field variables.
 * Supports: ||, &&, |, ^, &, ==, !=, <, <=, >, >=, <<, >>, +, -, *, /, %, unary !/+/-/~, (),
 * hex (0x...), binary (0b...), decimal numbers, and field identifiers.
 * Bitwise operators use BigInt to avoid 32-bit overflow.
 */
function tokenizeRuleExpr(src) {
  const tokens = [];
  const identifiers = [];
  const seenIds = new Set();
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '==' || two === '!=' || two === '<=' || two === '>=' ||
        two === '<<' || two === '>>') {
      tokens.push({t: 'op', v: two});
      i += 2;
      continue;
    }
    if ('+-*/%&^|<>!~()'.includes(ch)) {
      tokens.push({t: ch === '(' || ch === ')' ? ch : 'op', v: ch});
      i++;
      continue;
    }
    const numMatch = src.slice(i).match(/^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|\d+(?:\.\d+)?|\.\d+)/);
    if (numMatch) {
      const raw = numMatch[0];
      let val;
      if (/^0x/i.test(raw)) val = parseInt(raw, 16);
      else if (/^0b/i.test(raw)) val = parseInt(raw.slice(2), 2);
      else val = parseFloat(raw);
      tokens.push({t: 'num', v: val});
      i += raw.length;
      continue;
    }
    const idMatch = src.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/);
    if (idMatch) {
      const name = idMatch[0];
      if (name === 'true' || name === 'false') {
        tokens.push({t: 'num', v: name === 'true' ? 1 : 0});
      } else {
        tokens.push({t: 'id', v: name});
        if (!seenIds.has(name)) {
          seenIds.add(name);
          identifiers.push(name);
        }
      }
      i += name.length;
      continue;
    }
    return {ok: false, error: `Unexpected "${ch}"`};
  }
  return {ok: true, tokens, identifiers};
}

function runRuleExpr(exprStr, vars, dryRun = false) {
  const src = String(exprStr || '').trim();
  if (!src) return {ok: false, error: 'Empty rule expression'};
  const lex = tokenizeRuleExpr(src);
  if (!lex.ok) return lex;
  const {tokens, identifiers} = lex;

  let pos = 0;
  const peek = () => tokens[pos];
  const eat = () => tokens[pos++];
  const toBitInt = (v) => BigInt(Math.trunc(Number.isFinite(v) ? v : 0));

  function parseLogOr() {
    let left = parseLogAnd();
    while (peek()?.t === 'op' && peek().v === '||') {
      eat();
      const right = parseLogAnd();
      left = (Boolean(left) || Boolean(right)) ? 1 : 0;
    }
    return left;
  }
  function parseLogAnd() {
    let left = parseBitOr();
    while (peek()?.t === 'op' && peek().v === '&&') {
      eat();
      const right = parseBitOr();
      left = (Boolean(left) && Boolean(right)) ? 1 : 0;
    }
    return left;
  }
  function parseBitOr() {
    let left = parseBitXor();
    while (peek()?.t === 'op' && peek().v === '|') {
      eat();
      left = Number(toBitInt(left) | toBitInt(parseBitXor()));
    }
    return left;
  }
  function parseBitXor() {
    let left = parseBitAnd();
    while (peek()?.t === 'op' && peek().v === '^') {
      eat();
      left = Number(toBitInt(left) ^ toBitInt(parseBitAnd()));
    }
    return left;
  }
  function parseBitAnd() {
    let left = parseEq();
    while (peek()?.t === 'op' && peek().v === '&') {
      eat();
      left = Number(toBitInt(left) & toBitInt(parseEq()));
    }
    return left;
  }
  function parseEq() {
    let left = parseRel();
    while (peek()?.t === 'op' && (peek().v === '==' || peek().v === '!=')) {
      const op = eat().v;
      const right = parseRel();
      left = (op === '==' ? left === right : left !== right) ? 1 : 0;
    }
    return left;
  }
  function parseRel() {
    let left = parseShift();
    while (peek()?.t === 'op' && (peek().v === '<' || peek().v === '<=' || peek().v === '>' || peek().v === '>=')) {
      const op = eat().v;
      const right = parseShift();
      const hit = op === '<' ? left < right : op === '<=' ? left <= right : op === '>' ? left > right : left >= right;
      left = hit ? 1 : 0;
    }
    return left;
  }
  function parseShift() {
    let left = parseAdd();
    while (peek()?.t === 'op' && (peek().v === '<<' || peek().v === '>>')) {
      const op = eat().v;
      const right = toBitInt(parseAdd());
      if (right < 0n || right > 64n) throw new Error('Shift out of range');
      left = Number(op === '<<' ? (toBitInt(left) << right) : (toBitInt(left) >> right));
    }
    return left;
  }
  function parseAdd() {
    let left = parseMul();
    while (peek()?.t === 'op' && (peek().v === '+' || peek().v === '-')) {
      const op = eat().v;
      const right = parseMul();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }
  function parseMul() {
    let left = parseUnary();
    while (peek()?.t === 'op' && (peek().v === '*' || peek().v === '/' || peek().v === '%')) {
      const op = eat().v;
      const right = parseUnary();
      if ((op === '/' || op === '%') && right === 0) {
        if (dryRun) {
          left = 0;
          continue;
        }
        throw new Error('Div by 0');
      }
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  }
  function parseUnary() {
    if (peek()?.t === 'op' && (peek().v === '+' || peek().v === '-' || peek().v === '~' || peek().v === '!')) {
      const op = eat().v;
      const v = parseUnary();
      if (op === '+') return +v;
      if (op === '-') return -v;
      if (op === '!') return v ? 0 : 1;
      return Number(~toBitInt(v));
    }
    if (peek()?.t === '(') {
      eat();
      const v = parseLogOr();
      if (peek()?.t !== ')') throw new Error('Missing )');
      eat();
      return v;
    }
    if (peek()?.t === 'num') return eat().v;
    if (peek()?.t === 'id') {
      const name = eat().v;
      if (dryRun) return 1;
      if (!vars || !Object.prototype.hasOwnProperty.call(vars, name)) {
        throw new Error(`Unknown field "${name}"`);
      }
      const rawVal = vars[name];
      return typeof rawVal === 'bigint' ? Number(rawVal) : Number(rawVal);
    }
    throw new Error('Syntax error');
  }

  try {
    const val = parseLogOr();
    if (pos < tokens.length) return {ok: false, error: 'Trailing tokens'};
    return {ok: true, value: Boolean(val), identifiers};
  } catch (err) {
    return {ok: false, error: err.message};
  }
}

function parseRuleExprIdentifiers(exprStr) {
  const res = runRuleExpr(exprStr, null, true);
  return res.ok ? {ok: true, identifiers: res.identifiers} : {ok: false, error: res.error};
}

function evalRuleExpr(exprStr, vars) {
  const res = runRuleExpr(exprStr, vars, false);
  return res.ok ? {ok: true, value: res.value} : {ok: false, error: res.error};
}

let crc32TableCache = null;
function computeChecksum(byteArray, algo, start = 0, end = null) {
  if (!byteArray || byteArray.length === 0) return null;
  const s = Math.max(0, Number(start) || 0);
  const e = end !== null && end !== undefined ? Math.min(byteArray.length, Number(end)) : byteArray.length;
  if (e <= s) return null;
  const norm = String(algo || '').toLowerCase();

  if (norm === 'crc32') {
    if (!crc32TableCache) {
      crc32TableCache = new Uint32Array(256);
      for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        crc32TableCache[i] = c >>> 0;
      }
    }
    let crc = 0xffffffff;
    for (let i = s; i < e; i++) crc = crc32TableCache[(crc ^ (byteArray[i] & 0xff)) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }
  if (norm === 'crc16_ccitt') {
    let crc = 0xffff;
    for (let i = s; i < e; i++) {
      crc ^= (byteArray[i] & 0xff) << 8;
      for (let k = 0; k < 8; k++) crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xffff) : ((crc << 1) & 0xffff);
    }
    return crc & 0xffff;
  }
  if (norm === 'crc16_modbus') {
    let crc = 0xffff;
    for (let i = s; i < e; i++) {
      crc ^= byteArray[i] & 0xff;
      for (let k = 0; k < 8; k++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xa001) : (crc >>> 1);
    }
    return crc & 0xffff;
  }
  if (norm === 'sum8') {
    let sum = 0;
    for (let i = s; i < e; i++) sum = (sum + (byteArray[i] & 0xff)) & 0xff;
    return sum;
  }
  if (norm === 'sum16') {
    let sum = 0;
    for (let i = s; i < e; i++) sum = (sum + (byteArray[i] & 0xff)) & 0xffff;
    return sum;
  }
  if (norm === 'xor8') {
    let x = 0;
    for (let i = s; i < e; i++) x ^= byteArray[i] & 0xff;
    return x & 0xff;
  }
  return null;
}

const api = {
  readWordBigInt,
  extractBitfield,
  replaceBitfield,
  toSignedBigInt,
  decodeFloatFromBits,
  decodeAsciiFromBits,
  decodeTypedFieldNumber,
  computeChecksum,
  evalFieldExpr,
  parseRuleExprIdentifiers,
  evalRuleExpr,
  computeFieldRepresentations,
  decodeEntryFieldValue
};

if (typeof module === 'object' && module.exports) {
  module.exports = api;
}
if (root && typeof root === 'object') {
  root.BinsightMath = api;
}
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
