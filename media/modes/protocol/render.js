(function(B) {
const {
  getSchemaById,
  toHex,
  decodeEntryFieldValue,
  updatePagination,
  renderRuleHitsBox,
  renderInlineAnomalyBadge,
  buildFieldAnomalyMap,
  updateAnomalyBar,
  escapeHtml,
  resolveProtocolPacketSpec,
  resolvePayloadSchema,
  renderProtocolWordGrid
} = B;
const {els, state, requestProtocolScan, saveProtocolState} = B.protoState;

function renderPayloadSection(pkt, variant, sch, payloadAnomalies = null) {
  if (!pkt.payloadBytes || pkt.payloadBytes.length === 0) return '';
  const payloadBaseOff = pkt.fileOffset + (pkt.headerSize || 32);
  const ps = resolvePayloadSchema(pkt.headerBytes, variant, sch);
  const endian = ps?.endianness || sch.endianness || 'big';

  let structuredHtml = '';
  if (ps && Array.isArray(ps.fields) && ps.fields.length > 0) {
    const rowsHtml =
        ps.fields
            .filter((f) => f.offset < pkt.payloadBytes.length)
            .map((f) => {
              const absOff = payloadBaseOff + f.offset;
              const offHex = toHex(absOff, 4);
              const {hex: hexStr, decoded: decodedStr} = decodeEntryFieldValue(pkt.payloadBytes, f, endian);
              const anom = payloadAnomalies ? payloadAnomalies.get(f.name) : null;
              const anomCls = anom ? `field-anom-${anom.severity}` : '';
              const anomBadge = anom && renderInlineAnomalyBadge ? ` ${renderInlineAnomalyBadge(anom)}` : '';
              return `
          <tr class="${anomCls}">
            <td class="bf-mono" style="color:var(--muted);">+0x${
                  f.offset.toString(16).toUpperCase().padStart(
                      2, '0')} <span class="jump-offset-link" data-jump-file-offset="${absOff}" data-jump-length="${
                  f.size || 1}" title="Jump to Hex Editor (@${offHex})">@${offHex}</span></td>
            <td class="bf-mono"><strong>${escapeHtml(f.name)}</strong>${anomBadge}</td>
            <td class="bf-mono">${escapeHtml(hexStr)}</td>
            <td class="bf-mono" style="color:var(--accent);font-weight:600;">${escapeHtml(decodedStr)}</td>
            <td><span class="reg-desc">${escapeHtml(f.description || '')}</span></td>
          </tr>`;
            })
            .join('');
    structuredHtml = `
      <div class="term-box-hdr">Payload — ${escapeHtml(ps.name)} (${pkt.dataSegBytes} B)</div>
      <table class="data-table">
        <tbody>${rowsHtml}</tbody>
      </table>`;
  } else {
    structuredHtml = `<div class="term-box-hdr">Payload (${pkt.dataSegBytes} B)</div>`;
  }

  const rawHexStr = pkt.payloadBytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
  const rawAsciiStr =
      pkt.payloadBytes.map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.')).join('');

  return `<div style="margin-top:8px;">
    ${structuredHtml}
    <details ${ps ? '' : 'open'} style="margin-top:6px;">
      <summary class="hint" style="cursor:pointer;user-select:none;">Raw Payload Hex / ASCII (${
      pkt.payloadBytes.length} B)</summary>
      <div class="bf-mono" style="font-size:12px;color:var(--muted);word-break:break-all;margin-top:4px;">${
      escapeHtml(rawHexStr)}</div>
      <div class="bf-mono" style="font-size:12px;color:var(--vscode-foreground);word-break:break-all;margin-top:2px;">ASCII: ${
      escapeHtml(rawAsciiStr)}</div>
    </details>
  </div>`;
}

function renderProtocolDiagram(pkt, sch) {
  const diagWrap = document.getElementById('proto-diagram-wrap');
  if (!diagWrap || !pkt) return;
  const variant = sch.variants && sch.variants[pkt.typeHex];
  const hideRsvd = els.hideRsvd ? els.hideRsvd.checked : false;
  const offHex = toHex(pkt.fileOffset, 4);

  if (!variant) {
    diagWrap.innerHTML = `
        <div class="term-box-hdr">Packet #${pkt.index} (<span class="jump-offset-link" data-jump-file-offset="${
        pkt.fileOffset}" data-jump-length="${pkt.totalLength || 1}" title="Jump to Hex Editor (@${offHex})">@${
        offHex}</span>) — Unknown Type ${escapeHtml(pkt.typeHex)}</div>
        <p class="hint">No diagram definition found for type ${escapeHtml(pkt.typeHex)}.</p>`;
    return;
  }

  const spec = resolveProtocolPacketSpec(pkt.headerBytes, sch);
  const activeRows = spec?.activeRows || variant.rows || [];
  const titleText = spec?.title || variant.name;

  const corr = state.protoResult?.correlation || state.lastCorrelation || null;
  const pairInfo = corr?.pairMap ? corr.pairMap[pkt.index] : null;
  const pairBtnHtml = pairInfo ?
      ` <button class="btn analytics-chip sev-info" data-proto-jump-pkt="${pairInfo.partnerIndex}" title="Jump to paired ${
          escapeHtml(pairInfo.partnerType)} (@${toHex(pairInfo.partnerOffset, 4)})">↔ ${
          pairInfo.role === 'request' ? 'Resp' : 'Req'} #${pairInfo.partnerIndex}</button>` :
      '';

  const headerHtml = `
      <div class="term-box-hdr" style="display:flex;justify-content:space-between;align-items:center;">
        <span>Packet #${pkt.index}: ${
      escapeHtml(titleText)} (<span class="jump-offset-link" data-jump-file-offset="${
      pkt.fileOffset}" data-jump-length="${pkt.totalLength || 1}" title="Jump to Hex Editor (@${offHex})">@${offHex}</span>, ${
      pkt.totalLength} B)${pairBtnHtml}</span>
        <span class="hint">${escapeHtml(variant.description || '')}</span>
      </div>`;

  const fieldQ = els.fieldSearch ? els.fieldSearch.value.trim().toLowerCase() : '';
  const entryAnomalies = buildFieldAnomalyMap ? buildFieldAnomalyMap(pkt.ruleHits, 'entry') : new Map();
  const payloadAnomalies = buildFieldAnomalyMap ? buildFieldAnomalyMap(pkt.ruleHits, 'payload') : new Map();
  const {gridHtml, allDecoded: allDecodedRows} = renderProtocolWordGrid(
      pkt.headerBytes, activeRows, sch.endianness || 'big',
      {hideRsvd, fieldQ, selectedField: state.selectedProtoField, interactive: true, fieldAnomalies: entryAnomalies});

  const detailRowsHtml =
      allDecodedRows.filter((item) => !(hideRsvd && item.f.reserved) && (!fieldQ || item.matchesSearch))
          .map((item) => {
            const isActive =
                state.selectedProtoField && state.selectedProtoField.row === item.row &&
                state.selectedProtoField.msb === item.f.msb;
            const bitLbl = item.f.msb === item.f.lsb ? `[${item.f.msb}]` : `[${item.f.msb}:${item.f.lsb}]`;
            const anomCls = item.anom ? `field-anom-${item.anom.severity}` : '';
            const anomBadge = item.anom && renderInlineAnomalyBadge ? ` ${renderInlineAnomalyBadge(item.anom)}` : '';
            return `
          <tr class="entry-row ${isActive ? 'selected' : ''} ${anomCls}" data-proto-row="${item.row}" data-proto-msb="${
                item.f.msb}">
            <td class="bf-mono" style="color:var(--muted);">DW${item.row} ${bitLbl}</td>
            <td class="bf-mono"><strong>${escapeHtml(item.f.name)}</strong>${anomBadge}</td>
            <td class="bf-mono">${escapeHtml(item.rep.hexStr)}</td>
            <td class="bf-mono" style="color:var(--accent);">${
                escapeHtml(item.rep.enumName || item.rep.engineeredStr || item.rep.uintStr)}</td>
            <td><span class="reg-desc">${escapeHtml(item.f.description || '')}</span></td>
          </tr>`;
          })
          .join('');

  const payloadHtml = renderPayloadSection(pkt, variant, sch, payloadAnomalies);
  const showDetails = els.showDetails ? els.showDetails.checked : true;
  const detailsSectionHtml = showDetails ? `<div style="margin-top:8px;">
           <table class="data-table">
             <tbody>${detailRowsHtml}</tbody>
           </table>
         </div>` :
                                           '';

  diagWrap.innerHTML = `
      ${headerHtml}
      ${renderRuleHitsBox(pkt.ruleHits)}
      ${gridHtml}
      ${payloadHtml}
      ${detailsSectionHtml}`;
}

function renderProtocolView() {
  const listWrap = document.getElementById('proto-list-wrap');
  const diagWrap = document.getElementById('proto-diagram-wrap');
  const countBadge = document.getElementById('proto-pkt-count');
  if (!listWrap || !diagWrap || !els.schemaSelect) return;

  const sch = getSchemaById(els.schemaSelect.value);
  if (!state.protoResult || sch.mode !== 'protocol-analyze') {
    listWrap.innerHTML = '<p class="hint">Select a Protocol schema (e.g. UFS_UPIU).</p>';
    diagWrap.innerHTML = '';
    return;
  }

  const totalMatched = state.protoResult.matchedCount ?? (state.protoResult.packets || []).length;
  const curPage = state.protoResult.page ?? 0;
  const totalPages = state.protoResult.totalPages ?? 1;
  if (countBadge) countBadge.textContent = `${totalMatched.toLocaleString()}`;
  updateAnomalyBar('proto-anomaly-bar', 'proto-anomaly-badge', state.protoResult.anomalyCounts);
  updatePagination('proto', curPage, totalPages, `${curPage + 1} / ${totalPages}`);

  const corrBar = document.getElementById('proto-corr-bar');
  if (corrBar) {
    const corr = state.protoResult.correlation || state.lastCorrelation || null;
    if (corr && corr.totalTransactions > 0) {
      const chips = [
        `<span class="analytics-chip" title="Completed / Total Request Transactions">Tx ${corr.completedCount}/${
            corr.totalTransactions}</span>`
      ];
      if (corr.orphanCount > 0) {
        const firstOrphan = corr.orphanRequests?.[0];
        chips.push(`<button class="analytics-chip sev-error" data-proto-jump-pkt="${
            firstOrphan ? firstOrphan.reqIndex : 0}" title="Jump to first orphan request (Tag ${
            escapeHtml(firstOrphan?.tag || '')})">⚠ ${corr.orphanCount} Orphan Req</button>`);
      }
      if (corr.duplicateTagCount > 0) {
        const firstDup = corr.duplicateTags?.[0];
        chips.push(`<button class="analytics-chip sev-error" data-proto-jump-pkt="${
            firstDup ? firstDup.newReqIndex : 0}" title="Jump to first duplicate in-flight tag (${
            escapeHtml(firstDup?.tag || '')})">⚠ ${corr.duplicateTagCount} Dup Tag</button>`);
      }
      if (corr.unmatchedCount > 0) {
        const firstUn = corr.unmatchedResponses?.[0];
        chips.push(`<button class="analytics-chip sev-warn" data-proto-jump-pkt="${
            firstUn ? firstUn.index : 0}" title="Jump to first unmatched response/data packet">⚠ ${
            corr.unmatchedCount} Unmatched</button>`);
      }
      corrBar.innerHTML = chips.join('');
      corrBar.classList.remove('hidden');
    } else {
      corrBar.innerHTML = '';
      corrBar.classList.add('hidden');
    }
  }

  const packets = state.protoResult.packets || [];
  if (packets.length === 0) {
    listWrap.innerHTML = `
        <div class="empty-state-box">
          <p>No packets match the current filter or offset.</p>
          <button id="proto-reset-filters" class="btn">Reset Filters</button>
        </div>`;
    document.getElementById('proto-reset-filters')?.addEventListener('click', () => {
      if (els.typeFilter) els.typeFilter.value = 'all';
      if (els.anomaliesOnly) els.anomaliesOnly.checked = false;
      saveProtocolState();
      requestProtocolScan(0);
    });
    diagWrap.innerHTML = '<p class="hint">No packet selected.</p>';
    return;
  }

  if (state.selectedProtoIdx >= packets.length) state.selectedProtoIdx = 0;

  const curGlobalMatchIdx = curPage * (state.protoResult.pageSize || 100) + state.selectedProtoIdx;
  if (els.entryInput) els.entryInput.value = String(curGlobalMatchIdx);
  const prevEntryBtn = document.getElementById('proto-prev-entry');
  const nextEntryBtn = document.getElementById('proto-next-entry');
  if (prevEntryBtn) prevEntryBtn.disabled = curGlobalMatchIdx <= 0;
  if (nextEntryBtn) nextEntryBtn.disabled = curGlobalMatchIdx + 1 >= totalMatched;

  const listRows = packets
                       .map((pkt, idx) => {
                         const selCls = idx === state.selectedProtoIdx ? 'selected' : '';
                         const sevCls = pkt.severity ? `sev-${pkt.severity}` : '';
                         const offHex = toHex(pkt.fileOffset, 4);
                         return `
          <tr class="entry-row ${selCls} ${sevCls}" data-proto-idx="${idx}">
            <td class="bf-mono">#${pkt.index}</td>
            <td class="bf-mono"><span class="jump-offset-link" data-jump-file-offset="${
                             pkt.fileOffset}" data-jump-length="${pkt.totalLength || 1}" title="Jump to Hex Editor (@${
                             offHex})">${offHex}</span></td>
            <td class="bf-mono"><strong>${escapeHtml(pkt.variantName)}</strong></td>
            <td class="bf-mono" style="color:var(--muted);">${pkt.taskTag}</td>
          </tr>`;
                       })
                       .join('');

  listWrap.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th style="width:42px;">#</th>
            <th style="width:68px;">Offset</th>
            <th>Transaction Type</th>
            <th style="width:65px;">Tag</th>
          </tr>
        </thead>
        <tbody>${listRows}</tbody>
      </table>`;

  renderProtocolDiagram(packets[state.selectedProtoIdx], sch);
}

B.protoRender = {
  renderProtocolDiagram,
  renderProtocolView
};
})(window.Binsight);
