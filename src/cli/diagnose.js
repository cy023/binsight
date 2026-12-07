const fs = require('fs');
const path = require('path');
const {analyzeFile, readFileChunk, analyzeByteStats, scanBaselineDiffs, queryRepeatEntries, scanProtocolPackets} =
    require('../core/analyzer');
const {resolveBinaryPath} = require('../core/binaryIo');
const {readWordBigInt, extractBitfield, computeFieldRepresentations, decodeEntryFieldValue} = require('../core/codec');

const MODE_SUMMARIZERS = new Map();
const AI_POST_PROCESSORS = [];
const loadedPlugins = new Map();

/**
 * Register or override an AI summarizer for a schema/binary mode.
 * fn(ctx) receives { absPath, report, schema, options } and returns fields to merge into the AI report.
 */
function registerModeSummarizer(mode, fn) {
  if (!mode || typeof fn !== 'function') return;
  MODE_SUMMARIZERS.set(String(mode).toLowerCase(), fn);
}

/**
 * Register a post-processor hook: fn(result, ctx) -> modifiedResult | void.
 */
function registerAiPostProcessor(fn) {
  if (typeof fn === 'function' && !AI_POST_PROCESSORS.includes(fn)) {
    AI_POST_PROCESSORS.push(fn);
  }
}

function loadWorkspaceAiPlugins(searchDirs, allowPlugins = false) {
  if (!allowPlugins && process.env.BINSIGHT_ALLOW_PLUGINS !== '1') return;
  const candidates = ['.binsight/ai-plugin.js', 'binsight-ai.js'];
  for (const dir of searchDirs || []) {
    if (!dir) continue;
    for (const rel of candidates) {
      const full = path.join(dir, rel);
      if (!fs.existsSync(full)) continue;
      try {
        const mtimeMs = fs.statSync(full).mtimeMs;
        if (loadedPlugins.get(full) === mtimeMs) continue;
        delete require.cache[require.resolve(full)];
        const plugin = require(full);
        if (typeof plugin === 'function') {
          plugin({registerModeSummarizer, registerAiPostProcessor});
        }
        loadedPlugins.set(full, mtimeMs);
      } catch (_) {
      }
    }
  }
}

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
    const nonReset = [];
    for (const reg of schema.registers) {
      const regSize = reg.size || schema.wordWidth || 4;
      const off = reg.offset || 0;
      if (off + regSize > (seg.bytes || []).length) continue;
      const rawVal = readWordBigInt(seg.bytes, off, regSize, endian);
      const resetVal = reg.resetValue !== undefined ? BigInt(reg.resetValue) : null;
      const baseVal = seg.baselineBytes ? readWordBigInt(seg.baselineBytes, off, regSize, endian) : null;
      const isNonReset = resetVal !== null && rawVal !== resetVal;
      const isBaselineDiff = baseVal !== null && rawVal !== baseVal;
      if (!isNonReset && !isBaselineDiff) continue;

      const activeFields = [];
      for (const f of reg.fields || []) {
        if (f.reserved) continue;
        const fValBig = extractBitfield(rawVal, f.msb, f.lsb);
        const fVal = Number(fValBig);
        const fReset = resetVal !== null ? Number(extractBitfield(resetVal, f.msb, f.lsb)) : null;
        if (fReset !== null && fVal === fReset && !isBaselineDiff) continue;
        if (fReset === null && fVal === 0 && !isBaselineDiff) continue;
        const rep = computeFieldRepresentations(fValBig, f, endian);
        const legacyMeaning = f.values ? (f.values[String(fVal)] || f.values[`0x${fVal.toString(16).toUpperCase()}`]) : null;
        const meaning = rep.enumName || legacyMeaning || null;
        activeFields.push({
          name: f.name,
          bits: `[${f.msb}:${f.lsb}]`,
          val: '0x' + fVal.toString(16).toUpperCase(),
          ...(fReset !== null ? {reset: '0x' + fReset.toString(16).toUpperCase()} : {}),
          ...(meaning ? {meaning} : {}),
          ...(rep.engineeredStr ? {decoded: rep.engineeredStr} : {})
        });
      }

      nonReset.push({
        name: reg.name,
        off: '0x' + off.toString(16).toUpperCase(),
        val: '0x' + rawVal.toString(16).toUpperCase().padStart(regSize * 2, '0'),
        ...(resetVal !== null ? {reset: '0x' + resetVal.toString(16).toUpperCase().padStart(regSize * 2, '0')} : {}),
        ...(isBaselineDiff ? {base: '0x' + baseVal.toString(16).toUpperCase().padStart(regSize * 2, '0')} : {}),
        ...(activeFields.length > 0 ? {fields: filterByAiSummary(activeFields, 'name', aiCfg)} : {})
      });
    }
    const filtered = filterByAiSummary(nonReset, 'name', aiCfg);
    if (filtered.length > 0) {
      out.push({
        segment: seg.label,
        hwBase: '0x' + (seg.hwBaseAddress || 0).toString(16).toUpperCase(),
        totalRegs: schema.registers.length,
        flagged: filtered
      });
    }
  }
  return out;
}

function decodeStructFields(bytes, schema) {
  if (!schema || !Array.isArray(schema.fields)) return [];
  const endian = schema.endianness || 'little';
  const fields = schema.fields.map((f) => {
    const size = f.size || 4;
    const off = f.offset || 0;
    const effEndian = f.endianness || endian;
    const {hex, decoded} = decodeEntryFieldValue(bytes, {...f, offset: off, size}, effEndian);
    const out = {
      name: f.name,
      offset: '0x' + off.toString(16).toUpperCase(),
      size,
      type: f.type || 'uint',
      hex,
      decoded
    };
    if (size <= 8 && f.type !== 'ascii') {
      out.dec = readWordBigInt(bytes, off, size, effEndian).toString();
    }
    return out;
  });
  return filterByAiSummary(fields, 'name', schema.aiSummary || null);
}

// Built-in Mode Summarizers
registerModeSummarizer(
    'registers', ({report}) => ({registersSummary: decodeRegisterSegments(report.initialSegments, report.schemas)}));

registerModeSummarizer('struct-view', ({absPath, report, schema}) => {
  if (!schema) return {};
  const slice = readFileChunk(absPath, 0, Math.min(report.fileSize, schema.byteSpan || 256));
  return {structFields: decodeStructFields(slice.bytes, schema)};
});

registerModeSummarizer('record-trace', ({absPath, report, schema, options}) => {
  if (!schema) return {};
  const aiCfg = schema.aiSummary || {};
  const maxAnomalies = options.maxAnomalies || aiCfg.maxAnomalies || 25;
  const includeFlow = Boolean(options.includeFlow ?? aiCfg.includeFlow);
  const maxFlow = Math.max(1, Math.min(Number(options.maxFlowItems || aiCfg.maxFlowItems || 100), 500));

  const allRes = report.initialRepeatResult || queryRepeatEntries(absPath, schema, {page: 0, pageSize: maxFlow});
  const anomRes = queryRepeatEntries(absPath, schema, {page: 0, pageSize: maxAnomalies, anomaliesOnly: true});
  const summary = {
    totalSlots: allRes.totalSlots,
    matchedCount: allRes.matchedCount,
    anomalyCounts: allRes.anomalyCounts,
    anomalousEntries: (anomRes.entries || []).map((e) => ({
                                                    index: e.index,
                                                    offset: '0x' + e.fileOffset.toString(16).toUpperCase(),
                                                    type: e.typeName,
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
});

registerModeSummarizer('protocol-analyze', ({absPath, report, schema, options}) => {
  if (!schema) return {};
  const aiCfg = schema.aiSummary || {};
  const maxAnomalies = options.maxAnomalies || aiCfg.maxAnomalies || 25;
  const includeFlow = Boolean(options.includeFlow ?? aiCfg.includeFlow);
  const maxFlow = Math.max(1, Math.min(Number(options.maxFlowItems || aiCfg.maxFlowItems || 100), 500));

  const allRes = includeFlow ? scanProtocolPackets(absPath, schema, {limit: maxFlow}) :
                               (report.initialProtocolResult || scanProtocolPackets(absPath, schema, {limit: 50}));
  const anomRes = scanProtocolPackets(absPath, schema, {anomaliesOnly: true, limit: maxAnomalies});
  const summary = {
    totalPackets: allRes.totalPackets,
    anomalyCounts: allRes.anomalyCounts,
    anomalousPackets:
        (anomRes.packets || []).map((p) => ({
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
      return `#${p.index} @0x${off} ${p.variantName || p.typeName}(${p.typeHex}) ${p.totalLength}B tag=${
          p.taskTag || '-'}${sev}`;
    });
  }
  return {protocolSummary: summary};
});

registerModeSummarizer('hex-editor', ({absPath}) => {
  const preview = readFileChunk(absPath, 0, 64);
  return {hexPreview: preview.bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')};
});

/**
 * Produce a token-efficient, extensible AI-ready diagnostic report for any binary/hex file.
 */
async function diagnoseFile(filePath, options = {}) {
  const absPath = path.resolve(filePath);
  const workspaceDirs = options.workspaceDirs || [];
  loadWorkspaceAiPlugins([path.dirname(absPath), ...workspaceDirs], Boolean(options.allowPlugins));

  const maxAnomalies = Math.max(1, Math.min(Number(options.maxAnomalies) || 25, 100));
  const report = await analyzeFile(absPath, workspaceDirs);
  const binPath = resolveBinaryPath(absPath);

  let result = {
    fileName: report.fileName,
    filePath: absPath,
    fileSize: report.fileSize,
    formattedSize: report.formattedSize,
    detectedMode: report.initialMode,
    matchedSchemaId: report.initialSchemaId || null,
    activeLayout: report.activeLayoutFileName || null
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
  const summarizer = MODE_SUMMARIZERS.get(report.initialMode) || MODE_SUMMARIZERS.get('hex-editor');
  if (summarizer) {
    const modeData = await summarizer({absPath, report, schema, options: {...options, maxAnomalies}});
    if (modeData && typeof modeData === 'object') {
      result = {...result, ...modeData};
    }
  }

  for (const post of AI_POST_PROCESSORS) {
    const next = await post(result, {absPath, report, schema, options});
    if (next && typeof next === 'object') result = next;
  }

  return result;
}

module.exports = {
  diagnoseFile,
  registerModeSummarizer,
  registerAiPostProcessor,
  decodeRegisterSegments,
  decodeStructFields
};
