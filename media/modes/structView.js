(function(B) {
const {
  vscode,
  report,
  getSchemaById,
  parseAddressInput,
  decodeEntryFieldValue,
  populateModeSchemaSelect,
  bindEditSchemaButton,
  getUiState,
  patchUiState,
  restoreSelectOption,
  escapeHtml,
  evaluateStructRules,
  renderRuleHitsBox,
  renderInlineAnomalyBadge
} = B;

const slSchemaSelect = document.getElementById('sl-schema-select');
const slOffsetInput = document.getElementById('sl-offset-input');
const slEndianToggle = document.getElementById('sl-endian-toggle');
const slAnomaliesOnly = document.getElementById('sl-anomalies-only');
const slAnomalyBadge = document.getElementById('sl-anomaly-badge');
const slSearchInput = document.getElementById('sl-search');
let slBytes = (report.initialSegments && report.initialSegments[0]?.bytes) || [];
let slBaselineBytes = null;

function getSlEndian() {
  return slEndianToggle?.dataset.endian === 'big' ? 'big' : 'little';
}

function setSlEndian(endian) {
  if (!slEndianToggle) return;
  const norm = endian === 'big' ? 'big' : 'little';
  slEndianToggle.dataset.endian = norm;
  slEndianToggle.textContent = norm === 'big' ? 'BE' : 'LE';
  slEndianToggle.classList.toggle('active', norm === 'big');
}

function populateStructViewSelect(preserveValue = null) {
  if (!slSchemaSelect) return;
  populateModeSchemaSelect(slSchemaSelect, 'struct-view', preserveValue);
  const active = getSchemaById(slSchemaSelect.value);
  if (active && !preserveValue) setSlEndian(active.endianness || 'little');
}

function renderStructView() {
  const container = document.getElementById('sl-container');
  if (!container || !slSchemaSelect) return;
  const schema = getSchemaById(slSchemaSelect.value);
  const endian = getSlEndian();
  const q = slSearchInput ? slSearchInput.value.trim().toLowerCase() : '';
  const baseOff = parseAddressInput(slOffsetInput?.value, 0);

  const fields = schema.mode === 'struct-view' ?
      schema.fields || [] :
      (schema.registers ||
       []).map((r) => ({name: r.name, offset: r.offset, size: r.size, type: 'hex', description: r.description}));

  const ruleEval = schema.mode === 'struct-view' && evaluateStructRules ?
      evaluateStructRules(slBytes, schema, endian) :
      {severity: null, counts: {error: 0, warn: 0, info: 0}, ruleHits: [], fieldMap: new Map()};
  const fieldMap = ruleEval.fieldMap || new Map();

  if (slAnomalyBadge) {
    const errCnt = ruleEval.counts?.error || 0;
    const warnCnt = ruleEval.counts?.warn || 0;
    const infoCnt = ruleEval.counts?.info || 0;
    if (errCnt + warnCnt + infoCnt > 0) {
      slAnomalyBadge.classList.remove('hidden');
      slAnomalyBadge.className = `hud-chip ${errCnt > 0 ? 'anomaly-err' : warnCnt > 0 ? 'anomaly-warn' : ''}`;
      slAnomalyBadge.textContent = errCnt + warnCnt > 0 ? `${errCnt} Err · ${warnCnt} Warn` : `${infoCnt} Info`;
    } else {
      slAnomalyBadge.classList.add('hidden');
    }
  }

  const anomaliesOnly = Boolean(slAnomaliesOnly?.checked);
  const filtered = fields.filter((f) => {
    if (anomaliesOnly && !fieldMap.has(f.name)) return false;
    return !q || f.name.toLowerCase().includes(q) || (f.description || '').toLowerCase().includes(q);
  });

  if (filtered.length === 0) {
    if (fields.length === 0 && B.renderEmptyState) {
      container.innerHTML = B.renderEmptyState({
        title: 'No Struct Fields Defined',
        description: 'The selected schema does not define any struct fields. Choose another schema or edit its JSON.',
        actions: [
          {id: 'sl-empty-edit-json', label: 'Edit Schema JSON', primary: true},
          {id: 'sl-empty-open-hex', label: 'Open Hex Editor'}
        ]
      });
      document.getElementById('sl-empty-edit-json')?.addEventListener('click', () => {
        document.getElementById('sl-edit-json-btn')?.click();
      });
      document.getElementById('sl-empty-open-hex')?.addEventListener('click', () => {
        B.switchTab?.('tab-hex');
      });
    } else if (B.renderEmptyState) {
      container.innerHTML = B.renderEmptyState({
        title: 'No Matching Struct Members',
        description: anomaliesOnly ? 'No struct fields triggered anomaly rules.' : `No fields match "${q}".`,
        actions: [{id: 'sl-empty-clear-filter', label: 'Clear Filter', primary: true}]
      });
      document.getElementById('sl-empty-clear-filter')?.addEventListener('click', () => {
        if (slSearchInput) slSearchInput.value = '';
        if (slAnomaliesOnly) slAnomaliesOnly.checked = false;
        saveStructViewState();
        renderStructView();
      });
    } else {
      container.innerHTML = '<p class="hint">No struct fields match your filter.</p>';
    }
    return;
  }

  const rowsHtml =
      filtered
          .map((f) => {
            const res = decodeEntryFieldValue(slBytes, f, endian);
            const absOff = baseOff + f.offset;
            const baseRes = slBaselineBytes ? decodeEntryFieldValue(slBaselineBytes, f, endian) : null;
            const isDiff = Boolean(baseRes && baseRes.hex !== res.hex);
            const anom = fieldMap.get(f.name) || null;
            const anomCls = anom ? `field-anom-${anom.severity}` : '';
            const anomBadge = anom && renderInlineAnomalyBadge ? ` ${renderInlineAnomalyBadge(anom)}` : '';
            const relHex = B.toHex(f.offset, 2);
            const absHex = B.toHex(absOff, 4);
            return `
          <tr class="${isDiff ? 'diff-baseline' : ''} ${anomCls}">
            <td class="bf-mono"><span class="jump-offset-link" data-jump-file-offset="${absOff}" data-jump-length="${
                f.size}" title="Member +${relHex} · Jump to Hex Editor (@${absHex})">@${absHex}</span></td>
            <td class="bf-mono">${f.size} B</td>
            <td class="bf-mono"><strong>${escapeHtml(f.name)}</strong>${anomBadge}</td>
            <td class="bf-mono">${escapeHtml(res.hex)}</td>
            <td class="bf-mono" style="color:var(--accent);font-weight:600;">${escapeHtml(res.decoded)}${
                isDiff ? ` <span class="diff-badge" title="Baseline: ${escapeHtml(baseRes.decoded)}">${
                             escapeHtml(baseRes.hex)} → ${escapeHtml(res.hex)}</span>` :
                         ''}</td>
            <td><span class="reg-desc">${escapeHtml(f.description || '')}</span></td>
          </tr>`;
          })
          .join('');

  container.innerHTML = `
      <div class="term-box-hdr">${escapeHtml(schema.name)} (${schema.byteSpan} Bytes, ${endian.toUpperCase()})</div>
      ${renderRuleHitsBox ? renderRuleHitsBox(ruleEval.ruleHits) : ''}
      <table class="data-table resizable-cols">
        <thead>
          <tr>
            <th data-col-key="offset" style="width:88px;">Offset</th>
            <th data-col-key="size" style="width:60px;">Size</th>
            <th data-col-key="member" style="width:180px;">Member</th>
            <th data-col-key="hex" style="width:140px;">Raw Hex</th>
            <th data-col-key="value" style="width:190px;">Decoded Value</th>
            <th data-col-key="desc">Description</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;
  B.initResizableTableColumns?.(container.querySelector('.data-table'), 'structView', renderStructView);
}

function requestStructViewSlice(syncEndian = false) {
  if (!slSchemaSelect) return;
  const sch = getSchemaById(slSchemaSelect.value);
  if (syncEndian && sch) setSlEndian(sch.endianness || 'little');
  vscode.postMessage({
    type: 'readStructSlice',
    startOffset: parseAddressInput(slOffsetInput?.value, 0),
    byteSpan: sch ? sch.byteSpan : 64
  });
}

function saveStructViewState() {
  patchUiState({
    slSchemaId: slSchemaSelect?.value,
    slOffset: slOffsetInput?.value,
    slEndian: getSlEndian(),
    slAnomaliesOnly: Boolean(slAnomaliesOnly?.checked)
  });
}

let needsWorkingRefresh = false;
let hasRendered = false;
let pendingInitialReload = false;

B.modes.structView = {
  init() {
    slSchemaSelect?.addEventListener('change', () => {
      requestStructViewSlice(true);
      saveStructViewState();
    });
    slOffsetInput?.addEventListener('change', () => {
      saveStructViewState();
      requestStructViewSlice(false);
    });
    slEndianToggle?.addEventListener('click', () => {
      setSlEndian(getSlEndian() === 'big' ? 'little' : 'big');
      saveStructViewState();
      renderStructView();
    });
    slAnomaliesOnly?.addEventListener('change', () => {
      saveStructViewState();
      renderStructView();
    });
    let slSearchTimer = null;
    slSearchInput?.addEventListener('input', () => {
      clearTimeout(slSearchTimer);
      slSearchTimer = setTimeout(renderStructView, 90);
    });
    bindEditSchemaButton('sl-edit-json-btn', slSchemaSelect, 'struct-view');
    populateStructViewSelect();

    const ui = getUiState();
    let needsReload = restoreSelectOption(slSchemaSelect, ui.slSchemaId);
    if (ui.slOffset && slOffsetInput && slOffsetInput.value !== ui.slOffset) {
      slOffsetInput.value = ui.slOffset;
      needsReload = true;
    }
    if (ui.slEndian === 'little' || ui.slEndian === 'big') setSlEndian(ui.slEndian);
    if (typeof ui.slAnomaliesOnly === 'boolean' && slAnomaliesOnly) slAnomaliesOnly.checked = ui.slAnomaliesOnly;
    pendingInitialReload = needsReload;
  },
  onActivate() {
    if (!hasRendered) {
      hasRendered = true;
      renderStructView();
      if (pendingInitialReload) {
        pendingInitialReload = false;
        requestStructViewSlice(false);
      }
      return;
    }
    if (needsWorkingRefresh) {
      needsWorkingRefresh = false;
      requestStructViewSlice(false);
    }
  },
  openWithSchema(schemaId, baseOffset) {
    hasRendered = true;
    pendingInitialReload = false;
    if (slSchemaSelect) slSchemaSelect.value = schemaId;
    if (slOffsetInput) slOffsetInput.value = B.toHex(baseOffset || 0, 4);
    saveStructViewState();
    requestStructViewSlice(true);
  },
  handleMessage(msg) {
    if (msg.type === 'workingCopySynced') {
      needsWorkingRefresh = true;
      if (B.getActiveTabId?.() === 'tab-struct-view') {
        needsWorkingRefresh = false;
        requestStructViewSlice(false);
      }
      return false;
    }
    if (msg.type === 'baselineLoaded') {
      needsWorkingRefresh = true;
      if (B.getActiveTabId?.() === 'tab-struct-view') {
        needsWorkingRefresh = false;
        requestStructViewSlice(false);
      }
      return false;
    }
    if (msg.type === 'baselineCleared') {
      slBaselineBytes = null;
      renderStructView();
      return false;
    }
    if (msg.type === 'schemasLoaded' && Array.isArray(msg.schemas)) {
      const prevId = slSchemaSelect?.value || null;
      populateStructViewSelect(prevId);
      const activeId = slSchemaSelect?.value || null;
      if (activeId && msg.schemas.some((s) => s.id === activeId)) {
        needsWorkingRefresh = true;
        if (B.getActiveTabId?.() === 'tab-struct-view') {
          needsWorkingRefresh = false;
          requestStructViewSlice(false);
        }
      }
      return false;
    }
    if (msg.type === 'structSliceData') {
      slBytes = (msg.bytes || []).slice();
      slBaselineBytes = Array.isArray(msg.baselineBytes) ? msg.baselineBytes.slice() : null;
      renderStructView();
      return true;
    }
    return false;
  }
};
})(window.Binsight);
