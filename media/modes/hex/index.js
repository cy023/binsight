(function(B) {
const {vscode, report, schemas, getSchemaById, SCHEMA_MODE_TARGETS, openSchemaInTab, parseAddressInput, toHex, getUiState, patchUiState, showToast, copyWithFeedback} = B;
const {state, getTotalSize, getByteAtAbs, setSelectionAbs, isRangeInChunk, loadPersistedSettings} = B.hexState;
const {parseClipboardBytes, formatSelectionAs, parseJumpOrRangeExpression} = B.hexCodec;
const {
  getVisibleRowCount,
  getMaxTopOffset,
  updateHexDiffBar,
  updateHexEditControls,
  renderHexChunk,
  selectHexByte,
  renderHexInspector,
  setInspectorVisible,
  renderHashes
} = B.hexRender;
const {
  ensureEditMode,
  postHexEditOp,
  writeBytesAtCursor,
  deleteAtCursor,
  performUndo,
  performRedo,
  revertAllEdits,
  saveInPlace,
  copySelection,
  editInspectorValue,
  findAdjacentSearchMatch,
  triggerFind
} = B.hexActions;

let windowFetchTimer = null;
let persistOffsetTimer = null;

function requestWindowAround(targetOffset, immediate = false) {
  const winStart = Math.max(0, Math.floor(Math.max(0, targetOffset - 4096) / state.rowWidth) * state.rowWidth);
  const send = () => {
    vscode.postMessage({type: 'loadHexPage', offset: winStart, length: state.windowSize || 16384});
  };
  clearTimeout(windowFetchTimer);
  if (immediate) {
    send();
  } else {
    windowFetchTimer = setTimeout(send, 24);
  }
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
    const targetRow = Math.floor(absOffset / state.rowWidth);
    scrollToOffset(targetRow * state.rowWidth, true);
  } else if (absOffset >= viewEnd) {
    const targetRow = Math.floor(absOffset / state.rowWidth);
    const topRow = Math.max(0, targetRow - visRows + 1);
    scrollToOffset(topRow * state.rowWidth, true);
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
    const targetRow = Math.max(0, Math.floor(clamped / state.rowWidth) - 3);
    scrollToOffset(targetRow * state.rowWidth, true);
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

function hideContextMenu() {
  document.getElementById('hex-context-menu')?.classList.add('hidden');
}

function showContextMenu(x, y) {
  const menu = document.getElementById('hex-context-menu');
  if (!menu) return;
  const copyLbl = document.getElementById('hex-ctx-copy-label');
  if (copyLbl) copyLbl.textContent = state.hexInputMode === 'text' ? 'Copy ASCII' : 'Copy Hex';
  for (const act of ['paste', 'delete']) {
    const btn = menu.querySelector(`[data-hex-act="${act}"]`);
    if (btn) {
      btn.disabled = !state.hexEditMode;
      btn.title = state.hexEditMode ? '' : 'Read-Only mode — click Read-Only or press Insert to edit';
    }
  }
  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  const maxX = Math.max(8, window.innerWidth - rect.width - 8);
  const maxY = Math.max(8, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.min(x, maxX)}px`;
  menu.style.top = `${Math.min(y, maxY)}px`;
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

function wireScrollbar() {
  const track = document.getElementById('hex-scrollbar');
  const thumb = document.getElementById('hex-scrollbar-thumb');
  if (!track || !thumb) return;

  let dragging = false;
  let dragStartY = 0;
  let dragStartTopPx = 0;

  const jumpFromClientY = (clientY) => {
    const rect = track.getBoundingClientRect();
    const thumbH = thumb.offsetHeight || 24;
    const usable = Math.max(1, rect.height - thumbH);
    const rel = Math.max(0, Math.min(1, (clientY - rect.top - thumbH / 2) / usable));
    scrollToOffset(Math.round(rel * getMaxTopOffset()));
  };

  track.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (e.target === thumb) {
      dragging = true;
      dragStartY = e.clientY;
      dragStartTopPx = parseFloat(thumb.style.top) || 0;
      thumb.classList.add('dragging');
    } else {
      jumpFromClientY(e.clientY);
    }
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const rect = track.getBoundingClientRect();
    const thumbH = thumb.offsetHeight || 24;
    const usable = Math.max(1, rect.height - thumbH);
    const nextPx = Math.max(0, Math.min(usable, dragStartTopPx + (e.clientY - dragStartY)));
    scrollToOffset(Math.round((nextPx / usable) * getMaxTopOffset()));
  });

  window.addEventListener('mouseup', () => {
    if (dragging) {
      dragging = false;
      thumb.classList.remove('dragging');
    }
  });
}

function applyEditModeChoice(val) {
  state.hexEditMode = val === 'edit';
  state.pendingHighNibble = null;
  updateHexEditControls();
}

const onEl = (id, ev, fn, opts) => document.getElementById(id)?.addEventListener(ev, fn, opts);

function wireHoverSync(hexRowsEl) {
  let lastHoverAbs = null;
  const clearHoverSync = () => {
    if (lastHoverAbs === null) return;
    hexRowsEl?.querySelectorAll('.hover-sync').forEach((el) => el.classList.remove('hover-sync'));
    lastHoverAbs = null;
  };
  hexRowsEl?.addEventListener('mouseover', (e) => {
    const cell = e.target.closest('.hb[data-abs], .ab[data-abs]');
    const abs = cell ? cell.dataset.abs : null;
    if (abs === lastHoverAbs) return;
    clearHoverSync();
    if (abs !== null) {
      lastHoverAbs = abs;
      hexRowsEl.querySelectorAll(`[data-abs="${abs}"]`).forEach((el) => el.classList.add('hover-sync'));
    }
  });
  hexRowsEl?.addEventListener('mouseleave', clearHoverSync);
}

function wireInspectorEvents() {
  onEl('btn-toggle-inspector', 'click', () => {
    const pane = document.getElementById('hex-inspector');
    setInspectorVisible(pane ? pane.classList.contains('hidden') : true);
  });
  onEl('hex-inspector-endian', 'change', renderHexInspector);

  const inspectorBody = document.getElementById('hex-inspector-body');
  inspectorBody?.addEventListener('click', (e) => {
    if (e.target.closest('input')) return;
    const val = e.target.closest('.inspector-row[data-copy-val]')?.dataset.copyVal;
    if (val && val !== '—') copyWithFeedback(val);
  });
  inspectorBody?.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.inspector-row.editable');
    if (!row || !ensureEditMode()) return;
    const key = row.dataset.key;
    const valEl = row.querySelector('.inspector-val');
    if (!key || !valEl || valEl.querySelector('input')) return;
    const curVal = row.dataset.copyVal || '';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'inspector-inline-input';
    input.value = curVal === '—' ? '' : curVal;
    valEl.textContent = '';
    valEl.appendChild(input);
    input.focus();
    input.select();

    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      if (commit) editInspectorValue(key, input.value);
      renderHexInspector();
    };
    input.addEventListener('keydown', (ke) => {
      if (ke.key === 'Enter' || ke.key === 'Escape') {
        ke.preventDefault();
        finish(ke.key === 'Enter');
      }
      ke.stopPropagation();
    });
    input.addEventListener('blur', () => finish(false));
  });
}

function wireGridMouseAndContextMenu(hexRowsEl) {
  hexRowsEl?.addEventListener('mousedown', (e) => {
    hideContextMenu();
    const target = e.target.closest('[data-abs]');
    if (!target) return;
    if (target.classList.contains('ab')) state.hexInputMode = 'text';
    else if (target.classList.contains('hb')) state.hexInputMode = 'hex';
    state.pendingHighNibble = null;
    updateHexEditControls();

    const absIdx = Number(target.dataset.abs);
    if (e.button === 2) {
      if (absIdx < state.selStartAbs || absIdx >= state.selStartAbs + state.selLength) selectHexByte(absIdx, 1);
      return;
    }
    if (e.shiftKey) {
      selectHexByte(Math.min(state.selStartAbs, absIdx), Math.abs(absIdx - state.selStartAbs) + 1);
    } else {
      state.dragAnchorAbs = absIdx;
      selectHexByte(absIdx, 1);
    }
  });
  hexRowsEl?.addEventListener('mouseover', (e) => {
    if (state.dragAnchorAbs === null) return;
    const target = e.target.closest('[data-abs]');
    if (!target) return;
    const absIdx = Number(target.dataset.abs);
    selectHexByte(Math.min(state.dragAnchorAbs, absIdx), Math.abs(absIdx - state.dragAnchorAbs) + 1);
  });
  window.addEventListener('mouseup', () => { state.dragAnchorAbs = null; });
  hexRowsEl?.addEventListener('contextmenu', (e) => {
    if (!e.target.closest('[data-abs]')) return;
    e.preventDefault();
    showContextMenu(e.clientX, e.clientY);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#hex-context-menu')) hideContextMenu();
  });

  const copyActiveSelection = () => copySelection(state.hexInputMode === 'text' ? 'ascii' : 'hex');

  const CTX_ACTIONS = {
    'copy': copyActiveSelection,
    'paste': async () => {
      try {
        const text = await navigator.clipboard?.readText?.();
        const pastedBytes = parseClipboardBytes(text, state.hexInputMode);
        if (pastedBytes.length > 0) {
          state.pendingHighNibble = null;
          writeBytesAtCursor(pastedBytes, `Paste ${pastedBytes.length} B`);
          return;
        }
      } catch (_) {}
      showToast?.('Press Ctrl+V to paste bytes at cursor', 'info', 1800);
    },
    'delete': () => deleteAtCursor(state.selLength)
  };
  onEl('hex-context-menu', 'click', (e) => {
    const item = e.target.closest('[data-hex-act]');
    if (!item || item.disabled) return;
    hideContextMenu();
    CTX_ACTIONS[item.dataset.hexAct]?.();
  });
}

function wireToolbarControls() {
  const updateOpenSchemaTabButton = () => {
    const btn = document.getElementById('btn-hex-open-schema-tab');
    if (!btn) return;
    const sch = state.schemaOverlayId ? getSchemaById?.(state.schemaOverlayId) : null;
    const target = sch ? SCHEMA_MODE_TARGETS?.[sch.mode] : null;
    btn.disabled = !target;
    btn.textContent = target ? `Open in ${target.label} ↗` : 'Open in Tab ↗';
    btn.title = target
      ? `Decode ${sch.name} at ${toHex(state.schemaOverlayOffset || 0, 4)} in ${target.label}`
      : 'Select a Schema first to open its decoder tab';
  };

  onEl('hex-prev-diff', 'click', () => jumpToHexDiff(-1));
  onEl('hex-next-diff', 'click', () => jumpToHexDiff(1));
  onEl('btn-hex-edit-toggle', 'click', () => applyEditModeChoice(state.hexEditMode ? 'readonly' : 'edit'));
  onEl('hex-undo-btn', 'click', performUndo);
  onEl('hex-redo-btn', 'click', performRedo);
  onEl('hex-banner-revert', 'click', revertAllEdits);
  onEl('hex-banner-save-inplace', 'click', saveInPlace);
  onEl('hex-banner-save', 'click', () => {
    if (state.isDirty) vscode.postMessage({type: 'savePatchedBinaryAsNew', patches: []});
  });
  onEl('hex-schema-overlay', 'change', (e) => {
    state.schemaOverlayId = e.target.value || '';
    patchUiState({hexSchemaOverlayId: state.schemaOverlayId});
    updateOpenSchemaTabButton();
    renderHexChunk();
  });
  onEl('hex-schema-offset', 'change', (e) => {
    const parsed = parseAddressInput(e.target.value, 0);
    state.schemaOverlayOffset = parsed !== null ? parsed : 0;
    patchUiState({hexSchemaOverlayOffset: state.schemaOverlayOffset});
    updateOpenSchemaTabButton();
    renderHexChunk();
  });
  onEl('btn-hex-open-schema-tab', 'click', (e) => {
    if (!state.schemaOverlayId) return;
    e.currentTarget.closest('details.cmd-more')?.removeAttribute('open');
    openSchemaInTab?.(state.schemaOverlayId, state.schemaOverlayOffset || 0);
  });
  updateOpenSchemaTabButton();

  onEl('hex-status-sel', 'click', focusRangePrompt);

  onEl('hex-row-width', 'change', (e) => {
    const val = Math.max(1, Math.min(128, parseInt(e.target.value, 10) || 16));
    e.target.value = String(val);
    state.rowWidth = val;
    patchUiState({hexRowWidth: val});
    scrollToOffset(state.viewTopOffset);
  });
  onEl('hex-group-size', 'change', (e) => {
    const val = [1, 2, 4, 8].includes(Number(e.target.value)) ? Number(e.target.value) : 1;
    state.groupSize = val;
    patchUiState({hexGroupSize: val});
    renderHexChunk();
  });

  const handleJump = () => {
    const raw = document.getElementById('jump-input')?.value;
    const res = parseJumpOrRangeExpression(raw, state.selStartAbs, getTotalSize());
    if (!res) {
      showToast?.('Use 0x100, +32, 50%, 0x100..0x1FF, or 0x100+256', 'warn', 2000);
      return;
    }
    jumpTo(res.start, res.length);
    if (res.isRange) {
      showToast?.(`Selected ${res.length.toLocaleString()} B (${toHex(res.start, 4)}..${toHex(res.start + res.length - 1, 4)})`, 'ok', 1800);
    }
  };
  onEl('btn-jump', 'click', handleJump);
  onEl('jump-input', 'keydown', (e) => { if (e.key === 'Enter') handleJump(); });
  onEl('btn-hex-find', 'click', (e) => triggerFind(e.shiftKey ? 'prev' : 'next'));
  onEl('hex-find-input', 'keydown', (e) => { if (e.key === 'Enter') triggerFind(e.shiftKey ? 'prev' : 'next'); });
}

function wireEvents() {
  wireScrollbar();
  const hexRowsEl = document.getElementById('hex-rows');
  wireHoverSync(hexRowsEl);
  hexRowsEl?.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) < 1) return;
    e.preventDefault();
    scrollToOffset(state.viewTopOffset + Math.sign(e.deltaY) * 3 * state.rowWidth);
  }, {passive: false});
  window.addEventListener('resize', () => {
    if (B.getActiveTabId?.() === 'tab-hex') renderHexChunk();
  });
  wireInspectorEvents();
  wireGridMouseAndContextMenu(hexRowsEl);
  wireToolbarControls();

  document.addEventListener('paste', (e) => {
    if (B.getActiveTabId?.() !== 'tab-hex') return;
    const activeEl = document.activeElement;
    if (activeEl && (['INPUT', 'SELECT', 'TEXTAREA'].includes(activeEl.tagName) || activeEl.isContentEditable)) return;
    const pastedBytes = parseClipboardBytes(e.clipboardData?.getData('text'), state.hexInputMode);
    if (pastedBytes.length === 0) return;
    e.preventDefault();
    state.pendingHighNibble = null;
    writeBytesAtCursor(pastedBytes, `Paste ${pastedBytes.length} B`);
  });
}

function handleHexTyping(e) {
  if (!state.hexEditMode || e.ctrlKey || e.metaKey || e.altKey) return false;
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    state.pendingHighNibble = null;
    if (e.key === 'Delete') deleteAtCursor(state.selLength);
    else if (state.selStartAbs > 0) deleteAtCursor(1, state.selStartAbs - 1);
    return true;
  }
  if (state.hexInputMode === 'text' && e.key.length === 1) {
    e.preventDefault();
    const absOffset = state.selStartAbs;
    postHexEditOp({op: 'overwrite', offset: absOffset, bytes: [e.key.charCodeAt(0) & 0xff], label: 'Text Input', selectOffset: absOffset + 1, selectLength: 1});
    return true;
  }
  if (state.hexInputMode === 'hex' && /^[0-9a-fA-F]$/.test(e.key)) {
    e.preventDefault();
    const nib = parseInt(e.key, 16);
    const curByte = getByteAtAbs(state.selStartAbs) ?? 0;
    const isHigh = state.pendingHighNibble === null;
    const nextVal = isHigh ? ((nib << 4) | (curByte & 0x0f)) : ((state.pendingHighNibble << 4) | nib);
    state.pendingHighNibble = isHigh ? nib : null;
    postHexEditOp({
      op: 'overwrite',
      offset: state.selStartAbs,
      bytes: [nextVal],
      label: isHigh ? 'Hex Nibble' : 'Hex Byte',
      selectOffset: isHigh ? state.selStartAbs : state.selStartAbs + 1,
      selectLength: 1
    });
    return true;
  }
  return false;
}

function focusRangePrompt() {
  const inp = document.getElementById('jump-input');
  if (!inp) return;
  inp.value = `${toHex(state.selStartAbs, 4)}+`;
  inp.focus();
  inp.setSelectionRange?.(inp.value.length, inp.value.length);
}

const CTRL_KEY_ACTIONS = {
  s: () => saveInPlace(),
  z: (e) => (e.shiftKey ? performRedo() : performUndo()),
  y: () => performRedo(),
  c: () => copySelection(state.hexInputMode === 'text' ? 'ascii' : 'hex'),
  a: () => { const n = getTotalSize(); if (n > 0) selectHexByte(0, n); },
  g: (e) => {
    if (e.shiftKey) focusRangePrompt();
    else { const inp = document.getElementById('jump-input'); inp?.focus(); inp?.select?.(); }
  }
};

function handleKeyDown(e) {
  const keyLower = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && !e.altKey && CTRL_KEY_ACTIONS[keyLower]) {
    e.preventDefault();
    CTRL_KEY_ACTIONS[keyLower](e);
    return;
  }
  if (e.key === 'F3') { e.preventDefault(); triggerFind(e.shiftKey ? 'prev' : 'next'); return; }
  if (handleHexTyping(e)) return;

  const noMod = !e.ctrlKey && !e.metaKey && !e.altKey;
  if (noMod && e.key === 'Tab') {
    e.preventDefault();
    state.hexInputMode = state.hexInputMode === 'hex' ? 'text' : 'hex';
    state.pendingHighNibble = null;
    updateHexEditControls();
    return;
  }
  if (noMod && e.key === 'Insert') { e.preventDefault(); applyEditModeChoice(state.hexEditMode ? 'readonly' : 'edit'); return; }
  if (noMod && keyLower === 'i') { e.preventDefault(); document.getElementById('btn-toggle-inspector')?.click(); return; }
  if (noMod && keyLower === 'c') { e.preventDefault(); copySelection(state.hexInputMode === 'text' ? 'ascii' : 'hex'); return; }

  const pageStep = getVisibleRowCount() * state.rowWidth;
  if (e.key === 'PageUp' || e.key === 'PageDown') {
    e.preventDefault();
    scrollToOffset(state.viewTopOffset + (e.key === 'PageUp' ? -pageStep : pageStep));
    return;
  }
  if (e.key === 'Home' || e.key === 'End') {
    e.preventDefault();
    const totalSize = getTotalSize();
    if (e.ctrlKey) jumpTo(e.key === 'Home' ? 0 : Math.max(0, totalSize - 1), 1);
    else {
      const target = e.key === 'Home'
        ? Math.floor(state.selStartAbs / state.rowWidth) * state.rowWidth
        : Math.min(totalSize - 1, (Math.floor(state.selStartAbs / state.rowWidth) + 1) * state.rowWidth - 1);
      ensureCursorVisible(target);
    }
    return;
  }

  const delta = {ArrowLeft: -1, ArrowRight: 1, ArrowUp: -state.rowWidth, ArrowDown: state.rowWidth}[e.key];
  if (!delta) return;
  e.preventDefault();
  state.pendingHighNibble = null;
  const maxIdx = Math.max(0, getTotalSize() - 1);
  if (e.shiftKey) {
    const nextAbs = Math.max(0, Math.min(state.selStartAbs + state.selLength - 1 + delta, maxIdx));
    setSelectionAbs(Math.min(state.selStartAbs, nextAbs), Math.abs(nextAbs - state.selStartAbs) + 1);
    ensureCursorVisible(nextAbs);
  } else {
    const nextAbs = Math.max(0, Math.min(state.selStartAbs + delta, maxIdx));
    setSelectionAbs(nextAbs, 1);
    ensureCursorVisible(nextAbs);
  }
}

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
    wireEvents();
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
          findBtn._nfTimer = setTimeout(() => {
            findBtn.textContent = orig;
          }, 1200);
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
