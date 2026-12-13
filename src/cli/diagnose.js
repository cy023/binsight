const path = require('path');
const {analyzeFile, readFileChunk, analyzeByteStats, scanBaselineDiffs, queryRepeatEntries, scanProtocolPackets} =
    require('../core/analyzer');
const {resolveBinaryPath} = require('../core/binaryIo');
const {readWordBigInt, extractBitfield, computeFieldRepresentations, decodeEntryFieldValue} = require('../core/codec');
const {evaluateStructRules, evaluateRegistersRules} = require('../core/rules');
const {analyzeRecordTrace} = require('../core/traceAnalytics');
const {correlateProtocolPackets} = require('../core/protocolAnalytics');

function filterByAiSummary(items, nameKey, aiCfg) {
  if (!aiCfg) return items;
  let out = items;
  if (Array.isArray(aiCfg.includeFields) && aiCfg.includeFields.length > 0) {
    const allow = new Set(aiCfg.includeFields);
    out = out.filter((item) => allow.has(item[nameKey]));
  }
  if (Array.isArray(aiCfg.excludeFields) && aiCfg.excludeFields.length > 0) {
    const deny = new Set(aiCfg.excludeFields);
    out = out.filter((item) => !deny.has(item[nameKey]));
  }
  return out;
}

function decodeRegisterSegments(segments, schemas) {
  const out = [];
  for (const seg of segments || []) {
    const schema = (schemas || []).find((s) => s.id === seg.schemaId);
    if (!schema || !Array.isArray(schema.registers)) continue;
    const endian = seg.endianness || schema.endianness || 'little';
    const aiCfg = schema.aiSummary || null;
    const ruleEval = evaluateRegistersRules(seg.bytes || [], schema, endian);
    const nonReset = [];
    for (const reg of schema.registers) {
      const regSize = reg.size || schema.wordWidth || 4;
      const off = reg.offset || 0;
      if (off + regSize > (seg.bytes || []).length) continue;
      const rawVal = readWordBigInt(seg.bytes, off, regSize, endian);
      const resetVal = reg.resetValue !== undefined && reg.resetValue !== null ? BigInt(reg.resetValue) : null;
      const baseVal = seg.baselineBytes ? readWordBigInt(seg.baselineBytes, off, regSize, endian) : null;
      const isNonReset = resetVal !== null && rawVal !== resetVal;
      const isBaselineDiff = baseVal !== null && rawVal !== baseVal;
      const regAnom = ruleEval.regMap.get(reg.name) || null;
      if (!isNonReset && !isBaselineDiff && !regAnom) continue;

      const activeFields = [];
      for (const f of reg.fields || []) {
        if (f.reserved) continue;
        const fValBig = extractBitfield(rawVal, f.msb, f.lsb);
        const fVal = Number(fValBig);
        const fReset = resetVal !== null ? Number(extractBitfield(resetVal, f.msb, f.lsb)) : null;
        const bfAnom = ruleEval.bitfieldMap.get(`${reg.name}::${f.name}`) || null;
        if (!bfAnom && fReset !== null && fVal === fReset && !isBaselineDiff) continue;
        if (!bfAnom && fReset === null && fVal === 0 && !isBaselineDiff) continue;
        const rep = computeFieldRepresentations(fValBig, f, endian);
        const meaning = rep.enumName || null;
        activeFields.push({
          name: f.name,
          bits: `[${f.msb}:${f.lsb}]`,
          val: '0x' + fVal.toString(16).toUpperCase(),
          ...(fReset !== null ? {reset: '0x' + fReset.toString(16).toUpperCase()} : {}),
          ...(meaning ? {meaning} : {}),
          ...(rep.engineeredStr ? {decoded: rep.engineeredStr} : {}),
          ...(bfAnom ? {severity: bfAnom.severity} : {})
        });
      }

      nonReset.push({
        name: reg.name,
        off: '0x' + off.toString(16).toUpperCase(),
        val: '0x' + rawVal.toString(16).toUpperCase().padStart(regSize * 2, '0'),
        ...(resetVal !== null ? {reset: '0x' + resetVal.toString(16).toUpperCase().padStart(regSize * 2, '0')} : {}),
        ...(isBaselineDiff ? {base: '0x' + baseVal.toString(16).toUpperCase().padStart(regSize * 2, '0')} : {}),
        ...(regAnom ? {severity: regAnom.severity, ruleHits: regAnom.hits} : {}),
        ...(activeFields.length > 0 ? {fields: filterByAiSummary(activeFields, 'name', aiCfg)} : {})
      });
    }
    const filtered = filterByAiSummary(nonReset, 'name', aiCfg);
    if (filtered.length > 0) {
      out.push({
        segment: seg.label,
        hwBase: '0x' + (seg.hwBaseAddress || 0).toString(16).toUpperCase(),
        totalRegs: schema.registers.length,
        ...(ruleEval.ruleHits.length > 0 ? {anomalyCounts: ruleEval.counts} : {}),
        flagged: filtered
      });
    }
  }
  return out;
}

function decodeStructFields(bytes, schema, fieldMap = null) {
  if (!schema || !Array.isArray(schema.fields)) return [];
  const endian = schema.endianness || 'little';
  const fields = schema.fields.map((f) => {
    const size = f.size || 4;
    const off = f.offset || 0;
    const effEndian = f.endianness || endian;
    const {hex, decoded} = decodeEntryFieldValue(bytes, {...f, offset: off, size}, effEndian);
    const anom = fieldMap ? fieldMap.get(f.name) : null;
    const out = {
      name: f.name,
      offset: '0x' + off.toString(16).toUpperCase(),
      size,
      type: f.type || 'uint',
      hex,
      decoded,
      ...(anom ? {severity: anom.severity} : {})
    };
    if (size <= 8 && f.type !== 'ascii' && f.type !== 'utf16be' && f.type !== 'utf16le') {
      out.dec = readWordBigInt(bytes, off, size, effEndian).toString();
    }
    return out;
  });
  return filterByAiSummary(fields, 'name', schema.aiSummary || null);
}

function summarizeByMode(mode, {absPath, report, schema, options}) {
  if (mode === 'registers') {
    return {registersSummary: decodeRegisterSegments(report.initialSegments, report.schemas)};
  }
  if (mode === 'struct-view' && schema) {
    const slice = readFileChunk(absPath, 0, Math.min(report.fileSize, schema.byteSpan || 256));
    const ruleEval = evaluateStructRules(slice.bytes, schema);
    return {
      structFields: decodeStructFields(slice.bytes, schema, ruleEval.fieldMap),
      ...(ruleEval.ruleHits.length > 0 ? {anomalyCounts: ruleEval.counts, ruleHits: ruleEval.ruleHits} : {})
    };
  }
  if (mode === 'record-trace' && schema) {
    const maxAnomalies = options.maxAnomalies || 25;
    const includeFlow = Boolean(options.includeFlow);
    const maxFlow = Math.max(1, Math.min(Number(options.maxFlowItems || 100), 500));
    const allRes = report.initialRepeatResult || queryRepeatEntries(absPath, schema, {page: 0, pageSize: maxFlow});
    const anomRes = queryRepeatEntries(absPath, schema, {page: 0, pageSize: maxAnomalies, anomaliesOnly: true});
    const analytics = analyzeRecordTrace(absPath, schema, {maxIssues: maxAnomalies});
    const summary = {
      totalSlots: allRes.totalSlots,
      matchedCount: allRes.matchedCount,
      anomalyCounts: allRes.anomalyCounts,
      analytics,
      anomalousEntries: (anomRes.entries || []).map((e) => ({
        index: e.index,
        offset: '0x' + e.fileOffset.toString(16).toUpperCase(),
        type: e.typeName || e.variantName,
        severity: e.severity,
        ruleHits: e.ruleHits,
        summary: e.summary
      }))
    };
    if (includeFlow) {
      const flowRes = allRes.entries && allRes.entries.length >= Math.min(maxFlow, allRes.matchedCount) ?
          allRes :
          queryRepeatEntries(absPath, schema, {page: 0, pageSize: maxFlow});
      summary.flowTimeline = (flowRes.entries || []).slice(0, maxFlow).map((e) => {
        const sev = e.severity ? ` [${e.severity.toUpperCase()}]` : '';
        return `#${e.index} @0x${e.fileOffset.toString(16).toUpperCase()} ${e.typeName}${sev} ${e.summary || ''}`.trim();
      });
    }
    return {traceSummary: summary};
  }
  if (mode === 'protocol-analyze' && schema) {
    const maxAnomalies = options.maxAnomalies || 25;
    const includeFlow = Boolean(options.includeFlow);
    const maxFlow = Math.max(1, Math.min(Number(options.maxFlowItems || 100), 500));
    const allRes = includeFlow ? scanProtocolPackets(absPath, schema, {pageSize: maxFlow}) :
                                 (report.initialProtocolResult || scanProtocolPackets(absPath, schema, {pageSize: 50}));
    const anomRes = scanProtocolPackets(absPath, schema, {anomaliesOnly: true, pageSize: maxAnomalies});
    const correlation = correlateProtocolPackets(absPath, schema, {maxIssues: maxAnomalies});
    const summary = {
      totalPackets: allRes.totalPackets,
      anomalyCounts: allRes.anomalyCounts,
      correlation,
      anomalousPackets: (anomRes.packets || []).map((p) => ({
        index: p.index,
        offset: '0x' + Number(p.fileOffset ?? p.offset ?? 0).toString(16).toUpperCase(),
        type: p.variantName || p.typeName,
        typeHex: p.typeHex,
        length: p.totalLength,
        severity: p.severity,
        ruleHits: p.ruleHits
      }))
    };
    if (includeFlow) {
      summary.flowTimeline = (allRes.packets || []).slice(0, maxFlow).map((p) => {
        const off = Number(p.fileOffset ?? p.offset ?? 0).toString(16).toUpperCase();
        const sev = p.severity ? ` [${p.severity.toUpperCase()}]` : '';
        return `#${p.index} @0x${off} ${p.variantName || p.typeName}(${p.typeHex}) ${p.totalLength}B tag=${p.taskTag || '-'}${sev}`;
      });
    }
    return {protocolSummary: summary};
  }
  const preview = readFileChunk(absPath, 0, 64);
  return {hexPreview: preview.bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')};
}

/**
 * Produce a token-efficient diagnostic report for any binary/hex file.
 */
async function diagnoseFile(filePath, options = {}) {
  const absPath = path.resolve(filePath);
  const workspaceDirs = options.workspaceDirs || [];
  const maxAnomalies = Math.max(1, Math.min(Number(options.maxAnomalies) || 25, 100));
  const report = await analyzeFile(absPath, workspaceDirs);
  const binPath = resolveBinaryPath(absPath);

  let result = {
    fileName: report.fileName,
    filePath: absPath,
    fileSize: report.fileSize,
    formattedSize: report.formattedSize,
    detectedMode: report.initialMode,
    matchedSchemaId: report.initialSchemaId || null
  };

  if (report.fileSize <= 64 * 1024 * 1024 || options.includeStats) {
    const stats = analyzeByteStats(binPath);
    result.byteStats = {
      crc32: `0x${stats.crc32}`,
      entropy: stats.entropy,
      nullRatio: stats.totalBytes > 0 ? Number((stats.nullBytes / stats.totalBytes).toFixed(3)) : 0,
      asciiRatio: stats.totalBytes > 0 ? Number((stats.printableBytes / stats.totalBytes).toFixed(3)) : 0
    };
  }

  if (options.baselinePath) {
    const baseAbs = path.resolve(options.baselinePath);
    const diff = scanBaselineDiffs(absPath, baseAbs, 200);
    result.baselineDiff = {
      baselinePath: baseAbs,
      totalDiffBytes: diff.totalDiffBytes,
      regionCount: diff.regions.length,
      truncated: diff.truncated,
      regions: diff.regions.slice(0, 50).map((r) => `0x${r.offset.toString(16).toUpperCase()}+${r.length}`)
    };
  }

  const schema = report.schemas.find((s) => s.id === report.initialSchemaId);
  const modeData = summarizeByMode(report.initialMode, {absPath, report, schema, options: {...options, maxAnomalies}});
  if (modeData && typeof modeData === 'object') {
    result = {...result, ...modeData};
  }

  return result;
}

module.exports = {diagnoseFile};
