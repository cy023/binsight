(function() {
function bindCoreUi(B) {
  const {vscode, report, schemas, getSchemaById, escapeHtml, getUiState, patchUiState} = B;

function populateModeSchemaSelect(selectEl, mode, preserveValue = null) {
  if (!selectEl) return;
  const filtered = schemas.filter((s) => s.mode === mode);
  const pool = filtered.length > 0 ? filtered : schemas;
  const preserved = preserveValue && pool.some((s) => s.id === preserveValue) ? preserveValue : null;
  const targetId = preserved || (report.initialMode === mode && report.initialSchemaId ? report.initialSchemaId : pool[0]?.id);
  selectEl.innerHTML = pool.map(
                               (s) => `<option value="${escapeHtml(s.id)}" ${s.id === targetId ? 'selected' : ''}>${
                                   escapeHtml(s.name)}</option>`)
                           .join('');
  if (targetId) selectEl.value = targetId;
}

function populateVariantFilterSelect(selectEl, schemaId, allLabel) {
  if (!selectEl) return;
  const sch = getSchemaById(schemaId);
  const opts = [`<option value="all">${escapeHtml(allLabel)}</option>`];
  for (const [k, v] of Object.entries(sch.variants || {})) {
    opts.push(`<option value="${escapeHtml(k)}">${escapeHtml(k)}: ${escapeHtml(v.name)}</option>`);
  }
  selectEl.innerHTML = opts.join('');
  selectEl.value = 'all';
}

function bindEditSchemaButton(btnId, selectEl, fallbackName) {
  document.getElementById(btnId)?.addEventListener('click', () => {
    const sch = getSchemaById(selectEl?.value);
    vscode.postMessage({
      type: 'openSchemaInEditor',
      schemaFilePath: sch?.filePath || null,
      schemaName: sch?.name || fallbackName,
      sourceText: sch?.sourceText || '{}'
    });
  });
}

function updatePagination(prefix, page, totalPages, infoText) {
  const pageInfo = document.getElementById(`${prefix}-page-info`);
  const prevBtn = document.getElementById(`${prefix}-prev-page`);
  const nextBtn = document.getElementById(`${prefix}-next-page`);
  if (pageInfo) pageInfo.textContent = infoText;
  if (prevBtn) prevBtn.disabled = page <= 0;
  if (nextBtn) nextBtn.disabled = page + 1 >= totalPages;
}

function initSplitResizer(resizerId, cssVarName, fromRight, minPx, maxPx) {
  const resizer = document.getElementById(resizerId);
  if (!resizer || !resizer.parentElement) return;
  const savedWidth = getUiState().splits?.[cssVarName];
  if (typeof savedWidth === 'number' && savedWidth >= minPx) {
    resizer.parentElement.style.setProperty(cssVarName, `${savedWidth}px`);
  }
  let dragging = false;
  let lastWidth = null;
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    resizer.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const rect = resizer.parentElement.getBoundingClientRect();
    const rawWidth = fromRight ? rect.right - e.clientX : e.clientX - rect.left;
    const dynamicMax = Math.max(maxPx, Math.round(rect.width * 0.8));
    const boundedMax = Math.min(dynamicMax, Math.max(minPx, Math.round(rect.width - minPx)));
    lastWidth = Math.max(minPx, Math.min(boundedMax, Math.round(rawWidth)));
    resizer.parentElement.style.setProperty(cssVarName, `${lastWidth}px`);
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    resizer.classList.remove('dragging');
    document.body.style.cursor = '';
    if (lastWidth !== null) {
      const splits = {...(getUiState().splits || {}), [cssVarName]: lastWidth};
      patchUiState({splits});
    }
  });
}

function renderRuleHitsBox(ruleHits) {
  if (!Array.isArray(ruleHits) || ruleHits.length === 0) return '';
  const items =
      ruleHits
          .map(
              (h) => `<div class="rule-hit sev-${escapeHtml(h.severity)}"><strong>[${
                  escapeHtml(
                      h.severity.toUpperCase())}]</strong> ${escapeHtml(h.name)}: ${escapeHtml(h.message)}</div>`)
          .join('');
  return `<div class="rule-hits-box">${items}</div>`;
}

function renderInlineAnomalyBadge(anom) {
  if (!anom || !anom.severity) return '';
  const sev = anom.severity;
  const label = sev === 'error' ? 'ERR' : sev === 'warn' ? 'WARN' : 'INFO';
  const tip = (anom.hits || []).map((h) => `[${h.severity.toUpperCase()}] ${h.name}: ${h.message}`).join('\n');
  return `<span class="anom-pill sev-${escapeHtml(sev)}" title="${escapeHtml(tip)}">${label}</span>`;
}

function updateAnomalyBar(barId, badgeId, counts) {
  const bar = document.getElementById(barId);
  const badge = document.getElementById(badgeId);
  if (!bar || !badge) return;
  const errCnt = counts?.error || 0;
  const warnCnt = counts?.warn || 0;
  if (errCnt + warnCnt > 0) {
    bar.classList.remove('hidden');
    badge.className = `hud-chip ${errCnt > 0 ? 'anomaly-err' : 'anomaly-warn'}`;
    badge.textContent = `${errCnt} Err · ${warnCnt} Warn`;
  } else {
    bar.classList.add('hidden');
  }
}

function findNextAnomalyMatch(anomalies, curGlobalIdx, dir) {
  if (!Array.isArray(anomalies) || anomalies.length === 0) return null;
  if (dir > 0) {
    return anomalies.find((a) => a.matchIdx > curGlobalIdx) || anomalies[0];
  }
  for (let i = anomalies.length - 1; i >= 0; i--) {
    if (anomalies[i].matchIdx < curGlobalIdx) return anomalies[i];
  }
  return anomalies[anomalies.length - 1];
}

(function initUiScaleControl() {
  const rangeEl = document.getElementById('ui-zoom-range');
  const resetBtn = document.getElementById('ui-zoom-reset');
  const minusBtn = document.getElementById('ui-zoom-minus');
  const plusBtn = document.getElementById('ui-zoom-plus');
  const zoomTarget = document.getElementById('main-content');
  if (!rangeEl && !resetBtn) return;

  let currentScale = 1;
  let rafPending = null;
  const clampScale = (val) => {
    const num = Number(val);
    if (!Number.isFinite(num)) return 1;
    return Math.round(Math.max(0.8, Math.min(1.5, num)) * 100) / 100;
  };
  const flushScaleDom = () => {
    rafPending = null;
    if (zoomTarget) {
      zoomTarget.style.zoom = currentScale === 1 ? '' : String(currentScale);
    }
    window.Binsight?.getActiveMode?.()?.onZoomChange?.();
  };
  const applyScale = (val, persist = false, immediate = false) => {
    currentScale = clampScale(val);
    const pct = Math.round(currentScale * 100);
    if (rangeEl) rangeEl.value = String(pct);
    if (resetBtn) resetBtn.textContent = `${pct}%`;
    if (immediate) {
      if (rafPending !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafPending);
      flushScaleDom();
    } else if (rafPending === null) {
      if (typeof requestAnimationFrame === 'function') {
        rafPending = requestAnimationFrame(flushScaleDom);
      } else {
        flushScaleDom();
      }
    }
    if (persist) patchUiState({uiScale: currentScale});
  };

  const saved = getUiState().uiScale;
  applyScale(saved !== undefined ? saved : 1, false, true);

  rangeEl?.addEventListener('input', () => applyScale(Number(rangeEl.value) / 100, false, false));
  rangeEl?.addEventListener('change', () => applyScale(Number(rangeEl.value) / 100, true, true));
  minusBtn?.addEventListener('click', () => applyScale(currentScale - 0.05, true, true));
  plusBtn?.addEventListener('click', () => applyScale(currentScale + 0.05, true, true));
  resetBtn?.addEventListener('click', () => applyScale(1, true, true));

  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '0') {
      e.preventDefault();
      const next = e.key === '0' ? 1 : currentScale + (e.key === '-' ? -0.1 : 0.1);
      applyScale(next, true, true);
    }
  });
})();

// Global Paste Hex / Text Modal wiring
let openPasteHexModalFn = null;

function estimatePastedBytes(text, mode) {
  const raw = String(text || '');
  if (!raw.trim()) return {count: 0, format: mode === 'text' ? 'UTF-8' : 'Hex'};
  if (mode === 'text') {
    const count = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(raw).length : raw.length;
    return {count, format: 'UTF-8'};
  }
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 0 && lines.every((l) => /^:[0-9a-fA-F]{10,}$/.test(l))) {
    let baseAddr = 0;
    let maxEnd = 0;
    for (const line of lines) {
      const bc = parseInt(line.slice(1, 3), 16);
      const addr = parseInt(line.slice(3, 7), 16);
      const rt = parseInt(line.slice(7, 9), 16);
      if (rt === 0x00) {
        const end = baseAddr + addr + bc;
        if (end > maxEnd) maxEnd = end;
      } else if (rt === 0x01) {
        break;
      } else if (rt === 0x02) {
        baseAddr = parseInt(line.slice(9, 13), 16) << 4;
      } else if (rt === 0x04) {
        baseAddr = parseInt(line.slice(9, 13), 16) << 16;
      }
    }
    return {count: maxEnd, format: 'Intel HEX'};
  }
  let count = 0;
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.replace(/(\/\/|#).*$/, '').trim();
    if (!line) continue;
    line = line.replace(/^(?:0x)?[0-9a-fA-F]{4,8}\s*:\s*/, '');
    const tokens = line.match(/(?:0x[0-9a-fA-F]{1,2}|[0-9a-fA-F]+)/g);
    if (!tokens) continue;
    for (const tok of tokens) {
      if (tok.toLowerCase().startsWith('0x') || tok.length <= 2) count += 1;
      else count += Math.ceil(tok.length / 2);
    }
  }
  return {count, format: 'Hex'};
}

(function initPasteHexModal() {
  const modal = document.getElementById('paste-hex-modal');
  const titleEl = document.getElementById('paste-hex-title');
  const textarea = document.getElementById('paste-hex-textarea');
  const modeSelect = document.getElementById('paste-input-mode');
  const hintEl = document.getElementById('paste-hex-hint');
  const countEl = document.getElementById('paste-hex-count');
  const errEl = document.getElementById('paste-hex-error');
  const openBtn = document.getElementById('btn-paste-hex');
  const hudSaveBtn = document.getElementById('btn-hud-save');
  const loadBtn = document.getElementById('btn-paste-hex-load');
  let pasteTarget = 'scratchpad'; // 'scratchpad' | 'baseline'
  const closeModal = () => modal?.classList.add('hidden');

  const updateLiveCount = () => {
    if (!countEl) return;
    const mode = modeSelect?.value === 'text' ? 'text' : 'hex';
    const {count, format} = estimatePastedBytes(textarea?.value || '', mode);
    countEl.textContent = count > 0 ? `${format} · ${count.toLocaleString()} bytes ready` : '';
  };

  const syncHudSaveButton = () => {
    if (!hudSaveBtn) return;
    const isUnsavedScratch = report.sourceKind === 'scratchpad' && (report.fileSize || 0) > 0;
    hudSaveBtn.classList.toggle('hidden', !isUnsavedScratch);
  };

  const updateModeUi = () => {
    const isText = modeSelect?.value === 'text';
    if (titleEl) {
      titleEl.textContent = pasteTarget === 'baseline' ? 'Paste Baseline Hex / Text to Compare' : 'Paste Hex / Text to Inspect';
    }
    if (loadBtn) {
      loadBtn.textContent = pasteTarget === 'baseline' ? 'Compare (Ctrl+Enter)' : 'Load & Parse (Ctrl+Enter)';
    }
    if (hintEl) {
      hintEl.innerHTML = isText ?
          'Paste any plain ASCII / UTF-8 text. Its raw bytes will be ' +
              (pasteTarget === 'baseline' ? 'used as the comparison baseline.' : 'loaded and parsed across all 5 tabs.') :
          'Supports space-separated bytes, <code>0x</code> words, Intel HEX, or offset-prefixed hex dumps. ' +
              (pasteTarget === 'baseline' ? 'Will be used as the comparison baseline.' : 'All 5 tabs will parse the loaded bytes.');
    }
    if (textarea) {
      textarea.placeholder = isText ? 'e.g. Hello Binsight! Paste any plain text here...' :
                                      'e.g. 48 65 6C 6C 6F 20 57 6F 72 6C 64\nor 0x0000: DE AD BE EF 01 02 03 04';
    }
    if (errEl) errEl.textContent = '';
    updateLiveCount();
  };

  const openModalFor = (target, prefillText = null) => {
    if (!modal) return;
    pasteTarget = target;
    if (prefillText !== null && textarea) textarea.value = prefillText;
    if (errEl) errEl.textContent = '';
    updateModeUi();
    modal.classList.remove('hidden');
    textarea?.focus();
    textarea?.select();
  };
  openPasteHexModalFn = (prefillText = null) => openModalFor('scratchpad', prefillText);

  modeSelect?.addEventListener('change', updateModeUi);
  textarea?.addEventListener('input', updateLiveCount);

  const submitModal = () => {
    const mode = modeSelect?.value === 'text' ? 'text' : 'hex';
    const text = textarea?.value || '';
    if (mode === 'text') {
      if (text.length === 0) {
        if (errEl) errEl.textContent = 'Please enter or paste some text.';
        return;
      }
    } else if (!/[0-9a-fA-F]{2}/.test(text)) {
      if (errEl) errEl.textContent = 'Please paste at least one valid hex byte.';
      return;
    }
    if (errEl) errEl.textContent = '';
    closeModal();
    if (pasteTarget === 'baseline') {
      vscode.postMessage({type: 'loadBaselinePasted', mode, text});
    } else {
      vscode.postMessage({type: 'loadPastedHex', mode, text});
    }
  };
  openBtn?.addEventListener('click', () => openModalFor('scratchpad'));
  hudSaveBtn?.addEventListener('click', () => {
    vscode.postMessage({type: 'saveBinaryInPlace', viewOffset: 0, viewLength: 4096});
  });
  document.getElementById('btn-compare-baseline')?.addEventListener('click', () => {
    const segments = window.Binsight?.modes?.registers?.getSegmentDescriptors?.() || [];
    vscode.postMessage({type: 'loadBaselineBin', segments});
  });
  document.getElementById('btn-clear-baseline')?.addEventListener('click', () => {
    vscode.postMessage({type: 'clearBaselineBin'});
  });
  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg?.type === 'openPasteModalForBaseline') {
      openModalFor('baseline');
    } else if (msg?.type === 'documentPromoted') {
      report.sourceKind = msg.sourceKind || 'binary';
      if (msg.fileName) {
        report.fileName = msg.fileName;
        const nameEl = document.getElementById('file-name');
        if (nameEl) nameEl.textContent = msg.fileName;
      }
      if (msg.filePath) report.filePath = msg.filePath;
      syncHudSaveButton();
    }
  });
  document.getElementById('btn-paste-hex-close')?.addEventListener('click', closeModal);
  document.getElementById('btn-paste-hex-cancel')?.addEventListener('click', closeModal);
  document.getElementById('btn-paste-hex-load')?.addEventListener('click', submitModal);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });
  textarea?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      submitModal();
    }
  });

  syncHudSaveButton();
  if (report.autoOpenPasteModal) {
    openModalFor('scratchpad', report.pastePrefill || '');
  }
})();

function renderEmptyState({title, description, actions = []}) {
  const actionsHtml = actions.length > 0 ?
      `<div class="empty-state-actions">${
          actions
              .map(
                  (a) => `<button class="btn ${a.primary ? 'btn-primary' : ''}" ${
                      a.id ? `id="${escapeHtml(a.id)}"` : ''} ${
                      a.action ? `data-empty-action="${escapeHtml(a.action)}"` : ''}>${escapeHtml(a.label)}</button>`)
              .join('')}</div>` :
      '';
  return `<div class="empty-state-box">
    <h3>${escapeHtml(title)}</h3>
    <p class="hint">${escapeHtml(description)}</p>
    ${actionsHtml}
  </div>`;
}

function initResizableTableColumns(tableEl, stateKey, onReset = null) {
  if (!tableEl) return;
  const ths = Array.from(tableEl.querySelectorAll('thead th[data-col-key]'));
  if (ths.length === 0) return;

  const savedCols = getUiState().tableCols?.[stateKey] || {};
  ths.forEach((th) => {
    const key = th.dataset.colKey;
    const savedW = savedCols[key];
    if (typeof savedW === 'number' && savedW >= 44) {
      th.style.width = `${savedW}px`;
    }
    const handle = document.createElement('span');
    handle.className = 'col-resizer';
    handle.title = 'Drag to resize column · Double-click to reset';
    th.appendChild(handle);

    handle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const tableCols = {...(getUiState().tableCols || {})};
      delete tableCols[stateKey];
      patchUiState({tableCols});
      if (typeof onReset === 'function') onReset();
    });

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startW = th.getBoundingClientRect().width;
      handle.classList.add('resizing');
      document.body.style.cursor = 'col-resize';

      const onMove = (me) => {
        const nextW = Math.max(44, Math.round(startW + (me.clientX - startX)));
        th.style.width = `${nextW}px`;
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        handle.classList.remove('resizing');
        document.body.style.cursor = '';
        const widths = {};
        ths.forEach((h) => {
          widths[h.dataset.colKey] = Math.max(44, Math.round(h.getBoundingClientRect().width));
        });
        const tableCols = {...(getUiState().tableCols || {}), [stateKey]: widths};
        patchUiState({tableCols});
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  });
}

  return {
    populateModeSchemaSelect,
    populateVariantFilterSelect,
    bindEditSchemaButton,
    updatePagination,
    initSplitResizer,
    initResizableTableColumns,
    renderRuleHitsBox,
    renderInlineAnomalyBadge,
    updateAnomalyBar,
    findNextAnomalyMatch,
    openPasteHexModal: (prefill = null) => openPasteHexModalFn?.(prefill),
    renderEmptyState
  };
}
window.BinsightUi = {bindCoreUi};
})();
