(function() {
const {readWordBigInt, extractBitfield, computeFieldRepresentations} = window.BinsightMath;
const {
  resolveProtocolPacketSpec,
  resolveProtocolPayloadSchema: resolvePayloadSchema,
  evaluateEntryRules,
  buildFieldAnomalyMap
} = window.BinsightRules;

const toHex = (num, pad = 2) => '0x' + Number(num || 0).toString(16).toUpperCase().padStart(pad, '0');
const escapeHtml = (str) =>
    String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const PROTO_RULER_HTML = `
      <div class="proto-ruler-row">
        <div style="padding:4px 2px;font-weight:600;">Byte</div>
        <div class="proto-ruler-cell"><div>+0</div><div class="proto-bit-ticks"><span>31</span><span>24</span></div></div>
        <div class="proto-ruler-cell"><div>+1</div><div class="proto-bit-ticks"><span>23</span><span>16</span></div></div>
        <div class="proto-ruler-cell"><div>+2</div><div class="proto-bit-ticks"><span>15</span><span>8</span></div></div>
        <div class="proto-ruler-cell"><div>+3</div><div class="proto-bit-ticks"><span>7</span><span>0</span></div></div>
      </div>`;

function renderProtocolWordGrid(bytes, activeRows, endian, opts = {}) {
  const hideRsvd = Boolean(opts.hideRsvd);
  const fieldQ = String(opts.fieldQ || '').trim().toLowerCase();
  const selectedField = opts.selectedField || null;
  const interactive = Boolean(opts.interactive);
  const fieldAnomalies = opts.fieldAnomalies || null;
  const allDecoded = [];

  const wordRowsHtml =
      (activeRows || [])
          .map((r) => {
            const rowByteOffset = r.row * 4;
            if (rowByteOffset + 4 > bytes.length) return '';
            const wordValBig = readWordBigInt(bytes, rowByteOffset, 4, endian);
            const fields = (r.fields || []).slice().sort((a, b) => b.msb - a.msb);

            const boxesHtml =
                fields
                    .map((f) => {
                      const fValBig = extractBitfield(wordValBig, f.msb, f.lsb);
                      const rep = computeFieldRepresentations(fValBig, f, endian);
                      const span = f.msb - f.lsb + 1;
                      const isActive = Boolean(
                          interactive && selectedField && selectedField.row === r.row && selectedField.msb === f.msb);
                      const matchesSearch = !fieldQ || (f.name || '').toLowerCase().includes(fieldQ) ||
                          (f.description || '').toLowerCase().includes(fieldQ);
                      const searchCls = fieldQ ? (matchesSearch ? 'search-match' : 'search-dim') : '';
                      const anom = fieldAnomalies ? fieldAnomalies.get(f.name) : null;
                      const anomCls = anom ? `field-anom-${anom.severity}` : '';
                      const anomTip = anom ?
                          '\n' + anom.hits.map((h) => `[${h.severity.toUpperCase()}] ${h.name}: ${h.message}`).join('\n') :
                          '';

                      allDecoded.push({row: r.row, byteOff: rowByteOffset, f, rep, matchesSearch, anom});

                      if (hideRsvd && f.reserved) {
                        return `<div class="proto-field-box rsvd-box ${searchCls} ${anomCls}" style="grid-column: span ${
                            span};"><span class="proto-fld-name">—</span></div>`;
                      }

                      const dataAttrs = interactive ? `data-proto-row="${r.row}" data-proto-msb="${f.msb}"` : '';
                      return `
              <div class="proto-field-box ${f.reserved ? 'rsvd-box' : ''} ${isActive ? 'active' : ''} ${searchCls} ${anomCls}"
                   style="grid-column: span ${span};" ${dataAttrs}
                   title="${escapeHtml(f.name)} [${f.bits}] = ${escapeHtml(rep.hexStr)} — ${
                          escapeHtml(f.description || '')}${escapeHtml(anomTip)}">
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
              <span style="font-size:10px;">${toHex(rowByteOffset, 2)}</span>
            </div>
            ${boxesHtml}
          </div>`;
          })
          .join('');

  return {
    gridHtml: `<div class="proto-spec-grid">${PROTO_RULER_HTML}${wordRowsHtml}</div>`,
    allDecoded
  };
}

function renderEmbeddedProtocolDiagram(bytes, absBaseOffset, protoSch) {
  const spec = resolveProtocolPacketSpec(bytes, protoSch);
  if (!spec || !spec.variant) {
    return `<p class="hint">Unknown embedded ${escapeHtml(protoSch?.name || 'Protocol')} type ${
        escapeHtml(spec?.typeHex || '')}</p>`;
  }
  const endian = protoSch.endianness || 'big';
  const offHex = toHex(absBaseOffset, 6);
  const ruleEval = evaluateEntryRules(bytes, spec.variant, protoSch, endian, {subVariant: spec.subVariant});
  const fieldAnomalies = buildFieldAnomalyMap(ruleEval.ruleHits, 'entry');
  const {gridHtml, allDecoded} =
      renderProtocolWordGrid(bytes, spec.activeRows, endian, {interactive: false, fieldAnomalies});

  const kvRowsHtml =
      allDecoded.filter((item) => !item.f.reserved)
          .map((item) => {
            const absOff = absBaseOffset + item.byteOff;
            const bitLbl = item.f.msb === item.f.lsb ? `[${item.f.msb}]` : `[${item.f.msb}:${item.f.lsb}]`;
            const anomCls = item.anom ? `field-anom-${item.anom.severity}` : '';
            const badge = item.anom && window.Binsight?.renderInlineAnomalyBadge ?
                ` ${window.Binsight.renderInlineAnomalyBadge(item.anom)}` :
                '';
            return `
          <tr class="${anomCls}">
            <td class="k" style="width:44%;"><span class="jump-offset-link" data-jump-file-offset="${
                absOff}" data-jump-length="4" title="Jump to Hex Editor (@${
                toHex(absOff, 6)})">DW${item.row} ${bitLbl}</span> <strong>${escapeHtml(item.f.name)}</strong>${badge}</td>
            <td class="v">${escapeHtml(item.rep.enumName || item.rep.engineeredStr || item.rep.uintStr)} <span style="font-size:11px;color:var(--muted);">(${
                escapeHtml(item.rep.hexStr)})</span></td>
          </tr>`;
          })
          .join('');

  const hitsHtml = ruleEval.ruleHits.length > 0 && window.Binsight?.renderRuleHitsBox ?
      window.Binsight.renderRuleHitsBox(ruleEval.ruleHits) :
      '';

  return `
      <div class="term-box-hdr" style="margin-top:10px;display:flex;justify-content:space-between;align-items:center;">
        <span>Embedded ${escapeHtml(spec.title)} (<span class="jump-offset-link" data-jump-file-offset="${
      absBaseOffset}" data-jump-length="${bytes.length}" title="Jump to Hex Editor (@${offHex})">@${offHex}</span>, ${
      bytes.length} B)</span>
      </div>
      ${hitsHtml}
      <div class="proto-diagram-pane size-compact" style="padding:0;border:none;background:transparent;">
        ${gridHtml}
      </div>
      <table class="kv-table" style="margin-top:8px;">${kvRowsHtml}</table>`;
}

window.BinsightProto = {
  resolveProtocolPacketSpec,
  resolvePayloadSchema,
  renderProtocolWordGrid,
  renderEmbeddedProtocolDiagram
};
})();
