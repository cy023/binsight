const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const {
  analyzeFile,
  readFileChunk,
  loadSchemaFromFile
} = require('../core/analyzer');
const {parseTextHexToBuffer, getEffectiveSize, resolveBinaryPath} = require('../core/binaryIo');
const {
  scanBaselineDiffsAsync,
  queryRepeatEntriesAsync,
  scanProtocolPacketsAsync
} = require('../core/asyncScanner');
const {PieceTable} = require('../core/pieceTable');
const {analyzeRecordTrace} = require('../core/traceAnalytics');
const {correlateProtocolPackets} = require('../core/protocolAnalytics');
const {handleHexMessage} = require('./hexHandler');
const {getWebviewHtml, getErrorWebviewHtml} = require('./webviewHtml');

let tempFileSeq = 0;

function parsePastedInputToBuffer(text, mode = 'hex') {
  return mode === 'text' ? Buffer.from(String(text || ''), 'utf8') : parseTextHexToBuffer(text || '');
}

function writeTempBinary(prefix, buf, tempPaths = null) {
  const tempPath = path.join(os.tmpdir(), `${prefix}-${Date.now()}-${process.pid}-${++tempFileSeq}.bin`);
  fs.writeFileSync(tempPath, buf);
  if (tempPaths) tempPaths.add(tempPath);
  return tempPath;
}

function detectSourceKind(fp, isScratchpad) {
  if (isScratchpad) return 'scratchpad';
  const lower = String(fp || '').toLowerCase();
  return lower.endsWith('.hex') || lower.endsWith('.txt') ? 'text-hex' : 'binary';
}

/**
 * Configure a WebviewPanel session (either standalone or from CustomReadonlyEditorProvider)
 * with clean IPC routing, async worker scanning, temp cleanup, and dynamic status reporting.
 */
async function setupBinsightWebview(context, panel, filePath, options = {}, callbacks = {}) {
  let baseFilePath = filePath;
  let workingPatchOverlay = new PieceTable(fs.statSync(resolveBinaryPath(baseFilePath)).size);
  const tempPaths = new Set();
  if (options.isScratchpad) tempPaths.add(filePath);
  let sourceKind = detectSourceKind(baseFilePath, Boolean(options.isScratchpad));
  let fileName = options.displayName || path.basename(baseFilePath);
  let activeMode = 'hex-editor';
  let baselineFilePath = null;
  let lastKnownSegments = [];
  const activeControllers = new Map();

  const notifyStatus = () => {
    if (typeof callbacks.onStatusChange === 'function') {
      callbacks.onStatusChange(panel, {fileName, mode: activeMode, active: panel.active});
    }
  };

  function createAbortSignal(channel) {
    const prev = activeControllers.get(channel);
    if (prev) prev.abort();
    const ctrl = new AbortController();
    activeControllers.set(channel, ctrl);
    return ctrl.signal;
  }

  function promoteSavedFile(newFilePath, newSize, nextKind = null) {
    baseFilePath = newFilePath;
    sourceKind = nextKind || detectSourceKind(newFilePath, false);
    fileName = path.basename(newFilePath);
    panel.title = `Binsight: ${fileName}`;
    workingPatchOverlay.resetToDisk(newSize);
    panel.webview.postMessage({
      type: 'documentPromoted',
      fileName,
      filePath: newFilePath,
      sourceKind
    });
    notifyStatus();
  }

  async function sendBaselineLoaded(targetBasePath, displayName, segs) {
    baselineFilePath = targetBasePath;
    if (Array.isArray(segs)) lastKnownSegments = segs;
    const segSlices = lastKnownSegments.map((s) => {
      const c = readFileChunk(
          baselineFilePath, Math.max(0, Number(s.startOffset) || 0), Math.max(1, Number(s.byteSpan) || 64));
      return {segmentId: s.id, baselineBytes: c.bytes};
    });
    const signal = createAbortSignal('diff');
    const diffSummary = await scanBaselineDiffsAsync(baseFilePath, baselineFilePath, 2000, workingPatchOverlay, {signal});
    panel.webview.postMessage({
      type: 'baselineLoaded',
      baselineFileName: displayName,
      baselineFilePath,
      segmentSlices: segSlices,
      diffSummary
    });
    vscode.window.setStatusBarMessage(
        `$(diff) Binsight: Comparing against ${displayName} (${diffSummary.totalDiffBytes} B diff)`, 3500);
  }

  async function syncWorkingCopyState() {
    const diskSize = fs.statSync(resolveBinaryPath(baseFilePath)).size;
    const fileSize = getEffectiveSize(diskSize, workingPatchOverlay);
    const diffSummary = baselineFilePath ?
        await scanBaselineDiffsAsync(baseFilePath, baselineFilePath, 2000, workingPatchOverlay) :
        null;
    panel.webview.postMessage({type: 'workingCopySynced', fileSize, diffSummary});
  }

  panel.webview.options = {
    enableScripts: true,
    localResourceRoots: [
      vscode.Uri.file(path.join(context.extensionPath, 'media')),
      vscode.Uri.file(path.join(context.extensionPath, 'src', 'core'))
    ]
  };

  // Hot-Reload listener when user saves any *.binsight.json in VS Code
  const saveListener = vscode.workspace.onDidSaveTextDocument((doc) => {
    if (doc.uri.scheme === 'file' && doc.fileName.endsWith('.binsight.json')) {
      try {
        const schema = loadSchemaFromFile(doc.fileName);
        panel.webview.postMessage({type: 'schemasLoaded', schemas: [schema], targetSegmentId: null, hotReloaded: true});
        vscode.window.setStatusBarMessage(`$(sync) Binsight: Hot-reloaded schema ${path.basename(doc.fileName)}`, 3000);
      } catch (err) {
        vscode.window.showWarningMessage(
            `Binsight Schema Validation Error in ${path.basename(doc.fileName)}: ${err.message}`);
      }
    }
  });

  const viewStateListener = panel.onDidChangeViewState(() => notifyStatus());

  panel.onDidDispose(() => {
    saveListener.dispose();
    viewStateListener.dispose();
    for (const ctrl of activeControllers.values()) ctrl.abort();
    activeControllers.clear();
    for (const p of tempPaths) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch (_) {
      }
    }
    if (typeof callbacks.onDispose === 'function') callbacks.onDispose(panel);
  }, null, context.subscriptions);

  const workspaceDirs = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);

  const handlers = {
    async readSegmentSlice(msg) {
      const startOffset = Math.max(0, Number(msg.startOffset) || 0);
      const byteSpan = Math.max(1, Number(msg.byteSpan) || 64);
      const chunk = readFileChunk(baseFilePath, startOffset, byteSpan, workingPatchOverlay);
      const baseChunk = baselineFilePath ? readFileChunk(baselineFilePath, startOffset, byteSpan) : null;
      panel.webview.postMessage({
        type: 'segmentSliceData',
        segmentId: msg.segmentId,
        startOffset: chunk.offset,
        bytes: chunk.bytes,
        baselineBytes: baseChunk ? baseChunk.bytes : null
      });
    },

    async readStructSlice(msg) {
      const startOffset = Math.max(0, Number(msg.startOffset) || 0);
      const byteSpan = Math.max(1, Number(msg.byteSpan) || 64);
      const chunk = readFileChunk(baseFilePath, startOffset, byteSpan, workingPatchOverlay);
      const baseChunk = baselineFilePath ? readFileChunk(baselineFilePath, startOffset, byteSpan) : null;
      panel.webview.postMessage({
        type: 'structSliceData',
        startOffset: chunk.offset,
        bytes: chunk.bytes,
        baselineBytes: baseChunk ? baseChunk.bytes : null
      });
    },

    async loadBaselineBin(msg) {
      if (Array.isArray(msg.segments)) lastKnownSegments = msg.segments;
      const choice = await vscode.window.showQuickPick(
          [
            {label: '$(file-binary) Compare with File...', description: 'Select a .bin / .raw / .dat / .hex file', id: 'file'},
            {label: '$(clippy) Compare with Pasted Hex / Text...', description: 'Paste raw hex bytes or plain text as baseline', id: 'paste'}
          ],
          {placeHolder: 'Choose baseline source to compare against'});
      if (!choice) return;
      if (choice.id === 'paste') {
        panel.webview.postMessage({type: 'openPasteModalForBaseline'});
        return;
      }
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        openLabel: 'Select Baseline / Golden Binary (.bin) for Diff',
        filters: {
          'Binary / Hex Files (*.bin, *.raw, *.dat, *.hex, *.txt)': ['bin', 'raw', 'dat', 'hex', 'txt'],
          'All Files': ['*']
        }
      });
      if (picked && picked.length > 0) {
        await sendBaselineLoaded(picked[0].fsPath, path.basename(picked[0].fsPath), msg.segments);
      }
    },

    async loadBaselinePasted(msg) {
      const isText = msg.mode === 'text';
      const buf = parsePastedInputToBuffer(msg.text, msg.mode);
      if (buf.length === 0) {
        vscode.window.showWarningMessage('Binsight: No valid bytes found in pasted baseline.');
        return;
      }
      const baseTemp = writeTempBinary('binsight-base', buf, tempPaths);
      await sendBaselineLoaded(baseTemp, isText ? 'Pasted Text' : 'Pasted Hex', msg.segments);
    },

    async clearBaselineBin() {
      baselineFilePath = null;
      panel.webview.postMessage({type: 'baselineCleared'});
    },

    async openSchemaInEditor(msg) {
      let targetSchemaPath = msg.schemaFilePath;
      if (!targetSchemaPath || !fs.existsSync(targetSchemaPath)) {
        const defaultUri = vscode.Uri.file(
            path.join(path.dirname(baseFilePath), `${(msg.schemaName || 'custom').toLowerCase()}.binsight.json`));
        const saveUri = await vscode.window.showSaveDialog(
            {defaultUri, saveLabel: 'Save & Edit *.binsight.json Schema', filters: {'Binsight Schema': ['json']}});
        if (!saveUri) return;
        fs.writeFileSync(saveUri.fsPath, String(msg.sourceText || '{}'), 'utf8');
        targetSchemaPath = saveUri.fsPath;
        const parsed = loadSchemaFromFile(targetSchemaPath);
        panel.webview.postMessage(
            {type: 'schemasLoaded', schemas: [parsed], targetSegmentId: msg.targetSegmentId || null});
      }
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetSchemaPath));
      await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
    },

    async queryRepeatEntries(msg) {
      const signal = createAbortSignal('trace');
      try {
        const opts = msg.options || {};
        const result = await queryRepeatEntriesAsync(
            baseFilePath, msg.schema, {...opts, patchOverlay: workingPatchOverlay, signal});
        if ((opts.page || 0) === 0 && fs.statSync(resolveBinaryPath(baseFilePath)).size <= 16 * 1024 * 1024) {
          result.analytics = analyzeRecordTrace(
              baseFilePath, msg.schema, {startOffset: opts.startOffset, patchOverlay: workingPatchOverlay});
        }
        panel.webview.postMessage({type: 'repeatEntriesResult', result});
      } catch (err) {
        if (!err || !err.aborted) throw err;
      }
    },

    async scanProtocolPackets(msg) {
      const signal = createAbortSignal('protocol');
      try {
        const opts = msg.options || {};
        const result = await scanProtocolPacketsAsync(
            baseFilePath, msg.schema, {...opts, patchOverlay: workingPatchOverlay, signal});
        if ((opts.page || 0) === 0 && fs.statSync(resolveBinaryPath(baseFilePath)).size <= 16 * 1024 * 1024) {
          result.correlation = correlateProtocolPackets(
              baseFilePath, msg.schema,
              {startOffset: opts.startOffset, patchOverlay: workingPatchOverlay, includePairMap: true});
        }
        panel.webview.postMessage({type: 'protocolPacketsResult', result});
      } catch (err) {
        if (!err || !err.aborted) throw err;
      }
    },

    async loadPastedHex(msg) {
      const isText = msg.mode === 'text';
      const buf = parsePastedInputToBuffer(msg.text, msg.mode);
      if (buf.length === 0) {
        vscode.window.showWarningMessage('Binsight: No valid bytes found in pasted input.');
        return;
      }
      const pastedPath = writeTempBinary('binsight-pasted', buf, tempPaths);
      baseFilePath = pastedPath;
      sourceKind = 'scratchpad';
      baselineFilePath = null;
      workingPatchOverlay = new PieceTable(buf.length);
      fileName = isText ? 'Pasted Text Scratchpad' : 'Pasted Hex Scratchpad';
      const newReport = await analyzeFile(baseFilePath, workspaceDirs);
      newReport.fileName = fileName;
      newReport.sourceKind = sourceKind;
      activeMode = newReport.initialMode || 'hex-editor';
      panel.title = isText ? 'Binsight: Pasted Text' : 'Binsight: Pasted Hex';
      panel.webview.html = getWebviewHtml(context, panel.webview, newReport);
      notifyStatus();
    },

    async loadSchemaFromFile(msg) {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: true,
        openLabel: 'Load *.binsight.json Schema',
        filters: {'Binsight JSON Schema (*.binsight.json, *.json)': ['json'], 'All Files': ['*']}
      });
      if (picked && picked.length > 0) {
        const loadedSchemas = picked.map((uri) => loadSchemaFromFile(uri.fsPath));
        panel.webview.postMessage(
            {type: 'schemasLoaded', schemas: loadedSchemas, targetSegmentId: msg.targetSegmentId || null});
        vscode.window.setStatusBarMessage(`$(check) Binsight: Loaded ${loadedSchemas.length} schema file(s)`, 3000);
      }
    },

    async copyText(msg) {
      await vscode.env.clipboard.writeText(String(msg.text || ''));
      vscode.window.setStatusBarMessage('$(check) Binsight: Copied to clipboard', 2500);
    },

    async activeTabChanged(msg) {
      if (msg.mode) {
        activeMode = String(msg.mode);
        notifyStatus();
      }
    }
  };

  try {
    const report = await analyzeFile(baseFilePath, workspaceDirs);
    if (options.displayName) report.fileName = options.displayName;
    report.sourceKind = sourceKind;
    if (options.autoOpenPasteModal) {
      report.autoOpenPasteModal = true;
      report.pastePrefill = options.pastePrefill || '';
    }
    activeMode = report.initialMode || 'hex-editor';
    panel.webview.html = getWebviewHtml(context, panel.webview, report);
    notifyStatus();

    panel.webview.onDidReceiveMessage(async (msg) => {
      try {
        if (!msg || !msg.type) return;
        if (Object.prototype.hasOwnProperty.call(handlers, msg.type)) {
          await handlers[msg.type](msg);
          return;
        }
        await handleHexMessage(msg, {
          panel,
          getBaseFilePath: () => baseFilePath,
          getFileName: () => fileName,
          getSourceKind: () => sourceKind,
          promoteSavedFile,
          getBaselineFilePath: () => baselineFilePath,
          getPieceTable: () => workingPatchOverlay,
          syncWorkingCopyState,
          createAbortSignal
        });
      } catch (e) {
        vscode.window.showErrorMessage(`Binsight Error: ${e.message}`);
      }
    }, undefined, context.subscriptions);
  } catch (err) {
    console.error('[Binsight] Failed to open file:', baseFilePath, err);
    try {
      panel.webview.html = getErrorWebviewHtml(baseFilePath, err?.message || String(err));
    } catch (_) {
    }
    vscode.window.showErrorMessage(`Binsight failed to open file: ${err.message}`);
  }
}

module.exports = {
  parsePastedInputToBuffer,
  writeTempBinary,
  setupBinsightWebview
};
