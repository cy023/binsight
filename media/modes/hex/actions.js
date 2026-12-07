(function(B) {
const {vscode, copyWithFeedback, showToast} = B;
const {state, getSelectedBytes} = B.hexState;
const {formatSelectionAs, encodeInspectorValue, parseClipboardBytes} = B.hexCodec;

function ensureEditMode() {
  if (state.hexEditMode) return true;
  showToast?.('Read-Only mode — click Read-Only or press Insert to edit', 'warn', 2000);
  return false;
}

function postHexEditOp(payload) {
  state.searchKey = '';
  const winStart = Math.max(0, Math.floor(Math.max(0, state.viewTopOffset - 4096) / state.rowWidth) * state.rowWidth);
  vscode.postMessage({type: 'hexEditOp', viewOffset: winStart, viewLength: state.windowSize || 16384, ...payload});
}

function writeBytesAtCursor(bytes, label = 'Edit', forceOp = null) {
  if (!bytes || bytes.length === 0) return;
  if (!ensureEditMode()) return;
  const op = forceOp || 'overwrite';
  postHexEditOp(
      {op, offset: state.selStartAbs, bytes, label, selectOffset: state.selStartAbs, selectLength: bytes.length});
}

function deleteAtCursor(length = 1, offsetOverride = null) {
  if (!ensureEditMode()) return;
  const off = offsetOverride !== null ? offsetOverride : state.selStartAbs;
  postHexEditOp({
    op: 'delete',
    offset: off,
    length: Math.max(1, length),
    label: `Delete ${length} B`,
    selectOffset: off,
    selectLength: 1
  });
}

function performUndo() {
  postHexEditOp({op: 'undo'});
}

function performRedo() {
  postHexEditOp({op: 'redo'});
}

function revertAllEdits() {
  postHexEditOp({op: 'revert'});
}

function saveInPlace() {
  const isScratchpad = B.report?.sourceKind === 'scratchpad' && (B.report?.fileSize || 0) > 0;
  if (!state.isDirty && !isScratchpad) return;
  const winStart = Math.max(0, Math.floor(Math.max(0, state.viewTopOffset - 4096) / state.rowWidth) * state.rowWidth);
  vscode.postMessage({type: 'saveBinaryInPlace', viewOffset: winStart, viewLength: state.windowSize || 16384});
}

function copySelection(format = 'hex', btnEl = null) {
  const baseOffset = state.currentHexChunk.offset || 0;
  const pageLen = (state.currentHexChunk.bytes || []).length;
  const fullyInPage =
      state.selStartAbs >= baseOffset && (state.selStartAbs + state.selLength) <= (baseOffset + pageLen);

  if (fullyInPage) {
    const bytes = getSelectedBytes();
    if (bytes.length === 0) return;
    const text = formatSelectionAs(bytes, format, state.selStartAbs);
    copyWithFeedback(text, btnEl);
  } else {
    vscode.postMessage(
        {type: 'readBlockRange', action: 'copy', format, startOffset: state.selStartAbs, length: state.selLength});
  }
}

function fillSelection(patternBytes, label = 'Fill') {
  if (!patternBytes || patternBytes.length === 0) return;
  if (!ensureEditMode()) return;
  postHexEditOp({
    op: 'fill',
    offset: state.selStartAbs,
    length: Math.max(1, state.selLength),
    bytes: patternBytes,
    label,
    selectOffset: state.selStartAbs,
    selectLength: state.selLength
  });
}

function editInspectorValue(key, rawValue) {
  if (!ensureEditMode()) return;
  const endianEl = document.getElementById('hex-inspector-endian');
  const littleEndian = !endianEl || endianEl.value !== 'big';
  const encoded = encodeInspectorValue(key, rawValue, littleEndian);
  if (!encoded) {
    showToast?.(`Invalid value for ${key}`, 'warn', 1800);
    return false;
  }
  writeBytesAtCursor(encoded, `Inspector ${key}`, 'overwrite');
  return true;
}

function inferFindQueryAndMode(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  if ((trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)) {
    const inner = trimmed.slice(1, -1);
    return inner ? {query: inner, mode: 'text'} : null;
  }
  if (/^text:/i.test(trimmed)) {
    const inner = trimmed.slice(5);
    return inner ? {query: inner, mode: 'text'} : null;
  }
  const hasHexSep = /^(?:(?:0x)?[0-9a-fA-F?]{2}(?:[\s,:-]+(?:0x)?[0-9a-fA-F?]{2})+)$/.test(trimmed);
  const isSingleHex = /^(?:0x[0-9a-fA-F?]+|[0-9a-fA-F]{2}(?:[0-9a-fA-F]{2})*)$/.test(trimmed);
  if (hasHexSep || isSingleHex) {
    return {query: trimmed, mode: 'hex'};
  }
  return {query: trimmed, mode: 'text'};
}

function findAdjacentSearchMatch(direction = 'next', includeCurrent = false) {
  const matches = state.searchMatches || [];
  if (matches.length === 0) return null;
  const cur = state.selStartAbs;
  if (direction === 'prev') {
    for (let i = matches.length - 1; i >= 0; i--) {
      if (includeCurrent ? matches[i].offset <= cur : matches[i].offset < cur) return matches[i];
    }
    return matches[matches.length - 1];
  }
  for (let i = 0; i < matches.length; i++) {
    if (includeCurrent ? matches[i].offset >= cur : matches[i].offset > cur) return matches[i];
  }
  return matches[0];
}

function triggerFind(direction = 'next') {
  const raw = document.getElementById('hex-find-input')?.value || '';
  const parsed = inferFindQueryAndMode(raw);
  if (!parsed) {
    if ((state.searchMatches || []).length > 0) {
      state.searchMatches = [];
      state.searchKey = '';
      state.activeSearchOffset = null;
      B.hexRender?.renderHexChunk?.();
    }
    return;
  }
  const key = `${parsed.mode}:${parsed.query}`;
  state.pendingSearchDirection = direction;
  if (state.searchKey === key && (state.searchMatches || []).length > 0) {
    const hit = findAdjacentSearchMatch(direction, false);
    if (hit && B.hexJumpTo) {
      state.activeSearchOffset = hit.offset;
      B.hexJumpTo(hit.offset, hit.length);
      return;
    }
  }
  state.searchKey = key;
  state.activeSearchOffset = null;
  vscode.postMessage({
    type: 'findInBinary',
    query: parsed.query,
    mode: parsed.mode,
    startOffset: 0,
    options: {direction, findAll: true}
  });
}

B.hexActions = {
  ensureEditMode,
  postHexEditOp,
  writeBytesAtCursor,
  deleteAtCursor,
  performUndo,
  performRedo,
  revertAllEdits,
  saveInPlace,
  copySelection,
  fillSelection,
  editInspectorValue,
  findAdjacentSearchMatch,
  triggerFind
};
})(window.Binsight);
