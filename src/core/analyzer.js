const fs = require('fs');
const path = require('path');
const {getBuiltinSchemas} = require('./registerParser');
const {
  DEFAULT_HEX_PAGE_SIZE,
  resolveBinaryPath,
  formatBytes,
  readFileChunk,
  savePatchedBinary
} = require('./binaryIo');
const {
  searchFilePattern,
  analyzeByteStats,
  scanBaselineDiffs
} = require('./binaryAnalysis');
const {queryRepeatEntries} = require('./recordTraceScanner');
const {scanProtocolPackets} = require('./protocolScanner');
const {analyzeRecordTrace} = require('./traceAnalytics');
const {correlateProtocolPackets} = require('./protocolAnalytics');
const {
  walkWorkspaceFiles,
  loadSchemaFromFile,
  getUserSchemaDirs,
  mergeSchemasByPrecedence,
  discoverWorkspaceConfigs,
  matchBestConfigForFile
} = require('./configDiscovery');
const {validateBinsightSchema} = require('./schemaValidator');

/**
 * Perform fast initial analysis and hydrate the matching mode (Registers, Struct View, Record Trace, Protocol Analyze,
 * or Hex Editor).
 */
async function analyzeFile(filePath, extraSearchDirs = []) {
  const binPath = resolveBinaryPath(filePath);
  const stats = fs.statSync(binPath);
  const initialHexChunk = readFileChunk(binPath, 0, DEFAULT_HEX_PAGE_SIZE);

  const searchRoots = [path.dirname(filePath), path.dirname(path.dirname(filePath)), ...extraSearchDirs];
  const {discoveredSchemas, loadErrors, warnings} = discoverWorkspaceConfigs(searchRoots);

  const allSchemas = mergeSchemasByPrecedence(discoveredSchemas, getBuiltinSchemas());
  const {matchedSchema} = matchBestConfigForFile(filePath, allSchemas);

  let initialRepeatResult = null;
  let initialProtocolResult = null;
  const activeMode = matchedSchema ? matchedSchema.mode : 'hex-editor';

  const chosenSchema = matchedSchema || allSchemas[0];
  if (matchedSchema && activeMode === 'record-trace') {
    initialRepeatResult = queryRepeatEntries(filePath, matchedSchema, {page: 0, pageSize: 100});
    if (stats.size <= 16 * 1024 * 1024) {
      initialRepeatResult.analytics = analyzeRecordTrace(filePath, matchedSchema, {});
    }
  } else if (matchedSchema && activeMode === 'protocol-analyze') {
    initialProtocolResult = scanProtocolPackets(filePath, matchedSchema, {});
    if (stats.size <= 16 * 1024 * 1024) {
      initialProtocolResult.correlation = correlateProtocolPackets(filePath, matchedSchema, {includePairMap: true});
    }
  }

  const slice = readFileChunk(filePath, 0, chosenSchema ? chosenSchema.byteSpan : 64);
  const initialSegments = [{
    label: chosenSchema ? chosenSchema.name.replace(/\s*\(.*\)$/, '') : 'SEG_0',
    startOffset: 0,
    hwBaseAddress: chosenSchema ? chosenSchema.baseAddress || 0 : 0,
    schemaId: chosenSchema ? chosenSchema.id : 'empty',
    endianness: chosenSchema ? chosenSchema.endianness || 'little' : 'little',
    bytes: slice.bytes,
    baselineBytes: null
  }];

  return {
    fileName: path.basename(filePath),
    filePath,
    fileSize: stats.size,
    formattedSize: formatBytes(stats.size),
    modifiedTime: stats.mtime.toISOString(),
    schemas: allSchemas,
    schemaLoadErrors: loadErrors,
    schemaWarnings: warnings,
    initialMode: activeMode,
    initialSchemaId: matchedSchema ? matchedSchema.id : initialSegments[0]?.schemaId,
    initialSegments,
    initialRepeatResult,
    initialProtocolResult,
    hexChunk: {...initialHexChunk, pageSize: DEFAULT_HEX_PAGE_SIZE}
  };
}

module.exports = {
  analyzeFile,
  readFileChunk,
  savePatchedBinary,
  searchFilePattern,
  analyzeByteStats,
  scanBaselineDiffs,
  queryRepeatEntries,
  scanProtocolPackets,
  discoverWorkspaceConfigs,
  getUserSchemaDirs,
  mergeSchemasByPrecedence,
  walkWorkspaceFiles,
  loadSchemaFromFile,
  validateBinsightSchema,
  formatBytes,
  DEFAULT_HEX_PAGE_SIZE
};
