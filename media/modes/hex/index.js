(function(B) {
const {vscode, report, schemas, toHex, getUiState, patchUiState, showToast, copyWithFeedback} = B;
const {state, getTotalSize, setSelectionAbs, isRangeInChunk, loadPersistedSettings} = B.hexState;
const {formatSelectionAs} = B.hexCodec;
const {
  getVisibleRowCount,
  getMaxTopOffset,
  updateHexDiffBar,
  updateHexEditControls,
  renderHexChunk,
  selectHexByte,
  setInspectorVisible,
  renderHashes
} = B.hexRender;
const {findAdjacentSearchMatch} = B.hexActions;
const {wireEvents, createKeyDownHandler} = B.hexEvents;

let windowFetchTimer = null;
let persistOffsetTimer = null;

function requestWindowAround(targetOffset, immediate = false) {
  const winStart = Math.max(0, Math.floor(Math.max(0, targetOffset - 4096) / state.rowWidth) * state.rowWidth);
  const send = () => {
    vscode.postMessage({type: 'loadHexPage', offset: winStart, length: state.windowSize || 16384});
  };
  clearTimeout(windowFetchTimer);
  if (immediate) send();
  else windowFetchTimer = setTimeout(send, 24);
}

function scrollToOffset(targetTopOffset, immediateFetch = false) {
  const maxTop = getMaxTopOffset();
  const clamped = Math.max(0, Math.min(targetTopOffset, maxTop));
  const aligned = Math.floor(clamped / state.rowWidth) * state.rowWidth;
  state.viewTopOffset = aligned;
  clearTimeout(persistOffsetTimer);
  persistOffsetTimer = setTimeout(() => patchUiState({hexOffset: state.viewTopOffset}), 150);

  const visBytes = getVisibleRowCount() * state.rowWidth;
  if (isRangeInChunk(aligned, aligned + visBytes)) {
    renderHexChunk();
  } else {
    renderHexChunk();
    requestWindowAround(aligned, immediateFetch);
  }
}

function ensureCursorVisible(absOffset) {
  const visRows = getVisibleRowCount();
  const visBytes = visRows * state.rowWidth;
  const viewEnd = state.viewTopOffset + visBytes;
  if (absOffset < state.viewTopOffset) {
    scrollToOffset(Math.floor(absOffset / state.rowWidth) * state.rowWidth, true);
  } else if (absOffset >= viewEnd) {
    const targetRow = Math.floor(absOffset / state.rowWidth);
    scrollToOffset(Math.max(0, targetRow - visRows + 1) * state.rowWidth, true);
  } else {
    selectHexByte(absOffset, state.selLength);
  }
}

function jumpTo(offset, length = 1) {
  const totalSize = getTotalSize();
  if (totalSize <= 0) return;
  const clamped = Math.max(0, Math.min(offset, totalSize - 1));
  const jumpInput = document.getElementById('jump-input');
  if (jumpInput) jumpInput.value = toHex(clamped, 4);

  setSelectionAbs(clamped, length);
  const visRows = getVisibleRowCount();
  const visBytes = visRows * state.rowWidth;
  if (clamped >= state.viewTopOffset && clamped < state.viewTopOffset + visBytes &&
      isRangeInChunk(state.viewTopOffset, state.viewTopOffset + visBytes)) {
    selectHexByte(clamped, length);
  } else {
    scrollToOffset(Math.max(0, Math.floor(clamped / state.rowWidth) - 3) * state.rowWidth, true);
  }
}

function jumpToHexDiff(dir) {
  const regions = state.diffSummary?.regions || [];
  if (regions.length === 0) return;
  const curAbs = state.selStartAbs;
  let target = null;
  if (dir > 0) {
    target = regions.find((r) => r.offset > curAbs) || regions[0];
  } else {
    for (let i = regions.length - 1; i >= 0; i--) {
      if (regions[i].offset < curAbs) {
        target = regions[i];
        break;
      }
    }
    if (!target) target = regions[regions.length - 1];
  }
  if (target) jumpTo(target.offset, Math.max(1, target.length));
}

function populateSchemaOverlaySelect() {
  const sel = document.getElementById('hex-schema-overlay');
  if (!sel) return;
  const currentVal = state.schemaOverlayId || '';
  sel.innerHTML = '<option value="">Schema: None</option>';
  for (const s of schemas || []) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${s.name} (${s.mode})`;
    sel.appendChild(opt);
  }
  if (currentVal && [...sel.options].some((o) => o.value === currentVal)) {
    sel.value = currentVal;
  }
}

const nav = {scrollToOffset, ensureCursorVisible, jumpTo, jumpToHexDiff};
const handleKeyDown = createKeyDownHandler(nav);

B.modes.hexEditor = {
  init() {
    loadPersistedSettings();
    const ui = getUiState();

    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = String(v);
    };
    setVal('hex-row-width', state.rowWidth);
    setVal('hex-group-size', state.groupSize);
    setVal('hex-schema-offset', toHex(state.schemaOverlayOffset, 4));
    populateSchemaOverlaySelect();

    B.hexJumpTo = jumpTo;
    wireEvents(nav);
    const savedInspector = ui.hexInspectorOpen;
    setInspectorVisible(savedInspector === undefined ? true : Boolean(savedInspector));
    renderHashes();

    if (typeof ui.hexOffset === 'number' && ui.hexOffset > 0) {
      state.viewTopOffset = ui.hexOffset;
    }
    updateHexEditControls();
    scrollToOffset(state.viewTopOffset, true);
  },
  jumpTo,
  onActivate() {
    renderHexChunk();
  },
  onZoomChange() {
    renderHexChunk();
  },
  onSave() {
    const canSaveScratch = report.sourceKind === 'scratchpad' && (report.fileSize || 0) > 0;
    if (!state.isDirty && !canSaveScratch) return false;
    vscode.postMessage({type: 'saveBinaryInPlace', viewOffset: state.viewTopOffset || 0, viewLength: 4096});
    return true;
  },
  getStatusPill() {
    if (!state.hexEditMode && !state.isDirty) return {visible: false};
    const modeLabel = state.hexInputMode === 'text' ? 'Text' : 'Hex';
    return {
      visible: true,
      text: state.hexEditMode ? `Edit (${modeLabel}${state.isDirty ? ' · Mod' : ''})` : 'Modified',
      dirty: true
    };
  },
  isTextInputActive() {
    return state.hexEditMode && state.hexInputMode === 'text';
  },
  handleKeyDown,
  handleMessage(msg) {
    if (msg.type === 'hexPageData' && msg.chunk) {
      state.currentHexChunk = msg.chunk;
      if (msg.chunk.totalSize !== undefined) report.fileSize = msg.chunk.totalSize;
      if (msg.formattedSize) {
        const szEl = document.getElementById('hex-status-size');
        if (szEl) szEl.textContent = msg.formattedSize;
      }
      if (msg.isDirty !== undefined) state.isDirty = Boolean(msg.isDirty);
      if (msg.canUndo !== undefined) state.canUndo = Boolean(msg.canUndo);
      if (msg.canRedo !== undefined) state.canRedo = Boolean(msg.canRedo);
      state.currentBaselineBytes = Array.isArray(msg.baselineBytes) ? msg.baselineBytes : null;
      updateHexEditControls();
      renderHexChunk();
      return true;
    }
    if (msg.type === 'hexDocUpdated' && msg.chunk) {
      state.currentHexChunk = msg.chunk;
      if (msg.totalSize !== undefined) report.fileSize = msg.totalSize;
      if (msg.formattedSize) {
        const szEl = document.getElementById('hex-status-size');
        if (szEl) szEl.textContent = msg.formattedSize;
      }
      state.isDirty = Boolean(msg.isDirty);
      state.canUndo = Boolean(msg.canUndo);
      state.canRedo = Boolean(msg.canRedo);
      state.currentBaselineBytes = Array.isArray(msg.baselineBytes) ? msg.baselineBytes : null;
      if (msg.diffSummary !== undefined) {
        state.diffSummary = msg.diffSummary;
        updateHexDiffBar();
      }
      if (msg.changed) {
        state.searchMatches = [];
        state.searchKey = '';
        state.activeSearchOffset = null;
      }
      if (msg.selectOffset !== undefined) {
        setSelectionAbs(msg.selectOffset, msg.selectLength || 1);
      }
      updateHexEditControls();
      ensureCursorVisible(state.selStartAbs);
      renderHexChunk();
      if ((msg.op === 'undo' || msg.op === 'redo' || msg.op === 'revert' || msg.op === 'save') && msg.changed) {
        showToast?.(msg.actionLabel, 'info', 1500);
      }
      return true;
    }
    if (msg.type === 'blockRangeResult') {
      const text = formatSelectionAs(msg.bytes || [], msg.format || 'hex', msg.startOffset || 0);
      copyWithFeedback(text);
      return true;
    }
    if (msg.type === 'schemasLoaded') {
      populateSchemaOverlaySelect();
      if (state.schemaOverlayId && Array.isArray(msg.schemas) &&
          msg.schemas.some((s) => s.id === state.schemaOverlayId)) {
        renderHexChunk();
      }
      return false;
    }
    if (msg.type === 'findInBinaryResult' && msg.result) {
      const res = msg.result;
      if (Array.isArray(res.matches)) {
        state.searchMatches = res.matches.map((off) => ({offset: off, length: res.length || 1}));
        if (res.matches.length > 0) {
          const hit = findAdjacentSearchMatch(state.pendingSearchDirection || 'next', true) || state.searchMatches[0];
          state.activeSearchOffset = hit.offset;
          renderHexChunk();
          jumpTo(hit.offset, hit.length);
          showToast?.(`Found ${res.totalCount}${res.truncated ? '+' : ''} matches`, 'ok', 2000);
        } else {
          state.searchKey = '';
          state.activeSearchOffset = null;
          renderHexChunk();
          showToast?.('Pattern not found', 'warn');
        }
        return true;
      }
      if (res.found) {
        state.searchMatches = [{offset: res.offset, length: res.length || 1}];
        state.activeSearchOffset = res.offset;
        jumpTo(res.offset, res.length || 1);
      } else {
        showToast?.('Pattern not found', 'warn');
        const findBtn = document.getElementById('btn-hex-find');
        if (findBtn) {
          const orig = findBtn.dataset.origLabel || findBtn.textContent;
          findBtn.dataset.origLabel = orig;
          findBtn.textContent = 'Not found';
          clearTimeout(findBtn._nfTimer);
          findBtn._nfTimer = setTimeout(() => { findBtn.textContent = orig; }, 1200);
        }
      }
      return true;
    }
    if (msg.type === 'workingCopySynced') {
      if (msg.diffSummary !== undefined) {
        state.diffSummary = msg.diffSummary;
        updateHexDiffBar();
      }
      return false;
    }
    if (msg.type === 'baselineLoaded' || msg.type === 'baselineCleared') {
      if (msg.type === 'baselineCleared') {
        state.currentBaselineBytes = null;
        state.diffSummary = null;
      } else {
        state.diffSummary = msg.diffSummary || null;
      }
      updateHexDiffBar();
      scrollToOffset(state.viewTopOffset, true);
      return false;
    }
    return false;
  }
};
})(window.Binsight);
