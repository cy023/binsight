(function(B) {
const {
  getSchemaById,
  toHex,
  readWordBigInt,
  extractBitfield,
  computeFieldRepresentations,
  decodeEntryFieldValue,
  updatePagination,
  renderRuleHitsBox,
  updateAnomalyBar,
  escapeHtml,
  resolveProtocolPacketSpec
} = B;
const {els, state, requestProtocolScan, saveProtocolState} = B.protoState;

function resolvePayloadSchema(pkt, variant, sch) {
  if (!variant?.payloadRef || !sch?.payloadSchemas) return null;
  const ref = variant.payloadRef;
  if (typeof ref === 'string') return sch.payloadSchemas[ref] || null;
  if (ref.match && Array.isArray(pkt.headerBytes)) {
    const mOff = ref.match.offset || 0;
    const mVal = pkt.headerBytes[mOff];
    if (Array.isArray(ref.match.values) && !ref.match.values.includes(mVal)) {
      return ref.default ? sch.payloadSchemas[ref.default] || null : null;
    }
  }
  if (ref.byByte && Array.isArray(pkt.headerBytes)) {
    const bVal = pkt.headerBytes[ref.byByte.offset || 0];
    if (bVal !== undefined) {
      const hexKey = '0x' + bVal.toString(16).toUpperCase().padStart(2, '0');
      const targetKey = (ref.byByte.map && ref.byByte.map[hexKey]) || ref.default;
      if (targetKey) return sch.payloadSchemas[targetKey] || null;
    }
  }
  return ref.default ? sch.payloadSchemas[ref.default] || null : null;
}

function renderPayloadSection(pkt, variant, sch) {
  if (!pkt.payloadBytes || pkt.payloadBytes.length === 0) return '';
  const payloadBaseOff = pkt.fileOffset + (pkt.headerSize || 32);
  const ps = resolvePayloadSchema(pkt, variant, sch);
  const endian = ps?.endianness || sch.endianness || 'big';

  let structuredHtml = '';
  if (ps && Array.isArray(ps.fields) && ps.fields.length > 0) {
    const rowsHtml =
        ps.fields
            .filter((f) => f.offset < pkt.payloadBytes.length)
            .map((f) => {
              const absOff = payloadBaseOff + f.offset;
              const offHex = toHex(absOff, 4);
              let hexStr = '';
              let decodedStr = '';
              if (f.type === 'utf16be') {
                const slice = pkt.payloadBytes.slice(f.offset, Math.min(pkt.payloadBytes.length, f.offset + (f.size || 64)));
                let chars = '';
                for (let i = 0; i + 1 < slice.length; i += 2) {
                  const code = (slice[i] << 8) | slice[i + 1];
                  if (code === 0) break;
                  chars += String.fromCharCode(code);
                }
                hexStr = slice.slice(0, 8).map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ') +
                    (slice.length > 8 ? ' ...' : '');
                decodedStr = `"${chars}"`;
              } else {
                const res = decodeEntryFieldValue(pkt.payloadBytes, f, endian);
                hexStr = res.hex;
                decodedStr = res.decoded;
              }
              return `
          <tr>
            <td class="bf-mono" style="color:var(--muted);">+0x${
                  f.offset.toString(16).toUpperCase().padStart(
                      2, '0')} <span class="jump-offset-link" data-jump-file-offset="${absOff}" data-jump-length="${
                  f.size || 1}" title="Jump to Hex Editor (@${offHex})">@${offHex}</span></td>
            <td class="bf-mono"><strong>${escapeHtml(f.name)}</strong></td>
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

  const headerHtml = `
      <div class="term-box-hdr" style="display:flex;justify-content:space-between;align-items:center;">
        <span>Packet #${pkt.index}: ${
      escapeHtml(titleText)} (<span class="jump-offset-link" data-jump-file-offset="${
      pkt.fileOffset}" data-jump-length="${pkt.totalLength || 1}" title="Jump to Hex Editor (@${offHex})">@${offHex}</span>, ${
      pkt.totalLength} B)</span>
        <span class="hint">${escapeHtml(variant.description || '')}</span>
      </div>`;

  const rulerHtml = `
      <div class="proto-ruler-row">
        <div style="padding:4px 2px;font-weight:600;">Byte</div>
        <div class="proto-ruler-cell"><div>+0</div><div class="proto-bit-ticks"><span>31</span><span>24</span></div></div>
        <div class="proto-ruler-cell"><div>+1</div><div class="proto-bit-ticks"><span>23</span><span>16</span></div></div>
        <div class="proto-ruler-cell"><div>+2</div><div class="proto-bit-ticks"><span>15</span><span>8</span></div></div>
        <div class="proto-ruler-cell"><div>+3</div><div class="proto-bit-ticks"><span>7</span><span>0</span></div></div>
      </div>`;

  const fieldQ = els.fieldSearch ? els.fieldSearch.value.trim().toLowerCase() : '';
  const allDecodedRows = [];
  const wordRowsHtml =
      activeRows
          .map((r) => {
            const rowByteOffset = r.row * 4;
            const wordValBig = readWordBigInt(pkt.headerBytes, rowByteOffset, 4, sch.endianness || 'big');
            const fields = (r.fields || []).slice().sort((a, b) => b.msb - a.msb);

            const boxesHtml =
                fields
                    .map((f) => {
                      const fValBig = extractBitfield(wordValBig, f.msb, f.lsb);
                      const rep = computeFieldRepresentations(fValBig, f, sch.endianness || 'big');
                      const span = f.msb - f.lsb + 1;
                      const isActive =
                          state.selectedProtoField && state.selectedProtoField.row === r.row &&
                          state.selectedProtoField.msb === f.msb;
                      const matchesSearch = !fieldQ || (f.name || '').toLowerCase().includes(fieldQ) ||
                          (f.description || '').toLowerCase().includes(fieldQ);
                      const searchCls = fieldQ ? (matchesSearch ? 'search-match' : 'search-dim') : '';

                      allDecodedRows.push({row: r.row, byteOff: rowByteOffset, f, rep, matchesSearch});

                      if (hideRsvd && f.reserved) {
                        return `<div class="proto-field-box rsvd-box ${searchCls}" style="grid-column: span ${
                            span};"><span class="proto-fld-name">—</span></div>`;
                      }

                      return `
              <div class="proto-field-box ${f.reserved ? 'rsvd-box' : ''} ${isActive ? 'active' : ''} ${searchCls}"
                   style="grid-column: span ${span};"
                   data-proto-row="${r.row}" data-proto-msb="${f.msb}"
                   title="${escapeHtml(f.name)} [${f.bits}] = ${escapeHtml(rep.hexStr)} — ${
                          escapeHtml(f.description || '')}">
                <span class="proto-fld-name">${escapeHtml(f.name)}</span>
                ${
                          rep.enumName ?
                              `<span class="proto-fld-enum">${escapeHtml(rep.enumName)}</span>` :
                              `<span class="proto-fld-val">${escapeHtml(rep.engineeredStr || rep.hexStr)}</span>`}
              </div>`;
                    })
                    .join('');

            return `
          <div class="proto-word-row">
            <div class="proto-row-offset">
              <strong>+${rowByteOffset}</strong>
              <span style="font-size:9.5px;">${toHex(rowByteOffset, 2)}</span>
            </div>
            ${boxesHtml}
          </div>`;
          })
          .join('');

  const detailRowsHtml =
      allDecodedRows.filter((item) => !(hideRsvd && item.f.reserved) && (!fieldQ || item.matchesSearch))
          .map((item) => {
            const isActive =
                state.selectedProtoField && state.selectedProtoField.row === item.row &&
                state.selectedProtoField.msb === item.f.msb;
            const bitLbl = item.f.msb === item.f.lsb ? `[${item.f.msb}]` : `[${item.f.msb}:${item.f.lsb}]`;
            return `
          <tr class="entry-row ${isActive ? 'selected' : ''}" data-proto-row="${item.row}" data-proto-msb="${
                item.f.msb}">
            <td class="bf-mono" style="color:var(--muted);">DW${item.row} ${bitLbl}</td>
            <td class="bf-mono"><strong>${escapeHtml(item.f.name)}</strong></td>
            <td class="bf-mono">${escapeHtml(item.rep.hexStr)}</td>
            <td class="bf-mono" style="color:var(--accent);">${
                escapeHtml(item.rep.enumName || item.rep.engineeredStr || item.rep.uintStr)}</td>
            <td><span class="reg-desc">${escapeHtml(item.f.description || '')}</span></td>
          </tr>`;
          })
          .join('');

  const payloadHtml = renderPayloadSection(pkt, variant, sch);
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
      <div class="proto-spec-grid">
        ${rulerHtml}
        ${wordRowsHtml}
      </div>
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

  diagWrap.classList.remove('size-compact', 'size-normal', 'size-large');
  diagWrap.classList.add('size-compact');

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
