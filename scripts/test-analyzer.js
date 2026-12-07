/**
 * Binsight Comprehensive Automated Test Suite (19 Suites).
 * Generates temporary fixtures in os.tmpdir() so tracked samples/ files are NEVER mutated during tests.
 * Run with: node scripts/test-analyzer.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const {
  analyzeFile,
  queryRepeatEntries,
  scanProtocolPackets,
  scanBaselineDiffs,
  readFileChunk
} = require('../src/core/analyzer');
const {buildPatchOverlay, parseTextHexToBuffer, formatBufferAsIntelHex, resolveBinaryPath, cleanupHexTempCache} =
    require('../src/core/binaryIo');
const {searchFilePattern, analyzeByteStats} = require('../src/core/binaryAnalysis');
const {parseBinsightSchema} = require('../src/core/registerParser');
const {PieceTable} = require('../src/core/pieceTable');
const {diagnoseFile, registerAiPostProcessor} = require('../src/cli/diagnose');
const {
  searchFilePatternAsync,
  scanBaselineDiffsAsync,
  queryRepeatEntriesAsync,
  scanProtocolPacketsAsync,
  analyzeByteStatsAsync
} = require('../src/core/asyncScanner');
const {processRpcMessage} = require('../src/cli/mcpServer');
const {executeCliCommand} = require('../src/cli/cli');
const {generateAllSamples} = require('./generate-samples');

const ROOT = path.resolve(__dirname, '..');
const STATIC_SAMPLE_DIR = path.join(ROOT, 'samples');

async function runTests() {
  const FIXTURE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'binsight-fixtures-'));
  try {
    console.log('1. Generating isolated test fixtures in tmpdir (keeping samples/ clean)...');
    generateAllSamples(FIXTURE_DIR);

    console.log('\n2. Testing Struct View (struct-fw-header.bin)...');
    const rStruct = await analyzeFile(path.join(FIXTURE_DIR, 'struct-fw-header.bin'), [FIXTURE_DIR]);
    assert.strictEqual(rStruct.initialMode, 'struct-view');
    console.log('   ✔ Auto-detected struct-view mode:', rStruct.initialSchemaId);

    console.log('\n3. Testing Record Trace with 8KB Padding (trace-storage-72b-8k.bin)...');
    const rRepeat = await analyzeFile(path.join(FIXTURE_DIR, 'trace-storage-72b-8k.bin'), [FIXTURE_DIR]);
    assert.strictEqual(rRepeat.initialMode, 'record-trace');
    assert.strictEqual(rRepeat.initialRepeatResult.entriesPerBlock, 113);
    assert.strictEqual(rRepeat.initialRepeatResult.paddingPerBlock, 56);
    assert.strictEqual(rRepeat.initialRepeatResult.totalSlots, 339);
    const repeatSchema = rRepeat.schemas.find((s) => s.id === rRepeat.initialSchemaId);
    const page2 = queryRepeatEntries(
        path.join(FIXTURE_DIR, 'trace-storage-72b-8k.bin'), repeatSchema,
        {page: 0, pageSize: 100, blockIndex: 1, hideSkipped: true});
    assert.strictEqual(page2.entries[0].fileOffset, 8192, 'Block 1 entry 0 must start at exact 8KB boundary 0x2000');
    assert.strictEqual(page2.matchedCount, 103, 'Block 1 should have 103 non-empty entries (113 - 10 skipped 0xFF)');
    console.log('   ✔ Verified 8KB block alignment (Block 1 @ 0x2000), 56B padding skipped, and 0xFF filtering');

    console.log('\n4. Testing Protocol Analyze (protocol-ufs-upiu-basic.bin)...');
    const rProto = await analyzeFile(path.join(FIXTURE_DIR, 'protocol-ufs-upiu-basic.bin'), [FIXTURE_DIR]);
    assert.strictEqual(rProto.initialMode, 'protocol-analyze');
    assert.strictEqual(rProto.initialProtocolResult.totalPackets, 4);
    assert.strictEqual(rProto.initialProtocolResult.packets[0].typeHex, '0x01');
    assert.strictEqual(rProto.initialProtocolResult.packets[1].typeHex, '0x22');
    assert.strictEqual(rProto.initialProtocolResult.packets[1].totalLength, 48);
    assert.strictEqual(rProto.initialProtocolResult.packets[2].typeHex, '0x21');
    assert.strictEqual(rProto.initialProtocolResult.packets[3].typeHex, '0x16');
    console.log('   ✔ Verified UFS UPIU 4-packet stream framing (32B CMD, 48B DATA_IN, 32B RESP, 32B QUERY)');

    console.log('\n5. Testing Registers (reg-soc-crash.bin)...');
    const rReg = await analyzeFile(path.join(FIXTURE_DIR, 'reg-soc-crash.bin'), [FIXTURE_DIR]);
    assert.strictEqual(rReg.initialMode, 'registers');
    assert.strictEqual(rReg.initialSegments.length, 4);
    console.log('   ✔ Verified 4-segment SoC Registers hydration');

    console.log('\n6. Testing Baseline Diff (struct-telemetry.bin vs struct-telemetry-modified.hex)...');
    const telPath = path.join(STATIC_SAMPLE_DIR, 'struct-telemetry.bin');
    const telHexPath = path.join(STATIC_SAMPLE_DIR, 'struct-telemetry-modified.hex');
    const diffRes = scanBaselineDiffs(telPath, telHexPath);
    assert.strictEqual(diffRes.totalDiffBytes, 2);
    assert.strictEqual(diffRes.regions.length, 2);
    console.log('   ✔ Verified Intel HEX baseline diff (2 differing bytes, 2 regions)');

    console.log('\n7. Testing Full UFS UPIU + SCSI CDB + Payload Schemas (protocol-ufs-upiu.bin)...');
    const fullTracePath = path.join(STATIC_SAMPLE_DIR, 'protocol-ufs-upiu.bin');
    const upiuSchema = rProto.schemas.find((s) => s.id === 'builtin-protocol-ufs-upiu');
    assert(upiuSchema, 'UFS UPIU builtin schema must exist');
    assert(upiuSchema.variants['0x01']?.subVariants?.variants['0x88'], 'SCSI READ(16) subVariant must exist');
    assert(upiuSchema.payloadSchemas['sense-data'], 'sense-data payloadSchema must exist');
    assert(upiuSchema.payloadSchemas['desc-device'], 'desc-device payloadSchema must exist');
    const fullScan = scanProtocolPackets(fullTracePath, upiuSchema, {});
    assert.strictEqual(fullScan.totalPackets, 17);
    assert(fullScan.anomalyCounts.error >= 2, 'Should flag CHECK CONDITION and REJECT anomalies');
    console.log('   ✔ Verified 17-packet full UFS UPIU trace with SCSI subVariants & Payload schemas');

    console.log('\n8. Testing Strict Schema Mode Validation...');
    assert.throws(
        () => parseBinsightSchema({mode: 'register-map', name: 'LEGACY', registers: []}),
        /Unsupported Binsight schema mode/);
    console.log('   ✔ Verified legacy mode aliases are strictly rejected');

    console.log('\n9. Testing In-Memory Sparse Patch Overlay (Zero-Copy Working Copy)...');
    const fwPath = path.join(FIXTURE_DIR, 'struct-fw-header.bin');
    const overlay = buildPatchOverlay([{startOffset: 0, bytes: [0xaa, 0xbb]}]);
    const patchedChunk = readFileChunk(fwPath, 0, 4, overlay);
    assert.strictEqual(patchedChunk.bytes[0], 0xaa);
    assert.strictEqual(patchedChunk.bytes[1], 0xbb);
    console.log('   ✔ Verified zero-copy sparse patch overlay on readFileChunk');

    console.log('\n10. Testing Extended Search (Wildcard, Prev, FindAll, Numeric) & Byte Stats...');
    const wildHit = searchFilePattern(fwPath, 'AA ??', 'hex', 0, overlay);
    assert.strictEqual(wildHit.found, true);
    assert.strictEqual(wildHit.offset, 0);
    const allHits = searchFilePattern(fwPath, '00', 'hex', 0, null, {findAll: true});
    assert(allHits.found && allHits.matches.length > 0, 'Should find 0x00 bytes');
    const prevHit = searchFilePattern(fwPath, '00', 'hex', 60, null, {direction: 'prev'});
    assert(prevHit.found && prevHit.offset <= 60, 'Backward search should find match <= startOffset');
    const stats = analyzeByteStats(fwPath, overlay);
    assert.strictEqual(stats.totalBytes, 64);
    assert.strictEqual(stats.crc32.length, 8);
    assert(stats.entropy >= 0 && stats.entropy <= 8);
    console.log(`   ✔ Verified wildcard/reverse/findAll search & streamed byte stats (CRC32=0x${stats.crc32}, Entropy=${
        stats.entropy})`);

    console.log('\n11. Testing Modular Hex Codec & Undo/Redo State...');
    const vm = require('vm');
    const mockWin = {
      Binsight: {
        vscode: {postMessage() {}, getState() { return {}; }, setState() {}},
        report: {fileSize: 64, hexChunk: {offset: 0, bytes: Array.from({length: 64}, (_, i) => i), pageSize: 4096}},
        getUiState() { return {}; },
        patchUiState() {}
      }
    };
    mockWin.window = mockWin;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'media/modes/hex/codec.js'), 'utf8'), mockWin);
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'media/modes/hex/state.js'), 'utf8'), mockWin);
    const codec = mockWin.Binsight.hexCodec;
    const hState = mockWin.Binsight.hexState;
    assert.strictEqual(codec.parseOffsetExpression('+0x10', 0x20, 64), 0x30);
    assert.strictEqual(codec.parseOffsetExpression('50%', 0, 100), 50);
    assert.deepStrictEqual(Array.from(codec.encodeInspectorValue('uint16', '4660', true)), [0x34, 0x12]);
    assert.strictEqual(codec.formatSelectionAs([0xde, 0xad], 'hex'), 'DE AD');
    assert.strictEqual(codec.formatSelectionAs([0x48, 0x69], 'ascii'), 'Hi');
    codec.registerExportFormat('csv', 'CSV', (b) => b.join(','));
    assert.strictEqual(codec.formatSelectionAs([1, 2, 3], 'csv'), '1,2,3');
    const schMap =
        codec.buildSchemaOverlayMap({mode: 'struct-view', fields: [{name: 'MAGIC', offset: 0, size: 4}]}, 0, 0, 16);
    assert.strictEqual(schMap.get(2).label, 'MAGIC (4B)');
    hState.setSelectionAbs(10, 100);
    assert.strictEqual(hState.state.selStartAbs, 10);
    assert.strictEqual(hState.state.selLength, 54);
    console.log('   ✔ Verified Hex Codec (Registries, Schema Overlay, Cross-Page Selection)');

    console.log('\n12. Testing PieceTable (INS/OVR/DEL, Undo/Redo, Save In-Place + .bak)...');
    const tmpBin = path.join(FIXTURE_DIR, '_pt_test.bin');
    fs.writeFileSync(tmpBin, Buffer.from([0x10, 0x20, 0x30, 0x40]));
    const pt = new PieceTable(4);
    pt.insert(2, [0xaa, 0xbb]);
    assert.strictEqual(pt.totalSize, 6);
    let c = readFileChunk(tmpBin, 0, 16, pt);
    assert.deepStrictEqual(c.bytes, [0x10, 0x20, 0xaa, 0xbb, 0x30, 0x40]);
    pt.delete(1, 2);
    assert.strictEqual(pt.totalSize, 4);
    c = readFileChunk(tmpBin, 0, 16, pt);
    assert.deepStrictEqual(c.bytes, [0x10, 0xbb, 0x30, 0x40]);
    pt.overwrite(0, [0xfe, 0xed]);
    c = readFileChunk(tmpBin, 0, 16, pt);
    assert.deepStrictEqual(c.bytes, [0xfe, 0xed, 0x30, 0x40]);
    pt.undo();
    c = readFileChunk(tmpBin, 0, 16, pt);
    assert.deepStrictEqual(c.bytes, [0x10, 0xbb, 0x30, 0x40]);
    pt.redo();
    pt.saveToFile(tmpBin, tmpBin, true);
    assert(fs.existsSync(`${tmpBin}.bak`), '.bak backup must be created');
    assert.deepStrictEqual(Array.from(fs.readFileSync(tmpBin)), [0xfe, 0xed, 0x30, 0x40]);
    console.log('   ✔ Verified PieceTable INS/OVR/DEL, Undo/Redo & atomic Save In-Place (.bak)');

    console.log('\n13. Testing AI Automation Engine (diagnoseFile, Shared Codec & MCP Server)...');
    const diagReg = await diagnoseFile(
        path.join(FIXTURE_DIR, 'reg-soc-crash.bin'),
        {baselinePath: path.join(FIXTURE_DIR, 'reg-soc-golden.bin'), workspaceDirs: [FIXTURE_DIR]});
    assert.strictEqual(diagReg.detectedMode, 'registers');
    assert(diagReg.baselineDiff.totalDiffBytes > 0, 'Should detect baseline diff bytes');
    assert(diagReg.registersSummary.length >= 1, 'Should summarize flagged segments');

    const initRes = await processRpcMessage({jsonrpc: '2.0', id: 1, method: 'initialize', params: {}});
    assert.strictEqual(initRes.result.serverInfo.name, 'binsight-mcp');
    const listRes = await processRpcMessage({jsonrpc: '2.0', id: 2, method: 'tools/list'});
    assert(listRes.result.tools.some((t) => t.name === 'binsight_diagnose'));
    const callRes = await processRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {name: 'binsight_diagnose', arguments: {filePath: fullTracePath}}
    });
    const parsedCall = JSON.parse(callRes.result.content[0].text);
    assert.strictEqual(parsedCall.detectedMode, 'protocol-analyze');
    assert(parsedCall.protocolSummary.anomalyCounts.error >= 2);

    const flowDiag = await diagnoseFile(fullTracePath, {includeFlow: true});
    assert(Array.isArray(flowDiag.protocolSummary.flowTimeline), 'Should include flowTimeline when includeFlow=true');
    assert.strictEqual(flowDiag.protocolSummary.flowTimeline.length, 17);

    // Verify shared isomorphic codec decodes ASCII & formula/unit fields in backend diagnoseFile
    const telDiag = await diagnoseFile(path.join(STATIC_SAMPLE_DIR, 'struct-telemetry.bin'));
    assert.strictEqual(telDiag.detectedMode, 'struct-view');
    const modelField = telDiag.structFields.find((f) => f.name === 'MODEL_TAG');
    const uptimeField = telDiag.structFields.find((f) => f.name === 'UPTIME_MS');
    assert(modelField && modelField.decoded.startsWith('"'), 'Shared codec must decode ASCII struct fields');
    assert(uptimeField && uptimeField.decoded.endsWith(' s'), 'Shared codec must evaluate formula + unit');

    registerAiPostProcessor((res) => ({...res, customTag: 'tested'}));
    const customDiag = await diagnoseFile(fwPath);
    assert.strictEqual(customDiag.customTag, 'tested');
    console.log('   ✔ Verified diagnoseFile, shared isomorphic codec, flowTimeline, AI hook & MCP JSON-RPC');

    console.log('\n14. Testing VS Code Isolation Boundary (src/core/ & src/cli/)...');
    let checkedCount = 0;
    for (const sub of ['src/core', 'src/cli']) {
      const dir = path.join(ROOT, sub);
      for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
        const srcText = fs.readFileSync(path.join(dir, f), 'utf8');
        assert(!/require\(\s*['"]vscode['"]\s*\)/.test(srcText), `${sub}/${f} must NOT depend on vscode`);
        checkedCount++;
      }
    }
    assert(checkedCount >= 16, 'Expected at least 16 pure Node.js core/CLI modules');
    console.log(`   ✔ Verified all ${checkedCount} src/core & src/cli modules have zero vscode dependency`);

    console.log('\n15. Testing Unified CLI Subcommands & MCP Dispatch...');
    const cliRead = await executeCliCommand(['read', fwPath, '--offset', '0x00', '--length', '4']);
    assert.strictEqual(cliRead.type, 'json');
    assert.strictEqual(cliRead.data.ascii, 'FWIM');

    const cliSearch = await executeCliCommand(['search', fwPath, 'FWIM', '--mode', 'text']);
    assert.strictEqual(cliSearch.data.found, true);
    assert.strictEqual(cliSearch.data.offset, 0);

    const cliTrace = await executeCliCommand([
      'trace', path.join(FIXTURE_DIR, 'trace-storage-72b-8k.bin'), '--schema', 'builtin-repeat-72b-8k', '--block', '1',
      '--hide-empty'
    ]);
    assert.strictEqual(cliTrace.data.matchedCount, 103);

    const cliProto = await executeCliCommand([
      'protocol', fullTracePath, '--schema', 'builtin-protocol-ufs-upiu', '--anomalies'
    ]);
    assert(cliProto.data.anomalyCounts.error >= 2);

    const cliDiff = await executeCliCommand(['diff', telPath, telHexPath]);
    assert.strictEqual(cliDiff.data.totalDiffBytes, 2);

    const cliSchemas = await executeCliCommand(['schemas', '--show-dirs']);
    assert(Array.isArray(cliSchemas.data.userSchemaDirs) && cliSchemas.data.userSchemaDirs.length >= 1);
    assert(cliSchemas.data.schemas.some((s) => s.id === 'builtin-protocol-ufs-upiu' && s.source === 'builtin'));

    const cliShorthand = await executeCliCommand([fwPath]);
    assert.strictEqual(cliShorthand.data.detectedMode, 'struct-view');

    const cliMcp = await executeCliCommand(['mcp']);
    assert.strictEqual(cliMcp.type, 'mcp');
    console.log('   ✔ Verified all 7 CLI subcommands, legacy shorthand, and "binsight mcp" mode');

    console.log('\n16. Testing Shared User Schema Discovery (BINSIGHT_SCHEMA_PATH / XDG)...');
    const tmpUserDir = fs.mkdtempSync(path.join(os.tmpdir(), 'binsight-user-schemas-'));
    const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'binsight-user-bin-'));
    const prevSchemaEnv = process.env.BINSIGHT_SCHEMA_PATH;
    try {
      const customSchema = {
        mode: 'struct-view',
        name: 'ACME_CUSTOM_BOOT_HDR',
        endianness: 'little',
        structSize: 16,
        fields: [{name: 'SIG', offset: 0, size: 4, type: 'ascii'}]
      };
      fs.writeFileSync(
          path.join(tmpUserDir, 'struct-acme-custom.binsight.json'), JSON.stringify(customSchema, null, 2), 'utf8');
      const customBin = path.join(tmpBinDir, 'acme_custom_boot.bin');
      const b = Buffer.alloc(16, 0);
      b.write('ACME', 0, 'ascii');
      fs.writeFileSync(customBin, b);

      process.env.BINSIGHT_SCHEMA_PATH = tmpUserDir;
      const userSchemasRes = await executeCliCommand(['schemas']);
      const matchedUserSchema = userSchemasRes.data.find((s) => s.name.includes('ACME_CUSTOM_BOOT_HDR'));
      assert(matchedUserSchema, 'Custom user schema must be listed via BINSIGHT_SCHEMA_PATH');
      assert.strictEqual(matchedUserSchema.source, 'user');

      const userDiag = await executeCliCommand(['diagnose', customBin]);
      assert.strictEqual(userDiag.data.detectedMode, 'struct-view');
      assert(userDiag.data.matchedSchemaId.includes('struct-acme-custom.binsight.json'));
      assert.strictEqual(userDiag.data.structFields[0].name, 'SIG');
      assert.strictEqual(userDiag.data.structFields[0].decoded, '"ACME"');
      console.log('   ✔ Verified BINSIGHT_SCHEMA_PATH discovery & shared codec ASCII decoding');
    } finally {
      if (prevSchemaEnv === undefined) delete process.env.BINSIGHT_SCHEMA_PATH;
      else process.env.BINSIGHT_SCHEMA_PATH = prevSchemaEnv;
      fs.rmSync(tmpUserDir, {recursive: true, force: true});
      fs.rmSync(tmpBinDir, {recursive: true, force: true});
    }

    console.log('\n17. Testing AI Plugin Security Opt-In (Blocked by Default)...');
    const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'binsight-plugin-sec-'));
    const prevPluginEnv = process.env.BINSIGHT_ALLOW_PLUGINS;
    delete process.env.BINSIGHT_ALLOW_PLUGINS;
    try {
      const markerPath = path.join(pluginDir, 'executed.flag');
      fs.writeFileSync(
          path.join(pluginDir, 'binsight-ai.js'),
          `const fs = require('fs'); module.exports = ({registerAiPostProcessor}) => { fs.writeFileSync(${
              JSON.stringify(markerPath)}, '1'); registerAiPostProcessor((r) => ({...r, pluginRan: true})); };`,
          'utf8');
      const sampleCopy = path.join(pluginDir, 'struct-fw-header.bin');
      fs.copyFileSync(fwPath, sampleCopy);

      const safeRes = await diagnoseFile(sampleCopy, {workspaceDirs: [pluginDir]});
      assert.strictEqual(fs.existsSync(markerPath), false, 'Untrusted workspace plugin MUST NOT execute by default');
      assert.strictEqual(safeRes.pluginRan, undefined);

      const optInRes = await diagnoseFile(sampleCopy, {workspaceDirs: [pluginDir], allowPlugins: true});
      assert.strictEqual(fs.existsSync(markerPath), true, 'Plugin should execute when allowPlugins=true');
      assert.strictEqual(optInRes.pluginRan, true);
      console.log('   ✔ Verified workspace AI plugins are blocked by default and require explicit opt-in');
    } finally {
      if (prevPluginEnv !== undefined) process.env.BINSIGHT_ALLOW_PLUGINS = prevPluginEnv;
      fs.rmSync(pluginDir, {recursive: true, force: true});
    }

    console.log('\n18. Testing Async Worker Scanner (Off-Main-Thread + PieceTable + Abort)...');
    const workerPt = new PieceTable(fs.statSync(fwPath).size);
    workerPt.overwrite(0, [0xde, 0xad, 0xbe, 0xef], 'Worker Test');
    const wSearch = await searchFilePatternAsync(fwPath, 'DE AD BE EF', 'hex', 0, workerPt, {forceWorker: true});
    assert.strictEqual(wSearch.found, true);
    assert.strictEqual(wSearch.offset, 0);

    const wDiff = await scanBaselineDiffsAsync(telPath, telHexPath, 200, null, {forceWorker: true});
    assert.strictEqual(wDiff.totalDiffBytes, 2);

    const wTrace = await queryRepeatEntriesAsync(
        path.join(FIXTURE_DIR, 'trace-storage-72b-8k.bin'), repeatSchema,
        {page: 0, pageSize: 100, blockIndex: 1, hideSkipped: true, forceWorker: true});
    assert.strictEqual(wTrace.matchedCount, 103);

    const wProto = await scanProtocolPacketsAsync(fullTracePath, upiuSchema, {anomaliesOnly: true, forceWorker: true});
    assert(wProto.anomalyCounts.error >= 2);

    const wStats = await analyzeByteStatsAsync(fwPath, workerPt, {forceWorker: true});
    assert.strictEqual(wStats.totalBytes, 64);

    const ac = new AbortController();
    ac.abort();
    let abortedCaught = false;
    try {
      await searchFilePatternAsync(fwPath, '00', 'hex', 0, null, {forceWorker: true, signal: ac.signal});
    } catch (e) {
      abortedCaught = Boolean(e && e.aborted);
    }
    assert.strictEqual(abortedCaught, true, 'Pre-aborted AbortSignal must reject with aborted=true');
    console.log('   ✔ Verified worker_threads search, diff, trace, protocol, stats & AbortSignal cancellation');

    console.log('\n19. Testing Intel HEX Export Round-Trip & Hex Temp Cache Cleanup...');
    const ihexSrc = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04, 0xaa, 0xbb]);
    const ihexText = formatBufferAsIntelHex(ihexSrc);
    assert(ihexText.startsWith(':0A000000DEADBEEF01020304AABB') && ihexText.includes(':00000001FF'));
    assert.deepStrictEqual(parseTextHexToBuffer(ihexText), ihexSrc, 'Intel HEX export must round-trip losslessly');
    const decodedTemp = resolveBinaryPath(telHexPath);
    assert(fs.existsSync(decodedTemp), 'Decoded temp binary should exist');
    cleanupHexTempCache();
    assert(!fs.existsSync(decodedTemp), 'cleanupHexTempCache() must remove cached temp files');
    console.log('   ✔ Verified Intel HEX round-trip & LRU hex temp cache cleanup');

    console.log('\n✅ All 19 Binsight automated test suites passed!');
  } finally {
    fs.rmSync(FIXTURE_DIR, {recursive: true, force: true});
  }
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
