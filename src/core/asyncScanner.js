/**
 * Non-blocking large-file runner using Node.js built-in worker_threads.
 * Small files (< ASYNC_FILE_SIZE_THRESHOLD) take the instant synchronous fast path;
 * large files offload heavy search/diff/trace/protocol scans off the main thread with cancellation support.
 */
const fs = require('fs');
const path = require('path');
const {resolveBinaryPath} = require('./binaryIo');
const {searchFilePattern, scanBaselineDiffs, analyzeByteStats} = require('./binaryAnalysis');
const {queryRepeatEntries} = require('./recordTraceScanner');
const {scanProtocolPackets} = require('./protocolScanner');

const ASYNC_FILE_SIZE_THRESHOLD = 4 * 1024 * 1024;  // 4 MB
const WORKER_SCRIPT = path.join(__dirname, 'scanWorker.js');

let WorkerCtor = null;
try {
  WorkerCtor = require('worker_threads').Worker;
} catch (_) {
  WorkerCtor = null;
}

function serializeOverlay(overlay) {
  if (!overlay) return null;
  if (typeof overlay.readInto === 'function' && Array.isArray(overlay.pieces)) {
    if (typeof overlay.isDirty === 'function' && !overlay.isDirty()) return null;
    return {
      kind: 'pieceTable',
      diskSize: overlay.diskSize,
      pieces: overlay.pieces.map((p) =>
        p.source === 'mem' ? {source: 'mem', offset: p.offset, length: p.length, data: Array.from(p.data)} :
                             {source: 'file', offset: p.offset, length: p.length}
      )
    };
  }
  if (overlay.map instanceof Map && overlay.map.size > 0) {
    return {kind: 'sparseMap', entries: Array.from(overlay.map.entries()), maxEnd: overlay.maxEnd || 0};
  }
  return null;
}

function shouldUseWorker(filePath, options = {}) {
  if (!WorkerCtor) return false;
  if (options.forceWorker) return true;
  if (options.disableWorker) return false;
  const threshold = Number(options.workerThresholdBytes) || ASYNC_FILE_SIZE_THRESHOLD;
  try {
    const binPath = resolveBinaryPath(filePath);
    return fs.statSync(binPath).size >= threshold;
  } catch (_) {
    return false;
  }
}

function runWorkerOp(op, args, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const err = new Error('Scan cancelled');
      err.aborted = true;
      reject(err);
      return;
    }

    const worker = new WorkerCtor(WORKER_SCRIPT, {workerData: {op, args}});
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      const err = new Error('Scan cancelled');
      err.aborted = true;
      reject(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, {once: true});

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    worker.once('message', (msg) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (msg && msg.ok) resolve(msg.result);
      else reject(new Error(msg?.error || `Worker failed for ${op}`));
    });
    worker.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    worker.once('exit', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) reject(new Error(`Scan worker exited with code ${code}`));
    });
  });
}

async function searchFilePatternAsync(filePath, query, mode = 'hex', startOffset = 0, patchOverlay = null, options = {}) {
  const {signal, forceWorker, disableWorker, workerThresholdBytes, ...scanOpts} = options || {};
  if (!shouldUseWorker(filePath, {forceWorker, disableWorker, workerThresholdBytes})) {
    return searchFilePattern(filePath, query, mode, startOffset, patchOverlay, scanOpts);
  }
  return await runWorkerOp(
      'searchFilePattern',
      {filePath, query, mode, startOffset, overlay: serializeOverlay(patchOverlay), options: scanOpts}, signal);
}

async function scanBaselineDiffsAsync(targetFilePath, baselineFilePath, maxRegions = 2000, patchOverlay = null, options = {}) {
  const {signal, forceWorker, disableWorker, workerThresholdBytes} = options || {};
  if (!shouldUseWorker(targetFilePath, {forceWorker, disableWorker, workerThresholdBytes})) {
    return scanBaselineDiffs(targetFilePath, baselineFilePath, maxRegions, patchOverlay);
  }
  return await runWorkerOp(
      'scanBaselineDiffs',
      {targetFilePath, baselineFilePath, maxRegions, overlay: serializeOverlay(patchOverlay)}, signal);
}

async function queryRepeatEntriesAsync(filePath, schema, options = {}) {
  const {signal, forceWorker, disableWorker, workerThresholdBytes, patchOverlay, ...scanOpts} = options || {};
  if (!shouldUseWorker(filePath, {forceWorker, disableWorker, workerThresholdBytes})) {
    return queryRepeatEntries(filePath, schema, {...scanOpts, patchOverlay: patchOverlay || null});
  }
  return await runWorkerOp(
      'queryRepeatEntries', {filePath, schema, overlay: serializeOverlay(patchOverlay), options: scanOpts}, signal);
}

async function scanProtocolPacketsAsync(filePath, schema, options = {}) {
  const {signal, forceWorker, disableWorker, workerThresholdBytes, patchOverlay, ...scanOpts} = options || {};
  if (!shouldUseWorker(filePath, {forceWorker, disableWorker, workerThresholdBytes})) {
    return scanProtocolPackets(filePath, schema, {...scanOpts, patchOverlay: patchOverlay || null});
  }
  return await runWorkerOp(
      'scanProtocolPackets', {filePath, schema, overlay: serializeOverlay(patchOverlay), options: scanOpts}, signal);
}

async function analyzeByteStatsAsync(filePath, patchOverlay = null, options = {}) {
  const {signal, forceWorker, disableWorker, workerThresholdBytes, ...statOpts} = options || {};
  if (!shouldUseWorker(filePath, {forceWorker, disableWorker, workerThresholdBytes})) {
    return analyzeByteStats(filePath, patchOverlay, statOpts);
  }
  return await runWorkerOp(
      'analyzeByteStats', {filePath, overlay: serializeOverlay(patchOverlay), options: statOpts}, signal);
}

module.exports = {
  ASYNC_FILE_SIZE_THRESHOLD,
  serializeOverlay,
  searchFilePatternAsync,
  scanBaselineDiffsAsync,
  queryRepeatEntriesAsync,
  scanProtocolPacketsAsync,
  analyzeByteStatsAsync
};
