const fs = require('fs');
const {resolveBinaryPath, readDiscriminatorHex, readDiskWithOverlay, getEffectiveSize} = require('./binaryIo');
const {
  evaluateEntryRules,
  resolveProtocolSubVariant,
  resolveProtocolPayloadSchema,
  hasFieldRules,
  hasRowsFieldRules
} = require('./rules');

// Default UFS UPIU transaction classification when schema.correlation is not explicitly specified
const DEFAULT_UFS_REQUEST_TYPES = new Set(['0x00', '0x01', '0x04', '0x16']);
const DEFAULT_UFS_RESPONSE_TYPES = new Set(['0x20', '0x21', '0x24', '0x36', '0x3F']);
const DEFAULT_UFS_DATA_TYPES = new Set(['0x02', '0x22', '0x31']);

function readTagHex(buf, rel, tagOffset, tagSize, headerSize) {
  if (tagOffset < 0 || tagOffset + tagSize > headerSize || rel + tagOffset + tagSize > buf.length) return '0x00';
  let val = 0;
  for (let i = 0; i < tagSize; i++) val = (val << 8) | (buf[rel + tagOffset + i] & 0xff);
  return '0x' + (val >>> 0).toString(16).toUpperCase().padStart(tagSize * 2, '0');
}

/**
 * Correlate protocol packets into Request <-> Data <-> Response transactions by Tag:
 *  - Orphan requests (sent without matching response before EOF)
 *  - Duplicate in-flight tags (new request reused an active tag)
 *  - Unmatched responses / data packets (no prior active request for tag)
 *  - Error transactions (paired transactions whose response triggered ruleHits)
 *  - Bidirectional pairMap (reqIndex <-> respIndex) for UI cross-jumping
 */
function correlateProtocolPackets(filePath, schema, options = {}) {
  const binPath = resolveBinaryPath(filePath);
  const fd = fs.openSync(binPath, 'r');
  try {
    const stats = fs.fstatSync(fd);
    const patchOverlay = options.patchOverlay || null;
    const fileSize = getEffectiveSize(stats.size, patchOverlay);
    const startOffset = Math.max(0, Number(options.startOffset) || 0);
    const framing = schema.packetFraming || {headerSize: 32, ehsLenOffset: -1, dataSegLenOffset: -1};
    const headerSize = Math.max(4, framing.headerSize || 32);
    const disc = schema.discriminator || {offset: 0, size: 1, mask: 0x3f};
    const variants = schema.variants || {};
    const maxIssues = Math.max(1, Math.min(Number(options.maxIssues) || 25, 200));
    const includePairMap = Boolean(options.includePairMap);

    const corr = schema.correlation || null;
    const tagOffset = corr?.tagOffset !== undefined ? corr.tagOffset : 3;
    const tagSize = corr?.tagSize || 1;
    const reqSet = corr?.requestTypes ? new Set(corr.requestTypes) : DEFAULT_UFS_REQUEST_TYPES;
    const respSet = corr?.responseTypes ? new Set(corr.responseTypes) : DEFAULT_UFS_RESPONSE_TYPES;
    const dataSet = corr?.dataTypes ? new Set(corr.dataTypes) : DEFAULT_UFS_DATA_TYPES;

    const schemaHasRules = Array.isArray(schema.rules) && schema.rules.length > 0;
    const WINDOW_SIZE = 256 * 1024;
    const winBuf = Buffer.alloc(WINDOW_SIZE);
    let winStart = -1;
    let winLen = 0;

    let cursor = startOffset;
    let totalPackets = 0;
    const maxScanPackets = 50000;

    const inFlight = new Map();
    const pairMap = includePairMap ? {} : null;

    let totalTransactions = 0;
    let completedCount = 0;
    let duplicateTagCount = 0;
    const duplicateTags = [];
    let unmatchedCount = 0;
    const unmatchedResponses = [];
    let errorTransactionCount = 0;
    const errorTransactions = [];

    while (cursor + headerSize <= fileSize && totalPackets < maxScanPackets) {
      if (winStart < 0 || cursor < winStart || cursor + headerSize > winStart + winLen) {
        winStart = cursor;
        winLen = Math.min(WINDOW_SIZE, fileSize - winStart);
        readDiskWithOverlay(fd, stats.size, winBuf, winStart, winLen, patchOverlay);
        if (winLen < headerSize) break;
      }

      const rel = cursor - winStart;
      const typeHex = readDiscriminatorHex(winBuf, rel, disc);
      const variant = variants[typeHex] || null;
      const typeName = variant ? variant.name : `UNKNOWN (${typeHex})`;

      let ehsBytes = 0;
      if (framing.ehsLenOffset >= 0 && framing.ehsLenOffset < headerSize) {
        ehsBytes = winBuf[rel + framing.ehsLenOffset] * 4;
      }
      let dataSegBytes = 0;
      if (framing.dataSegLenOffset >= 0 && framing.dataSegLenOffset + 1 < headerSize) {
        dataSegBytes = winBuf.readUInt16BE(rel + framing.dataSegLenOffset);
      }
      const totalPktLen = Math.min(fileSize - cursor, headerSize + ehsBytes + dataSegBytes);
      const tagHex = readTagHex(winBuf, rel, tagOffset, tagSize, headerSize);

      if (reqSet.has(typeHex)) {
        totalTransactions++;
        if (inFlight.has(tagHex)) {
          const prev = inFlight.get(tagHex);
          duplicateTagCount++;
          if (duplicateTags.length < maxIssues) {
            duplicateTags.push({
              tag: tagHex,
              prevReqIndex: prev.reqIndex,
              prevReqOffset: prev.reqOffset,
              prevType: prev.reqType,
              newReqIndex: totalPackets,
              newReqOffset: cursor,
              newType: typeName
            });
          }
        }
        inFlight.set(tagHex, {
          tag: tagHex,
          reqIndex: totalPackets,
          reqOffset: cursor,
          reqType: typeName,
          reqTypeHex: typeHex,
          dataPackets: 0,
          totalDataBytes: dataSegBytes
        });
      } else if (dataSet.has(typeHex)) {
        if (inFlight.has(tagHex)) {
          const active = inFlight.get(tagHex);
          active.dataPackets++;
          active.totalDataBytes += dataSegBytes;
        } else {
          unmatchedCount++;
          if (unmatchedResponses.length < maxIssues) {
            unmatchedResponses.push({
              index: totalPackets,
              fileOffset: cursor,
              type: typeName,
              typeHex,
              tag: tagHex,
              kind: 'data'
            });
          }
        }
      } else if (respSet.has(typeHex)) {
        // Evaluate rules on response packet to identify failing transactions
        let ruleEval = {severity: null, ruleHits: []};
        const variantHasSubRules = Boolean(
            variant?.subVariants?.variants &&
            Object.values(variant.subVariants.variants)
                .some((sv) => (Array.isArray(sv.rules) && sv.rules.length > 0) || hasRowsFieldRules(sv.rows)));
        const variantMayHavePayloadRules = Boolean(
            variant?.payloadRef && schema.payloadSchemas &&
            Object.values(schema.payloadSchemas)
                .some((ps) => (Array.isArray(ps.rules) && ps.rules.length > 0) || hasFieldRules(ps.fields)));
        const hasRules = schemaHasRules ||
            (variant && ((Array.isArray(variant.rules) && variant.rules.length > 0) || hasRowsFieldRules(variant.rows))) ||
            variantHasSubRules || variantMayHavePayloadRules;

        if (hasRules) {
          const headerBytes = Array.from(winBuf.subarray(rel, rel + headerSize));
          const subVariant = variantHasSubRules ? resolveProtocolSubVariant(headerBytes, variant) : null;
          const payloadSchema = variantMayHavePayloadRules ?
              resolveProtocolPayloadSchema(headerBytes, variant, schema) :
              null;
          let payloadBytes = null;
          if (payloadSchema && ((Array.isArray(payloadSchema.rules) && payloadSchema.rules.length > 0) ||
                                hasFieldRules(payloadSchema.fields))) {
            const pLen = Math.min(256, Math.max(0, totalPktLen - headerSize));
            if (pLen > 0) {
              if (rel + headerSize + pLen <= winLen) {
                payloadBytes = Array.from(winBuf.subarray(rel + headerSize, rel + headerSize + pLen));
              } else {
                const pBuf = Buffer.alloc(pLen);
                readDiskWithOverlay(fd, stats.size, pBuf, cursor + headerSize, pLen, patchOverlay);
                payloadBytes = Array.from(pBuf);
              }
            } else {
              payloadBytes = [];
            }
          }
          ruleEval = evaluateEntryRules(
              headerBytes, variant, schema, schema.endianness || 'big',
              {subVariant, payloadSchema, payloadBytes});
        }

        if (inFlight.has(tagHex)) {
          const tx = inFlight.get(tagHex);
          inFlight.delete(tagHex);
          completedCount++;
          if (pairMap) {
            pairMap[tx.reqIndex] = {partnerIndex: totalPackets, partnerOffset: cursor, partnerType: typeName, role: 'request'};
            pairMap[totalPackets] = {
              partnerIndex: tx.reqIndex,
              partnerOffset: tx.reqOffset,
              partnerType: tx.reqType,
              role: 'response'
            };
          }
          if (ruleEval.severity) {
            errorTransactionCount++;
            if (errorTransactions.length < maxIssues) {
              errorTransactions.push({
                tag: tagHex,
                reqIndex: tx.reqIndex,
                reqOffset: tx.reqOffset,
                reqType: tx.reqType,
                respIndex: totalPackets,
                respOffset: cursor,
                respType: typeName,
                dataPackets: tx.dataPackets,
                totalDataBytes: tx.totalDataBytes + dataSegBytes,
                severity: ruleEval.severity,
                ruleHits: ruleEval.ruleHits
              });
            }
          }
        } else {
          unmatchedCount++;
          if (unmatchedResponses.length < maxIssues) {
            unmatchedResponses.push({
              index: totalPackets,
              fileOffset: cursor,
              type: typeName,
              typeHex,
              tag: tagHex,
              kind: 'response',
              ...(ruleEval.severity ? {severity: ruleEval.severity, ruleHits: ruleEval.ruleHits} : {})
            });
          }
        }
      }

      totalPackets++;
      cursor += Math.max(headerSize, totalPktLen);
    }

    const orphanAll = Array.from(inFlight.values());
    const orphanRequests = orphanAll.slice(0, maxIssues);

    return {
      totalPackets,
      totalTransactions,
      completedCount,
      orphanCount: orphanAll.length,
      orphanRequests,
      duplicateTagCount,
      duplicateTags,
      unmatchedCount,
      unmatchedResponses,
      errorTransactionCount,
      errorTransactions,
      ...(pairMap ? {pairMap} : {})
    };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {correlateProtocolPackets};
