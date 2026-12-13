(function(B) {
function formatOffset(offset, base = 'hex', padHex = 8) {
  const n = Math.max(0, Number(offset) || 0);
  if (base === 'dec') return n.toString(10).padStart(10, ' ');
  if (base === 'oct') return n.toString(8).padStart(11, '0');
  return n.toString(16).toUpperCase().padStart(padHex, '0');
}

function parseOffsetExpression(raw, currentOffset = 0, totalSize = 0) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.endsWith('%')) {
    const pct = parseFloat(s.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    const clampedPct = Math.max(0, Math.min(100, pct));
    return Math.max(0, Math.min(Math.max(0, totalSize - 1), Math.floor((totalSize * clampedPct) / 100)));
  }
  if (s.startsWith('+') || s.startsWith('-')) {
    const sign = s[0] === '-' ? -1 : 1;
    const rest = s.slice(1).trim();
    const delta = rest.toLowerCase().startsWith('0x') ? parseInt(rest, 16) : parseInt(rest, 10);
    if (Number.isNaN(delta)) return null;
    return Math.max(0, Math.min(Math.max(0, totalSize - 1), currentOffset + sign * delta));
  }
  const abs = s.toLowerCase().startsWith('0x') ? parseInt(s, 16) : parseInt(s, 10);
  if (Number.isNaN(abs)) return null;
  return Math.max(0, Math.min(Math.max(0, totalSize - 1), abs));
}

function parseJumpOrRangeExpression(raw, currentOffset = 0, totalSize = 0) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const maxOff = Math.max(0, totalSize > 0 ? totalSize - 1 : Number.MAX_SAFE_INTEGER);
  const parseNum = (tok) => {
    const t = String(tok || '').trim();
    if (!t) return null;
    const n = t.toLowerCase().startsWith('0x') ? parseInt(t, 16) : parseInt(t, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const dotIdx = s.indexOf('..');
  if (dotIdx > 0) {
    const start = parseNum(s.slice(0, dotIdx));
    const end = parseNum(s.slice(dotIdx + 2));
    if (start === null || end === null) return null;
    const lo = Math.min(start, end);
    const hi = Math.min(Math.max(start, end), maxOff);
    return {start: Math.min(lo, maxOff), length: Math.max(1, hi - Math.min(lo, maxOff) + 1), isRange: true};
  }
  const plusIdx = s.indexOf('+', 1);
  if (plusIdx > 0) {
    const start = parseNum(s.slice(0, plusIdx));
    const len = parseNum(s.slice(plusIdx + 1));
    if (start === null || len === null || len <= 0) return null;
    const clampedStart = Math.min(start, maxOff);
    const clampedLen = totalSize > 0 ? Math.max(1, Math.min(len, totalSize - clampedStart)) : Math.max(1, len);
    return {start: clampedStart, length: clampedLen, isRange: true};
  }
  const single = parseOffsetExpression(s, currentOffset, totalSize > 0 ? totalSize : Number.MAX_SAFE_INTEGER);
  if (single === null) return null;
  return {start: single, length: 1, isRange: false};
}

function decodeByteChar(b, encoding = 'ascii') {
  if (b >= 32 && b <= 126) return String.fromCharCode(b);
  if (encoding === 'latin1' && b >= 160 && b <= 255) return String.fromCharCode(b);
  return '.';
}

function parseClipboardBytes(rawText, mode = 'hex') {
  if (!rawText) return [];
  if (mode === 'text') {
    const out = [];
    for (let i = 0; i < rawText.length; i++) {
      out.push(rawText.charCodeAt(i) & 0xff);
    }
    return out;
  }
  const cleaned = String(rawText).replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
  if (cleaned.length < 2) return [];
  const even = cleaned.length % 2 === 1 ? '0' + cleaned : cleaned;
  const out = [];
  for (let i = 0; i < even.length; i += 2) {
    out.push(parseInt(even.slice(i, i + 2), 16) & 0xff);
  }
  return out;
}

function decodeInspectorRows(bytesSlice, littleEndian = true) {
  const avail = bytesSlice.length;
  if (avail === 0) return [];
  const buf = new ArrayBuffer(16);
  const u8 = new Uint8Array(buf);
  for (let i = 0; i < Math.min(16, avail); i++) {
    u8[i] = bytesSlice[i] & 0xff;
  }
  const dv = new DataView(buf);
  const ctx = {u8, dv, avail, littleEndian};
  return INSPECTOR_TYPES.map((spec) => ({
    key: spec.key,
    label: spec.label,
    val: spec.decode(ctx),
    editable: typeof spec.encode === 'function' && (!spec.minBytes || avail >= spec.minBytes)
  }));
}

function encodeInspectorValue(key, rawInput, littleEndian = true) {
  const s = String(rawInput ?? '').trim();
  if (!s) return null;
  const spec = INSPECTOR_TYPES.find((x) => x.key === key);
  if (!spec || typeof spec.encode !== 'function') return null;
  return spec.encode(s, littleEndian);
}

const INSPECTOR_TYPES = [{
  key: 'uint8',
  label: 'uint8',
  minBytes: 1,
  decode: ({u8}) => String(u8[0]),
  encode: (s) => {
    const n = Number(s);
    return Number.isInteger(n) && n >= 0 && n <= 255 ? [n] : null;
  }
},
 {
   key: 'int8',
   label: 'int8',
   minBytes: 1,
   decode: ({dv}) => String(dv.getInt8(0)),
   encode: (s) => {
     const n = Number(s);
     return Number.isInteger(n) && n >= -128 && n <= 127 ? [n & 0xff] : null;
   }
 },
 {
   key: 'uint16',
   label: 'uint16',
   minBytes: 2,
   decode: ({dv, avail, littleEndian}) => avail >= 2 ? String(dv.getUint16(0, littleEndian)) : '—',
   encode: (s, le) => {
     const n = Number(s);
     if (!Number.isInteger(n) || n < 0 || n > 0xffff) return null;
     const b = new ArrayBuffer(2);
     new DataView(b).setUint16(0, n, le);
     return Array.from(new Uint8Array(b));
   }
 },
 {
   key: 'int16',
   label: 'int16',
   minBytes: 2,
   decode: ({dv, avail, littleEndian}) => avail >= 2 ? String(dv.getInt16(0, littleEndian)) : '—',
   encode: (s, le) => {
     const n = Number(s);
     if (!Number.isInteger(n) || n < -32768 || n > 32767) return null;
     const b = new ArrayBuffer(2);
     new DataView(b).setInt16(0, n, le);
     return Array.from(new Uint8Array(b));
   }
 },
 {
   key: 'uint32',
   label: 'uint32',
   minBytes: 4,
   decode: ({dv, avail, littleEndian}) => avail >= 4 ? String(dv.getUint32(0, littleEndian)) : '—',
   encode: (s, le) => {
     const n = Number(s);
     if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return null;
     const b = new ArrayBuffer(4);
     new DataView(b).setUint32(0, n, le);
     return Array.from(new Uint8Array(b));
   }
 },
 {
   key: 'int32',
   label: 'int32',
   minBytes: 4,
   decode: ({dv, avail, littleEndian}) => avail >= 4 ? String(dv.getInt32(0, littleEndian)) : '—',
   encode: (s, le) => {
     const n = Number(s);
     if (!Number.isInteger(n) || n < -2147483648 || n > 2147483647) return null;
     const b = new ArrayBuffer(4);
     new DataView(b).setInt32(0, n, le);
     return Array.from(new Uint8Array(b));
   }
 },
 {
   key: 'uint64',
   label: 'uint64',
   minBytes: 8,
   decode: ({dv, avail, littleEndian}) =>
       avail >= 8 && typeof dv.getBigUint64 === 'function' ? dv.getBigUint64(0, littleEndian).toString() : '—',
   encode: (s, le) => {
     try {
       const big = BigInt(s);
       if (big < 0n || big > 0xffffffffffffffffn) return null;
       const b = new ArrayBuffer(8);
       new DataView(b).setBigUint64(0, big, le);
       return Array.from(new Uint8Array(b));
     } catch {
       return null;
     }
   }
 },
 {
   key: 'int64',
   label: 'int64',
   minBytes: 8,
   decode: ({dv, avail, littleEndian}) =>
       avail >= 8 && typeof dv.getBigInt64 === 'function' ? dv.getBigInt64(0, littleEndian).toString() : '—',
   encode: (s, le) => {
     try {
       const big = BigInt(s);
       if (big < -0x8000000000000000n || big > 0x7fffffffffffffffn) return null;
       const b = new ArrayBuffer(8);
       new DataView(b).setBigInt64(0, big, le);
       return Array.from(new Uint8Array(b));
     } catch {
       return null;
     }
   }
 },
 {
   key: 'float32',
   label: 'float32',
   minBytes: 4,
   decode: ({dv, avail, littleEndian}) =>
       avail >= 4 ? Number(dv.getFloat32(0, littleEndian).toPrecision(7)).toString() : '—',
   encode: (s, le) => {
     const n = Number(s);
     if (!Number.isFinite(n)) return null;
     const b = new ArrayBuffer(4);
     new DataView(b).setFloat32(0, n, le);
     return Array.from(new Uint8Array(b));
   }
 },
 {
   key: 'bin',
   label: 'Binary',
   minBytes: 1,
   decode: ({u8}) => u8[0].toString(2).padStart(8, '0').replace(/(.{4})/, '$1 '),
   encode: (s) => {
     const bits = s.replace(/[^01]/g, '');
     return bits && bits.length <= 8 ? [parseInt(bits, 2) & 0xff] : null;
   }
 },
 {
   key: 'ascii',
   label: 'ASCII',
   minBytes: 1,
   decode: ({u8}) => {
     const b0 = u8[0];
     return b0 >= 0x20 && b0 <= 0x7e ? `'${String.fromCharCode(b0)}'` :
                                       `. (0x${b0.toString(16).toUpperCase().padStart(2, '0')})`;
   },
   encode: (s) => {
     const clean = (s.startsWith('\'') && s.endsWith('\'') && s.length === 3) ? s[1] : s;
     return clean.length > 0 ? [clean.charCodeAt(0) & 0xff] : null;
   }
 }];

function formatSelectionAs(bytes, format = 'hex') {
  if (!bytes || bytes.length === 0) return '';
  if (format === 'ascii') {
    return bytes.map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.')).join('');
  }
  return bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}

const SCHEMA_COLORS = ['#38bdf8', '#a855f7', '#22c55e', '#f59e0b', '#ec4899', '#14b8a6'];

function buildSchemaOverlayMap(schema, baseOffset = 0, pageOffset = 0, pageLen = 0, getByteAtAbs = null) {
  const map = new Map();
  if (!schema || pageLen <= 0) return map;
  const pageEnd = pageOffset + pageLen;
  const sevRank = B.SEVERITY_RANK || {error: 3, warn: 2, info: 1};

  const readSlice = (startAbs, len) => {
    if (typeof getByteAtAbs !== 'function' || len <= 0) return null;
    const out = new Array(len);
    for (let i = 0; i < len; i++) {
      const b = getByteAtAbs(startAbs + i);
      if (b === undefined) return null;
      out[i] = b;
    }
    return out;
  };

  const markSpan = (absStart, byteLen, label, colorIdx, anom = null) => {
    const s = Math.max(pageOffset, absStart);
    const e = Math.min(pageEnd, absStart + Math.max(1, byteLen));
    const color = SCHEMA_COLORS[colorIdx % SCHEMA_COLORS.length];
    const severity = anom?.severity || null;
    const anomMessages = anom?.hits ?
        anom.hits.map((h) => `[${h.severity.toUpperCase()}] ${h.name}: ${h.message}`) :
        null;
    for (let p = s; p < e; p++) {
      map.set(p, {label, color, severity, anomMessages});
    }
  };

  if (schema.mode === 'registers' && Array.isArray(schema.registers)) {
    const slice = readSlice(baseOffset, schema.byteSpan || 64);
    const ruleEval = slice && B.evaluateRegistersRules ?
        B.evaluateRegistersRules(slice, schema, schema.endianness) :
        null;
    schema.registers.forEach((reg, idx) => {
      const sz = reg.size || 4;
      const anom = ruleEval?.regMap?.get(reg.name) || null;
      markSpan(baseOffset + (reg.offset || 0), sz, `${reg.name} (${sz}B)`, idx, anom);
    });
  } else if (schema.mode === 'struct-view' && Array.isArray(schema.fields)) {
    const slice = readSlice(baseOffset, schema.byteSpan || 64);
    const ruleEval = slice && B.evaluateStructRules ?
        B.evaluateStructRules(slice, schema, schema.endianness) :
        null;
    schema.fields.forEach((f, idx) => {
      const sz = f.size || 4;
      const anom = ruleEval?.fieldMap?.get(f.name) || null;
      markSpan(baseOffset + (f.offset || 0), sz, `${f.name} (${f.type || `${sz}B`})`, idx, anom);
    });
  } else if (schema.mode === 'record-trace' && schema.variants) {
    const firstVar = Object.values(schema.variants).find((v) => !v.skip && Array.isArray(v.fields) && v.fields.length > 0);
    const span = schema.entrySize || 64;
    const disc = schema.discriminator || {offset: 0, size: 1, mask: 0xff};
    if (span > 0) {
      for (let off = baseOffset; off < pageEnd; off += span) {
        if (off + span <= pageOffset) continue;
        const entrySlice = readSlice(off, span);
        let activeVar = firstVar;
        let fieldMap = null;
        if (entrySlice) {
          let raw = 0;
          const dOff = disc.offset || 0;
          const dSz = disc.size || 1;
          for (let k = 0; k < dSz && dOff + k < entrySlice.length; k++) raw |= entrySlice[dOff + k] << (k * 8);
          const typeHex = '0x' + ((raw & (disc.mask ?? 0xff)) >>> 0).toString(16).toUpperCase().padStart(2, '0');
          activeVar = schema.variants[typeHex] || schema.defaultVariant || firstVar;
          if (activeVar && !activeVar.skip && B.evaluateEntryRules && B.buildFieldAnomalyMap) {
            const evalRes = B.evaluateEntryRules(entrySlice, activeVar, schema, schema.endianness || 'little');
            fieldMap = B.buildFieldAnomalyMap(evalRes.ruleHits);
          }
        }
        if (activeVar && !activeVar.skip && Array.isArray(activeVar.fields)) {
          activeVar.fields.forEach((f, idx) => {
            const anom = fieldMap ? fieldMap.get(f.name) : null;
            markSpan(off + (f.offset || 0), f.size || 4, `${f.name}`, idx, anom);
          });
        }
      }
    }
  } else if (schema.mode === 'protocol-analyze' && schema.variants) {
    const firstVar = Object.values(schema.variants).find((v) => Array.isArray(v.rows) && v.rows.length > 0);
    const w = schema.wordWidth || 4;
    const span = schema.packetFraming?.headerSize || 32;
    const hdrSlice = readSlice(baseOffset, span);
    let activeRows = firstVar?.rows || [];
    let fieldMap = null;
    if (hdrSlice && B.resolveProtocolPacketSpec) {
      const spec = B.resolveProtocolPacketSpec(hdrSlice, schema);
      if (spec && spec.variant) {
        activeRows = spec.activeRows || [];
        if (B.evaluateEntryRules && B.buildFieldAnomalyMap) {
          const evalRes = B.evaluateEntryRules(
              hdrSlice, spec.variant, schema, schema.endianness || 'big', {subVariant: spec.subVariant});
          fieldMap = B.buildFieldAnomalyMap(evalRes.ruleHits, 'entry');
        }
      }
    }
    if (span > 0 && activeRows.length > 0) {
      activeRows.forEach((r, idx) => {
        const label = (r.fields || []).filter((f) => !f.reserved).map((f) => f.name).slice(0, 3).join(' / ') || `DW${r.row}`;
        let rowAnom = null;
        if (fieldMap) {
          const rowHits = [];
          let bestSev = null;
          for (const f of r.fields || []) {
            const fa = fieldMap.get(f.name);
            if (!fa) continue;
            if (!bestSev || (sevRank[fa.severity] || 0) > (sevRank[bestSev] || 0)) bestSev = fa.severity;
            for (const h of fa.hits) {
              if (!rowHits.includes(h)) rowHits.push(h);
            }
          }
          if (bestSev) rowAnom = {severity: bestSev, hits: rowHits};
        }
        markSpan(baseOffset + (r.row || 0) * w, w, label, idx, rowAnom);
      });
    }
  }
  return map;
}

B.hexCodec = {
  buildSchemaOverlayMap,
  formatOffset,
  parseOffsetExpression,
  parseJumpOrRangeExpression,
  decodeByteChar,
  parseClipboardBytes,
  decodeInspectorRows,
  encodeInspectorValue,
  formatSelectionAs
};
})(window.Binsight);
