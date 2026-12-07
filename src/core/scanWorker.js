/**
 * Worker thread entrypoint for non-blocking large-file scanning, search, diff, and byte stats.
 * Zero external dependencies (Node.js built-in worker_threads only).
 */
const {parentPort, workerData} = require('worker_threads');
const {searchFilePattern, scanBaselineDiffs, analyzeByteStats} = require('./binaryAnalysis');
const {queryRepeatEntries} = require('./recordTraceScanner');
const {scanProtocolPackets} = require('./protocolScanner');
const {PieceTable} = require('./pieceTable');

function hydrateOverlay(raw) {
  if (!raw) return null;
  if (raw.kind === 'pieceTable') {
    const pt = new PieceTable(raw.diskSize);
    pt.pieces = (raw.pieces || []).map((p) =>
      p.source === 'mem' ? {source: 'mem', offset: p.offset, length: p.length, data: Buffer.from(p.data)} :
                           {source: 'file', offset: p.offset, length: p.length}
    );
    return pt;
  }
  if (raw.kind === 'sparseMap') {
    return {map: new Map(raw.entries || []), maxEnd: raw.maxEnd || 0};
  }
  return null;
}

if (parentPort && workerData) {
  try {
    const {op, args} = workerData;
    let result;
    if (op === 'searchFilePattern') {
      result = searchFilePattern(
          args.filePath, args.query, args.mode, args.startOffset, hydrateOverlay(args.overlay), args.options);
    } else if (op === 'scanBaselineDiffs') {
      result = scanBaselineDiffs(
          args.targetFilePath, args.baselineFilePath, args.maxRegions, hydrateOverlay(args.overlay));
    } else if (op === 'queryRepeatEntries') {
      const opts = {...(args.options || {}), patchOverlay: hydrateOverlay(args.overlay)};
      result = queryRepeatEntries(args.filePath, args.schema, opts);
    } else if (op === 'scanProtocolPackets') {
      const opts = {...(args.options || {}), patchOverlay: hydrateOverlay(args.overlay)};
      result = scanProtocolPackets(args.filePath, args.schema, opts);
    } else if (op === 'analyzeByteStats') {
      result = analyzeByteStats(args.filePath, hydrateOverlay(args.overlay), args.options);
    } else {
      throw new Error(`Unknown worker op: ${op}`);
    }
    parentPort.postMessage({ok: true, result});
  } catch (err) {
    parentPort.postMessage({ok: false, error: err && err.message ? err.message : String(err)});
  }
}
