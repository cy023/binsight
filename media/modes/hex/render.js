(function(B) {
const {report, toHex, escapeHtml, copyWithFeedback, setTabDirty, patchUiState, getSchemaById} = B;
const {state, getTotalSize, getByteAtAbs, setSelectionAbs} = B.hexState;
const {formatOffset, decodeByteChar, decodeInspectorRows, buildSchemaOverlayMap} = B.hexCodec;

const ROW_HEIGHT_PX = 21;

function getVisibleRowCount() {
  const container = document.getElementById('hex-rows');
  const h = container && container.clientHeight > 60 ? container.clientHeight : 480;
  return Math.max(8, Math.floor(h / ROW_HEIGHT_PX));
}

function getMaxTopOffset() {
  const totalSize = getTotalSize();
  if (totalSize <= 0) return 0;
  const visBytes = getVisibleRowCount() * state.rowWidth;
  if (totalSize <= visBytes) return 0;
  const lastRowStart = Math.floor((totalSize - 1) / state.rowWidth) * state.rowWidth;
  return Math.max(0, lastRowStart - (getVisibleRowCount() - 1) * state.rowWidth);
}

function buildPageHighlightSets(viewStart, length) {
  const viewEnd = viewStart + length;
  const searchSet = new Set();
  const currentSearchSet = new Set();
  const curOffset = state.activeSearchOffset;
  for (const m of state.searchMatches || []) {
    const mLen = m.length || 1;
    const mStart = Math.max(viewStart, m.offset);
    const mEnd = Math.min(viewEnd, m.offset + mLen);
    const isCurrent = curOffset !== null ? m.offset === curOffset : (state.selStartAbs >= m.offset && state.selStartAbs < m.offset + mLen);
    for (let p = mStart; p < mEnd; p++) {
      searchSet.add(p);
      if (isCurrent) currentSearchSet.add(p);
    }
  }
  let schemaMap = null;
  if (state.schemaOverlayId) {
    const schema = getSchemaById?.(state.schemaOverlayId);
    if (schema) {
      schemaMap = buildSchemaOverlayMap(schema, state.schemaOverlayOffset || 0, viewStart, length);
    }
  }
  return {searchSet, currentSearchSet, schemaMap};
}

function updateScrollbar() {
  const track = document.getElementById('hex-scrollbar');
  const thumb = document.getElementById('hex-scrollbar-thumb');
  if (!track || !thumb) return;
  const totalSize = getTotalSize();
  const visBytes = getVisibleRowCount() * state.rowWidth;
  if (totalSize <= visBytes || totalSize <= 0) {
    thumb.style.height = '100%';
    thumb.style.top = '0px';
    track.classList.add('disabled');
    return;
  }
  track.classList.remove('disabled');
  const trackH = track.clientHeight || 480;
  const thumbH = Math.max(24, Math.min(trackH, Math.round((visBytes / totalSize) * trackH)));
  const maxTop = Math.max(1, getMaxTopOffset());
  const ratio = Math.max(0, Math.min(1, state.viewTopOffset / maxTop));
  const topPx = Math.round(ratio * (trackH - thumbH));
  thumb.style.height = `${thumbH}px`;
  thumb.style.top = `${topPx}px`;
}

function updateHexDiffBar() {
  const bar = document.getElementById('hex-diff-bar');
  const badge = document.getElementById('hex-diff-badge');
  const prevBtn = document.getElementById('hex-prev-diff');
  const nextBtn = document.getElementById('hex-next-diff');
  if (!bar || !badge) return;
  if (!state.diffSummary) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  const n = state.diffSummary.totalDiffBytes || 0;
  const rCount = (state.diffSummary.regions || []).length;
  badge.textContent =
      n === 0 ? '0 B diff' : `${n.toLocaleString()} B diff (${rCount}${state.diffSummary.truncated ? '+' : ''})`;
  badge.classList.toggle('anomaly-err', n > 0);
  if (prevBtn) prevBtn.disabled = rCount === 0;
  if (nextBtn) nextBtn.disabled = rCount === 0;
}

function updateHexStatusBar() {
  const offEl = document.getElementById('hex-status-offset');
  const selEl = document.getElementById('hex-status-sel');
  const valEl = document.getElementById('hex-status-val');
  const modeEl = document.getElementById('hex-status-mode');
  const absOffset = state.selStartAbs;

  if (offEl) {
    offEl.textContent = `Offset: ${toHex(absOffset, 4)} (${absOffset})`;
  }
  if (selEl) {
    if (state.selLength > 1) {
      const endAbs = absOffset + state.selLength - 1;
      selEl.textContent = `Sel: ${toHex(absOffset, 2)}..${toHex(endAbs, 2)} (${state.selLength.toLocaleString()} B)`;
    } else {
      selEl.textContent = `Sel: 1 B`;
    }
  }
  if (valEl) {
    const b = getByteAtAbs(absOffset);
    if (b !== undefined) {
      valEl.textContent =
          `0x${b.toString(16).toUpperCase().padStart(2, '0')} | ${b} | ${b.toString(2).padStart(8, '0')}`;
    } else {
      valEl.textContent = '—';
    }
  }
  if (modeEl) {
    if (state.hexEditMode) {
      modeEl.textContent =
          `Edit (${state.hexInputMode === 'text' ? 'Text' : 'Hex'}${state.isDirty ? ' · Modified' : ''})`;
      modeEl.classList.add('dirty');
    } else {
      modeEl.textContent = state.isDirty ? 'Read-Only (Modified)' : 'Read-Only';
      modeEl.classList.toggle('dirty', state.isDirty);
    }
  }
}

function updateHexEditControls() {
  const hasEdits = state.isDirty;
  const editToggle = document.getElementById('btn-hex-edit-toggle');
  if (editToggle) {
    editToggle.classList.toggle('active', state.hexEditMode);
    editToggle.setAttribute('aria-pressed', state.hexEditMode ? 'true' : 'false');
    editToggle.textContent = state.hexEditMode ? 'Editing' : 'Read-Only';
  }

  const showHistory = state.canUndo || state.canRedo || hasEdits;
  document.getElementById('hex-undo-btn')?.classList.toggle('hidden', !showHistory);
  document.getElementById('hex-redo-btn')?.classList.toggle('hidden', !showHistory);
  const undoBtn = document.getElementById('hex-undo-btn');
  const redoBtn = document.getElementById('hex-redo-btn');
  if (undoBtn) undoBtn.disabled = !state.canUndo;
  if (redoBtn) redoBtn.disabled = !state.canRedo;

  const banner = document.getElementById('hex-edit-banner');
  const bannerText = document.getElementById('hex-edit-banner-text');
  const bannerRevert = document.getElementById('hex-banner-revert');
  const bannerSaveInPlace = document.getElementById('hex-banner-save-inplace');
  const bannerSave = document.getElementById('hex-banner-save');
  if (banner) {
    banner.classList.toggle('hidden', !hasEdits);
    banner.classList.toggle('dirty', hasEdits);
  }
  if (bannerText) {
    const modeLabel = state.hexInputMode === 'text' ? 'ASCII Text' : 'Hex Nibbles';
    bannerText.textContent = `Modified · ${modeLabel} · Ctrl+S Save`;
  }
  bannerRevert?.classList.toggle('hidden', !hasEdits);
  bannerSaveInPlace?.classList.toggle('hidden', !hasEdits);
  bannerSave?.classList.toggle('hidden', !hasEdits);

  setTabDirty?.('tab-hex', hasEdits);
  B.syncModeStatusPill?.();
  updateHexStatusBar();
}

function renderHexColumnHeader() {
  const hdrEl = document.getElementById('hex-col-header');
  if (!hdrEl) return;
  const g = Math.max(1, state.groupSize || 1);
  let html = '';
  for (let j = 0; j < state.rowWidth; j++) {
    html += `<span class="hb-hdr">${j.toString(16).toUpperCase().padStart(2, '0')}</span>`;
    if ((j + 1) < state.rowWidth) {
      if ((j + 1) % g === 0) html += ' ';
      if ((j + 1) % 8 === 0) html += ' ';
    }
  }
  hdrEl.innerHTML = html;
}

function renderHexChunk() {
  renderHexColumnHeader();
  const container = document.getElementById('hex-rows');
  const totalSize = getTotalSize();
  const visRows = getVisibleRowCount();
  const maxTop = getMaxTopOffset();
  state.viewTopOffset = Math.max(0, Math.min(state.viewTopOffset, maxTop));

  const viewStart = state.viewTopOffset;
  const viewLen = Math.min(visRows * state.rowWidth, Math.max(0, totalSize - viewStart));
  const endOffset = Math.max(0, viewStart + viewLen - 1);

  const pageInd = document.getElementById('page-indicator');
  if (pageInd) {
    pageInd.textContent = totalSize > 0 ? `0x${viewStart.toString(16).toUpperCase().padStart(8, '0')} .. 0x${
                                              endOffset.toString(16).toUpperCase().padStart(8, '0')}` :
                                          'EMPTY (0 B)';
  }

  if (totalSize === 0) {
    container.innerHTML = `
      <div class="empty-state-box">
        <p>Empty file (0 bytes).</p>
      </div>`;
    updateScrollbar();
    return;
  }

  setSelectionAbs(state.selStartAbs, state.selLength);
  const {searchSet, currentSearchSet, schemaMap} = buildPageHighlightSets(viewStart, viewLen);
  const chunkOff = state.currentHexChunk.offset || 0;
  const g = Math.max(1, state.groupSize || 1);
  const selStart = state.selStartAbs;
  const selEnd = state.selStartAbs + state.selLength;
  const rowsHtml = [];

  for (let i = 0; i < viewLen; i += state.rowWidth) {
    const rowAbs = viewStart + i;
    const rowOffset = formatOffset(rowAbs, 'hex', 8);
    let hexPart = '';
    let asciiPart = '';

    for (let j = 0; j < state.rowWidth; j++) {
      const absOff = rowAbs + j;
      if (absOff < totalSize) {
        const b = getByteAtAbs(absOff);
        if (b === undefined) {
          hexPart += `<span class="hb" data-abs="${absOff}">..</span>`;
          asciiPart += `<span class="ab" data-abs="${absOff}"> </span>`;
        } else {
          const baseIdx = absOff - chunkOff;
          const isDiff = state.currentBaselineBytes && baseIdx >= 0 &&
              (baseIdx < state.currentBaselineBytes.length ? b !== state.currentBaselineBytes[baseIdx] : true);
          const isSearch = searchSet.has(absOff);
          const isCurSearch = isSearch && currentSearchSet.has(absOff);
          const sch = schemaMap ? schemaMap.get(absOff) : null;
          const isSel = absOff >= selStart && absOff < selEnd;
          const selCls = isSel ? (absOff === selStart ? ' active' : ' in-range') : '';
          const searchCls = isSearch ? (isCurSearch ? ' search-hit search-hit-current' : ' search-hit') : '';
          const cls =
              `${selCls}${isDiff ? ' diff-baseline' : ''}${searchCls}${sch ? ' schema-hit' : ''}`;
          const hexStr = b.toString(16).toUpperCase().padStart(2, '0');
          const ch = escapeHtml(decodeByteChar(b, 'ascii'));

          const titleParts = [];
          if (sch) titleParts.push(`Field: ${sch.label}`);
          if (isDiff) {
            if (baseIdx < state.currentBaselineBytes.length) {
              const baseB = state.currentBaselineBytes[baseIdx];
              titleParts.push(
                  `Baseline: 0x${baseB.toString(16).toUpperCase().padStart(2, '0')} → Current: 0x${hexStr}`);
            } else {
              titleParts.push(`Past Baseline EOF → Current: 0x${hexStr}`);
            }
          }
          const titleAttr = titleParts.length > 0 ? ` title="${escapeHtml(titleParts.join(' | '))}"` : '';
          const styleAttr = sch ? ` style="--schema-color:${escapeHtml(sch.color)}"` : '';

          hexPart += `<span class="hb${cls}" data-abs="${absOff}"${titleAttr}${styleAttr}>${hexStr}</span>`;
          asciiPart += `<span class="ab${cls}" data-abs="${absOff}"${titleAttr}${styleAttr}>${ch}</span>`;
        }
      } else {
        hexPart += '<span class="hb">  </span>';
        asciiPart += ' ';
      }
      if ((j + 1) < state.rowWidth) {
        if ((j + 1) % g === 0) hexPart += ' ';
        if ((j + 1) % 8 === 0) hexPart += ' ';
      }
    }

    rowsHtml.push(`<div class="hex-row"><span class="hex-offset">${rowOffset}</span><span class="hex-bytes">${
        hexPart}</span><span class="hex-ascii">${asciiPart}</span></div>`);
  }

  container.innerHTML = rowsHtml.join('');
  updateScrollbar();
  updateHexStatusBar();
  renderHexInspector();
}

function selectHexByte(absOffset, rangeLen = 1) {
  setSelectionAbs(absOffset, rangeLen);
  const container = document.getElementById('hex-rows');
  container.querySelectorAll('.hb.active, .ab.active, .hb.in-range, .ab.in-range, .search-hit-current').forEach((el) => {
    el.classList.remove('active', 'in-range', 'search-hit-current');
  });
  const visEnd = state.viewTopOffset + getVisibleRowCount() * state.rowWidth;
  const s = Math.max(state.viewTopOffset, state.selStartAbs);
  const e = Math.min(visEnd, state.selStartAbs + state.selLength);
  for (let abs = s; abs < e; abs++) {
    const cls = abs === state.selStartAbs ? 'active' : 'in-range';
    container.querySelectorAll(`[data-abs="${abs}"]`).forEach((el) => el.classList.add(cls));
  }
  if ((state.searchMatches || []).length > 0) {
    const curOff = state.activeSearchOffset;
    const activeMatch = curOff !== null
      ? state.searchMatches.find((m) => m.offset === curOff)
      : state.searchMatches.find((m) => state.selStartAbs >= m.offset && state.selStartAbs < m.offset + (m.length || 1));
    if (activeMatch) {
      const mStart = Math.max(state.viewTopOffset, activeMatch.offset);
      const mEnd = Math.min(visEnd, activeMatch.offset + (activeMatch.length || 1));
      for (let abs = mStart; abs < mEnd; abs++) {
        container.querySelectorAll(`[data-abs="${abs}"]`).forEach((el) => el.classList.add('search-hit-current'));
      }
    }
  }
  updateHexStatusBar();
  renderHexInspector();
}

function renderHexInspector() {
  const body = document.getElementById('hex-inspector-body');
  const pane = document.getElementById('hex-inspector');
  if (!body || !pane || pane.classList.contains('hidden')) return;
  const totalSize = getTotalSize();
  if (totalSize <= 0 || getByteAtAbs(state.selStartAbs) === undefined) {
    body.innerHTML = '<p class="hint">Select a byte to inspect decoded values.</p>';
    return;
  }
  const endianEl = document.getElementById('hex-inspector-endian');
  const littleEndian = !endianEl || endianEl.value !== 'big';
  const avail = Math.min(16, totalSize - state.selStartAbs);
  const slice = [];
  for (let i = 0; i < avail; i++) {
    const b = getByteAtAbs(state.selStartAbs + i);
    if (b === undefined) break;
    slice.push(b);
  }

  const rows = decodeInspectorRows(slice, littleEndian);
  body.innerHTML = rows.map(
                           (r) => `
      <div class="inspector-row${r.editable ? ' editable' : ''}" data-key="${r.key}" data-copy-val="${
                               escapeHtml(r.val)}" title="${
                               r.editable ? 'Click to copy · Double-click to edit' : 'Click to copy'}">
        <span class="inspector-lbl">${r.label}</span>
        <code class="inspector-val">${escapeHtml(r.val)}</code>
      </div>`).join('');
}

function setInspectorVisible(visible) {
  const pane = document.getElementById('hex-inspector');
  const btn = document.getElementById('btn-toggle-inspector');
  if (pane) pane.classList.toggle('hidden', !visible);
  if (btn) btn.classList.toggle('active', visible);
  patchUiState({hexInspectorOpen: visible});
  if (visible) renderHexInspector();
}

function renderHashes() {
  const hashBox = document.getElementById('hash-box');
  if (!hashBox) return;
  if (report.hashes.skipped) {
    hashBox.innerHTML = `<p class="hint">${escapeHtml(report.hashes.reason)}</p>`;
  } else {
    const algos = [
      {label: 'SHA256', val: report.hashes.sha256}, {label: 'SHA1', val: report.hashes.sha1},
      {label: 'MD5', val: report.hashes.md5}
    ];
    hashBox.innerHTML = algos
                            .map((a) => `
        <div class="hash-row">
          <span class="hash-algo">${a.label}</span>
          <code class="hash-val" title="${a.val}">${a.val}</code>
          <button class="btn copy-btn" data-copy="${a.val}">COPY</button>
        </div>`).join('');
    hashBox.querySelectorAll('.copy-btn').forEach((btn) => {
      btn.addEventListener('click', () => copyWithFeedback(btn.dataset.copy, btn));
    });
  }
}

B.hexRender = {
  getVisibleRowCount,
  getMaxTopOffset,
  updateScrollbar,
  updateHexDiffBar,
  updateHexStatusBar,
  updateHexEditControls,
  renderHexColumnHeader,
  renderHexChunk,
  selectHexByte,
  renderHexInspector,
  setInspectorVisible,
  renderHashes
};
})(window.Binsight);
