(function(B) {
const {
  vscode,
  report,
  defaultSchema,
  getSchemaById,
  readWordBigInt
} = B;

const CYCLE_FORMATS = ['auto', 'hex', 'uint', 'int', 'bin'];

const state = {
  editMode: false,
  hideReserved: true,
  showBitGrid: true,
  pinnedOnly: false,
  diffFilterMode: 'all',
  searchFilter: '',
  baselineFileName: null,
  pinnedRegs: new Set(),
  fieldFormatOverrides: {},
  nextSegCounter: 1,
  segments: []
};

function makeSegment(overrides = {}) {
  const sch = getSchemaById(overrides.schemaId || defaultSchema.id);
  const id = `seg-${state.nextSegCounter++}`;
  const defaultLabel = sch ? sch.name.replace(/\s*\(.*\)$/, '') : 'SEG_0';
  return {
    id,
    label: overrides.label || defaultLabel,
    startOffset: Number(overrides.startOffset) || 0,
    hwBaseAddress:
        overrides.hwBaseAddress !== undefined && overrides.hwBaseAddress !== null ?
        Number(overrides.hwBaseAddress) :
        (sch ? sch.baseAddress || 0 : 0),
    schemaId: sch ? sch.id : defaultSchema.id,
    endianness: overrides.endianness || (sch ? sch.endianness : 'little'),
    groupFilter: 'all',
    originalBytes: Array.isArray(overrides.bytes) ? overrides.bytes.slice() : [],
    workingBytes: Array.isArray(overrides.bytes) ? overrides.bytes.slice() : [],
    baselineBytes: Array.isArray(overrides.baselineBytes) ? overrides.baselineBytes.slice() : null,
    collapsed: false
  };
}

state.segments = Array.isArray(report.initialSegments) && report.initialSegments.length > 0 ?
    report.initialSegments.map((hs) => makeSegment(hs)) :
    [makeSegment()];

function ensureSegCapacity(seg, minLen) {
  while (seg.workingBytes.length < minLen) seg.workingBytes.push(0);
}

function writeWordBigInt(seg, relOffset, size, endian, newValBig) {
  if (!state.editMode || relOffset < 0) return;
  ensureSegCapacity(seg, relOffset + size);
  const mask = (1n << BigInt(size * 8)) - 1n;
  const clamped = newValBig & mask;
  for (let i = 0; i < size; i++) {
    const byteVal = Number((clamped >> BigInt(i * 8)) & 0xffn);
    const targetIdx = endian === 'big' ? relOffset + (size - 1 - i) : relOffset + i;
    seg.workingBytes[targetIdx] = byteVal;
  }
  updateTopStatusBar();
  B.registersInternal.renderAllSegments();
}

function isSegmentModified(seg) {
  const maxLen = Math.max(seg.originalBytes.length, seg.workingBytes.length);
  for (let i = 0; i < maxLen; i++) {
    if ((seg.originalBytes[i] || 0) !== (seg.workingBytes[i] || 0)) return true;
  }
  return false;
}

function isRegDifferentFromReset(reg, regValBig) {
  if (reg.resetValue === null || reg.resetValue === undefined) return false;
  try {
    return BigInt(reg.resetValue) !== regValBig;
  } catch (_) {
    return false;
  }
}

function parseUserBigIntWithWidth(str, bitWidth) {
  const raw = String(str || '').trim();
  if (!raw) return null;
  try {
    if (raw.startsWith('-')) {
      const negVal = BigInt(raw);
      const mod = 1n << BigInt(bitWidth);
      return ((negVal % mod) + mod) % mod;
    }
    if (raw.toLowerCase().startsWith('0x') || raw.toLowerCase().startsWith('0b')) {
      return BigInt(raw);
    }
    if (/^[0-9a-fA-F]+$/.test(raw) && /[a-fA-F]/.test(raw)) {
      return BigInt('0x' + raw);
    }
    return BigInt(raw);
  } catch (_) {
    return null;
  }
}

function getModifiedSegmentCount() {
  let count = 0;
  for (const seg of state.segments) {
    if (isSegmentModified(seg)) count++;
  }
  return count;
}

function updateTopStatusBar() {
  const modifiedSegCount = getModifiedSegmentCount();
  const editToggleBtn = document.getElementById('btn-reg-edit-toggle');
  const regBanner = document.getElementById('reg-edit-banner');
  const regBannerText = document.getElementById('reg-edit-banner-text');
  const regBannerRevert = document.getElementById('reg-banner-revert');
  const regBannerSave = document.getElementById('reg-banner-save');

  if (editToggleBtn) {
    editToggleBtn.classList.toggle('active', state.editMode);
    editToggleBtn.setAttribute('aria-pressed', state.editMode ? 'true' : 'false');
    editToggleBtn.textContent = state.editMode ? 'Editing' : 'Read-Only';
  }

  const hasMods = modifiedSegCount > 0;
  if (regBanner) {
    regBanner.classList.toggle('hidden', !hasMods);
    regBanner.classList.toggle('dirty', hasMods);
  }
  if (regBannerText && hasMods) {
    regBannerText.textContent =
        `${modifiedSegCount} segment${modifiedSegCount === 1 ? '' : 's'} modified · Changes are staged in working copy`;
  }
  regBannerRevert?.classList.toggle('hidden', !hasMods);
  regBannerSave?.classList.toggle('hidden', !hasMods);
  B.setTabDirty?.('tab-registers', hasMods);
  B.syncModeStatusPill?.();
}

function requestSegmentSlice(seg) {
  const sch = getSchemaById(seg.schemaId);
  vscode.postMessage(
      {type: 'readSegmentSlice', segmentId: seg.id, startOffset: seg.startOffset, byteSpan: sch ? sch.byteSpan : 64});
}

B.registersInternal = {
  CYCLE_FORMATS,
  state,
  makeSegment,
  writeWordBigInt,
  getModifiedSegmentCount,
  isSegmentModified,
  isRegDifferentFromReset,
  parseUserBigIntWithWidth,
  updateTopStatusBar,
  requestSegmentSlice,
  renderSegmentNavBar() {},
  renderAllSegments() {}
};
})(window.Binsight);
