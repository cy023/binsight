const fs = require('fs');
const crypto = require('crypto');
const {resolveBinaryPath, formatBytes, getEffectiveSize, readDiskWithOverlay} = require('./binaryIo');

const MAX_HASH_SIZE = 64 * 1024 * 1024;  // 64 MB threshold for automatic full-file hashing

/**
 * Calculate MD5, SHA-1, SHA-256 hashes of a file using streams
 */
function computeFileHashes(filePath, fileSize) {
  return new Promise((resolve, reject) => {
    if (fileSize > MAX_HASH_SIZE) {
      resolve({
        skipped: true,
        reason: `File size (${formatBytes(fileSize)}) exceeds ${
            formatBytes(MAX_HASH_SIZE)}. Full-file hashing is skipped for instant loading.`
      });
      return;
    }

    const md5 = crypto.createHash('md5');
    const sha1 = crypto.createHash('sha1');
    const sha256 = crypto.createHash('sha256');

    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      md5.update(chunk);
      sha1.update(chunk);
      sha256.update(chunk);
    });
    stream.on('end', () => {
      resolve({skipped: false, md5: md5.digest('hex'), sha1: sha1.digest('hex'), sha256: sha256.digest('hex')});
    });
    stream.on('error', (err) => reject(err));
  });
}

/**
 * Parse a search query into { bytes: Buffer, mask: Buffer | null, nocase: boolean }.
 * Supports 'hex' (with ?? wildcards), 'text', 'text-nocase', and numeric modes.
 */
function parseSearchNeedle(query, mode = 'hex') {
  const raw = String(query || '').trim();
  if (!raw) return null;

  if (mode === 'text' || mode === 'text-nocase') {
    const bytes = Buffer.from(raw, 'utf8');
    if (bytes.length === 0) return null;
    return {bytes, mask: null, nocase: mode === 'text-nocase'};
  }

  const numModes = {
    uint16le: {size: 2, fn: (b, v) => b.writeUInt16LE(v >>> 0, 0)},
    uint16be: {size: 2, fn: (b, v) => b.writeUInt16BE(v >>> 0, 0)},
    int16le: {size: 2, fn: (b, v) => b.writeInt16LE(v | 0, 0)},
    int16be: {size: 2, fn: (b, v) => b.writeInt16BE(v | 0, 0)},
    uint32le: {size: 4, fn: (b, v) => b.writeUInt32LE(v >>> 0, 0)},
    uint32be: {size: 4, fn: (b, v) => b.writeUInt32BE(v >>> 0, 0)},
    int32le: {size: 4, fn: (b, v) => b.writeInt32LE(v | 0, 0)},
    int32be: {size: 4, fn: (b, v) => b.writeInt32BE(v | 0, 0)},
    float32le: {size: 4, fn: (b, v) => b.writeFloatLE(v, 0)},
    float32be: {size: 4, fn: (b, v) => b.writeFloatBE(v, 0)}
  };
  if (numModes[mode]) {
    const spec = numModes[mode];
    const num = Number(raw);
    if (!Number.isFinite(num)) return null;
    const bytes = Buffer.alloc(spec.size);
    try {
      spec.fn(bytes, num);
    } catch {
      return null;
    }
    return {bytes, mask: null, nocase: false};
  }

  // Hex mode (supports optional 0x prefixes and ?? byte wildcards)
  const stripped = raw.replace(/0x/gi, '').replace(/[^0-9a-fA-F?]/g, '');
  if (stripped.length < 2) return null;
  const even = stripped.length % 2 === 1 ? '0' + stripped : stripped;
  const byteLen = even.length / 2;
  const bytes = Buffer.alloc(byteLen);
  const mask = Buffer.alloc(byteLen);
  let hasWildcard = false;
  for (let i = 0; i < byteLen; i++) {
    const pair = even.slice(i * 2, i * 2 + 2);
    if (pair === '??') {
      bytes[i] = 0;
      mask[i] = 0x00;
      hasWildcard = true;
    } else if (pair.includes('?')) {
      const hi = pair[0] === '?' ? 0 : parseInt(pair[0], 16) << 4;
      const lo = pair[1] === '?' ? 0 : parseInt(pair[1], 16);
      bytes[i] = hi | lo;
      mask[i] = (pair[0] === '?' ? 0x00 : 0xf0) | (pair[1] === '?' ? 0x00 : 0x0f);
      hasWildcard = true;
    } else {
      bytes[i] = parseInt(pair, 16) & 0xff;
      mask[i] = 0xff;
    }
  }
  return {bytes, mask: hasWildcard ? mask : null, nocase: false};
}

function matchNeedleAt(buf, offset, needle) {
  const {bytes, mask, nocase} = needle;
  if (nocase) {
    for (let j = 0; j < bytes.length; j++) {
      let a = buf[offset + j];
      let b = bytes[j];
      if (a >= 0x41 && a <= 0x5a) a += 32;
      if (b >= 0x41 && b <= 0x5a) b += 32;
      if (a !== b) return false;
    }
    return true;
  }
  if (mask) {
    for (let j = 0; j < bytes.length; j++) {
      if ((buf[offset + j] & mask[j]) !== bytes[j]) return false;
    }
    return true;
  }
  return true;
}

function findInBuffer(slice, needle, fromIdx = 0, reverse = false) {
  const len = needle.bytes.length;
  if (slice.length < len) return -1;
  if (!needle.mask && !needle.nocase) {
    return reverse ? slice.lastIndexOf(needle.bytes, fromIdx) : slice.indexOf(needle.bytes, fromIdx);
  }
  const maxStart = slice.length - len;
  if (reverse) {
    for (let i = Math.min(fromIdx, maxStart); i >= 0; i--) {
      if (matchNeedleAt(slice, i, needle)) return i;
    }
  } else {
    for (let i = Math.max(0, fromIdx); i <= maxStart; i++) {
      if (matchNeedleAt(slice, i, needle)) return i;
    }
  }
  return -1;
}

/**
 * Search for a hex byte sequence, ASCII text, or numeric pattern in a file (supports wrap-around, reverse, & findAll).
 */
function searchFilePattern(filePath, query, mode = 'hex', startOffset = 0, patchOverlay = null, options = {}) {
  const needle = parseSearchNeedle(query, mode);
  if (!needle || needle.bytes.length === 0) return {found: false};

  const nLen = needle.bytes.length;
  const direction = options.direction === 'prev' ? 'prev' : 'next';
  const findAll = Boolean(options.findAll);
  const maxMatches = Math.max(1, Math.min(Number(options.maxMatches) || 2000, 10000));

  const binPath = resolveBinaryPath(filePath);
  const fd = fs.openSync(binPath, 'r');
  try {
    const {size: diskSize} = fs.fstatSync(fd);
    const size = getEffectiveSize(diskSize, patchOverlay);
    if (size < nLen) return {found: false};

    const CHUNK = 256 * 1024;
    const overlap = nLen - 1;
    const buf = Buffer.alloc(CHUNK + overlap);

    if (findAll) {
      const matches = [];
      let truncated = false;
      let pos = 0;
      while (pos < size) {
        const readLen = Math.min(CHUNK + overlap, size - pos);
        readDiskWithOverlay(fd, diskSize, buf, pos, readLen, patchOverlay);
        const slice = buf.subarray(0, readLen);
        let idx = 0;
        const limit = Math.min(CHUNK, readLen - nLen + 1);
        while (idx < limit) {
          const hit = findInBuffer(slice, needle, idx, false);
          if (hit < 0 || hit >= CHUNK) break;
          if (matches.length < maxMatches) {
            matches.push(pos + hit);
          } else {
            truncated = true;
            break;
          }
          idx = hit + nLen;
        }
        if (truncated) break;
        pos += CHUNK;
      }
      return {found: matches.length > 0, matches, length: nLen, totalCount: matches.length, truncated};
    }

    const scanForward = (from, to) => {
      let pos = from;
      while (pos < to) {
        const readLen = Math.min(CHUNK + overlap, to - pos);
        readDiskWithOverlay(fd, diskSize, buf, pos, readLen, patchOverlay);
        const idx = findInBuffer(buf.subarray(0, readLen), needle, 0, false);
        if (idx >= 0) return pos + idx;
        pos += CHUNK;
      }
      return -1;
    };

    const scanBackward = (from, to) => {
      let endPos = to;
      while (endPos > from) {
        const chunkStart = Math.max(from, endPos - CHUNK);
        const readLen = Math.min(CHUNK + overlap, to - chunkStart);
        readDiskWithOverlay(fd, diskSize, buf, chunkStart, readLen, patchOverlay);
        const maxLocalStart = Math.min(readLen - nLen, endPos - chunkStart - 1);
        if (maxLocalStart >= 0) {
          const idx = findInBuffer(buf.subarray(0, readLen), needle, maxLocalStart, true);
          if (idx >= 0) return chunkStart + idx;
        }
        endPos = chunkStart;
      }
      return -1;
    };

    const clampedStart = Math.max(0, Math.min(Number(startOffset) || 0, size));
    let hit = -1;
    if (direction === 'prev') {
      hit = scanBackward(0, Math.min(size, clampedStart + overlap));
      if (hit < 0 && clampedStart < size) {
        hit = scanBackward(clampedStart, size);
      }
    } else {
      hit = scanForward(clampedStart, size);
      if (hit < 0 && clampedStart > 0) {
        hit = scanForward(0, Math.min(size, clampedStart + overlap));
      }
    }
    return hit >= 0 ? {found: true, offset: hit, length: nLen} : {found: false};
  } finally {
    fs.closeSync(fd);
  }
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Compute streamed 256-bin byte histogram, Shannon entropy, and CRC-32 over file or range.
 */
function analyzeByteStats(filePath, patchOverlay = null, options = {}) {
  const binPath = resolveBinaryPath(filePath);
  const fd = fs.openSync(binPath, 'r');
  try {
    const {size: diskSize} = fs.fstatSync(fd);
    const totalSize = getEffectiveSize(diskSize, patchOverlay);
    const startOffset = Math.max(0, Math.min(Number(options.startOffset) || 0, totalSize));
    const maxLen = totalSize - startOffset;
    const reqLen = options.length !== undefined ? Math.max(0, Math.min(Number(options.length) || 0, maxLen)) : maxLen;

    const counts = new Array(256).fill(0);
    const CHUNK = 256 * 1024;
    const buf = Buffer.alloc(CHUNK);
    let crc = 0xffffffff;
    let nullBytes = 0;
    let printableBytes = 0;
    let controlBytes = 0;
    let highBytes = 0;

    let pos = 0;
    while (pos < reqLen) {
      const len = Math.min(CHUNK, reqLen - pos);
      readDiskWithOverlay(fd, diskSize, buf, startOffset + pos, len, patchOverlay);
      for (let i = 0; i < len; i++) {
        const b = buf[i];
        counts[b]++;
        crc = CRC32_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
        if (b === 0)
          nullBytes++;
        else if (b >= 0x20 && b <= 0x7e)
          printableBytes++;
        else if (b < 0x20 || b === 0x7f)
          controlBytes++;
        else
          highBytes++;
      }
      pos += len;
    }

    let entropy = 0;
    if (reqLen > 0) {
      for (let i = 0; i < 256; i++) {
        const c = counts[i];
        if (c > 0) {
          const p = c / reqLen;
          entropy -= p * Math.log2(p);
        }
      }
    }

    return {
      startOffset,
      totalBytes: reqLen,
      counts,
      entropy: Number(entropy.toFixed(4)),
      crc32: ((crc ^ 0xffffffff) >>> 0).toString(16).toUpperCase().padStart(8, '0'),
      nullBytes,
      printableBytes,
      controlBytes,
      highBytes
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Compare two binary/hex files and return differing byte count + contiguous diff regions.
 */
function scanBaselineDiffs(targetFilePath, baselineFilePath, maxRegions = 2000, patchOverlay = null) {
  const targetPath = resolveBinaryPath(targetFilePath);
  const basePath = resolveBinaryPath(baselineFilePath);
  const fdA = fs.openSync(targetPath, 'r');
  const fdB = fs.openSync(basePath, 'r');
  try {
    const diskSizeA = fs.fstatSync(fdA).size;
    const sizeA = getEffectiveSize(diskSizeA, patchOverlay);
    const sizeB = fs.fstatSync(fdB).size;
    const minSize = Math.min(sizeA, sizeB);
    const CHUNK = 256 * 1024;
    const bufA = Buffer.alloc(CHUNK);
    const bufB = Buffer.alloc(CHUNK);

    let totalDiffBytes = Math.abs(sizeA - sizeB);
    const regions = [];
    let truncated = false;
    let inRegion = false;
    let regionStart = 0;

    for (let pos = 0; pos < minSize; pos += CHUNK) {
      const len = Math.min(CHUNK, minSize - pos);
      readDiskWithOverlay(fdA, diskSizeA, bufA, pos, len, patchOverlay);
      fs.readSync(fdB, bufB, 0, len, pos);
      for (let i = 0; i < len; i++) {
        if (bufA[i] !== bufB[i]) {
          totalDiffBytes++;
          if (!inRegion) {
            inRegion = true;
            regionStart = pos + i;
          }
        } else if (inRegion) {
          if (regions.length < maxRegions) {
            regions.push({offset: regionStart, length: pos + i - regionStart});
          } else {
            truncated = true;
          }
          inRegion = false;
        }
      }
    }
    if (inRegion) {
      if (regions.length < maxRegions) {
        regions.push({offset: regionStart, length: minSize - regionStart});
      } else {
        truncated = true;
      }
    }
    if (sizeA !== sizeB) {
      if (regions.length < maxRegions) {
        regions.push({offset: minSize, length: Math.abs(sizeA - sizeB)});
      } else {
        truncated = true;
      }
    }

    return {totalDiffBytes, targetSize: sizeA, baseSize: sizeB, regions, truncated};
  } finally {
    fs.closeSync(fdA);
    fs.closeSync(fdB);
  }
}

module.exports = {
  computeFileHashes,
  parseSearchNeedle,
  searchFilePattern,
  analyzeByteStats,
  scanBaselineDiffs
};
