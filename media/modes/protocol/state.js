(function(B) {
const {
  vscode,
  report,
  getSchemaById,
  parseAddressInput,
  populateModeSchemaSelect,
  populateVariantFilterSelect,
  patchUiState
} = B;

const els = {
  schemaSelect: document.getElementById('proto-schema-select'),
  offsetInput: document.getElementById('proto-offset-input'),
  typeFilter: document.getElementById('proto-type-filter'),
  anomaliesOnly: document.getElementById('proto-anomalies-only'),
  hideRsvd: document.getElementById('proto-hide-rsvd'),
  showDetails: document.getElementById('proto-show-details'),
  entryInput: document.getElementById('proto-entry-input'),
  fieldSearch: document.getElementById('proto-field-search')
};

const state = {
  protoResult: report.initialProtocolResult || null,
  lastCorrelation: report.initialProtocolResult?.correlation || null,
  protoPage: 0,
  selectedProtoIdx: 0,
  pendingSelectMatchIdx: null,
  selectedProtoField: null,
  needsWorkingRefresh: false,
  hasRendered: false,
  pendingInitialScan: false
};

function populateProtocolControls(preserveSchemaId = null, preserveFilter = null) {
  if (!els.schemaSelect) return;
  populateModeSchemaSelect(els.schemaSelect, 'protocol-analyze', preserveSchemaId);
  populateVariantFilterSelect(els.typeFilter, els.schemaSelect?.value, 'All Packet Types');
  if (preserveFilter && B.restoreSelectOption) B.restoreSelectOption(els.typeFilter, preserveFilter);
}

function requestProtocolScan(pageNum = 0) {
  if (!els.schemaSelect) return;
  const sch = getSchemaById(els.schemaSelect.value);
  if (!sch) return;
  state.protoPage = Math.max(0, pageNum);
  const startOffset = parseAddressInput(els.offsetInput?.value, 0);
  const typeFilter = els.typeFilter ? els.typeFilter.value : 'all';
  const anomaliesOnly = els.anomaliesOnly ? els.anomaliesOnly.checked : false;
  vscode.postMessage({
    type: 'scanProtocolPackets',
    schema: sch,
    options: {startOffset, page: state.protoPage, pageSize: 100, typeFilter, anomaliesOnly}
  });
}

function saveProtocolState() {
  patchUiState({
    protoSchemaId: els.schemaSelect?.value,
    protoOffset: els.offsetInput?.value,
    protoTypeFilter: els.typeFilter?.value,
    protoAnomaliesOnly: els.anomaliesOnly?.checked,
    protoHideRsvd: els.hideRsvd?.checked,
    protoShowDetails: els.showDetails?.checked
  });
}

B.protoState = {
  els,
  state,
  populateProtocolControls,
  requestProtocolScan,
  saveProtocolState
};
})(window.Binsight);
