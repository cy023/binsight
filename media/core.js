(function() {
const vscode = acquireVsCodeApi();
const report = window.__BINSIGHT_DATA__;
const schemas = (report.schemas || []).slice();
const discoveredLayouts = (report.layouts || []).slice();

const defaultSchema = schemas[0] ||
    {id: 'empty', name: 'EMPTY', endianness: 'little', baseAddress: 0, byteSpan: 16, groups: [], registers: []};

function getSchemaById(schemaId) {
  return schemas.find((s) => s.id === schemaId) || schemas[0] || defaultSchema;
}

function mergeSchemas(incoming) {
  if (!Array.isArray(incoming) || incoming.length === 0) return false;
  for (const newSch of incoming) {
    if (!newSch || !newSch.id) continue;
    const idx = schemas.findIndex((s) => s.id === newSch.id);
    if (idx >= 0) schemas[idx] = newSch;
    else schemas.unshift(newSch);
  }
  return true;
}

function updateBaselineHud(baselineFileName) {
  const baseChip = document.getElementById('baseline-chip');
  const clearBaseBtn = document.getElementById('btn-clear-baseline');
  if (baselineFileName) {
    if (baseChip) {
      baseChip.textContent = `DIFF: ${baselineFileName}`;
      baseChip.classList.remove('hidden');
      baseChip.classList.add('diff-active');
    }
    clearBaseBtn?.classList.remove('hidden');
  } else {
    baseChip?.classList.add('hidden');
    clearBaseBtn?.classList.add('hidden');
  }
}

function getActiveMode() {
  const modeKey = TAB_TO_MODE[activeTabId];
  return (modeKey && window.Binsight?.modes?.[modeKey]) || null;
}

function syncModeStatusPill() {
  const statusPill = document.getElementById('pill-mode-status');
  if (!statusPill) return;
  const info = getActiveMode()?.getStatusPill?.();
  if (!info || !info.visible) {
    statusPill.classList.add('hidden');
    return;
  }
  statusPill.classList.remove('hidden');
  statusPill.textContent = info.text || '';
  statusPill.classList.toggle('dirty', Boolean(info.dirty));
}

function handleGlobalMessage(msg) {
  if (!msg || !msg.type) return;
  if (msg.type === 'schemasLoaded') {
    mergeSchemas(msg.schemas);
  } else if (msg.type === 'layoutProfileHydrated') {
    mergeSchemas(msg.extraSchemas);
  } else if (msg.type === 'baselineLoaded') {
    updateBaselineHud(msg.baselineFileName || 'Baseline');
  } else if (msg.type === 'baselineCleared') {
    updateBaselineHud(null);
  }
}

function parseAddressInput(raw, fallback = 0) {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  const parsed = s.toLowerCase().startsWith('0x') ? parseInt(s, 16) : parseInt(s, 10);
  return Number.isNaN(parsed) ? fallback : Math.max(0, parsed);
}

function toHex(num, pad = 2) {
  return '0x' + Number(num || 0).toString(16).toUpperCase().padStart(pad, '0');
}

function escapeHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function getUiState() {
  try {
    return vscode.getState() || {};
  } catch {
    return {};
  }
}

function patchUiState(partial) {
  try {
    const next = {...getUiState(), ...partial};
    vscode.setState(next);
    return next;
  } catch {
    return {};
  }
}

function restoreSelectOption(selectEl, savedValue) {
  if (!selectEl || !savedValue) return false;
  if (![...selectEl.options].some((o) => o.value === savedValue)) return false;
  const changed = selectEl.value !== savedValue;
  selectEl.value = savedValue;
  return changed;
}

function showToast(message, type = 'info', durationMs = 2400) {
  const container = document.getElementById('toast-container');
  if (!container || !message) return;
  const el = document.createElement('div');
  el.className = `toast-item toast-${type}`;
  el.textContent = String(message);
  container.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 200);
  }, durationMs);
}

function copyWithFeedback(text, btnEl) {
  if (text === undefined || text === null) return;
  vscode.postMessage({type: 'copyText', text: String(text)});
  showToast('Copied to clipboard', 'ok', 1600);
  if (btnEl) {
    const orig = btnEl.dataset.origLabel || btnEl.textContent;
    btnEl.dataset.origLabel = orig;
    btnEl.textContent = 'Copied!';
    clearTimeout(btnEl._copyTimer);
    btnEl._copyTimer = setTimeout(() => {
      btnEl.textContent = orig;
    }, 1200);
  }
}

const tabButtons = document.querySelectorAll('.tab-btn');
const tabPanels = document.querySelectorAll('.tab-panel');
let activeTabId = 'tab-registers';
function switchTab(targetId) {
  activeTabId = targetId;
  patchUiState({activeTab: targetId});
  tabButtons.forEach((btn) => {
    const isMatch = btn.dataset.tab === targetId;
    btn.classList.toggle('active', isMatch);
    btn.setAttribute('aria-selected', isMatch ? 'true' : 'false');
  });
  tabPanels.forEach((panel) => panel.classList.toggle('active', panel.id === targetId));
  const modeKey = TAB_TO_MODE[targetId];
  const modeObj = modeKey && window.Binsight?.modes?.[modeKey];
  if (modeObj && typeof modeObj.onActivate === 'function') {
    modeObj.onActivate();
  }
  syncModeStatusPill();
  if (modeKey) {
    vscode.postMessage({type: 'activeTabChanged', mode: modeKey});
  }
}

function setTabDirty(tabId, isDirty) {
  const btn = document.querySelector(`.tab-btn[data-tab="${tabId}"]`);
  if (btn) btn.classList.toggle('dirty', Boolean(isDirty));
}
tabButtons.forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));

let lastJumpOriginTab = null;

function jumpToHex(offset, length = 1) {
  const numOff = Number(offset);
  if (!Number.isFinite(numOff) || numOff < 0) return;
  if (activeTabId && activeTabId !== 'tab-hex') {
    lastJumpOriginTab = activeTabId;
    const originBtn = document.querySelector(`.tab-btn[data-tab="${activeTabId}"]`);
    const backBtn = document.getElementById('btn-jump-back');
    if (backBtn) {
      backBtn.textContent = `↩ ${originBtn ? originBtn.textContent.trim() : 'Back'}`;
      backBtn.classList.remove('hidden');
    }
  }
  switchTab('tab-hex');
  const hexMode = window.Binsight?.modes?.hexEditor;
  if (hexMode && typeof hexMode.jumpTo === 'function') {
    hexMode.jumpTo(numOff, Math.max(1, Number(length) || 1));
  }
}

document.getElementById('btn-jump-back')?.addEventListener('click', () => {
  if (lastJumpOriginTab) {
    const target = lastJumpOriginTab;
    lastJumpOriginTab = null;
    document.getElementById('btn-jump-back')?.classList.add('hidden');
    switchTab(target);
  }
});

document.addEventListener('click', (e) => {
  // Auto-close open toolbar dropdowns when clicking outside or clicking an action button inside
  document.querySelectorAll('details.cmd-more[open]').forEach((det) => {
    const clickedMenuAction = e.target.closest('.cmd-more-menu .btn') && !e.target.closest('.hud-zoom-row');
    if (!det.contains(e.target) || clickedMenuAction) {
      det.removeAttribute('open');
    }
  });

  const jumpEl = e.target.closest('[data-jump-file-offset]');
  if (jumpEl) {
    const off = Number(jumpEl.dataset.jumpFileOffset);
    const len = Number(jumpEl.dataset.jumpLength) || 1;
    jumpToHex(off, len);
  }
});

const TAB_ORDER = ['tab-hex', 'tab-struct-view', 'tab-record-trace', 'tab-protocol-analyze', 'tab-registers'];
const TAB_SEARCH_INPUT = {
  'tab-registers': 'reg-search',
  'tab-struct-view': 'sl-search',
  'tab-record-trace': 'rs-block-input',
  'tab-protocol-analyze': 'proto-entry-input',
  'tab-hex': 'jump-input'
};
const TAB_TO_MODE = {
  'tab-registers': 'registers',
  'tab-struct-view': 'structView',
  'tab-record-trace': 'recordTrace',
  'tab-protocol-analyze': 'protocolAnalyze',
  'tab-hex': 'hexEditor'
};

const shortcutModal = document.getElementById('shortcut-modal');
function toggleShortcutModal(forceOpen) {
  if (!shortcutModal) return;
  const open = typeof forceOpen === 'boolean' ? forceOpen : shortcutModal.classList.contains('hidden');
  shortcutModal.classList.toggle('hidden', !open);
}
document.getElementById('btn-shortcuts')?.addEventListener('click', () => toggleShortcutModal(true));
document.getElementById('btn-shortcuts-menu')?.addEventListener('click', () => toggleShortcutModal(true));
document.getElementById('btn-shortcut-close')?.addEventListener('click', () => toggleShortcutModal(false));
shortcutModal?.addEventListener('click', (e) => {
  if (e.target === shortcutModal) toggleShortcutModal(false);
});

document.addEventListener('keydown', (e) => {
  const pasteModal = document.getElementById('paste-hex-modal');
  if (pasteModal && !pasteModal.classList.contains('hidden')) {
    if (e.key === 'Escape') {
      pasteModal.classList.add('hidden');
      e.preventDefault();
    }
    return;
  }

  if (shortcutModal && !shortcutModal.classList.contains('hidden')) {
    if (e.key === 'Escape' || e.key === '?') {
      toggleShortcutModal(false);
      e.preventDefault();
    }
    return;
  }

  const activeEl = document.activeElement;
  const isEditing = activeEl &&
      (activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT' || activeEl.tagName === 'TEXTAREA' ||
       activeEl.isContentEditable);

  if (e.key === 'Escape') {
    document.querySelectorAll('details.cmd-more[open]').forEach((det) => det.removeAttribute('open'));
    if (isEditing) {
      activeEl.blur();
      e.preventDefault();
      return;
    }
  }

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    const inputId = TAB_SEARCH_INPUT[activeTabId];
    const inputEl = inputId && document.getElementById(inputId);
    if (inputEl) {
      e.preventDefault();
      inputEl.focus();
      inputEl.select?.();
    }
    return;
  }

  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
    if (getActiveMode()?.onSave?.()) {
      e.preventDefault();
      return;
    }
    const canSaveScratch = report.sourceKind === 'scratchpad' && (report.fileSize || 0) > 0;
    if (canSaveScratch) {
      e.preventDefault();
      vscode.postMessage({type: 'saveBinaryInPlace', viewOffset: 0, viewLength: 4096});
      return;
    }
  }

  if (isEditing) return;

  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'v') {
    e.preventDefault();
    window.Binsight?.openPasteHexModal?.();
    return;
  }

  const modeObj = getActiveMode();
  if (modeObj?.isTextInputActive?.() && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    modeObj.handleKeyDown(e);
    return;
  }

  if (e.key === '?') {
    e.preventDefault();
    toggleShortcutModal(true);
    return;
  }

  if (e.key === '/') {
    const inputId = TAB_SEARCH_INPUT[activeTabId];
    const inputEl = inputId && document.getElementById(inputId);
    if (inputEl) {
      e.preventDefault();
      inputEl.focus();
      inputEl.select?.();
    }
    return;
  }

  if (e.altKey && e.key === 'ArrowLeft' && activeTabId === 'tab-hex' && lastJumpOriginTab) {
    e.preventDefault();
    document.getElementById('btn-jump-back')?.click();
    return;
  }

  if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key >= '1' && e.key <= '5') {
    const targetTab = TAB_ORDER[Number(e.key) - 1];
    if (targetTab) {
      e.preventDefault();
      switchTab(targetTab);
    }
    return;
  }

  if (modeObj && typeof modeObj.handleKeyDown === 'function') {
    modeObj.handleKeyDown(e);
  }
});

const SCHEMA_MODE_TARGETS = {
  'struct-view': {tabId: 'tab-struct-view', modeKey: 'structView', label: 'Struct View'},
  'record-trace': {tabId: 'tab-record-trace', modeKey: 'recordTrace', label: 'Record Trace'},
  'protocol-analyze': {tabId: 'tab-protocol-analyze', modeKey: 'protocolAnalyze', label: 'Protocol Analyze'},
  'registers': {tabId: 'tab-registers', modeKey: 'registers', label: 'Registers'}
};

function openSchemaInTab(schemaId, baseOffset = 0) {
  const sch = schemaId ? schemas.find((s) => s.id === schemaId) : null;
  const target = sch ? SCHEMA_MODE_TARGETS[sch.mode] : null;
  if (!sch || !target) return false;
  window.Binsight?.modes?.[target.modeKey]?.openWithSchema?.(sch.id, baseOffset || 0);
  switchTab(target.tabId);
  return true;
}

const baseB = {
  vscode,
  report,
  schemas,
  discoveredLayouts,
  defaultSchema,
  getSchemaById,
  SCHEMA_MODE_TARGETS,
  openSchemaInTab,
  parseAddressInput,
  toHex,
  escapeHtml,
  switchTab,
  setTabDirty,
  syncModeStatusPill,
  handleGlobalMessage,
  getActiveTabId: () => activeTabId,
  getActiveMode,
  jumpToHex,
  getUiState,
  patchUiState,
  restoreSelectOption,
  copyWithFeedback,
  showToast
};
const uiApi = window.BinsightUi.bindCoreUi(baseB);
window.Binsight = {
  ...baseB,
  ...window.BinsightMath,
  ...window.BinsightProto,
  ...uiApi,
  modes: {}
};
})();
