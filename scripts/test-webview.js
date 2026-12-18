const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function createMockDom() {
  const els = new Map();
  const makeEl = (id = '', tag = 'div') => {
    const classes = new Set();
    let htmlVal = '';
    const el = {
      id,
      tagName: tag.toUpperCase(),
      value: '',
      checked: false,
      disabled: false,
      textContent: '',
      get innerHTML() { return htmlVal; },
      set innerHTML(v) {
        htmlVal = String(v);
        el.options = [];
      },
      style: {setProperty() {}, removeProperty() {}},
      dataset: {},
      options: [],
      classList: {
        add(...cs) { cs.forEach((c) => classes.add(c)); },
        remove(...cs) { cs.forEach((c) => classes.delete(c)); },
        toggle(c, f) {
          if (f === undefined) classes.has(c) ? classes.delete(c) : classes.add(c);
          else if (f) classes.add(c);
          else classes.delete(c);
        },
        contains(c) { return classes.has(c); }
      },
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      appendChild(child) {
        if (child && child.tagName === 'OPTION') el.options.push(child);
        return child;
      },
      remove() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      focus() {},
      select() {},
      setSelectionRange() {},
      getBoundingClientRect() { return {top: 0, left: 0, width: 100, height: 20}; },
      clientHeight: 400,
      clientWidth: 800,
      scrollTop: 0,
      scrollHeight: 400
    };
    return el;
  };

  const html = fs.readFileSync(path.join(ROOT, 'media/webview.html'), 'utf8');
  for (const m of html.matchAll(/id="([^"]+)"/g)) {
    els.set(m[1], makeEl(m[1]));
  }
  return {html, els, makeEl};
}

async function run() {
  console.log('1. Checking HTML/CSS/JS DOM ID consistency & modular stylesheets...');
  const {els, makeEl} = createMockDom();
  const cssFiles = [
    'media/styles/base.css',
    'media/styles/registers.css',
    'media/styles/modes.css',
    'media/styles/hex.css',
    'media/styles/trace-protocol.css',
    'media/styles/components.css'
  ];
  let totalCssLines = 0;
  for (const rel of cssFiles) {
    const css = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.strictEqual(css.split('{').length - 1, css.split('}').length - 1, `CSS braces must be balanced in ${rel}`);
    totalCssLines += css.split('\n').length;
  }
  const baseCss = fs.readFileSync(path.join(ROOT, 'media/styles/base.css'), 'utf8');
  assert(/\.cmd-more\s*\{[^}]*display:\s*inline-flex/.test(baseCss), '.cmd-more must use inline-flex for View alignment');

  const htmlIds = new Set(els.keys());
  const jsFiles = [
    'src/core/codec.js',
    'src/core/rules.js',
    'media/core/protocolRenderer.js',
    'media/core/ui.js',
    'media/core.js',
    'media/modes/hex/codec.js',
    'media/modes/hex/state.js',
    'media/modes/hex/render.js',
    'media/modes/hex/actions.js',
    'media/modes/hex/events.js',
    'media/modes/hex/index.js',
    'media/modes/structView.js',
    'media/modes/recordTrace.js',
    'media/modes/protocol/state.js',
    'media/modes/protocol/render.js',
    'media/modes/protocol/index.js',
    'media/modes/registers/state.js',
    'media/modes/registers/render.js',
    'media/modes/registers/index.js',
    'media/main.js'
  ];
  const dynamicIds = new Set([
    'proto-reset-filters', 'reg-empty-add-seg', 'reg-empty-open-hex',
    'rs-reset-filters', 'sl-empty-clear-filter', 'sl-empty-edit-json', 'sl-empty-open-hex'
  ]);
  for (const rel of jsFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of src.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)) {
      if (!dynamicIds.has(m[1])) {
        assert(htmlIds.has(m[1]), `Missing DOM ID "${m[1]}" referenced in ${rel}`);
      }
    }
  }
  const coreSrc = fs.readFileSync(path.join(ROOT, 'media/core.js'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(ROOT, 'media/core/ui.js'), 'utf8');
  assert(!/\b(hexState|hexRender)\b/.test(coreSrc), 'core.js must not reach into hexEditor internals');
  assert(!/\b(hexState|hexRender)\b/.test(uiSrc), 'core/ui.js must not reach into hexEditor internals');
  for (const rel of ['media/modes/structView.js', 'media/modes/registers/index.js', 'src/vscode/webviewSession.js']) {
    const s = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert(!s.includes('__struct_view__'), `${rel} must use dedicated readStructSlice/structSliceData IPC`);
  }
  console.log(`   ✔ Verified ${htmlIds.size} HTML IDs, mode isolation boundaries & ${cssFiles.length} balanced CSS files (${totalCssLines} lines)`);

  console.log('2. Simulating full 5-tab Webview initialization with shared isomorphic codec...');
  const windowMessageListeners = [];
  const postedMessages = [];
  global.window = global;
  global.window.addEventListener = (ev, fn) => {
    if (ev === 'message' && typeof fn === 'function') windowMessageListeners.push(fn);
  };
  const dispatchWindowMessage = (data) => {
    for (const fn of windowMessageListeners) fn({data});
  };
  global.document = {
    documentElement: {style: {setProperty() {}}},
    body: makeEl('body', 'body'),
    getElementById: (id) => els.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (t) => makeEl('', t)
  };
  global.acquireVsCodeApi = () => ({
    postMessage(m) { postedMessages.push(m); },
    getState() { return {}; },
    setState() {}
  });
  global.navigator = {clipboard: {writeText: async () => {}}};
  global.ResizeObserver = class { observe() {} disconnect() {} };
  global.requestAnimationFrame = () => {};
  global.cancelAnimationFrame = () => {};

  const {getBuiltinSchemas} = require(path.join(ROOT, 'src/core/registerParser'));
  const analyzer = require(path.join(ROOT, 'src/core/analyzer'));
  const report = await analyzer.analyzeFile(path.join(ROOT, 'samples/struct-telemetry.bin'));
  report.schemas = getBuiltinSchemas();
  report.hexChunk = {offset: 0, bytes: new Array(128).fill(0x41)};
  global.__BINSIGHT_DATA__ = report;

  for (const rel of jsFiles) require(path.join(ROOT, rel));
  assert(typeof global.window.BinsightMath?.evalFieldExpr === 'function', 'Shared codec must attach window.BinsightMath');
  assert(typeof global.window.BinsightRules?.evaluateStructRules === 'function', 'Shared rules must attach window.BinsightRules');
  assert(
      els.get('sl-container').innerHTML.includes('TELEMETRY'),
      'Initial matched struct-view tab should render eagerly during init');
  assert.strictEqual(els.get('segments-container').innerHTML, '', 'Non-initial Registers tab should defer rendering until activated');
  assert.strictEqual(els.get('proto-diagram-wrap').innerHTML, '', 'Non-initial Protocol tab should defer rendering until activated');
  console.log('   ✔ All 5 tabs initialized cleanly (shared codec + rules + eager initial / lazy non-initial rendering verified)');

  console.log('3. Testing Jump/Range parser, strict Read-Only, openSchemaInTab, and search highlight...');
  const {parseJumpOrRangeExpression} = Binsight.hexCodec;
  assert.deepStrictEqual(parseJumpOrRangeExpression('0x100', 0, 1024), {start: 256, length: 1, isRange: false});
  assert.deepStrictEqual(parseJumpOrRangeExpression('+32', 100, 1024), {start: 132, length: 1, isRange: false});
  assert.deepStrictEqual(parseJumpOrRangeExpression('50%', 0, 1024), {start: 512, length: 1, isRange: false});
  assert.deepStrictEqual(parseJumpOrRangeExpression('0x100..0x1FF', 0, 1024), {start: 256, length: 256, isRange: true});
  assert.deepStrictEqual(parseJumpOrRangeExpression('0x100+64', 0, 1024), {start: 256, length: 64, isRange: true});
  assert.strictEqual(parseJumpOrRangeExpression('bad', 0, 1024), null);

  assert.strictEqual(Binsight.hexState.state.hexEditMode, false);
  assert.strictEqual(Binsight.hexActions.ensureEditMode(), false, 'Strict Read-Only must block edits');
  Binsight.hexState.state.hexEditMode = true;
  assert.strictEqual(Binsight.hexActions.ensureEditMode(), true, 'Editing mode should allow edits');

  Binsight.switchTab('tab-struct-view');
  assert(els.get('sl-container').innerHTML.includes('TELEMETRY'), 'Struct View should render on activation');

  // Verify field-level anomaly highlighting across all 5 Webview modes
  // 1) Struct View: feed real struct-telemetry.bin bytes (VCC=2.95V warn, HEALTH_STATE=1 error)
  const realStructBytes = Array.from(fs.readFileSync(path.join(ROOT, 'samples/struct-telemetry.bin')));
  dispatchWindowMessage({type: 'structSliceData', startOffset: 0, bytes: realStructBytes, baselineBytes: null});
  const slHtml = els.get('sl-container').innerHTML;
  assert(slHtml.includes('field-anom-error'), 'Struct View must highlight HEALTH_STATE with field-anom-error');
  assert(slHtml.includes('field-anom-warn'), 'Struct View must highlight VCC_RAIL_V with field-anom-warn');
  assert(!els.get('sl-anomaly-badge').classList.contains('hidden'), 'Struct View anomaly badge must be visible');

  // 2) Hex Editor Schema Overlay: overlay struct-telemetry on real bytes -> anomalous byte classes
  Binsight.hexState.state.currentHexChunk = {offset: 0, length: realStructBytes.length, totalSize: realStructBytes.length, bytes: realStructBytes};
  Binsight.hexState.state.schemaOverlayId = 'builtin-struct-telemetry';
  Binsight.hexState.state.schemaOverlayOffset = 0;
  Binsight.hexRender.renderHexChunk();
  const hexOverlayHtml = els.get('hex-rows').innerHTML;
  assert(hexOverlayHtml.includes('schema-anom-error'), 'Hex Schema Overlay must highlight anomalous error bytes');
  assert(hexOverlayHtml.includes('schema-anom-warn'), 'Hex Schema Overlay must highlight anomalous warn bytes');
  Binsight.hexState.state.schemaOverlayId = '';
  Binsight.hexState.state.currentHexChunk = {offset: 0, length: 128, totalSize: 128, bytes: new Array(128).fill(0x41)};

  // 3) Registers: real reg-dma-engine.bin bytes -> CH[0].CFG warn on XFER_BYTES + live bit toggle re-eval
  const realRegBytes = Array.from(fs.readFileSync(path.join(ROOT, 'samples/reg-dma-engine.bin')));
  Binsight.openSchemaInTab('builtin-dma-engine', 0);
  Binsight.switchTab('tab-registers');
  const regSeg = Binsight.registersInternal.state.segments.find((s) => s.schemaId === 'builtin-dma-engine');
  assert(regSeg, 'Registers segment for builtin-dma-engine must exist');
  dispatchWindowMessage({type: 'segmentSliceData', segmentId: regSeg.id, startOffset: 0, bytes: realRegBytes, baselineBytes: null});
  const regHtml = els.get('segments-container').innerHTML;
  assert(regHtml.includes('reg-anom-warn'), 'Registers must highlight CH[0].CFG card with reg-anom-warn');
  assert(regHtml.includes('bit-anom-warn'), 'Registers must highlight XFER_BYTES bit-grid cells with bit-anom-warn');
  assert(regHtml.includes('field-anom-warn'), 'Registers must highlight XFER_BYTES bitfield row with field-anom-warn');

  // 4) Protocol Analyze: real protocol-ufs-upiu.bin -> 32-bit field box + table row anomaly highlights + correlation bar
  const {scanProtocolPackets} = require(path.join(ROOT, 'src/core/protocolScanner'));
  const {correlateProtocolPackets} = require(path.join(ROOT, 'src/core/protocolAnalytics'));
  const ufsSch = Binsight.schemas.find((s) => s.id === 'builtin-protocol-ufs-upiu');
  const ufsScan = scanProtocolPackets(path.join(ROOT, 'samples/protocol-ufs-upiu.bin'), ufsSch, {anomaliesOnly: true});
  ufsScan.correlation = correlateProtocolPackets(path.join(ROOT, 'samples/protocol-ufs-upiu.bin'), ufsSch, {includePairMap: true});
  assert(ufsScan.packets.length > 0, 'Sample UFS capture must have anomalous packets');
  Binsight.switchTab('tab-protocol-analyze');
  els.get('proto-schema-select').value = 'builtin-protocol-ufs-upiu';
  dispatchWindowMessage({type: 'protocolPacketsResult', result: ufsScan});
  const protoDiagHtml = els.get('proto-diagram-wrap').innerHTML;
  assert(
      protoDiagHtml.includes('proto-field-box') && /field-anom-(error|warn)/.test(protoDiagHtml),
      'Protocol Analyze must highlight anomalous 32-bit diagram boxes and field rows');
  assert(!els.get('proto-corr-bar').classList.contains('hidden'), 'Protocol correlation bar must be visible');

  // 5) Record Trace: real trace-storage-72b-8k.bin -> Detail pane anomalous field row highlight + analytics bar
  const {queryRepeatEntries} = require(path.join(ROOT, 'src/core/recordTraceScanner'));
  const {analyzeRecordTrace} = require(path.join(ROOT, 'src/core/traceAnalytics'));
  const traceSch = Binsight.schemas.find((s) => s.id === 'builtin-repeat-72b-8k');
  const traceScan = queryRepeatEntries(path.join(ROOT, 'samples/trace-storage-72b-8k.bin'), traceSch, {anomaliesOnly: true});
  traceScan.analytics = analyzeRecordTrace(path.join(ROOT, 'samples/trace-storage-72b-8k.bin'), traceSch, {});
  assert(traceScan.entries.length > 0, 'Sample Trace capture must have anomalous entries');
  Binsight.switchTab('tab-record-trace');
  els.get('rs-schema-select').value = 'builtin-repeat-72b-8k';
  dispatchWindowMessage({type: 'repeatEntriesResult', result: traceScan});
  Binsight.modes.recordTrace.handleKeyDown({key: 'ArrowDown', preventDefault() {}});
  const traceDetailHtml = els.get('rs-detail-wrap').innerHTML;
  assert(/field-anom-(error|warn)/.test(traceDetailHtml), 'Record Trace detail pane must highlight anomalous field row');
  assert(!els.get('rs-analytics-bar').classList.contains('hidden'), 'Trace analytics bar must show latency stats');

  Binsight.switchTab('tab-struct-view');
  postedMessages.length = 0;
  assert.strictEqual(Binsight.openSchemaInTab('builtin-struct-telemetry', 0x10), true);
  assert(postedMessages.some((m) => m.type === 'readStructSlice' && m.startOffset === 0x10),
      'Struct View must use dedicated readStructSlice IPC');
  assert.strictEqual(Binsight.openSchemaInTab('builtin-repeat-72b-8k', 0x2000), true);
  assert.strictEqual(Binsight.openSchemaInTab('builtin-protocol-ufs-upiu', 0), true);
  assert.strictEqual(Binsight.openSchemaInTab('builtin-dma-engine', 0x400), true);
  assert.strictEqual(Binsight.openSchemaInTab('non-existent', 0), false);

  // Verify broadcast isolation: schemasLoaded updates global schemas BEFORE all 5 modes run
  dispatchWindowMessage({
    type: 'schemasLoaded',
    hotReloaded: true,
    schemas: [{id: 'hot-struct-v2', name: 'Hot Struct V2', mode: 'struct-view', byteSpan: 8, fields: []}]
  });
  assert(Binsight.schemas.some((s) => s.id === 'hot-struct-v2'), 'Global schemas must merge before mode broadcast');
  assert(els.get('hex-schema-overlay').options.some((o) => o.value === 'hot-struct-v2'),
      'Hex overlay select must see hot-reloaded schema even though hexEditor runs first');
  assert(els.get('sl-schema-select').innerHTML.includes('hot-struct-v2'),
      'Struct View select must receive schemasLoaded broadcast');

  // Verify global HUD ownership for Baseline Diff & active-mode status pill
  dispatchWindowMessage({
    type: 'baselineLoaded',
    baselineFileName: 'golden.bin',
    diffSummary: {totalDiffBytes: 2, regions: []},
    segmentSlices: []
  });
  assert.strictEqual(els.get('baseline-chip').textContent, 'DIFF: golden.bin');
  assert(!els.get('baseline-chip').classList.contains('hidden'));
  assert(!els.get('btn-clear-baseline').classList.contains('hidden'));
  dispatchWindowMessage({type: 'baselineCleared'});
  assert(els.get('baseline-chip').classList.contains('hidden'));
  assert(els.get('btn-clear-baseline').classList.contains('hidden'));

  Binsight.switchTab('tab-hex');
  assert(!els.get('pill-mode-status').classList.contains('hidden'), 'Status pill should reflect active Hex Edit mode');
  Binsight.switchTab('tab-struct-view');
  assert(els.get('pill-mode-status').classList.contains('hidden'), 'Status pill should hide on read-only tabs');
  Binsight.switchTab('tab-hex');

  Binsight.hexState.state.searchMatches = [{offset: 0x10, length: 2}, {offset: 0x30, length: 2}];
  Binsight.hexState.state.activeSearchOffset = 0x30;
  Binsight.hexRender.renderHexChunk();
  const rowsHtml = els.get('hex-rows').innerHTML;
  assert(rowsHtml.includes('class="hb search-hit" data-abs="16"'), 'Non-current match should only have search-hit');
  assert(rowsHtml.includes('search-hit search-hit-current" data-abs="48"'), 'Current match should have search-hit-current');
  console.log('   ✔ Verified Jump/Range, strict Read-Only, openSchemaInTab, broadcast isolation & search-hit-current');

  console.log('4. Testing VS Code layer activation, Sidebar user schemas, WebviewHtml & scratchpad Save-As redirect...');
  const os = require('os');
  const Module = require('module');
  const registeredCommands = new Map();
  let savedDialogPath = null;
  const mockVscode = {
    StatusBarAlignment: {Right: 2},
    ViewColumn: {Active: 1, Beside: 2},
    TreeItemCollapsibleState: {None: 0, Collapsed: 1, Expanded: 2},
    ThemeIcon: class { constructor(id) { this.id = id; } },
    TreeItem: class { constructor(label, state) { this.label = label; this.collapsibleState = state; } },
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} },
    Uri: {file: (p) => ({scheme: 'file', fsPath: p, toString: () => 'file://' + p})},
    workspace: {
      workspaceFolders: [{uri: {fsPath: ROOT}}],
      textDocuments: [],
      onDidOpenTextDocument: () => ({dispose() {}}),
      onDidSaveTextDocument: () => ({dispose() {}}),
      onDidCloseTextDocument: () => ({dispose() {}})
    },
    languages: {
      createDiagnosticCollection: () => ({set() {}, delete() {}, dispose() {}})
    },
    DiagnosticSeverity: {Error: 0, Warning: 1},
    Range: class { constructor(sl, sc, el, ec) { this.start = {line: sl, character: sc}; this.end = {line: el, character: ec}; } },
    Diagnostic: class { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } },
    window: {
      createStatusBarItem: () => ({text: '', tooltip: '', command: '', show() {}, dispose() {}}),
      registerCustomEditorProvider: () => ({dispose() {}}),
      registerTreeDataProvider: () => ({dispose() {}}),
      showSaveDialog: async () => (savedDialogPath ? {fsPath: savedDialogPath} : null),
      showWarningMessage: async () => null,
      showInformationMessage: () => {},
      showErrorMessage: (m) => { throw new Error('Unexpected VS Code error: ' + m); },
      setStatusBarMessage: () => {}
    },
    commands: {
      registerCommand: (id, fn) => { registeredCommands.set(id, fn); return {dispose() {}}; },
      executeCommand: async () => {}
    }
  };

  const origLoad = Module._load;
  Module._load = (req, parent, isMain) => (req === 'vscode' ? mockVscode : origLoad(req, parent, isMain));
  try {
    const ext = require(path.join(ROOT, 'src/vscode/extension'));
    const ctx = {extensionPath: ROOT, subscriptions: []};
    ext.activate(ctx);
    assert(registeredCommands.has('binsight.statusBarAction'));
    assert(registeredCommands.has('binsight.reopenAsText'));
    assert(registeredCommands.has('binsight.createUserSchema'));
    assert(registeredCommands.has('binsight.openUserSchemasFolder'));

    // Verify all 4 VS Code user schema templates pass strict Schema 1.0 validation
    const {validateBinsightSchema} = require(path.join(ROOT, 'src/core/schemaValidator'));
    for (const [m, fn] of Object.entries(ext.SCHEMA_TEMPLATES)) {
      const tRes = validateBinsightSchema(fn('DEMO_IP'));
      assert.strictEqual(tRes.valid, true, `SCHEMA_TEMPLATES[${m}] must be valid Schema 1.0`);
      assert.strictEqual(tRes.warnings.length, 0, `SCHEMA_TEMPLATES[${m}] must have zero warnings`);
    }

    // Verify schemaDiagnostics line mapping on invalid JSON / semantic errors
    const {validateDocumentText} = require(path.join(ROOT, 'src/vscode/schemaDiagnostics'));
    const badText = '{\n  "mode": "struct-view",\n  "name": "BAD",\n  "typoProp": 123,\n  "fields": []\n}';
    const diagItems = validateDocumentText('/tmp/bad.binsight.json', badText);
    assert.strictEqual(diagItems.length, 1);
    assert.strictEqual(diagItems[0].code, 'UNKNOWN_PROPERTY');
    assert.strictEqual(diagItems[0].line, 3, 'UNKNOWN_PROPERTY should pinpoint line 3 ("typoProp")');

    const {BinsightSidebarProvider} = require(path.join(ROOT, 'src/vscode/sidebarProvider'));
    const topItems = new BinsightSidebarProvider().getChildren();
    assert(topItems.some((i) => i.contextValue === 'userSchemas'));

    const {getWebviewHtml, getErrorWebviewHtml} = require(path.join(ROOT, 'src/vscode/webviewHtml'));
    const renderedHtml = getWebviewHtml(
        ctx, {cspSource: 'vscode-resource:', asWebviewUri: (u) => u.fsPath},
        {fileName: 'test$&$$.bin', filePath: '/tmp/test$&$$.bin', formattedSize: '4 B', schemas: []});
    assert(renderedHtml.includes('styles/base.css') && renderedHtml.includes('codec.js') && renderedHtml.includes('rules.js'));
    assert(renderedHtml.includes('test$&$$.bin'), 'replaceAll must preserve $& and $$ literally without corrupting JSON');
    const errHtml = getErrorWebviewHtml('/tmp/bad.bin', 'ENOENT <script>');
    assert(errHtml.includes('Binsight failed to open file') && !errHtml.includes('<script>'));

    const {handleHexMessage} = require(path.join(ROOT, 'src/vscode/hexHandler'));
    const {PieceTable} = require(path.join(ROOT, 'src/core/pieceTable'));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'binsight-wv-save-'));
    const scratchSrc = path.join(tmpDir, 'binsight-pasted.bin');
    fs.writeFileSync(scratchSrc, Buffer.from([0x11, 0x22, 0x33, 0x44]));
    const pt = new PieceTable(4);
    pt.overwrite(0, [0xaa, 0xbb], 'Edit');
    savedDialogPath = path.join(tmpDir, 'saved.bin');
    let promotedPath = null;
    handleHexMessage({type: 'saveBinaryInPlace', viewOffset: 0, viewLength: 16}, {
      panel: {webview: {postMessage() {}}},
      getBaseFilePath: () => scratchSrc,
      getFileName: () => 'Pasted Hex Scratchpad',
      getSourceKind: () => 'scratchpad',
      promoteSavedFile: (p, sz) => { promotedPath = p; pt.resetToDisk(sz); },
      getBaselineFilePath: () => null,
      getPieceTable: () => pt,
      syncWorkingCopyState: async () => {}
    }).then(async () => {
      try {
        assert.strictEqual(promotedPath, savedDialogPath);
        assert.deepStrictEqual(Array.from(fs.readFileSync(savedDialogPath)), [0xaa, 0xbb, 0x33, 0x44]);
        assert.deepStrictEqual(Array.from(fs.readFileSync(scratchSrc)), [0x11, 0x22, 0x33, 0x44]);

        // Also test saving an unedited scratchpad as Intel HEX (.hex)
        const cleanPt = new PieceTable(4);
        savedDialogPath = path.join(tmpDir, 'exported.hex');
        promotedPath = null;
        await handleHexMessage({type: 'saveBinaryInPlace', viewOffset: 0, viewLength: 16}, {
          panel: {webview: {postMessage() {}}},
          getBaseFilePath: () => scratchSrc,
          getFileName: () => 'Scratchpad (Unsaved)',
          getSourceKind: () => 'scratchpad',
          promoteSavedFile: (p, sz) => { promotedPath = p; cleanPt.resetToDisk(sz); },
          getBaselineFilePath: () => null,
          getPieceTable: () => cleanPt,
          syncWorkingCopyState: async () => {}
        });
        assert.strictEqual(promotedPath, savedDialogPath);
        const exportedHex = fs.readFileSync(savedDialogPath, 'utf8');
        assert(exportedHex.includes('11223344') && exportedHex.includes(':00000001FF'));
        console.log('   ✔ Verified VS Code activation, Sidebar user schemas, WebviewHtml & scratchpad .bin/.hex Save-As');
        console.log('\n✅ All Webview & VS Code layer checks passed!');
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    }).catch((err) => {
      fs.rmSync(tmpDir, {recursive: true, force: true});
      console.error('❌ VS Code layer test failed:', err);
      process.exit(1);
    });
  } finally {
    Module._load = origLoad;
  }
}

run().catch((err) => {
  console.error('❌ Webview test failed:', err);
  process.exit(1);
});
