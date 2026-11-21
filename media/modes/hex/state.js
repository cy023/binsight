(function(B) {
const {report, getUiState} = B;

const WINDOW_READ_AHEAD = 16384;  // 16 KB read-ahead window for zero-IPC smooth wheel scrolling

const state = {
  currentHexChunk: report.hexChunk,
  currentBaselineBytes: null,
  diffSummary: null,
  rowWidth: 16,
  groupSize: 1,
  viewTopOffset: 0,
  windowSize: WINDOW_READ_AHEAD,
  selStartAbs: 0,
  selLength: 1,
  selectedIdx: 0,
  selectedRangeLen: 1,
  dragAnchorAbs: null,
  hexEditMode: false,
  hexInputMode: 'hex',
  pendingHighNibble: null,
  isDirty: false,
  canUndo: false,
  canRedo: false,
  schemaOverlayId: '',
  schemaOverlayOffset: 0,
  searchMatches: [],
  searchMatchLen: 1,
  searchKey: '',
  activeSearchOffset: null,
  pendingSearchDirection: 'next'
};

function getTotalSize() {
  return report.fileSize || (state.currentHexChunk?.bytes || []).length;
}

function getByteAtAbs(absOffset) {
  const chunkOff = state.currentHexChunk?.offset || 0;
  const bytes = state.currentHexChunk?.bytes || [];
  const local = absOffset - chunkOff;
  if (local >= 0 && local < bytes.length) return bytes[local] & 0xff;
  return undefined;
}

function getEffectiveByte(idx) {
  return (state.currentHexChunk?.bytes || [])[idx];
}

function getSelectedBytes() {
  const bytes = state.currentHexChunk?.bytes || [];
  const baseOffset = state.currentHexChunk?.offset || 0;
  const pageEnd = baseOffset + bytes.length;
  const s = Math.max(baseOffset, state.selStartAbs);
  const e = Math.min(pageEnd, state.selStartAbs + state.selLength);
  if (e <= s) return [];
  const out = [];
  for (let abs = s; abs < e; abs++) {
    out.push((bytes[abs - baseOffset] ?? 0) & 0xff);
  }
  return out;
}

function setSelectionAbs(absStart, length = 1) {
  const totalSize = getTotalSize();
  if (totalSize <= 0) {
    state.selStartAbs = 0;
    state.selLength = 0;
    state.selectedIdx = 0;
    state.selectedRangeLen = 0;
    return;
  }
  const clampedStart = Math.max(0, Math.min(absStart, totalSize - 1));
  const clampedLen = Math.max(1, Math.min(length, totalSize - clampedStart));
  state.selStartAbs = clampedStart;
  state.selLength = clampedLen;

  const baseOffset = state.currentHexChunk?.offset || 0;
  const bytes = state.currentHexChunk?.bytes || [];
  const pageEnd = baseOffset + bytes.length;
  if (clampedStart < pageEnd && clampedStart + clampedLen > baseOffset) {
    const visStart = Math.max(baseOffset, clampedStart);
    const visEnd = Math.min(pageEnd, clampedStart + clampedLen);
    state.selectedIdx = visStart - baseOffset;
    state.selectedRangeLen = visEnd - visStart;
  } else {
    state.selectedIdx = 0;
    state.selectedRangeLen = 0;
  }
}

function isRangeInChunk(startOff, endOff) {
  const chunkOff = state.currentHexChunk?.offset || 0;
  const chunkLen = (state.currentHexChunk?.bytes || []).length;
  const totalSize = getTotalSize();
  const clampedEnd = Math.min(endOff, totalSize);
  return startOff >= chunkOff && clampedEnd <= chunkOff + chunkLen;
}

function loadPersistedSettings() {
  const ui = getUiState();
  if (Number.isFinite(Number(ui.hexRowWidth)) && ui.hexRowWidth >= 1 && ui.hexRowWidth <= 128) {
    state.rowWidth = Number(ui.hexRowWidth);
  }
  if ([1, 2, 4, 8].includes(Number(ui.hexGroupSize))) {
    state.groupSize = Number(ui.hexGroupSize);
  }
  if (typeof ui.hexSchemaOverlayId === 'string') {
    state.schemaOverlayId = ui.hexSchemaOverlayId;
  }
  if (Number.isFinite(Number(ui.hexSchemaOverlayOffset))) {
    state.schemaOverlayOffset = Math.max(0, Number(ui.hexSchemaOverlayOffset));
  }
}

B.hexState = {
  state,
  WINDOW_READ_AHEAD,
  getTotalSize,
  getByteAtAbs,
  getEffectiveByte,
  getSelectedBytes,
  setSelectionAbs,
  isRangeInChunk,
  loadPersistedSettings
};
})(window.Binsight);
