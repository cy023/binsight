const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const {
  DEFAULT_HEX_PAGE_SIZE,
  resolveBinaryPath,
  formatBytes,
  readFileChunk,
  savePatchedBinary,
  searchFilePattern,
  scanBaselineDiffs
} = require('./binaryIo');

function sendHexDocUpdated(panel, baseFilePath, baselineFilePath, pt, msg, extra) {
  const totalSize = pt.totalSize;
  const viewOffset = Math.max(0, Math.min(Number(msg.viewOffset) || 0, Math.max(0, totalSize - 1)));
  const viewLength = Math.max(16, Number(msg.viewLength) || DEFAULT_HEX_PAGE_SIZE);
  const chunk = readFileChunk(baseFilePath, viewOffset, viewLength, pt);
  const baseChunk = baselineFilePath ? readFileChunk(baselineFilePath, viewOffset, viewLength) : null;
  panel.webview.postMessage({
    type: 'hexDocUpdated',
    chunk,
    totalSize,
    formattedSize: formatBytes(totalSize),
    isDirty: pt.isDirty(),
    canUndo: pt.canUndo(),
    canRedo: pt.canRedo(),
    baselineBytes: baseChunk ? baseChunk.bytes : null,
    ...extra
  });
}

/**
 * Handle Hex Editor & PieceTable IPC messages for a Webview panel.
 * Returns true if the message was handled.
 */
async function handleHexMessage(msg, ctx) {
  const {panel, getBaseFilePath, getFileName, getBaselineFilePath, getPieceTable, syncWorkingCopyState} = ctx;
  const baseFilePath = getBaseFilePath();
  const baselineFilePath = getBaselineFilePath();
  const pt = getPieceTable();

  if (msg.type === 'loadHexPage') {
    const offset = Math.max(0, Number(msg.offset) || 0);
    const length = Math.max(16, Number(msg.length) || DEFAULT_HEX_PAGE_SIZE);
    const chunk = readFileChunk(baseFilePath, offset, length, pt);
    const baseChunk = baselineFilePath ? readFileChunk(baselineFilePath, offset, length) : null;
    panel.webview.postMessage({
      type: 'hexPageData',
      chunk,
      baselineBytes: baseChunk ? baseChunk.bytes : null,
      formattedSize: formatBytes(pt.totalSize),
      isDirty: pt.isDirty(),
      canUndo: pt.canUndo(),
      canRedo: pt.canRedo()
    });
    return true;
  }

  if (msg.type === 'hexEditOp') {
    const op = msg.op;
    let changed = false;
    let actionLabel = msg.label || op;
    let selectOffset = msg.selectOffset;
    let selectLength = msg.selectLength;

    if (op === 'overwrite') {
      changed = pt.overwrite(msg.offset, msg.bytes || [], actionLabel);
    } else if (op === 'insert') {
      changed = pt.insert(msg.offset, msg.bytes || [], actionLabel);
    } else if (op === 'delete') {
      changed = pt.delete(msg.offset, msg.length || 1, actionLabel);
    } else if (op === 'fill') {
      const pat = msg.bytes || [0];
      const len = Math.max(0, Number(msg.length) || 0);
      if (pat.length > 0 && len > 0) {
        const buf = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) buf[i] = pat[i % pat.length] & 0xff;
        changed = pt.overwrite(msg.offset, buf, actionLabel);
      }
    } else if (op === 'undo') {
      const lbl = pt.undo();
      changed = lbl !== null;
      if (changed) actionLabel = `Undo: ${lbl}`;
    } else if (op === 'redo') {
      const lbl = pt.redo();
      changed = lbl !== null;
      if (changed) actionLabel = `Redo: ${lbl}`;
    } else if (op === 'revert') {
      pt.revert();
      changed = true;
      actionLabel = 'Reverted all edits';
    }

    const diffSummary = baselineFilePath ? scanBaselineDiffs(baseFilePath, baselineFilePath, 2000, pt) : null;
    sendHexDocUpdated(panel, baseFilePath, baselineFilePath, pt, msg, {
      op,
      changed,
      actionLabel,
      diffSummary,
      selectOffset,
      selectLength
    });
    return true;
  }

  if (msg.type === 'readBlockRange') {
    const startOffset = Math.max(0, Number(msg.startOffset) || 0);
    const maxCap = 4 * 1024 * 1024;  // 4 MB safety cap for webview block transfer
    const length = Math.max(1, Math.min(Number(msg.length) || 1, maxCap));
    const chunk = readFileChunk(baseFilePath, startOffset, length, pt);
    panel.webview.postMessage({
      type: 'blockRangeResult',
      action: msg.action || 'copy',
      format: msg.format || 'hex',
      startOffset: chunk.offset,
      bytes: chunk.bytes
    });
    return true;
  }

  if (msg.type === 'findInBinary') {
    const result = searchFilePattern(baseFilePath, msg.query, msg.mode, msg.startOffset, pt, msg.options || {});
    panel.webview.postMessage({type: 'findInBinaryResult', result, requestId: msg.requestId});
    return true;
  }

  if (msg.type === 'applyWorkingPatches') {
    pt.revert();
    for (const p of msg.patches || []) {
      pt.overwrite(p.startOffset, p.bytes || [], 'Register Edit');
    }
    syncWorkingCopyState();
    return true;
  }

  if (msg.type === 'revertWorkingCopy') {
    pt.revert();
    syncWorkingCopyState();
    return true;
  }

  if (msg.type === 'saveBinaryInPlace') {
    if (!pt.isDirty()) return true;
    const binPath = resolveBinaryPath(baseFilePath);
    const fileName = getFileName();
    const choice = await vscode.window.showWarningMessage(
        `Overwrite "${fileName}" (${formatBytes(pt.totalSize)})?`, {modal: true}, 'Overwrite (with .bak)', 'Overwrite');
    if (!choice) return true;
    const createBackup = choice === 'Overwrite (with .bak)';
    const newSize = pt.saveToFile(binPath, binPath, createBackup);
    pt.resetToDisk(newSize);
    sendHexDocUpdated(panel, baseFilePath, baselineFilePath, pt, msg, {
      op: 'save',
      changed: true,
      actionLabel: createBackup ? `Saved (backup: ${fileName}.bak)` : `Saved ${fileName}`
    });
    vscode.window.showInformationMessage(`Binsight: Saved ${fileName}${createBackup ? ' (.bak created)' : ''}`);
    return true;
  }

  if (msg.type === 'savePatchedBinaryAsNew') {
    const baseDir = path.dirname(baseFilePath);
    const fileName = getFileName();
    const defaultUri = vscode.Uri.file(path.join(baseDir, `${path.parse(fileName).name}_modified.bin`));
    const saveUri = await vscode.window.showSaveDialog({
      defaultUri,
      saveLabel: 'Save As New Binary (.bin)',
      filters: {'Binary Files': ['bin', 'raw', 'dat'], 'All Files': ['*']}
    });
    if (saveUri) {
      savePatchedBinary(baseFilePath, saveUri.fsPath, msg.patches || [], pt);
      vscode.window.showInformationMessage(`Binsight: Saved modified binary to ${path.basename(saveUri.fsPath)}`);
    }
    return true;
  }

  return false;
}

module.exports = {
  handleHexMessage
};
