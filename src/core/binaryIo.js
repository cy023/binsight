const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_HEX_PAGE_SIZE = 4096;  // 4 KB per page in Hex Editor
const MAX_DECODED_HEX_CACHE = 32;
const decodedHexCache = new Map();

function cleanupHexTempCache() {
  for (const entry of decodedHexCache.values()) {
    try {
      if (entry.tempPath && fs.existsSync(entry.tempPath)) fs.unlinkSync(entry.tempPath);
    } catch (_) {
    }
  }
  decodedHexCache.clear();
}
process.once('exit', cleanupHexTempCache);

/**
 * Parse Intel HEX or free-form text hex into a raw Buffer.
 */
function parseTextHexToBuffer(text) {
  const lines = String(text || '').split(/\r?\n/);
  const trimmedNonEmpty = lines.map((l) => l.trim()).filter(Boolean);
  const isIntelHex = trimmedNonEmpty.length > 0 && trimmedNonEmpty.every((l) => /^:[0-9a-fA-F]{10,}$/.test(l));

  if (isIntelHex) {
    let baseAddr = 0;
    const chunks = [];
    let maxEnd = 0;
    for (const line of trimmedNonEmpty) {
      const byteCount = parseInt(line.slice(1, 3), 16);
      const addr = parseInt(line.slice(3, 7), 16);
      const recType = parseInt(line.slice(7, 9), 16);
      if (recType === 0x00) {
        const data = Buffer.from(line.slice(9, 9 + byteCount * 2), 'hex');
        const abs = baseAddr + addr;
        chunks.push({offset: abs, data});
        if (abs + data.length > maxEnd) maxEnd = abs + data.length;
      } else if (recType === 0x01) {
        break;
      } else if (recType === 0x02) {
        baseAddr = parseInt(line.slice(9, 13), 16) << 4;
      } else if (recType === 0x04) {
        baseAddr = parseInt(line.slice(9, 13), 16) << 16;
      }
    }
    const out = Buffer.alloc(maxEnd, 0xff);
    for (const c of chunks) c.data.copy(out, c.offset);
    return out;
  }

  const bytes = [];
  for (const rawLine of lines) {
    let line = rawLine.replace(/(\/\/|#).*$/, '').trim();
    if (!line) continue;
    line = line.replace(/^(?:0x)?[0-9a-fA-F]{4,8}\s*:\s*/, '');
    const tokens = line.match(/(?:0x[0-9a-fA-F]{1,2}|[0-9a-fA-F]+)/g);
    if (!tokens) continue;
    for (const tok of tokens) {
      if (tok.toLowerCase().startsWith('0x')) {
        bytes.push(parseInt(tok.slice(2), 16) & 0xff);
      } else if (tok.length <= 2) {
        bytes.push(parseInt(tok, 16) & 0xff);
      } else {
        const padded = tok.length % 2 === 1 ? '0' + tok : tok;
        for (let i = 0; i < padded.length; i += 2) {
          bytes.push(parseInt(padded.slice(i, i + 2), 16) & 0xff);
        }
      }
    }
  }
  return Buffer.from(bytes);
}

/**
 * Format a Buffer / byte array as standard Intel HEX (16 bytes per data record, with 0x04 extended linear address).
 */
function formatBufferAsIntelHex(bytes, bytesPerLine = 16) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const lines = [];
  let curUpper = -1;

  const pushRecord = (recType, addr16, dataBytes) => {
    const len = dataBytes.length;
    const hi = (addr16 >>> 8) & 0xff;
    const lo = addr16 & 0xff;
    let sum = len + hi + lo + recType;
    let hexData = '';
    for (let i = 0; i < len; i++) {
      const b = dataBytes[i] & 0xff;
      sum += b;
      hexData += b.toString(16).toUpperCase().padStart(2, '0');
    }
    const csum = ((-sum) & 0xff).toString(16).toUpperCase().padStart(2, '0');
    lines.push(
        `:${len.toString(16).toUpperCase().padStart(2, '0')}` +
        `${addr16.toString(16).toUpperCase().padStart(4, '0')}` +
        `${recType.toString(16).toUpperCase().padStart(2, '0')}${hexData}${csum}`);
  };

  for (let off = 0; off < buf.length; off += bytesPerLine) {
    const upper = (off >>> 16) & 0xffff;
    if (upper > 0 && upper !== curUpper) {
      pushRecord(0x04, 0x0000, [(upper >>> 8) & 0xff, upper & 0xff]);
      curUpper = upper;
    }
    const end = Math.min(buf.length, off + bytesPerLine);
    pushRecord(0x00, off & 0xffff, buf.subarray(off, end));
  }
  lines.push(':00000001FF');
  return lines.join('\n') + '\n';
}

/**
 * If filePath is a text hex file (.hex / .txt hex dump), decode it to a bounded LRU temp binary path.
 * Otherwise return filePath as-is.
 */
function resolveBinaryPath(filePath) {
  if (!filePath) return filePath;
  const lower = filePath.toLowerCase();
  const isHexExt = lower.endsWith('.hex') || lower.endsWith('.txt');
  if (!isHexExt) return filePath;

  const stats = fs.statSync(filePath);
  const cached = decodedHexCache.get(filePath);
  if (cached && cached.mtimeMs === stats.mtimeMs && fs.existsSync(cached.tempPath)) {
    decodedHexCache.delete(filePath);
    decodedHexCache.set(filePath, cached);
    return cached.tempPath;
  }

  const text = fs.readFileSync(filePath, 'utf8');
  if (lower.endsWith('.txt') && /[\x00-\x08\x0e-\x1f]/.test(text.slice(0, 512))) {
    return filePath;
  }

  const buf = parseTextHexToBuffer(text);
  const key = crypto.createHash('sha1').update(`${process.pid}:${path.resolve(filePath)}`).digest('hex').slice(0, 12);
  const tempPath = path.join(os.tmpdir(), `binsight-hex-${key}.bin`);
  fs.writeFileSync(tempPath, buf);
  if (decodedHexCache.size >= MAX_DECODED_HEX_CACHE) {
    const oldestKey = decodedHexCache.keys().next().value;
    const oldest = decodedHexCache.get(oldestKey);
    decodedHexCache.delete(oldestKey);
    try {
      if (oldest?.tempPath && fs.existsSync(oldest.tempPath)) fs.unlinkSync(oldest.tempPath);
    } catch (_) {
    }
  }
  decodedHexCache.set(filePath, {mtimeMs: stats.mtimeMs, tempPath});
  return tempPath;
}

/**
 * Format byte count into human-readable string
 */
function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const val = bytes / Math.pow(1024, i);
  return `${val.toFixed(i === 0 ? 0 : 2)} ${units[i]} (${bytes.toLocaleString()} B)`;
}

/**
 * Build an in-memory sparse byte overlay from an array of {startOffset, bytes} patches.
 */
function buildPatchOverlay(patches) {
  const map = new Map();
  let maxEnd = 0;
  for (const patch of patches || []) {
    const base = Math.max(0, Number(patch.startOffset) || 0);
    const bytes = patch.bytes || [];
    for (let i = 0; i < bytes.length; i++) {
      const off = base + i;
      map.set(off, Number(bytes[i]) & 0xff);
      if (off + 1 > maxEnd) maxEnd = off + 1;
    }
  }
  return map.size > 0 ? {map, maxEnd} : null;
}

/**
 * Apply sparse in-memory byte overlay onto a buffer representing [bufFileOffset, bufFileOffset + validLen).
 */
function applyOverlayToBuffer(buf, bufFileOffset, overlay, validLen = buf.length) {
  if (!overlay || !overlay.map || overlay.map.size === 0 || validLen <= 0) return;
  const end = bufFileOffset + validLen;
  for (const [off, val] of overlay.map) {
    if (off >= bufFileOffset && off < end) {
      buf[off - bufFileOffset] = val;
    }
  }
}

function getEffectiveSize(diskSize, overlay) {
  if (overlay && typeof overlay.readInto === 'function') return overlay.totalSize;
  return overlay && overlay.maxEnd > diskSize ? overlay.maxEnd : diskSize;
}

/**
 * Read `len` bytes from disk at `fileOffset` (zero-padding past diskSize) and apply sparse patch overlay or PieceTable.
 */
function readDiskWithOverlay(fd, diskSize, buf, fileOffset, len, patchOverlay) {
  if (len <= 0) return;
  if (patchOverlay && typeof patchOverlay.readInto === 'function') {
    patchOverlay.readInto(fd, buf, fileOffset, len);
    return;
  }
  const diskReadable = Math.max(0, Math.min(len, diskSize - fileOffset));
  if (diskReadable < len) buf.fill(0, diskReadable, len);
  if (diskReadable > 0) fs.readSync(fd, buf, 0, diskReadable, fileOffset);
  applyOverlayToBuffer(buf, fileOffset, patchOverlay, len);
}

/**
 * Read a slice of bytes from filePath at given offset and length (On-demand random access I/O)
 */
function readFileChunk(filePath, offset, length, patchOverlay = null) {
  const binPath = resolveBinaryPath(filePath);
  const fd = fs.openSync(binPath, 'r');
  try {
    const stats = fs.fstatSync(fd);
    const totalSize = getEffectiveSize(stats.size, patchOverlay);
    const safeOffset = Math.max(0, Math.min(Number(offset) || 0, totalSize));
    const maxReadable = Math.max(0, totalSize - safeOffset);
    const readLen = Math.max(0, Math.min(Number(length) || 0, maxReadable));
    const buffer = Buffer.alloc(readLen);
    readDiskWithOverlay(fd, stats.size, buffer, safeOffset, readLen, patchOverlay);
    return {offset: safeOffset, length: readLen, totalSize, bytes: Array.from(buffer)};
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Copy source binary to a new file and apply sparse segment patches at their exact offsets
 */
function savePatchedBinary(sourceFilePath, destFilePath, patches, patchOverlay = null, createBackup = false) {
  const binSource = resolveBinaryPath(sourceFilePath);
  if (patchOverlay && typeof patchOverlay.saveToFile === 'function') {
    return patchOverlay.saveToFile(binSource, destFilePath, createBackup);
  }
  if (path.resolve(binSource) !== path.resolve(destFilePath)) {
    fs.copyFileSync(binSource, destFilePath);
  }

  const fd = fs.openSync(destFilePath, 'r+');
  try {
    if (patchOverlay && patchOverlay.map && patchOverlay.map.size > 0) {
      const single = Buffer.alloc(1);
      for (const [off, val] of patchOverlay.map) {
        single[0] = val;
        fs.writeSync(fd, single, 0, 1, off);
      }
    }
    for (const patch of patches || []) {
      const startOffset = Math.max(0, Number(patch.startOffset) || 0);
      const buf = Buffer.from(patch.bytes || []);
      if (buf.length > 0) {
        fs.writeSync(fd, buf, 0, buf.length, startOffset);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Read discriminator key from an entry/packet buffer
 */
function readDiscriminatorHex(buf, offset, disc) {
  const dOff = offset + (disc.offset || 0);
  const dSize = disc.size || 1;
  if (dOff + dSize > buf.length) return '0x00';
  let raw = 0;
  for (let i = 0; i < dSize; i++) {
    raw |= buf[dOff + i] << (i * 8);
  }
  const masked = (raw & (disc.mask ?? 0xff)) >>> 0;
  return '0x' + masked.toString(16).toUpperCase().padStart(2, '0');
}

module.exports = {
  DEFAULT_HEX_PAGE_SIZE,
  parseTextHexToBuffer,
  formatBufferAsIntelHex,
  resolveBinaryPath,
  cleanupHexTempCache,
  formatBytes,
  buildPatchOverlay,
  applyOverlayToBuffer,
  getEffectiveSize,
  readDiskWithOverlay,
  readFileChunk,
  savePatchedBinary,
  readDiscriminatorHex
};
