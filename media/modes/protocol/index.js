(function(B) {
const {
  toHex,
  populateVariantFilterSelect,
  bindEditSchemaButton,
  initSplitResizer,
  findNextAnomalyMatch,
  getUiState,
  restoreSelectOption
} = B;
const {els, state, populateProtocolControls, requestProtocolScan, saveProtocolState} = B.protoState;
const {renderProtocolView} = B.protoRender;

function jumpToProtocolEntry(targetGlobalIdx) {
  if (!state.protoResult) return;
  const total = state.protoResult.matchedCount ?? (state.protoResult.packets || []).length;
  const clamped = Math.max(0, Math.min(targetGlobalIdx, Math.max(0, total - 1)));
  const pSize = state.protoResult.pageSize || 100;
  const targetPage = Math.floor(clamped / pSize);
  const idxInPage = clamped % pSize;
  state.selectedProtoField = null;

  if (targetPage === (state.protoResult.page ?? 0)) {
    state.selectedProtoIdx = idxInPage;
    renderProtocolView();
  } else {
    state.pendingSelectMatchIdx = idxInPage;
    requestProtocolScan(targetPage);
  }
}

function jumpToProtocolAnomaly(dir) {
  const curGlobal = (state.protoResult?.page ?? 0) * (state.protoResult?.pageSize || 100) + state.selectedProtoIdx;
  const target = findNextAnomalyMatch(state.protoResult?.anomalies, curGlobal, dir);
  if (target) jumpToProtocolEntry(target.matchIdx);
}

B.modes.protocolAnalyze = {
  init() {
    document.getElementById('proto-list-wrap')?.addEventListener('click', (e) => {
      if (e.target.closest('[data-jump-file-offset]')) return;
      const row = e.target.closest('[data-proto-idx]');
      if (row) {
        state.selectedProtoIdx = Number(row.dataset.protoIdx);
        state.selectedProtoField = null;
        renderProtocolView();
      }
    });
    document.getElementById('proto-corr-bar')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-proto-jump-pkt]');
      if (!btn) return;
      const pktIdx = Number(btn.dataset.protoJumpPkt);
      if (Number.isFinite(pktIdx) && pktIdx >= 0) {
        if (els.typeFilter && els.typeFilter.value !== 'all') els.typeFilter.value = 'all';
        if (els.anomaliesOnly && els.anomaliesOnly.checked) els.anomaliesOnly.checked = false;
        jumpToProtocolEntry(pktIdx);
      }
    });
    document.getElementById('proto-diagram-wrap')?.addEventListener('click', (e) => {
      const jumpBtn = e.target.closest('[data-proto-jump-pkt]');
      if (jumpBtn) {
        const pktIdx = Number(jumpBtn.dataset.protoJumpPkt);
        if (Number.isFinite(pktIdx) && pktIdx >= 0) jumpToProtocolEntry(pktIdx);
        return;
      }
      if (e.target.closest('[data-jump-file-offset]')) return;
      const box = e.target.closest('[data-proto-row]');
      if (box) {
        const fromTable = Boolean(box.closest('table'));
        state.selectedProtoField = {row: Number(box.dataset.protoRow), msb: Number(box.dataset.protoMsb)};
        renderProtocolView();
        const selector = fromTable ?
            `.proto-field-box[data-proto-row="${state.selectedProtoField.row}"][data-proto-msb="${state.selectedProtoField.msb}"]` :
            `tr[data-proto-row="${state.selectedProtoField.row}"][data-proto-msb="${state.selectedProtoField.msb}"]`;
        document.querySelector(`#proto-diagram-wrap ${selector}`)?.scrollIntoView({block: 'nearest'});
      }
    });
    els.fieldSearch?.addEventListener('input', renderProtocolView);
    document.getElementById('proto-prev-err')?.addEventListener('click', () => jumpToProtocolAnomaly(-1));
    document.getElementById('proto-next-err')?.addEventListener('click', () => jumpToProtocolAnomaly(1));
    els.schemaSelect?.addEventListener('change', () => {
      populateVariantFilterSelect(els.typeFilter, els.schemaSelect?.value, 'All Packet Types');
      saveProtocolState();
      requestProtocolScan(0);
    });
    els.offsetInput?.addEventListener('change', () => {
      saveProtocolState();
      requestProtocolScan(0);
    });
    els.typeFilter?.addEventListener('change', () => {
      saveProtocolState();
      requestProtocolScan(0);
    });
    els.anomaliesOnly?.addEventListener('change', () => {
      saveProtocolState();
      requestProtocolScan(0);
    });
    document.getElementById('proto-prev-page')?.addEventListener('click', () => requestProtocolScan(state.protoPage - 1));
    document.getElementById('proto-next-page')?.addEventListener('click', () => requestProtocolScan(state.protoPage + 1));
    els.entryInput?.addEventListener('change', () => {
      const parsed = parseInt(els.entryInput.value.trim(), 10);
      if (!Number.isNaN(parsed)) jumpToProtocolEntry(parsed);
    });
    document.getElementById('proto-prev-entry')?.addEventListener('click', () => {
      const cur = (state.protoResult?.page ?? 0) * (state.protoResult?.pageSize || 100) + state.selectedProtoIdx;
      jumpToProtocolEntry(cur - 1);
    });
    document.getElementById('proto-next-entry')?.addEventListener('click', () => {
      const cur = (state.protoResult?.page ?? 0) * (state.protoResult?.pageSize || 100) + state.selectedProtoIdx;
      jumpToProtocolEntry(cur + 1);
    });
    els.showDetails?.addEventListener('change', () => {
      saveProtocolState();
      renderProtocolView();
    });
    els.hideRsvd?.addEventListener('change', () => {
      saveProtocolState();
      renderProtocolView();
    });
    bindEditSchemaButton('proto-edit-json-btn', els.schemaSelect, 'protocol-analyze');
    initSplitResizer('proto-resizer', '--proto-list-w', false, 180, 560);
    populateProtocolControls();

    const ui = getUiState();
    let needsScan = false;
    if (restoreSelectOption(els.schemaSelect, ui.protoSchemaId)) {
      populateVariantFilterSelect(els.typeFilter, els.schemaSelect.value, 'All Packet Types');
      needsScan = true;
    }
    if (ui.protoOffset && els.offsetInput && els.offsetInput.value !== ui.protoOffset) {
      els.offsetInput.value = ui.protoOffset;
      needsScan = true;
    }
    if (restoreSelectOption(els.typeFilter, ui.protoTypeFilter)) {
      needsScan = true;
    }
    if (typeof ui.protoAnomaliesOnly === 'boolean' && els.anomaliesOnly &&
        els.anomaliesOnly.checked !== ui.protoAnomaliesOnly) {
      els.anomaliesOnly.checked = ui.protoAnomaliesOnly;
      needsScan = true;
    }
    if (typeof ui.protoHideRsvd === 'boolean' && els.hideRsvd) els.hideRsvd.checked = ui.protoHideRsvd;
    if (typeof ui.protoShowDetails === 'boolean' && els.showDetails) els.showDetails.checked = ui.protoShowDetails;

    state.pendingInitialScan = needsScan;
  },
  handleKeyDown(e) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    if (!state.protoResult || !(state.protoResult.packets || []).length) return;
    e.preventDefault();
    const cur = (state.protoResult.page ?? 0) * (state.protoResult.pageSize || 100) + state.selectedProtoIdx;
    jumpToProtocolEntry(cur + (e.key === 'ArrowDown' ? 1 : -1));
    document.querySelector(`#proto-list-wrap [data-proto-idx="${state.selectedProtoIdx}"]`)?.scrollIntoView({
      block: 'nearest'
    });
  },
  onActivate() {
    if (!state.hasRendered) {
      state.hasRendered = true;
      renderProtocolView();
      if (state.pendingInitialScan) {
        state.pendingInitialScan = false;
        requestProtocolScan(0);
      }
      return;
    }
    if (state.needsWorkingRefresh) {
      state.needsWorkingRefresh = false;
      requestProtocolScan(state.protoPage);
    }
  },
  openWithSchema(schemaId, baseOffset) {
    state.hasRendered = true;
    state.pendingInitialScan = false;
    if (els.schemaSelect) els.schemaSelect.value = schemaId;
    if (els.offsetInput) els.offsetInput.value = toHex(baseOffset || 0, 4);
    populateVariantFilterSelect(els.typeFilter, els.schemaSelect?.value, 'All Packet Types');
    saveProtocolState();
    requestProtocolScan(0);
  },
  handleMessage(msg) {
    if (msg.type === 'workingCopySynced') {
      state.needsWorkingRefresh = true;
      if (B.getActiveTabId?.() === 'tab-protocol-analyze') {
        state.needsWorkingRefresh = false;
        requestProtocolScan(state.protoPage);
      }
      return false;
    }
    if (msg.type === 'schemasLoaded' && Array.isArray(msg.schemas)) {
      const prevId = els.schemaSelect?.value || null;
      const prevFilter = els.typeFilter?.value || null;
      populateProtocolControls(prevId, prevFilter);
      const activeId = els.schemaSelect?.value || null;
      if (activeId && msg.schemas.some((s) => s.id === activeId)) {
        state.needsWorkingRefresh = true;
        if (B.getActiveTabId?.() === 'tab-protocol-analyze') {
          state.needsWorkingRefresh = false;
          requestProtocolScan(state.protoPage);
        }
      }
      return false;
    }
    if (msg.type === 'protocolPacketsResult' && msg.result) {
      if (msg.result.correlation) state.lastCorrelation = msg.result.correlation;
      else if (state.lastCorrelation) msg.result.correlation = state.lastCorrelation;
      state.protoResult = msg.result;
      state.selectedProtoIdx = state.pendingSelectMatchIdx !== null ? state.pendingSelectMatchIdx : 0;
      state.pendingSelectMatchIdx = null;
      renderProtocolView();
      return true;
    }
    return false;
  }
};
})(window.Binsight);
