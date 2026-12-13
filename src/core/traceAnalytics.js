const fs = require('fs');
const {resolveBinaryPath, readDiscriminatorHex, readDiskWithOverlay, getEffectiveSize} = require('./binaryIo');
const {readWordBigInt, decodeTypedFieldNumber} = require('./codec');

const SEQ_NAME_RE = /^(SEQ_ID|SEQ|SEQUENCE|SEQ_NUM|SEQ_NO)$/i;
const TS_NAME_RE = /^(TIMESTAMP_US|TIMESTAMP_MS|TIMESTAMP_NS|TIMESTAMP|TS_US|TS_MS|TS)$/i;
const LAT_NAME_RE = /^(LATENCY_US|LATENCY_MS|LATENCY_NS|LATENCY|DURATION_US|DURATION_MS|ELAPSED_US)$/i;

function findFieldByPattern(fields, explicitName, regex) {
  if (!Array.isArray(fields)) return null;
  if (explicitName) {
    return fields.find((f) => f && f.name === explicitName) || null;
  }
  return fields.find((f) => f && regex.test(String(f.name || ''))) || null;
}

function readNumericField(buf, baseOff, field, defaultEndian) {
  if (!field) return null;
  const off = baseOff + (field.offset || 0);
  const size = field.size || 4;
  if (size > 8 || off < 0 || off + size > buf.length) return null;
  const endian = field.endianness || defaultEndian;
  const valBig = readWordBigInt(buf, off, size, endian);
  const num = decodeTypedFieldNumber(valBig, field, false);
  return Number.isFinite(num) ? num : null;
}

function computePercentile(sortedArr, pct) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.ceil((pct / 100) * sortedArr.length) - 1));
  return sortedArr[idx];
}

/**
 * Deep streaming analytics for Record Trace / Ring Buffer binaries:
 *  - Ring buffer wrap-around point detection (newest/oldest entry boundary)
 *  - Sequence gaps & unexpected drops
 *  - Timestamp regressions
 *  - Latency distribution (min / P50 / P95 / P99 / max / mean / topSlowest)
 */
function analyzeRecordTrace(filePath, schema, options = {}) {
  const binPath = resolveBinaryPath(filePath);
  const fd = fs.openSync(binPath, 'r');
  try {
    const stats = fs.fstatSync(fd);
    const patchOverlay = options.patchOverlay || null;
    const fileSize = getEffectiveSize(stats.size, patchOverlay);
    const startOffset = Math.max(0, Number(options.startOffset) || 0);
    const entrySize = Math.max(1, schema.entrySize || 64);
    const blockSize = schema.blockSize > 0 ? schema.blockSize : 0;
    const entriesPerBlock = blockSize > 0 ? Math.floor(blockSize / entrySize) : 0;
    const disc = schema.discriminator || {offset: 0, size: 1, mask: 0xff};
    const variants = schema.variants || {};
    const defVar = schema.defaultVariant || {name: 'ENTRY', skip: false, fields: []};
    const endian = schema.endianness || 'little';
    const maxIssues = Math.max(1, Math.min(Number(options.maxIssues) || 25, 200));

    const availBytes = Math.max(0, fileSize - startOffset);
    const totalBlocks = blockSize > 0 ? Math.ceil(availBytes / blockSize) : 0;
    let totalSlots = 0;
    if (blockSize > 0 && entriesPerBlock > 0) {
      const fullBlocks = Math.floor(availBytes / blockSize);
      const remBytes = availBytes - fullBlocks * blockSize;
      totalSlots = fullBlocks * entriesPerBlock + Math.min(entriesPerBlock, Math.floor(remBytes / entrySize));
    } else {
      totalSlots = Math.floor(availBytes / entrySize);
    }

    // Pre-resolve target field descriptors per variant for fast inner loop
    const variantFieldCache = new Map();
    let detectedSeqName = options.seqField || null;
    let detectedTsName = options.timestampField || null;
    let detectedLatName = options.latencyField || null;
    let detectedLatUnit = '';

    const resolveVariantFields = (variant) => {
      if (variantFieldCache.has(variant)) return variantFieldCache.get(variant);
      const seqF = findFieldByPattern(variant.fields, options.seqField, SEQ_NAME_RE);
      const tsF = findFieldByPattern(variant.fields, options.timestampField, TS_NAME_RE);
      const latF = findFieldByPattern(variant.fields, options.latencyField, LAT_NAME_RE);
      if (seqF && !detectedSeqName) detectedSeqName = seqF.name;
      if (tsF && !detectedTsName) detectedTsName = tsF.name;
      if (latF && !detectedLatName) {
        detectedLatName = latF.name;
        detectedLatUnit = latF.unit || '';
      }
      const entry = {seqF, tsF, latF};
      variantFieldCache.set(variant, entry);
      return entry;
    };

    const chunkBlockCount = blockSize > 0 ? Math.max(1, Math.floor((1024 * 1024) / blockSize)) : 1;
    const chunkByteSize =
        blockSize > 0 ? chunkBlockCount * blockSize : Math.max(entrySize, Math.floor((1024 * 1024) / entrySize) * entrySize);
    const chunkBuf = Buffer.alloc(chunkByteSize);

    let validEntries = 0;
    let skippedEntries = 0;
    const typeCounts = {};

    let firstSeq = null;
    let prevSeq = null;
    let prevSeqIdx = -1;
    let prevSeqOff = 0;
    let lastSeq = null;

    let firstTs = null;
    let prevTs = null;
    let prevTsIdx = -1;
    let prevTsOff = 0;
    let lastTs = null;

    const seqGaps = [];
    let seqGapCount = 0;
    const seqDrops = [];
    let seqDropCount = 0;
    const tsRegressions = [];
    let tsRegressionCount = 0;

    const latSamples = [];
    let latCount = 0;
    let latSum = 0;
    let latMin = Infinity;
    let latMax = -Infinity;
    const topSlowest = [];
    const MAX_LAT_SAMPLES = 100000;

    function processSlot(entryInBuf, absFileOffset, absIdx) {
      const typeHex = readDiscriminatorHex(chunkBuf, entryInBuf, disc);
      const variant = variants[typeHex] || defVar;
      if (variant.skip) {
        skippedEntries++;
        return;
      }
      validEntries++;
      const vName = variant.name || typeHex;
      typeCounts[vName] = (typeCounts[vName] || 0) + 1;

      const {seqF, tsF, latF} = resolveVariantFields(variant);

      if (seqF) {
        const seqVal = readNumericField(chunkBuf, entryInBuf, seqF, endian);
        if (seqVal !== null) {
          if (firstSeq === null) firstSeq = seqVal;
          if (prevSeq !== null) {
            if (seqVal < prevSeq) {
              seqDropCount++;
              if (seqDrops.length < maxIssues) {
                seqDrops.push({
                  index: absIdx,
                  fileOffset: absFileOffset,
                  prevIndex: prevSeqIdx,
                  prevFileOffset: prevSeqOff,
                  prevSeq,
                  curSeq: seqVal
                });
              }
            } else if (seqVal > prevSeq + 1) {
              seqGapCount++;
              if (seqGaps.length < maxIssues) {
                seqGaps.push({
                  index: absIdx,
                  fileOffset: absFileOffset,
                  prevSeq,
                  curSeq: seqVal,
                  missing: seqVal - prevSeq - 1
                });
              }
            }
          }
          prevSeq = seqVal;
          prevSeqIdx = absIdx;
          prevSeqOff = absFileOffset;
          lastSeq = seqVal;
        }
      }

      if (tsF) {
        const tsVal = readNumericField(chunkBuf, entryInBuf, tsF, endian);
        if (tsVal !== null) {
          if (firstTs === null) firstTs = tsVal;
          if (prevTs !== null && tsVal < prevTs) {
            tsRegressionCount++;
            if (tsRegressions.length < maxIssues) {
              tsRegressions.push({
                index: absIdx,
                fileOffset: absFileOffset,
                prevIndex: prevTsIdx,
                prevFileOffset: prevTsOff,
                prevTs,
                curTs: tsVal,
                delta: tsVal - prevTs
              });
            }
          }
          prevTs = tsVal;
          prevTsIdx = absIdx;
          prevTsOff = absFileOffset;
          lastTs = tsVal;
        }
      }

      if (latF) {
        const latVal = readNumericField(chunkBuf, entryInBuf, latF, endian);
        if (latVal !== null && latVal >= 0) {
          latCount++;
          latSum += latVal;
          if (latVal < latMin) latMin = latVal;
          if (latVal > latMax) latMax = latVal;
          if (latSamples.length < MAX_LAT_SAMPLES) {
            latSamples.push(latVal);
          }
          if (topSlowest.length < 5 || latVal > topSlowest[topSlowest.length - 1].value) {
            topSlowest.push({index: absIdx, fileOffset: absFileOffset, value: latVal, type: vName});
            topSlowest.sort((a, b) => b.value - a.value);
            if (topSlowest.length > 5) topSlowest.length = 5;
          }
        }
      }
    }

    if (blockSize > 0 && entriesPerBlock > 0) {
      for (let b = 0; b < totalBlocks; b += chunkBlockCount) {
        const blocksToRead = Math.min(chunkBlockCount, totalBlocks - b);
        const readOffset = startOffset + b * blockSize;
        const bytesToRead = Math.min(blocksToRead * blockSize, fileSize - readOffset);
        if (bytesToRead <= 0) break;
        readDiskWithOverlay(fd, stats.size, chunkBuf, readOffset, bytesToRead, patchOverlay);
        for (let lb = 0; lb < blocksToRead; lb++) {
          const blkRel = lb * blockSize;
          const absBlk = b + lb;
          for (let s = 0; s < entriesPerBlock; s++) {
            const entryInBuf = blkRel + s * entrySize;
            if (entryInBuf + entrySize > bytesToRead) break;
            processSlot(entryInBuf, readOffset + entryInBuf, absBlk * entriesPerBlock + s);
          }
        }
      }
    } else {
      const entriesPerChunk = Math.max(1, Math.floor(chunkByteSize / entrySize));
      for (let baseIdx = 0; baseIdx < totalSlots; baseIdx += entriesPerChunk) {
        const count = Math.min(entriesPerChunk, totalSlots - baseIdx);
        const readOffset = startOffset + baseIdx * entrySize;
        const bytesToRead = Math.min(count * entrySize, fileSize - readOffset);
        if (bytesToRead < entrySize) break;
        readDiskWithOverlay(fd, stats.size, chunkBuf, readOffset, bytesToRead, patchOverlay);
        const readableEntries = Math.floor(bytesToRead / entrySize);
        for (let i = 0; i < readableEntries; i++) {
          processSlot(i * entrySize, readOffset + i * entrySize, baseIdx + i);
        }
      }
    }

    // Ring-buffer wrap-around heuristic:
    // Exactly 1 drop in monotonic seq (with firstSeq > lastSeq), or 1 sharp ts drop (with firstTs > lastTs)
    let wrapAround = {detected: false};
    let finalSeqDrops = seqDrops;
    let finalSeqDropCount = seqDropCount;
    let finalTsRegressions = tsRegressions;
    let finalTsRegressionCount = tsRegressionCount;

    if (seqDropCount === 1 && firstSeq !== null && lastSeq !== null && firstSeq >= lastSeq && seqDrops.length === 1) {
      const w = seqDrops[0];
      wrapAround = {
        detected: true,
        basis: detectedSeqName || 'seq',
        wrapIndex: w.index,
        wrapFileOffset: w.fileOffset,
        newestIndex: w.prevIndex,
        newestFileOffset: w.prevFileOffset,
        oldestIndex: w.index,
        oldestFileOffset: w.fileOffset,
        newestValue: w.prevSeq,
        oldestValue: w.curSeq
      };
      finalSeqDrops = [];
      finalSeqDropCount = 0;
      const beforeCount = finalTsRegressions.length;
      finalTsRegressions = finalTsRegressions.filter((r) => r.index !== w.index);
      if (finalTsRegressions.length < beforeCount) finalTsRegressionCount = Math.max(0, finalTsRegressionCount - 1);
    } else if (
        seqDropCount === 0 && tsRegressionCount === 1 && firstTs !== null && lastTs !== null && firstTs > lastTs &&
        tsRegressions.length === 1) {
      const w = tsRegressions[0];
      wrapAround = {
        detected: true,
        basis: detectedTsName || 'timestamp',
        wrapIndex: w.index,
        wrapFileOffset: w.fileOffset,
        newestIndex: w.prevIndex,
        newestFileOffset: w.prevFileOffset,
        oldestIndex: w.index,
        oldestFileOffset: w.fileOffset,
        newestValue: w.prevTs,
        oldestValue: w.curTs
      };
      finalTsRegressions = [];
      finalTsRegressionCount = 0;
    }

    let latency = null;
    if (latCount > 0) {
      latSamples.sort((a, b) => a - b);
      latency = {
        field: detectedLatName,
        unit: detectedLatUnit,
        count: latCount,
        min: latMin,
        p50: computePercentile(latSamples, 50),
        p95: computePercentile(latSamples, 95),
        p99: computePercentile(latSamples, 99),
        max: latMax,
        mean: Number((latSum / latCount).toFixed(2)),
        topSlowest
      };
    }

    return {
      totalSlots,
      validEntries,
      skippedEntries,
      typeCounts,
      detectedFields: {
        seqField: detectedSeqName,
        timestampField: detectedTsName,
        latencyField: detectedLatName
      },
      wrapAround,
      sequenceGapCount: seqGapCount,
      sequenceGaps: seqGaps,
      sequenceDropCount: finalSeqDropCount,
      sequenceDrops: finalSeqDrops,
      timestampRegressionCount: finalTsRegressionCount,
      timestampRegressions: finalTsRegressions,
      latency
    };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {analyzeRecordTrace};
