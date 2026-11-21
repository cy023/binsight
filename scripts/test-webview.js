const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function createMockDom() {
  const els = new Map();
  const makeEl = (id = '', tag = 'div') => {
    const classes = new Set();
    return {
      id,
      tagName: tag.toUpperCase(),
      value: '',
      checked: false,
      disabled: false,
      textContent: '',
      innerHTML: '',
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
      appendChild() {},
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
  };

  const html = fs.readFileSync(path.join(ROOT, 'media/webview.html'), 'utf8');
  for (const m of html.matchAll(/id="([^"]+)"/g)) {
    els.set(m[1], makeEl(m[1]));
  }
  return {html, els, makeEl};
}

function run() {
  console.log('1. Checking HTML/CSS/JS DOM ID consistency...');
  const {html, els, makeEl} = createMockDom();
  const css = fs.readFileSync(path.join(ROOT, 'media/main.css'), 'utf8');
  assert.strictEqual(css.split('{').length - 1, css.split('}').length - 1, 'CSS braces must be balanced');

  const htmlIds = new Set(els.keys());
  const jsFiles = [
    'media/core/math.js', 'media/core/protocolRenderer.js', 'media/core/ui.js', 'media/core.js',
    'media/modes/hex/codec.js', 'media/modes/hex/state.js', 'media/modes/hex/render.js',
    'media/modes/hex/actions.js', 'media/modes/hex/index.js', 'media/modes/structView.js',
    'media/modes/recordTrace.js', 'media/modes/protocolAnalyze.js', 'media/modes/registers/state.js',
    'media/modes/registers/render.js', 'media/modes/registers/index.js', 'media/main.js'
  ];
  const dynamicIds = new Set([
    'proto-reset-filters', 'reg-empty-add-seg', 'reg-empty-open-hex', 'reg-empty-open-layout',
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
  console.log(`   ✔ Verified ${htmlIds.size} HTML IDs & balanced CSS`);

  console.log('2. Simulating full 5-tab Webview initialization...');
  global.window = global;
  global.window.addEventListener = () => {};
  global.document = {
    documentElement: {style: {setProperty() {}}},
    body: makeEl('body', 'body'),
    getElementById: (id) => els.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (t) => makeEl('', t)
  };
  global.acquireVsCodeApi = () => ({postMessage() {}, getState() { return {}; }, setState() {}});
  global.navigator = {clipboard: {writeText: async () => {}}};
  global.ResizeObserver = class { observe() {} disconnect() {} };
  global.requestAnimationFrame = () => {};

  const {getBuiltinSchemas} = require(path.join(ROOT, 'src/registerParser'));
  const analyzer = require(path.join(ROOT, 'src/analyzer'));
  const report = analyzer.analyzeFile(path.join(ROOT, 'samples/fw_header_struct.bin'));
  report.schemas = getBuiltinSchemas();
  report.hexChunk = {offset: 0, bytes: new Array(128).fill(0x41)};
  report.hashes = {skipped: true, reason: 'test'};
  global.__BINSIGHT_DATA__ = report;

  for (const rel of jsFiles) require(path.join(ROOT, rel));
  assert.strictEqual(els.get('sl-container').innerHTML, '', 'Struct View should defer rendering until activated');
  console.log('   ✔ All 5 tabs initialized cleanly (lazy rendering verified)');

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
  assert(els.get('sl-container').innerHTML.includes('FW_IMAGE_HEADER'), 'Struct View should render on activation');
  assert.strictEqual(Binsight.openSchemaInTab('builtin-struct-fw-header', 0x10), true);
  assert.strictEqual(Binsight.openSchemaInTab('builtin-repeat-72b-8k', 0x2000), true);
  assert.strictEqual(Binsight.openSchemaInTab('builtin-protocol-ufs-upiu', 0), true);
  assert.strictEqual(Binsight.openSchemaInTab('builtin-sys-ctrl', 0x400), true);
  assert.strictEqual(Binsight.openSchemaInTab('non-existent', 0), false);

  Binsight.hexState.state.searchMatches = [{offset: 0x10, length: 2}, {offset: 0x30, length: 2}];
  Binsight.hexState.state.activeSearchOffset = 0x30;
  Binsight.hexRender.renderHexChunk();
  const rowsHtml = els.get('hex-rows').innerHTML;
  assert(rowsHtml.includes('class="hb search-hit" data-abs="16"'), 'Non-current match should only have search-hit');
  assert(rowsHtml.includes('search-hit search-hit-current" data-abs="48"'), 'Current match should have search-hit-current');
  console.log('   ✔ Verified Jump/Range, strict Read-Only, openSchemaInTab, and search-hit-current');

  console.log('\n✅ All Webview frontend checks passed!');
}

run();
