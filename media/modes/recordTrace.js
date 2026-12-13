(function(B) {
const {
  vscode,
  report,
  getSchemaById,
  parseAddressInput,
  toHex,
  decodeEntryFieldValue,
  populateModeSchemaSelect,
  populateVariantFilterSelect,
  bindEditSchemaButton,
  updatePagination,
  initSplitResizer,
  renderRuleHitsBox,
  renderInlineAnomalyBadge,
  buildFieldAnomalyMap,
  updateAnomalyBar,
  findNextAnomalyMatch,
  getUiState,
  patchUiState,
  restoreSelectOption,
  escapeHtml,
  resolveProtocolPacketSpec,
  renderEmbeddedProtocolDiagram
} = B;

const rsSchemaSelect = document.getElementById('rs-schema-select');
const rsOffsetInput = document.getElementById('rs-offset-input');
const rsTypeFilter = document.getElementById('rs-type-filter');
const rsHideSkipped = document.getElementById('rs-hide-skipped');
const rsAnomaliesOnly = document.getElementById('rs-anomalies-only');
const rsBlockInput = document.getElementById('rs-block-input');
let repeatResult = report.initialRepeatResult || null;
let lastTraceAnalytics = report.initialRepeatResult?.analytics || null;
let repeatPage = 0;
let selectedRepeatIdx = -1;
let pendingSelectRepeatIdx = null;

function populateRecordTraceControls(preserveSchemaId = null, preserveFilter = null) {
  if (!rsSchemaSelect) return;
  populateModeSchemaSelect(rsSchemaSelect, 'record-trace', preserveSchemaId);
  populateVariantFilterSelect(rsTypeFilter, rsSchemaSelect?.value, 'All Types');
  if (preserveFilter) restoreSelectOption(rsTypeFilter, preserveFilter);
}

function requestRepeatQuery(pageNum = 0) {
  if (!rsSchemaSelect) return;
  const sch = getSchemaById(rsSchemaSelect.value);
  if (!sch) return;
  repeatPage = Math.max(0, pageNum);
  const startOffset = parseAddressInput(rsOffsetInput?.value, 0);
  const blockStr = rsBlockInput ? rsBlockInput.value.trim() : '';
  const blockIndex = blockStr !== '' ? parseInt(blockStr, 10) : null;

  vscode.postMessage({
    type: 'queryRepeatEntries',
    schema: sch,
    options: {
      startOffset,
      page: repeatPage,
      pageSize: 100,
      typeFilter: rsTypeFilter ? rsTypeFilter.value : 'all',
      hideSkipped: rsHideSkipped ? rsHideSkipped.checked : false,
      anomaliesOnly: rsAnomaliesOnly ? rsAnomaliesOnly.checked : false,
      blockIndex: Number.isNaN(blockIndex) ? null : blockIndex
    }
  });
}

function renderRepeatEntryDetail(ent, sch) {
  const detailWrap = document.getElementById('rs-detail-wrap');
  if (!detailWrap || !ent) return;
  const variant = (sch.variants && sch.variants[ent.typeHex]) || sch.defaultVariant;
  const offHex = toHex(ent.fileOffset, 6);

  const fieldMap = buildFieldAnomalyMap ? buildFieldAnomalyMap(ent.ruleHits) : new Map();
  const rows = (variant?.fields || [])
                   .map((f) => {
                     const val = decodeEntryFieldValue(ent.bytes, f, sch.endianness);
                     const fAbsOff = ent.fileOffset + (f.offset || 0);
                     const absHex = toHex(fAbsOff, 6);
                     const anom = fieldMap.get(f.name) || null;
                     const anomCls = anom ? `field-anom-${anom.severity}` : '';
                     const anomBadge = anom && renderInlineAnomalyBadge ? ` ${renderInlineAnomalyBadge(anom)}` : '';
                     return `
          <tr class="${anomCls}">
            <td class="k" style="width:44%;"><span class="jump-offset-link" data-jump-file-offset="${
                         fAbsOff}" data-jump-length="${f.size || 1}" title="Member +${toHex(f.offset, 2)} · Jump to Hex Editor (@${
                         absHex})">@${absHex}</span> <strong>${escapeHtml(f.name)}</strong>${anomBadge}</td>
            <td class="v">${escapeHtml(val.decoded)} <span style="font-size:10.5px;color:var(--muted);">(${
                         escapeHtml(val.hex)})</span></td>
          </tr>`;
                   })
                   .join('');

  let embeddedHtml = '';
  if (variant?.embeddedProtocol && Array.isArray(ent.bytes)) {
    const ep = variant.embeddedProtocol;
    const protoSch = getSchemaById(ep.schemaId);
    const slice = ent.bytes.slice(ep.offset, ep.offset + ep.length);
    if (protoSch && slice.length > 0) {
      embeddedHtml = renderEmbeddedProtocolDiagram(slice, ent.fileOffset + ep.offset, protoSch);
    }
  }

  detailWrap.innerHTML = `
      <div class="term-box-hdr" style="display:flex;justify-content:space-between;align-items:center;">
        <span>#${ent.index} ${escapeHtml(ent.variantName)} (<span class="jump-offset-link" data-jump-file-offset="${
      ent.fileOffset}" data-jump-length="${sch.entrySize || 1}" title="Jump to Hex Editor (@${offHex})">@${
      offHex}</span>)</span>
        <button id="rs-close-detail" class="btn" style="padding:1px 6px;" title="Close side panel">✕</button>
      </div>
      ${renderRuleHitsBox(ent.ruleHits)}
      <table class="kv-table">${rows}</table>
      ${embeddedHtml}`;
}

function renderRecordTraceView() {
  const tableWrap = document.getElementById('rs-table-wrap');
  const detailWrap = document.getElementById('rs-detail-wrap');
  const geoBadge = document.getElementById('rs-geometry-badge');
  if (!tableWrap || !rsSchemaSelect) return;

  const sch = getSchemaById(rsSchemaSelect.value);
  if (!repeatResult || sch.mode !== 'record-trace') {
    if (geoBadge) geoBadge.textContent = '';
    tableWrap.innerHTML = '<p class="hint">Select a Record Trace schema to inspect entries.</p>';
    return;
  }

  if (geoBadge) {
    geoBadge.textContent = sch.blockSize > 0 ? `${sch.blockSize}B blk · ${sch.entrySize}B` : `${sch.entrySize}B`;
    geoBadge.title = sch.blockSize > 0 ? `${sch.blockSize}B Block / ${sch.entrySize}B Entry (${
                                             repeatResult.entriesPerBlock}/blk, ${repeatResult.paddingPerBlock}B pad)` :
                                         `${sch.entrySize}B Entry (Contiguous)`;
  }

  updatePagination(
      'rs', repeatResult.page, repeatResult.totalPages,
      `${repeatResult.page + 1} / ${repeatResult.totalPages} (${repeatResult.matchedCount.toLocaleString()})`);

  updateAnomalyBar('rs-anomaly-bar', 'rs-anomaly-badge', repeatResult.anomalyCounts);

  const analyticsBar = document.getElementById('rs-analytics-bar');
  if (analyticsBar) {
    const an = repeatResult.analytics || lastTraceAnalytics;
    const chips = [];
    if (an?.wrapAround?.detected) {
      const w = an.wrapAround;
      chips.push(`<button class="analytics-chip sev-info" data-rs-jump-slot="${w.newestIndex}" title="Ring buffer wrap detected (${
          escapeHtml(w.basis)}): newest #${w.newestIndex} (${w.newestValue}) → oldest #${w.oldestIndex} (${
          w.oldestValue})">⟳ Wrap · Newest #${w.newestIndex}</button>`);
    }
    if (an?.sequenceGapCount > 0) {
      const firstGap = an.sequenceGaps?.[0];
      chips.push(`<button class="analytics-chip sev-warn" data-rs-jump-slot="${firstGap ? firstGap.index : 0}" title="Jump to first sequence gap (${
          firstGap ? `${firstGap.prevSeq} → ${firstGap.curSeq}` : ''})">⚠ ${an.sequenceGapCount} Seq Gap${
          an.sequenceGapCount > 1 ? 's' : ''}</button>`);
    }
    if (an?.timestampRegressionCount > 0) {
      const firstReg = an.timestampRegressions?.[0];
      chips.push(`<button class="analytics-chip sev-error" data-rs-jump-slot="${firstReg ? firstReg.index : 0}" title="Jump to first timestamp regression">⚠ ${
          an.timestampRegressionCount} TS Regress</button>`);
    }
    if (an?.latency) {
      const l = an.latency;
      const u = l.unit ? ` ${escapeHtml(l.unit)}` : '';
      const slow = l.topSlowest?.[0];
      chips.push(`<button class="analytics-chip" data-rs-jump-slot="${slow ? slow.index : 0}" title="Latency ${
          escapeHtml(l.field)} (${l.count} samples) · Click to jump to slowest #${slow ? slow.index : 0}">Lat P50:${
          l.p50} / P95:${l.p95} / Max:${l.max}${u}</button>`);
    }
    if (chips.length > 0) {
      analyticsBar.innerHTML = chips.join('');
      analyticsBar.classList.remove('hidden');
    } else {
      analyticsBar.innerHTML = '';
      analyticsBar.classList.add('hidden');
    }
  }

  const entries = repeatResult.entries || [];
  const layoutEl = tableWrap.parentElement;
  if (entries.length === 0) {
    tableWrap.innerHTML = `
        <div class="empty-state-box">
          <p>No entries match the current filter or offset.</p>
          <button id="rs-reset-filters" class="btn">Reset Filters</button>
        </div>`;
    document.getElementById('rs-reset-filters')?.addEventListener('click', () => {
      if (rsTypeFilter) rsTypeFilter.value = 'all';
      if (rsBlockInput) rsBlockInput.value = '';
      if (rsHideSkipped) rsHideSkipped.checked = false;
      if (rsAnomaliesOnly) rsAnomaliesOnly.checked = false;
      saveRepeatState();
      requestRepeatQuery(0);
    });
    detailWrap.classList.add('hidden');
    layoutEl?.classList?.add('no-detail');
    return;
  }

  if (selectedRepeatIdx >= entries.length) selectedRepeatIdx = -1;

  const rowsHtml = entries
                       .map((ent, idx) => {
                         const variant = (sch.variants && sch.variants[ent.typeHex]) || sch.defaultVariant;
                         const summaryList = (variant?.summaryFields || [])
                                                 .map((fn) => {
                                                   const fld = (variant.fields || []).find((f) => f.name === fn);
                                                   if (!fld) return '';
                                                   const val = decodeEntryFieldValue(ent.bytes, fld, sch.endianness);
                                                   return `${fn}=${val.decoded}`;
                                                 })
                                                 .filter(Boolean);
                         if (variant?.embeddedProtocol && Array.isArray(ent.bytes)) {
                           const ep = variant.embeddedProtocol;
                           const protoSch = getSchemaById(ep.schemaId);
                           const spec =
                               protoSch ? resolveProtocolPacketSpec(ent.bytes.slice(ep.offset, ep.offset + ep.length), protoSch) : null;
                           if (spec) summaryList.push(`UPIU=${spec.title}`);
                         }
                         const summaryParts = summaryList.join(' · ');

                         const offHex = toHex(ent.fileOffset, 6);
                         const locStr = sch.blockSize > 0 ? `B${ent.blockIndex}:${ent.slotIndex}` : `#${ent.index}`;
                         const selCls = idx === selectedRepeatIdx ? 'selected' : '';
                         const skipCls = ent.skipped ? 'skipped-row' : '';
                         const sevCls = ent.severity ? `sev-${ent.severity}` : '';

                         return `
          <tr class="entry-row ${selCls} ${skipCls} ${sevCls}" data-rs-idx="${idx}">
            <td class="bf-mono">${locStr}</td>
            <td class="bf-mono"><span class="jump-offset-link" data-jump-file-offset="${
                             ent.fileOffset}" data-jump-length="${sch.entrySize || 1}" title="Jump to Hex Editor (@${
                             offHex})">${offHex}</span></td>
            <td class="bf-mono"><span class="enum-badge">${escapeHtml(ent.typeHex)}</span>${
                             escapeHtml(ent.variantName)}</td>
            <td class="bf-mono" style="font-size:11px;color:var(--muted);">${escapeHtml(summaryParts)}</td>
          </tr>`;
                       })
                       .join('');

  tableWrap.innerHTML = `
      <table class="data-table resizable-cols">
        <thead>
          <tr>
            <th data-col-key="loc" style="width:68px;">Blk:Slot</th>
            <th data-col-key="offset" style="width:82px;">Offset</th>
            <th data-col-key="type" style="width:160px;">Type</th>
            <th data-col-key="summary">Summary</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;
  B.initResizableTableColumns?.(tableWrap.querySelector('.data-table'), 'recordTrace', renderRecordTraceView);

  if (selectedRepeatIdx >= 0 && entries[selectedRepeatIdx]) {
    detailWrap.classList.remove('hidden');
    layoutEl?.classList?.remove('no-detail');
    renderRepeatEntryDetail(entries[selectedRepeatIdx], sch);
  } else {
    detailWrap.classList.add('hidden');
    layoutEl?.classList?.add('no-detail');
  }
}

function jumpToRepeatAnomaly(dir) {
  const curGlobal =
      selectedRepeatIdx >= 0 ? (repeatResult?.page || 0) * (repeatResult?.pageSize || 100) + selectedRepeatIdx : -1;
  const target = findNextAnomalyMatch(repeatResult?.anomalies, curGlobal, dir);
  if (!target) return;
  const pSize = repeatResult.pageSize || 100;
  const targetPage = Math.floor(target.matchIdx / pSize);
  const idxInPage = target.matchIdx % pSize;
  if (targetPage === (repeatResult.page || 0)) {
    selectedRepeatIdx = idxInPage;
    renderRecordTraceView();
    document.querySelector(`#rs-table-wrap [data-rs-idx="${selectedRepeatIdx}"]`)?.scrollIntoView({block: 'nearest'});
  } else {
    pendingSelectRepeatIdx = idxInPage;
    requestRepeatQuery(targetPage);
  }
}

function saveRepeatState() {
  patchUiState({
    rsSchemaId: rsSchemaSelect?.value,
    rsOffset: rsOffsetInput?.value,
    rsTypeFilter: rsTypeFilter?.value,
    rsHideSkipped: rsHideSkipped?.checked,
    rsAnomaliesOnly: rsAnomaliesOnly?.checked,
    rsBlockInput: rsBlockInput?.value
  });
}

let needsWorkingRefresh = false;
let hasRendered = false;
let pendingInitialQuery = false;

B.modes.recordTrace = {
  init() {
    document.getElementById('rs-table-wrap')?.addEventListener('click', (e) => {
      if (e.target.closest('[data-jump-file-offset]')) return;
      const row = e.target.closest('[data-rs-idx]');
      if (row && repeatResult) {
        const clicked = Number(row.dataset.rsIdx);
        selectedRepeatIdx = selectedRepeatIdx === clicked ? -1 : clicked;
        renderRecordTraceView();
      }
    });
    document.getElementById('rs-detail-wrap')?.addEventListener('click', (e) => {
      if (e.target.closest('#rs-close-detail')) {
        selectedRepeatIdx = -1;
        renderRecordTraceView();
      }
    });
    rsSchemaSelect?.addEventListener('change', () => {
      populateVariantFilterSelect(rsTypeFilter, rsSchemaSelect?.value, 'All Types');
      saveRepeatState();
      requestRepeatQuery(0);
    });
    rsOffsetInput?.addEventListener('change', () => {
      saveRepeatState();
      requestRepeatQuery(0);
    });
    rsTypeFilter?.addEventListener('change', () => {
      saveRepeatState();
      requestRepeatQuery(0);
    });
    rsHideSkipped?.addEventListener('change', () => {
      saveRepeatState();
      requestRepeatQuery(0);
    });
    rsAnomaliesOnly?.addEventListener('change', () => {
      saveRepeatState();
      requestRepeatQuery(0);
    });
    rsBlockInput?.addEventListener('change', () => {
      saveRepeatState();
      requestRepeatQuery(0);
    });
    document.getElementById('rs-analytics-bar')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-rs-jump-slot]');
      if (!btn || !repeatResult) return;
      const slotIdx = Number(btn.dataset.rsJumpSlot);
      if (!Number.isFinite(slotIdx) || slotIdx < 0) return;
      const localIdx = (repeatResult.entries || []).findIndex((ent) => ent.index === slotIdx);
      if (localIdx >= 0) {
        selectedRepeatIdx = localIdx;
        renderRecordTraceView();
        document.querySelector(`#rs-table-wrap [data-rs-idx="${localIdx}"]`)?.scrollIntoView({block: 'nearest'});
      } else {
        const pSize = repeatResult.pageSize || 100;
        pendingSelectRepeatIdx = slotIdx % pSize;
        if (rsAnomaliesOnly) rsAnomaliesOnly.checked = false;
        if (rsHideSkipped) rsHideSkipped.checked = false;
        if (rsTypeFilter) rsTypeFilter.value = 'all';
        if (rsBlockInput) rsBlockInput.value = '';
        requestRepeatQuery(Math.floor(slotIdx / pSize));
      }
    });
    document.getElementById('rs-prev-err')?.addEventListener('click', () => jumpToRepeatAnomaly(-1));
    document.getElementById('rs-next-err')?.addEventListener('click', () => jumpToRepeatAnomaly(1));
    document.getElementById('rs-prev-page')?.addEventListener('click', () => requestRepeatQuery(repeatPage - 1));
    document.getElementById('rs-next-page')?.addEventListener('click', () => requestRepeatQuery(repeatPage + 1));
    bindEditSchemaButton('rs-edit-json-btn', rsSchemaSelect, 'repeat_struct');
    initSplitResizer('rs-resizer', '--rs-detail-w', true, 240, 720);
    populateRecordTraceControls();

    const ui = getUiState();
    let needsQuery = false;
    if (restoreSelectOption(rsSchemaSelect, ui.rsSchemaId)) {
      populateVariantFilterSelect(rsTypeFilter, rsSchemaSelect.value, 'All Types');
      needsQuery = true;
    }
    if (ui.rsOffset && rsOffsetInput && rsOffsetInput.value !== ui.rsOffset) {
      rsOffsetInput.value = ui.rsOffset;
      needsQuery = true;
    }
    if (restoreSelectOption(rsTypeFilter, ui.rsTypeFilter)) {
      needsQuery = true;
    }
    if (typeof ui.rsHideSkipped === 'boolean' && rsHideSkipped && rsHideSkipped.checked !== ui.rsHideSkipped) {
      rsHideSkipped.checked = ui.rsHideSkipped;
      needsQuery = true;
    }
    if (typeof ui.rsAnomaliesOnly === 'boolean' && rsAnomaliesOnly && rsAnomaliesOnly.checked !== ui.rsAnomaliesOnly) {
      rsAnomaliesOnly.checked = ui.rsAnomaliesOnly;
      needsQuery = true;
    }
    if (typeof ui.rsBlockInput === 'string' && rsBlockInput && rsBlockInput.value !== ui.rsBlockInput) {
      rsBlockInput.value = ui.rsBlockInput;
      needsQuery = true;
    }
    pendingInitialQuery = needsQuery;
  },
  handleKeyDown(e) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const entries = repeatResult?.entries || [];
    if (entries.length === 0) return;
    e.preventDefault();
    if (selectedRepeatIdx < 0) {
      selectedRepeatIdx = e.key === 'ArrowDown' ? 0 : entries.length - 1;
    } else {
      selectedRepeatIdx =
          Math.max(0, Math.min(entries.length - 1, selectedRepeatIdx + (e.key === 'ArrowDown' ? 1 : -1)));
    }
    renderRecordTraceView();
    document.querySelector(`#rs-table-wrap [data-rs-idx="${selectedRepeatIdx}"]`)?.scrollIntoView({block: 'nearest'});
  },
  onActivate() {
    if (!hasRendered) {
      hasRendered = true;
      renderRecordTraceView();
      if (pendingInitialQuery) {
        pendingInitialQuery = false;
        requestRepeatQuery(0);
      }
      return;
    }
    if (needsWorkingRefresh) {
      needsWorkingRefresh = false;
      requestRepeatQuery(repeatPage);
    }
  },
  openWithSchema(schemaId, baseOffset) {
    hasRendered = true;
    pendingInitialQuery = false;
    if (rsSchemaSelect) rsSchemaSelect.value = schemaId;
    if (rsOffsetInput) rsOffsetInput.value = toHex(baseOffset || 0, 4);
    populateVariantFilterSelect(rsTypeFilter, rsSchemaSelect?.value, 'All Types');
    saveRepeatState();
    requestRepeatQuery(0);
  },
  handleMessage(msg) {
    if (msg.type === 'workingCopySynced') {
      needsWorkingRefresh = true;
      if (B.getActiveTabId?.() === 'tab-record-trace') {
        needsWorkingRefresh = false;
        requestRepeatQuery(repeatPage);
      }
      return false;
    }
    if (msg.type === 'schemasLoaded' && Array.isArray(msg.schemas)) {
      const prevId = rsSchemaSelect?.value || null;
      const prevFilter = rsTypeFilter?.value || null;
      populateRecordTraceControls(prevId, prevFilter);
      const activeId = rsSchemaSelect?.value || null;
      if (activeId && msg.schemas.some((s) => s.id === activeId)) {
        needsWorkingRefresh = true;
        if (B.getActiveTabId?.() === 'tab-record-trace') {
          needsWorkingRefresh = false;
          requestRepeatQuery(repeatPage);
        }
      }
      return false;
    }
    if (msg.type === 'repeatEntriesResult' && msg.result) {
      if (msg.result.analytics) lastTraceAnalytics = msg.result.analytics;
      else if (lastTraceAnalytics) msg.result.analytics = lastTraceAnalytics;
      repeatResult = msg.result;
      if (pendingSelectRepeatIdx !== null) {
        selectedRepeatIdx = pendingSelectRepeatIdx;
        pendingSelectRepeatIdx = null;
      }
      renderRecordTraceView();
      if (selectedRepeatIdx >= 0) {
        document.querySelector(`#rs-table-wrap [data-rs-idx="${selectedRepeatIdx}"]`)?.scrollIntoView({
          block: 'nearest'
        });
      }
      return true;
    }
    return false;
  }
};
})(window.Binsight);
