const fs = require('fs');
const path = require('path');
const {diagnoseFile} = require('./diagnose');
const {readFileChunk} = require('../core/binaryIo');
const {searchFilePattern, scanBaselineDiffs} = require('../core/binaryAnalysis');
const {queryRepeatEntries} = require('../core/recordTraceScanner');
const {scanProtocolPackets} = require('../core/protocolScanner');
const {analyzeRecordTrace} = require('../core/traceAnalytics');
const {correlateProtocolPackets} = require('../core/protocolAnalytics');
const {readWordBigInt, extractBitfield, computeFieldRepresentations, decodeEntryFieldValue} = require('../core/codec');
const {resolveProtocolPacketSpec, resolveProtocolPayloadSchema} = require('../core/rules');
const {getBuiltinSchemas} = require('../core/registerParser');
const {
  discoverWorkspaceConfigs,
  getUserSchemaDirs,
  loadSchemaFromFile,
  mergeSchemasByPrecedence,
  matchBestConfigForFile,
  walkWorkspaceFiles
} = require('../core/configDiscovery');
const {validateBinsightSchema} = require('../core/schemaValidator');

/**
 * Parse a decimal or 0x-prefixed hex integer safely.
 */
function parseIntArg(val, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'number') return Number.isFinite(val) ? Math.trunc(val) : fallback;
  const s = String(val).trim();
  const parsed = /^0x/i.test(s) ? parseInt(s, 16) : parseInt(s, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

/**
 * Resolve a schema by ID, filename, or direct *.binsight.json file path.
 * Searches: direct path > workspace/file dirs > user global schema dirs > built-in schemas.
 */
function resolveSchema(schemaId, filePath = null, workspaceDir = null) {
  if (!schemaId) throw new Error('schemaId is required');

  const rawId = String(schemaId);
  if (rawId.endsWith('.json') && fs.existsSync(rawId)) {
    return loadSchemaFromFile(rawId);
  }

  const dirs = [];
  if (workspaceDir) dirs.push(path.resolve(workspaceDir));
  if (filePath) {
    const abs = path.resolve(filePath);
    dirs.push(path.dirname(abs), path.dirname(path.dirname(abs)));
  }

  const {discoveredSchemas} = discoverWorkspaceConfigs(dirs);
  const all = mergeSchemasByPrecedence(discoveredSchemas, getBuiltinSchemas());
  const found =
      all.find((s) => s.id === rawId) || all.find((s) => s.filePath && path.basename(s.filePath) === rawId);
  if (!found) {
    throw new Error(`Schema not found: ${rawId}`);
  }
  return found;
}

async function diagnose(args = {}) {
  if (!args.filePath) throw new Error('filePath is required');
  const absFile = path.resolve(args.filePath);
  const dirs = Array.isArray(args.workspaceDirs) && args.workspaceDirs.length > 0 ?
      args.workspaceDirs :
      [process.cwd(), path.dirname(absFile)];
  return await diagnoseFile(absFile, {
    baselinePath: args.baselinePath || null,
    maxAnomalies: args.maxAnomalies !== undefined ? parseIntArg(args.maxAnomalies, 25) : 25,
    includeFlow: Boolean(args.includeFlow),
    workspaceDirs: dirs
  });
}

function readHex(args = {}) {
  if (!args.filePath) throw new Error('filePath is required');
  const offset = Math.max(0, parseIntArg(args.offset, 0));
  const len = Math.max(1, Math.min(parseIntArg(args.length, 256), 4096));
  const chunk = readFileChunk(args.filePath, offset, len);
  return {
    offset: '0x' + chunk.offset.toString(16).toUpperCase().padStart(8, '0'),
    length: chunk.length,
    totalSize: chunk.totalSize,
    hex: chunk.bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' '),
    ascii: chunk.bytes.map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.')).join('')
  };
}

function search(args = {}) {
  if (!args.filePath) throw new Error('filePath is required');
  if (args.query === undefined || args.query === null || args.query === '') {
    throw new Error('query is required');
  }
  const startOffset = Math.max(0, parseIntArg(args.startOffset, 0));
  const options = {findAll: Boolean(args.findAll)};
  if (args.direction === 'prev' || args.direction === 'next') {
    options.direction = args.direction;
  }
  return searchFilePattern(args.filePath, String(args.query), args.mode || 'hex', startOffset, null, options);
}

function decodeTraceEntryFields(entry, schema) {
  const variant = (schema.variants && schema.variants[entry.typeHex]) || schema.defaultVariant;
  if (!variant || !Array.isArray(variant.fields) || !Array.isArray(entry.bytes)) return {};
  const endian = schema.endianness || 'little';
  const out = {};
  for (const f of variant.fields) {
    if (!f?.name) continue;
    const res = decodeEntryFieldValue(entry.bytes, f, endian);
    out[f.name] = res.decoded;
  }
  return out;
}

function decodeProtocolPacketFields(pkt, schema) {
  if (!Array.isArray(pkt.headerBytes)) return {header: {}};
  const endian = schema.endianness || 'big';
  const spec = resolveProtocolPacketSpec(pkt.headerBytes, schema);
  const header = {};
  for (const r of spec?.activeRows || []) {
    const rowOff = (r.row || 0) * (schema.wordWidth || 4);
    if (rowOff + 4 > pkt.headerBytes.length) continue;
    const wordVal = readWordBigInt(pkt.headerBytes, rowOff, 4, endian);
    for (const f of r.fields || []) {
      if (!f?.name || f.reserved) continue;
      const fVal = extractBitfield(wordVal, f.msb, f.lsb);
      const rep = computeFieldRepresentations(fVal, f, endian);
      header[f.name] = rep.enumName || rep.engineeredStr || rep.hexStr;
    }
  }
  let payload = null;
  if (spec?.variant && Array.isArray(pkt.payloadBytes) && pkt.payloadBytes.length > 0) {
    const ps = resolveProtocolPayloadSchema(pkt.headerBytes, spec.variant, schema);
    if (ps && Array.isArray(ps.fields)) {
      const pEndian = ps.endianness || endian;
      payload = {};
      for (const f of ps.fields) {
        if (!f?.name || f.offset >= pkt.payloadBytes.length) continue;
        payload[f.name] = decodeEntryFieldValue(pkt.payloadBytes, f, pEndian).decoded;
      }
    }
  }
  return payload ? {header, payload} : {header};
}

function slimTraceEntry(entry, schema, includeRawBytes) {
  const {bytes, ...rest} = entry;
  return {
    ...rest,
    fields: decodeTraceEntryFields(entry, schema),
    ...(includeRawBytes ? {bytes} : {})
  };
}

function slimProtocolPacket(pkt, schema, includeRawBytes) {
  const {headerBytes, payloadBytes, ...rest} = pkt;
  return {
    ...rest,
    fields: decodeProtocolPacketFields(pkt, schema),
    ...(includeRawBytes ? {headerBytes, payloadBytes} : {})
  };
}

function queryTrace(args = {}) {
  if (!args.filePath) throw new Error('filePath is required');
  const schema = resolveSchema(args.schemaId, args.filePath, args.workspaceDir || null);
  const includeRawBytes = Boolean(args.includeRawBytes);
  const opts = {
    page: Math.max(0, parseIntArg(args.page, 0)),
    pageSize: Math.max(1, Math.min(parseIntArg(args.pageSize, 50), 200)),
    anomaliesOnly: Boolean(args.anomaliesOnly),
    typeFilter: args.typeFilter || 'all',
    hideSkipped: Boolean(args.hideSkipped)
  };
  if (args.blockIndex !== undefined && args.blockIndex !== null && args.blockIndex !== '') {
    opts.blockIndex = parseIntArg(args.blockIndex, 0);
  }
  const res = queryRepeatEntries(args.filePath, schema, opts);
  const out = {
    ...res,
    entries: (res.entries || []).map((e) => slimTraceEntry(e, schema, includeRawBytes))
  };
  if (args.includeAnalytics) {
    out.analytics = analyzeRecordTrace(args.filePath, schema, {});
  }
  return out;
}

function scanProtocol(args = {}) {
  if (!args.filePath) throw new Error('filePath is required');
  const schema = resolveSchema(args.schemaId, args.filePath, args.workspaceDir || null);
  const includeRawBytes = Boolean(args.includeRawBytes);
  const pageSize = Math.max(1, Math.min(parseIntArg(args.limit ?? args.pageSize, 50), 200));
  const page = Math.max(0, parseIntArg(args.page, 0));
  const res = scanProtocolPackets(args.filePath, schema, {
    anomaliesOnly: Boolean(args.anomaliesOnly),
    typeFilter: args.typeFilter || 'all',
    page,
    pageSize
  });
  const out = {
    ...res,
    packets: (res.packets || []).map((p) => slimProtocolPacket(p, schema, includeRawBytes))
  };
  if (args.includeCorrelation) {
    out.correlation = correlateProtocolPackets(args.filePath, schema, {});
  }
  return out;
}

function contextWindow(args = {}) {
  if (!args.filePath) throw new Error('filePath is required');
  const absFile = path.resolve(args.filePath);
  const before = Math.max(0, Math.min(parseIntArg(args.before, 5), 50));
  const after = Math.max(0, Math.min(parseIntArg(args.after, 2), 50));
  const includeRawBytes = Boolean(args.includeRawBytes);

  let schema = null;
  if (args.schemaId) {
    schema = resolveSchema(args.schemaId, absFile, args.workspaceDir || null);
  } else {
    const dirs = [path.dirname(absFile), path.dirname(path.dirname(absFile))];
    if (args.workspaceDir) dirs.unshift(path.resolve(args.workspaceDir));
    const {discoveredSchemas} = discoverWorkspaceConfigs(dirs);
    const all = mergeSchemasByPrecedence(discoveredSchemas, getBuiltinSchemas());
    schema = matchBestConfigForFile(absFile, all).matchedSchema;
  }

  const hasIdx = args.index !== undefined && args.index !== null && args.index !== '';
  const hasOff = args.offset !== undefined && args.offset !== null && args.offset !== '';
  const reqIdx = hasIdx ? Math.max(0, parseIntArg(args.index, 0)) : null;
  const reqOff = hasOff ? Math.max(0, parseIntArg(args.offset, 0)) : null;

  if (schema && schema.mode === 'record-trace') {
    const entrySize = Math.max(1, schema.entrySize || 64);
    const blockSize = schema.blockSize > 0 ? schema.blockSize : 0;
    const entriesPerBlock = blockSize > 0 ? Math.floor(blockSize / entrySize) : 0;
    let targetIdx = reqIdx;
    if (targetIdx === null) {
      const off = reqOff ?? 0;
      if (blockSize > 0 && entriesPerBlock > 0) {
        const blk = Math.floor(off / blockSize);
        const slot = Math.min(entriesPerBlock - 1, Math.floor((off % blockSize) / entrySize));
        targetIdx = blk * entriesPerBlock + slot;
      } else {
        targetIdx = Math.floor(off / entrySize);
      }
    }
    const startIdx = Math.max(0, targetIdx - before);
    const endIdx = targetIdx + after;
    const pageSize = 200;
    const firstPage = Math.floor(startIdx / pageSize);
    const lastPage = Math.floor(endIdx / pageSize);
    const collected = [];
    for (let p = firstPage; p <= lastPage; p++) {
      const r = queryRepeatEntries(absFile, schema, {page: p, pageSize, hideSkipped: false});
      for (const e of r.entries || []) {
        if (e.index >= startIdx && e.index <= endIdx) {
          collected.push({...slimTraceEntry(e, schema, includeRawBytes), isTarget: e.index === targetIdx});
        }
      }
    }
    return {
      mode: 'record-trace',
      schemaId: schema.id,
      targetIndex: targetIdx,
      window: {before, after, startIndex: startIdx, endIndex: endIdx},
      items: collected
    };
  }

  if (schema && schema.mode === 'protocol-analyze') {
    const pageSize = 200;
    let targetIdx = reqIdx;
    const allNeeded = [];
    // Scan pages until we locate target (by offset or index) and collect [target-before..target+after]
    for (let p = 0; p < 250; p++) {
      const r = scanProtocolPackets(absFile, schema, {page: p, pageSize});
      const pkts = r.packets || [];
      if (pkts.length === 0) break;
      if (targetIdx === null && reqOff !== null) {
        const hit = pkts.find((pk) => reqOff >= pk.fileOffset && reqOff < pk.fileOffset + Math.max(1, pk.totalLength));
        if (hit) targetIdx = hit.index;
      }
      allNeeded.push(...pkts);
      const lastPktIdx = pkts[pkts.length - 1].index;
      if (targetIdx !== null && lastPktIdx >= targetIdx + after) break;
      if (p + 1 >= r.totalPages) break;
    }
    if (targetIdx === null) targetIdx = 0;
    const startIdx = Math.max(0, targetIdx - before);
    const endIdx = targetIdx + after;
    const items = allNeeded
                      .filter((pk) => pk.index >= startIdx && pk.index <= endIdx)
                      .map((pk) => ({...slimProtocolPacket(pk, schema, includeRawBytes), isTarget: pk.index === targetIdx}));
    return {
      mode: 'protocol-analyze',
      schemaId: schema.id,
      targetIndex: targetIdx,
      window: {before, after, startIndex: startIdx, endIndex: endIdx},
      items
    };
  }

  // Fallback for hex-editor / struct-view / registers: byte window around offset
  const centerOff = reqOff ?? (reqIdx !== null ? reqIdx : 0);
  const startOff = Math.max(0, centerOff - before * 16);
  const len = Math.max(16, Math.min(4096, (before + after + 1) * 16));
  const hexSlice = readHex({filePath: absFile, offset: startOff, length: len});
  return {
    mode: schema ? schema.mode : 'hex-editor',
    schemaId: schema ? schema.id : null,
    targetOffset: '0x' + centerOff.toString(16).toUpperCase().padStart(8, '0'),
    window: {beforeBytes: centerOff - startOff, length: hexSlice.length},
    ...hexSlice
  };
}

function diffBaseline(args = {}) {
  if (!args.targetPath || !args.baselinePath) {
    throw new Error('targetPath and baselinePath are required');
  }
  const maxRegions = Math.max(1, Math.min(parseIntArg(args.maxRegions, 200), 2000));
  return scanBaselineDiffs(args.targetPath, args.baselinePath, maxRegions);
}

function listSchemas(args = {}) {
  const dirs = args.workspaceDir ? [path.resolve(args.workspaceDir)] : [];
  const {discoveredSchemas, loadErrors, warnings} = discoverWorkspaceConfigs(dirs);
  const all = mergeSchemasByPrecedence(discoveredSchemas, getBuiltinSchemas());
  const schemas = all.map((s) => ({
    id: s.id,
    name: s.name,
    mode: s.mode,
    source: s.source || 'builtin',
    ...(s.filePath ? {filePath: s.filePath} : {}),
    description: s.description || ''
  }));
  if (args.verbose) {
    return {schemas, loadErrors, warnings};
  }
  return schemas;
}

function validateSchemas(args = {}) {
  const strict = Boolean(args.strict);
  if (args.schema !== undefined && args.schema !== null) {
    let raw = args.schema;
    try {
      if (typeof raw === 'string') raw = JSON.parse(raw);
    } catch (err) {
      const syntaxErr = [{code: 'JSON_SYNTAX_ERROR', severity: 'error', path: '$', key: '', message: err.message}];
      return {
        valid: false,
        strict,
        totalFiles: 1,
        errorCount: 1,
        warningCount: 0,
        results: [{filePath: '<inline>', kind: 'schema', valid: false, errors: syntaxErr, warnings: []}]
      };
    }
    const res = validateBinsightSchema(raw);
    const valid = strict ? (res.errors.length === 0 && res.warnings.length === 0) : res.valid;
    return {
      valid,
      strict,
      totalFiles: 1,
      errorCount: res.errors.length,
      warningCount: res.warnings.length,
      results: [{filePath: '<inline>', kind: 'schema', valid, errors: res.errors, warnings: res.warnings}]
    };
  }

  const rawTargets = Array.isArray(args.targets) ? args.targets : (Array.isArray(args.paths) ? args.paths : []);
  const targets = rawTargets.filter(Boolean);
  const fileList = [];
  const seen = new Set();

  const addFile = (fp) => {
    const abs = path.resolve(fp);
    if (seen.has(abs)) return;
    seen.add(abs);
    if (abs.endsWith('.binsight.json')) {
      fileList.push(abs);
    }
  };

  if (targets.length > 0) {
    for (const t of targets) {
      const abs = path.resolve(t);
      if (!fs.existsSync(abs)) {
        fileList.push(abs); // will report missing file cleanly below
        continue;
      }
      const st = fs.statSync(abs);
      if (st.isDirectory()) {
        walkWorkspaceFiles([abs], 5, (real, name) => {
          if (name.endsWith('.binsight.json')) addFile(real);
        });
      } else {
        addFile(abs);
      }
    }
  } else {
    const searchDirs = [];
    if (args.workspaceDir) searchDirs.push(path.resolve(args.workspaceDir));
    searchDirs.push(...getUserSchemaDirs(false));
    searchDirs.push(path.resolve(__dirname, '..', '..', 'schemas'));
    walkWorkspaceFiles(searchDirs, 3, (real, name) => {
      if (name.endsWith('.binsight.json')) addFile(real);
    });
  }

  const results = [];
  let errorCount = 0;
  let warningCount = 0;

  for (const fp of fileList) {
    const kind = 'schema';
    if (!fs.existsSync(fp)) {
      errorCount++;
      results.push({
        filePath: fp,
        kind,
        valid: false,
        errors: [{code: 'FILE_NOT_FOUND', severity: 'error', path: '$', key: '', message: `File not found: ${fp}`}],
        warnings: []
      });
      continue;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const res = validateBinsightSchema(raw);
      errorCount += res.errors.length;
      warningCount += res.warnings.length;
      results.push({
        filePath: fp,
        kind,
        valid: strict ? (res.errors.length === 0 && res.warnings.length === 0) : res.valid,
        errors: res.errors,
        warnings: res.warnings
      });
    } catch (err) {
      errorCount++;
      results.push({
        filePath: fp,
        kind,
        valid: false,
        errors: [{code: 'JSON_SYNTAX_ERROR', severity: 'error', path: '$', key: '', message: err.message}],
        warnings: []
      });
    }
  }

  const valid = strict ? (errorCount === 0 && warningCount === 0) : (errorCount === 0);
  return {valid, strict, totalFiles: results.length, errorCount, warningCount, results};
}

module.exports = {
  parseIntArg,
  resolveSchema,
  getUserSchemaDirs,
  diagnose,
  readHex,
  search,
  queryTrace,
  scanProtocol,
  contextWindow,
  diffBaseline,
  listSchemas,
  validateSchemas
};
