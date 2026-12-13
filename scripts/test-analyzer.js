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
const {evalRuleExpr, parseRuleExprIdentifiers} = require('../src/core/codec');
const {evaluateEntryRules} = require('../src/core/rules');
const {validateBinsightSchema} = require('../src/core/schemaValidator');
const {discoverWorkspaceConfigs, matchBestConfigForFile, mergeSchemasByPrecedence} =
    require('../src/core/configDiscovery');
const {PieceTable} = require('../src/core/pieceTable');
const {diagnoseFile} = require('../src/cli/diagnose');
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

    const telPath = path.join(STATIC_SAMPLE_DIR, 'struct-telemetry.bin');
    const telHexPath = path.join(STATIC_SAMPLE_DIR, 'struct-telemetry-modified.hex');

    console.log('\n2. Testing Struct View (struct-telemetry.bin)...');
    const rStruct = await analyzeFile(telPath, [FIXTURE_DIR]);
    assert.strictEqual(rStruct.initialMode, 'struct-view');
    assert.strictEqual(rStruct.initialSchemaId, 'builtin-struct-telemetry');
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

    console.log('\n5. Testing Registers (reg-dma-engine.bin)...');
    const dmaPath = path.join(FIXTURE_DIR, 'reg-dma-engine.bin');
    const rReg = await analyzeFile(dmaPath, [FIXTURE_DIR]);
    assert.strictEqual(rReg.initialMode, 'registers');
    assert.strictEqual(rReg.initialSchemaId, 'builtin-dma-engine');
    assert.strictEqual(rReg.initialSegments.length, 1);
    console.log('   ✔ Verified single-IP 4-channel DMA Registers hydration');

    console.log('\n6. Testing Baseline Diff (struct-telemetry.bin vs struct-telemetry-modified.hex)...');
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
    const fwPath = telPath;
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
    const schMap =
        codec.buildSchemaOverlayMap({mode: 'struct-view', fields: [{name: 'MAGIC', offset: 0, size: 4}]}, 0, 0, 16);
    assert.strictEqual(schMap.get(2).label, 'MAGIC (4B)');
    const regMap =
        codec.buildSchemaOverlayMap({mode: 'registers', registers: [{name: 'CTRL', offset: 0, size: 2}]}, 0, 0, 16);
    assert.strictEqual(regMap.get(1).label, 'CTRL (2B)');
    assert.strictEqual(regMap.has(2), false);
    hState.setSelectionAbs(10, 100);
    assert.strictEqual(hState.state.selStartAbs, 10);
    assert.strictEqual(hState.state.selLength, 54);
    console.log('   ✔ Verified Hex Codec (Static Types, Schema 1.0 Overlay, Cross-Page Selection)');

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
        dmaPath,
        {baselinePath: path.join(FIXTURE_DIR, 'reg-dma-golden.bin'), workspaceDirs: [FIXTURE_DIR]});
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
    console.log('   ✔ Verified diagnoseFile, shared isomorphic codec, flowTimeline & MCP JSON-RPC');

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
    assert.strictEqual(cliRead.data.ascii, 'TELM');

    const cliSearch = await executeCliCommand(['search', fwPath, 'TELM', '--mode', 'text']);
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

    console.log('\n17. Testing Zero Dynamic Code Execution in CLI Diagnose...');
    const diagSrc = fs.readFileSync(path.join(ROOT, 'src/cli/diagnose.js'), 'utf8');
    assert(!/binsight-ai\.js|ai-plugin\.js/.test(diagSrc), 'diagnose.js must not load untrusted workspace JS plugins');
    console.log('   ✔ Verified diagnose.js has zero dynamic workspace plugin loading');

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

    console.log('\n20. Testing Rule Expressions (when), {Field} Interpolation, subVariant & Payload Rules...');
    const parsedIds = parseRuleExprIdentifiers('Status == 0x02 && DataSegLen == 0 || (Flags & 0x03) == 0x03');
    assert.strictEqual(parsedIds.ok, true);
    assert.deepStrictEqual(parsedIds.identifiers, ['Status', 'DataSegLen', 'Flags']);
    assert.strictEqual(parseRuleExprIdentifiers('Status ==').ok, false);
    assert.strictEqual(evalRuleExpr('Status == 0x02 && DataSegLen == 0', {Status: 2, DataSegLen: 0}).value, true);
    assert.strictEqual(evalRuleExpr('Status == 0x02 && DataSegLen == 0', {Status: 2, DataSegLen: 18}).value, false);
    // Bitwise > 32-bit safety via BigInt
    assert.strictEqual(evalRuleExpr('(BigField & 0x100000000) != 0', {BigField: 0x100000001}).value, true);

    // Test subVariant + payloadSchema rules + {Field} interpolation on synthetic UFS packets
    const synUfsBin = path.join(FIXTURE_DIR, '_syn_ufs_health_cdb.bin');
    // Packet 0: QUERY RESPONSE (0x36) with desc-health payload where bPreEOLInfo=3 (URGENT)
    const pktHealth = Buffer.alloc(32 + 8, 0);
    pktHealth[0] = 0x36; // QUERY RESPONSE
    pktHealth[6] = 0x00; // Query Response = SUCCESS
    pktHealth.writeUInt16BE(8, 9); // DataSegLen = 8
    pktHealth[12] = 0x01; // opcode READ DESCRIPTOR
    pktHealth[13] = 0x09; // IDN = 0x09 desc-health
    pktHealth[32 + 0] = 0x08; // bLength
    pktHealth[32 + 1] = 0x09; // bDescriptorIDN
    pktHealth[32 + 2] = 0x03; // bPreEOLInfo = URGENT (>= 2 triggers UFS_PRE_EOL_ALERT!)
    pktHealth[32 + 3] = 0x0a; // bDeviceLifeTimeEstA = 0x0A
    pktHealth[32 + 4] = 0x04; // bDeviceLifeTimeEstB
    fs.writeFileSync(synUfsBin, pktHealth);
    const synScan = scanProtocolPackets(synUfsBin, upiuSchema, {});
    assert.strictEqual(synScan.packets.length, 1);
    assert.strictEqual(synScan.packets[0].severity, 'warn', 'desc-health payload rule must trigger warn');
    assert(synScan.packets[0].ruleHits.some((h) => h.name === 'UFS_PRE_EOL_ALERT' && h.message.includes('0x03') && h.message.includes('0x0A')),
        'Payload rule message must interpolate {bPreEOLInfo} and {bDeviceLifeTimeEstA}');

    // Direct evaluateEntryRules test for subVariant.rules + when expression
    const subEval = evaluateEntryRules(
        [0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00],
        {rows: [{row: 0, fields: [{name: 'TX', msb: 31, lsb: 24, type: 'hex'}]}]},
        {wordWidth: 4}, 'big', {
          subVariant: {
            rows: [{row: 1, fields: [{name: 'XFER_LEN', msb: 15, lsb: 0, type: 'uint'}]}],
            rules: [{name: 'ZERO_XFER', when: 'TX == 0x01 && XFER_LEN == 0', severity: 'error', message: 'Zero xfer on TX={TX}'}]
          }
        });
    assert.strictEqual(subEval.severity, 'error');
    assert.strictEqual(subEval.ruleHits[0].message, 'Zero xfer on TX=0x01');
    console.log('   ✔ Verified when expressions, >32-bit bitwise ops, {Field} interpolation, subVariant & UFS payload rules');

    console.log('\n21. Testing Schema 1.0 Validator (Strict Overlaps, Unknown Keys, x-*, & Rules)...');
    // Built-in schemas (1 per mode = 4) must all pass --strict
    const builtinCheck = await executeCliCommand(['schemas', 'validate', path.join(ROOT, 'schemas'), '--strict']);
    assert.strictEqual(builtinCheck.exitCode, 0, 'All built-in schemas must pass strict validation');
    assert.strictEqual(builtinCheck.data.valid, true);
    assert.strictEqual(builtinCheck.data.totalFiles, 4);

    // Reject schemaVersion 2.0, legacy aliases, unknown properties; allow x-*
    assert.strictEqual(validateBinsightSchema({schemaVersion: '2.0', mode: 'struct-view', name: 'S', fields: []}).errors[0].code, 'SCHEMA_VERSION_MAJOR');
    const legacyRes = validateBinsightSchema({mode: 'registers', name: 'R', registers: [{name: 'A', offset: 0, size: 4, bitfields: []}]});
    assert(legacyRes.errors.some((e) => e.code === 'LEGACY_ALIAS_REMOVED'));
    const unkRes = validateBinsightSchema({mode: 'struct-view', name: 'S', bogusKey: 1, fields: []});
    assert(unkRes.errors.some((e) => e.code === 'UNKNOWN_PROPERTY'));
    assert.strictEqual(validateBinsightSchema({mode: 'struct-view', name: 'S', 'x-vendor': 'ACME', fields: [{name: 'A', offset: 0, size: 4, 'x-note': 'ok'}]}).valid, true);

    // All overlaps Error by default, allowed with allowOverlap: true
    const bfOverlap = validateBinsightSchema({
      mode: 'registers', name: 'R',
      registers: [{name: 'CTRL', offset: 0, size: 4, fields: [{name: 'A', bits: '7:0'}, {name: 'B', bits: '11:4'}]}]
    });
    assert(bfOverlap.errors.some((e) => e.code === 'BITFIELD_OVERLAP'));
    assert.strictEqual(validateBinsightSchema({
      mode: 'registers', name: 'R',
      registers: [{name: 'CTRL', offset: 0, size: 4, allowOverlap: true, fields: [{name: 'A', bits: '7:0'}, {name: 'B', bits: '11:4'}]}]
    }).valid, true);

    const regOverlap = validateBinsightSchema({
      mode: 'registers', name: 'R',
      registers: [{name: 'R0', offset: 0, size: 4}, {name: 'R1', offset: 2, size: 4}]
    });
    assert(regOverlap.errors.some((e) => e.code === 'REG_OFFSET_OVERLAP'));
    assert.strictEqual(validateBinsightSchema({
      mode: 'registers', name: 'R', allowOverlap: true,
      registers: [{name: 'R0', offset: 0, size: 4}, {name: 'R1', offset: 2, size: 4}]
    }).valid, true);

    const fieldOverlap = validateBinsightSchema({
      mode: 'struct-view', name: 'S',
      fields: [{name: 'F0', offset: 0, size: 4}, {name: 'F1', offset: 2, size: 4}]
    });
    assert(fieldOverlap.errors.some((e) => e.code === 'FIELD_OFFSET_OVERLAP'));
    assert.strictEqual(validateBinsightSchema({
      mode: 'struct-view', name: 'S',
      fields: [{name: 'F0', offset: 0, size: 4}, {name: 'F1', offset: 2, size: 4, allowOverlap: true}]
    }).valid, true);

    // Rule & codec static checks
    const badRuleRes = validateBinsightSchema({
      mode: 'record-trace', name: 'T', entrySize: 16,
      variants: {
        '0x01': {
          name: 'V',
          fields: [{name: 'STATUS', offset: 0, size: 1}],
          rules: [
            {when: 'STATUS == 1 && GHOST == 0', severity: 'error'},
            {when: 'STATUS ==', severity: 'error'},
            {field: 'STATUS', op: 'equals', value: 1}
          ]
        }
      }
    });
    assert(badRuleRes.errors.some((e) => e.code === 'RULE_FIELD_NOT_FOUND'));
    assert(badRuleRes.errors.some((e) => e.code === 'RULE_EXPR_SYNTAX_ERROR'));
    assert(badRuleRes.errors.some((e) => e.code === 'RULE_UNKNOWN_OP'));

    const badPayloadRef = validateBinsightSchema({
      mode: 'protocol-analyze', name: 'P',
      variants: {'0x01': {name: 'V', rows: [], payloadRef: 'missing-payload'}}
    });
    assert(badPayloadRef.errors.some((e) => e.code === 'PAYLOAD_REF_MISSING'));
    const badMagic = validateBinsightSchema({mode: 'struct-view', name: 'S', match: {magic: {hex: 'XYZ'}}, fields: []});
    assert(badMagic.errors.some((e) => e.code === 'MATCH_MAGIC_INVALID'));
    console.log('   ✔ Verified strict Schema 1.0 validation rules, overlaps, x-* & expressions');

    console.log('\n22. Testing Config Discovery (ID Override, Duplicate Warn, loadErrors & match Priority)...');
    const discWsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'binsight-disc-ws-'));
    const discUserDir = fs.mkdtempSync(path.join(os.tmpdir(), 'binsight-disc-user-'));
    const prevEnv22 = process.env.BINSIGHT_SCHEMA_PATH;
    try {
      // User overrides built-in ID; Workspace overrides User ID
      const makeSch = (id, name, extra = {}) => ({
        schemaVersion: '1.0', id, mode: 'struct-view', name, structSize: 16,
        fields: [{name: 'SIG', offset: 0, size: 4, type: 'ascii'}], ...extra
      });
      fs.writeFileSync(path.join(discUserDir, 'a-user.binsight.json'), JSON.stringify(makeSch('builtin-dma-engine', 'USER_DMA')));
      fs.writeFileSync(path.join(discWsDir, 'a-ws.binsight.json'), JSON.stringify(makeSch('builtin-dma-engine', 'WS_DMA')));
      // Same-layer duplicate ID in workspace
      fs.writeFileSync(path.join(discWsDir, 'b-dup.binsight.json'), JSON.stringify(makeSch('builtin-dma-engine', 'DUP_DMA')));
      // Invalid schema in workspace -> must be refused & recorded in loadErrors
      fs.writeFileSync(path.join(discWsDir, 'c-bad.binsight.json'), JSON.stringify({mode: 'struct-view', name: 'BAD', bogus: 1, fields: []}));
      // Magic & glob schemas
      fs.writeFileSync(path.join(discWsDir, 'd-magic.binsight.json'), JSON.stringify(makeSch('id-magic', 'MAGIC_SCH', {match: {magic: {offset: 0, hex: 'CAFEBABE'}}})));
      fs.writeFileSync(path.join(discWsDir, 'e-glob.binsight.json'), JSON.stringify(makeSch('id-glob', 'GLOB_SCH', {match: {filePatterns: ['*special*.bin']}})));

      process.env.BINSIGHT_SCHEMA_PATH = discUserDir;
      const disc = discoverWorkspaceConfigs([discWsDir]);
      const merged = mergeSchemasByPrecedence(disc.discoveredSchemas, require('../src/core/registerParser').getBuiltinSchemas());
      const dma = merged.find((s) => s.id === 'builtin-dma-engine');
      assert(dma && dma.source === 'workspace' && dma.name.includes('WS_DMA'), 'Workspace must override User & Built-in by id');
      assert(disc.warnings.some((w) => w.code === 'DUPLICATE_SCHEMA_ID'), 'Same-layer duplicate ID must warn');
      assert(disc.loadErrors.some((e) => e.fileName === 'c-bad.binsight.json'), 'Invalid schema must be recorded in loadErrors');
      assert(!merged.some((s) => s.name.includes('BAD')), 'Invalid schema must not be loaded into merged schemas');

      // Test match priority: magic > filePatterns > token > null (Hex Editor)
      const magicBin = path.join(discWsDir, 'special_unknown.bin');
      fs.writeFileSync(magicBin, Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x00]));
      assert.strictEqual(matchBestConfigForFile(magicBin, merged, []).matchedSchema.id, 'id-magic', 'Magic must win over filePatterns');

      const globBin = path.join(discWsDir, 'my_special_capture.bin');
      fs.writeFileSync(globBin, Buffer.from([0x00, 0x11, 0x22, 0x33]));
      assert.strictEqual(matchBestConfigForFile(globBin, merged, []).matchedSchema.id, 'id-glob', 'filePatterns must match glob');

      const unknownBin = path.join(discWsDir, 'zzz_unmatched_999.bin');
      fs.writeFileSync(unknownBin, Buffer.from([0x01, 0x02, 0x03, 0x04]));
      assert.strictEqual(matchBestConfigForFile(unknownBin, merged, []).matchedSchema, null, 'Unmatched file must return null -> Hex Editor');
      const unknownReport = await analyzeFile(unknownBin, [discWsDir]);
      assert.strictEqual(unknownReport.initialMode, 'hex-editor', 'Unmatched binary must open in hex-editor');
      assert.strictEqual(unknownReport.initialProtocolResult, null, 'Unmatched binary must not run initial protocol scan');
      assert.strictEqual(unknownReport.initialRepeatResult, null, 'Unmatched binary must not run initial trace scan');

      // CLI validate fails on invalid file and --strict fails on warning-only file
      const cliValBad = await executeCliCommand(['schemas', 'validate', path.join(discWsDir, 'c-bad.binsight.json')]);
      assert.strictEqual(cliValBad.exitCode, 1);
      assert.strictEqual(cliValBad.data.valid, false);
      const warnOnlyPath = path.join(discWsDir, 'f-warn.binsight.json');
      fs.writeFileSync(warnOnlyPath, JSON.stringify({
        schemaVersion: '1.0', mode: 'struct-view', name: 'WARN_ONLY',
        aiSummary: {includeFields: ['NON_EXISTENT']},
        fields: [{name: 'A', offset: 0, size: 4}]
      }));
      const cliValWarn = await executeCliCommand(['schemas', 'validate', warnOnlyPath]);
      assert.strictEqual(cliValWarn.exitCode, 0);
      assert.strictEqual(cliValWarn.data.warningCount, 1);
      const cliValStrict = await executeCliCommand(['schemas', 'validate', warnOnlyPath, '--strict']);
      assert.strictEqual(cliValStrict.exitCode, 1);
      const cliVerbose = await executeCliCommand(['schemas', '--workspace', discWsDir, '--verbose']);
      assert(cliVerbose.data.loadErrors.some((e) => e.fileName === 'c-bad.binsight.json'));
      console.log('   ✔ Verified ID override, duplicate warning, loadErrors, magic/glob/null match & CLI validate');
    } finally {
      if (prevEnv22 === undefined) delete process.env.BINSIGHT_SCHEMA_PATH;
      else process.env.BINSIGHT_SCHEMA_PATH = prevEnv22;
      fs.rmSync(discWsDir, {recursive: true, force: true});
      fs.rmSync(discUserDir, {recursive: true, force: true});
    }

    console.log('\n23. Testing Unified 5-Mode Rules (expect, inline rules, register.rules, REG.FIELD, typed float/int, useEngineered & diagnose parity)...');
    {
      const {
        evaluateStructRules,
        evaluateRegistersRules,
        evaluateEntryRules,
        buildFieldAnomalyMap
      } = require('../src/core/rules');
      const {parseBinsightSchema} = require('../src/core/registerParser');
      const {validateBinsightSchema} = require('../src/core/schemaValidator');

      // 23a. Validator checks for expect & highlightFields
      const badExpectRes = validateBinsightSchema({
        schemaVersion: '1.0', mode: 'struct-view', name: 'BAD_EXP', structSize: 8,
        fields: [
          {name: 'A', offset: 0, size: 4, expect: {}},
          {name: 'B', offset: 4, size: 4, expect: {min: 10, max: 5}}
        ]
      });
      assert.strictEqual(badExpectRes.valid, false);
      assert(badExpectRes.errors.some((e) => e.code === 'EXPECT_EMPTY'), 'Empty expect must fail');
      assert(badExpectRes.errors.some((e) => e.code === 'EXPECT_RANGE_INVALID'), 'min > max must fail');

      const badHfRes = validateBinsightSchema({
        schemaVersion: '1.0', mode: 'struct-view', name: 'BAD_HF', structSize: 4,
        fields: [{name: 'A', offset: 0, size: 4}],
        rules: [{when: 'A == 1', highlightFields: ['NO_SUCH_FIELD'], severity: 'warn'}]
      });
      assert.strictEqual(badHfRes.valid, false);
      assert(badHfRes.errors.some((e) => e.code === 'RULE_FIELD_NOT_FOUND'), 'Unknown highlightFields entry must fail');

      // 23b. Struct-view typed float, signed int, useEngineered & highlightFields
      const structSch = parseBinsightSchema({
        schemaVersion: '1.0', mode: 'struct-view', name: 'TYPED_TEST', endianness: 'little', structSize: 12,
        fields: [
          {name: 'SINT', offset: 0, size: 2, type: 'int', expect: {min: -5, max: 10, severity: 'error'}},
          {name: 'TEMP_RAW', offset: 2, size: 2, type: 'int', formula: '(x * 0.5) - 10', expect: {max: 50, useEngineered: true, severity: 'warn'}},
          {name: 'VOLT', offset: 4, size: 4, type: 'float', expect: {min: 3.0, max: 3.6, severity: 'warn'}},
          {name: 'FLAG', offset: 8, size: 4, type: 'uint', rules: [{name: 'FLAG_ERR', op: 'bitmask_any', value: '0x80', severity: 'error'}]}
        ],
        rules: [
          {name: 'CROSS_CHECK', when: 'FLAG == 0x80 && SINT < 0', severity: 'error', highlightFields: ['SINT'], message: 'Bad SINT={SINT}'}
        ]
      });
      const sBuf = Buffer.alloc(12);
      sBuf.writeInt16LE(-10, 0);          // violates SINT min -5
      sBuf.writeInt16LE(140, 2);          // engineered = 140*0.5 - 10 = 60 > 50
      sBuf.writeFloatLE(2.85, 4);         // violates VOLT min 3.0
      sBuf.writeUInt32LE(0x80, 8);        // triggers FLAG bitmask_any + CROSS_CHECK
      const sEval = evaluateStructRules(Array.from(sBuf), structSch, 'little');
      assert.strictEqual(sEval.severity, 'error');
      assert.strictEqual(sEval.ruleHits.length, 5, 'Expected 5 struct rule hits');
      assert(sEval.fieldMap.has('SINT') && sEval.fieldMap.get('SINT').severity === 'error');
      assert(sEval.fieldMap.has('TEMP_RAW') && sEval.fieldMap.get('TEMP_RAW').severity === 'warn');
      assert(sEval.fieldMap.has('VOLT') && sEval.fieldMap.get('VOLT').severity === 'warn');
      assert(sEval.fieldMap.has('FLAG') && sEval.fieldMap.get('FLAG').severity === 'error');
      const crossHit = sEval.ruleHits.find((h) => h.name === 'CROSS_CHECK');
      assert.deepStrictEqual(crossHit.fields, ['SINT'], 'highlightFields must override default attribution');
      assert(crossHit.message.includes('-10'), 'Signed int interpolation must format negative value');

      // 23c. Registers mode: bitfield expect, register.rules[], and cross-register REG.FIELD
      const regSch = parseBinsightSchema({
        schemaVersion: '1.0', mode: 'registers', name: 'REG_RULE_TEST', endianness: 'little',
        registers: [
          {
            name: 'CTRL', offset: '0x00', size: 4,
            fields: [
              {name: 'EN', bits: '0', type: 'uint'},
              {name: 'MODE', bits: '3:1', type: 'uint', expect: {in: [0, 1], severity: 'warn'}}
            ],
            rules: [{name: 'BAD_COMBO', when: 'EN == 1 && MODE == 3', severity: 'error', highlightFields: ['MODE']}]
          },
          {
            name: 'STAT', offset: '0x04', size: 4,
            fields: [{name: 'ERR', bits: '7:0', type: 'hex', expect: {eq: 0, severity: 'error'}}]
          }
        ],
        rules: [
          {name: 'EN_WITH_ERR', when: 'CTRL.EN == 1 && STAT.ERR != 0', severity: 'error', highlightFields: ['STAT.ERR']}
        ]
      });
      const rBuf = Buffer.alloc(8);
      rBuf.writeUInt32LE((3 << 1) | 1, 0); // EN=1, MODE=3
      rBuf.writeUInt32LE(0x05, 4);         // ERR=5
      const rEval = evaluateRegistersRules(Array.from(rBuf), regSch, 'little');
      assert.strictEqual(rEval.severity, 'error');
      assert(rEval.regMap.has('CTRL') && rEval.regMap.has('STAT'));
      assert(rEval.bitfieldMap.get('CTRL::MODE')?.severity === 'error');
      assert(rEval.bitfieldMap.get('STAT::ERR')?.severity === 'error');
      assert(!rEval.bitfieldMap.has('CTRL::EN'), 'highlightFields should prevent CTRL::EN from being highlighted');

      // 23d. Record Trace inline field expect must NOT be skipped by scanner fast-path
      const traceSch = parseBinsightSchema({
        schemaVersion: '1.0', mode: 'record-trace', name: 'INLINE_TRACE', entrySize: 8, blockSize: 0,
        discriminator: {offset: 0, size: 1, mask: '0xFF'},
        variants: {
          '0x01': {
            name: 'EVT',
            fields: [
              {name: 'TYPE', offset: 0, size: 1, type: 'hex'},
              {name: 'CODE', offset: 4, size: 4, type: 'uint', expect: {eq: 0, severity: 'error'}}
            ]
          }
        }
      });
      const tBinPath = path.join(FIXTURE_DIR, 'inline-trace.bin');
      const tBuf = Buffer.alloc(16);
      tBuf[0] = 0x01; tBuf.writeUInt32LE(0, 4);
      tBuf[8] = 0x01; tBuf.writeUInt32LE(99, 12);
      fs.writeFileSync(tBinPath, tBuf);
      const tRes = queryRepeatEntries(tBinPath, traceSch, {anomaliesOnly: true});
      assert.strictEqual(tRes.matchedCount, 1, 'Scanner fast-path must evaluate inline field expect');
      assert.strictEqual(tRes.entries[0].index, 1);
      assert.deepStrictEqual(tRes.entries[0].ruleHits[0].fields, ['CODE']);

      // 23e. CLI diagnose parity on built-in struct-telemetry.bin & reg-dma-engine.bin
      const diagStruct = await executeCliCommand(['diagnose', path.join(__dirname, '..', 'samples', 'struct-telemetry.bin')]);
      assert.strictEqual(diagStruct.exitCode, 0);
      assert(diagStruct.data.ruleHits && diagStruct.data.ruleHits.length >= 2, 'diagnose struct-view must report ruleHits');
      assert(diagStruct.data.structFields.some((f) => f.name === 'HEALTH_STATE' && f.severity === 'error'));

      const diagReg = await executeCliCommand(['diagnose', path.join(__dirname, '..', 'samples', 'reg-dma-engine.bin')]);
      assert.strictEqual(diagReg.exitCode, 0);
      assert(diagReg.data.registersSummary[0].anomalyCounts.warn >= 1, 'diagnose registers must report anomalyCounts');
      assert(diagReg.data.registersSummary[0].flagged.some((r) => r.ruleHits && r.ruleHits.length > 0));

      // 23f. Hex enum keys ("0x28") normalized in registerParser & direct lookup in codec
      const hexEnumSch = parseBinsightSchema({
        schemaVersion: '1.0', mode: 'struct-view', name: 'HEX_ENUM', structSize: 4,
        fields: [{name: 'OP', offset: 0, size: 1, type: 'enum', enums: {'0x28': 'READ_10', '0x2A': 'WRITE_10'}}]
      });
      assert.strictEqual(hexEnumSch.fields[0].enums['40'], 'READ_10', 'registerParser must normalize hex enum keys');
      const {decodeEntryFieldValue} = require('../src/core/codec');
      assert.strictEqual(decodeEntryFieldValue([0x28, 0, 0, 0], hexEnumSch.fields[0], 'little').decoded, 'READ_10');
      assert.strictEqual(
          decodeEntryFieldValue([0x2a, 0, 0, 0], {offset: 0, size: 1, type: 'enum', enums: {'0x2A': 'WRITE_10'}}, 'little').decoded,
          'WRITE_10', 'codec must also match raw hex enum keys');

      // 23g. MCP binsight_validate_schema (inline object & disk paths) + validate all 4 doc templates in AI_SCHEMA_AUTHORING.md
      const {processRpcMessage} = require('../src/cli/mcpServer');
      const mcpList = await processRpcMessage({jsonrpc: '2.0', id: 100, method: 'tools/list'});
      assert.strictEqual(mcpList.result.tools.length, 9, 'MCP must expose 9 tools including validate_schema & context_window');
      const mcpBad = await processRpcMessage({
        jsonrpc: '2.0', id: 101, method: 'tools/call',
        params: {name: 'binsight_validate_schema', arguments: {schema: {mode: 'struct-view', name: 'X', bogus: 1, fields: []}, strict: true}}
      });
      const mcpBadData = JSON.parse(mcpBad.result.content[0].text);
      assert.strictEqual(mcpBadData.valid, false);
      assert(mcpBadData.results[0].errors.some((e) => e.code === 'UNKNOWN_PROPERTY'));

      const guideMd = fs.readFileSync(path.join(__dirname, '..', 'docs', 'AI_SCHEMA_AUTHORING.md'), 'utf8');
      const jsonBlocks = [...guideMd.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1]);
      assert.strictEqual(jsonBlocks.length, 4, 'AI_SCHEMA_AUTHORING.md must contain 4 minimal JSON templates');
      for (const block of jsonBlocks) {
        const parsedObj = JSON.parse(block);
        const mcpOk = await processRpcMessage({
          jsonrpc: '2.0', id: 102, method: 'tools/call',
          params: {name: 'binsight_validate_schema', arguments: {schema: parsedObj, strict: true}}
        });
        const okData = JSON.parse(mcpOk.result.content[0].text);
        assert.strictEqual(okData.valid, true, `Doc template ${parsedObj.id} must pass strict MCP validation: ${JSON.stringify(okData)}`);
      }
      console.log('   ✔ Verified expect, inline rules, register.rules, REG.FIELD, float/int/engineered, hex enums, MCP validate & doc templates');
    }

    console.log('\n24. Testing P0+P1 Deep Debugging (Checksum, Slim MCP, Context Window, Trace Analytics & Protocol Correlation)...');
    {
      const {computeChecksum} = require('../src/core/codec');
      const {evaluateStructRules} = require('../src/core/rules');
      const {parseBinsightSchema} = require('../src/core/registerParser');
      const {validateBinsightSchema} = require('../src/core/schemaValidator');
      const {analyzeRecordTrace} = require('../src/core/traceAnalytics');
      const {correlateProtocolPackets} = require('../src/core/protocolAnalytics');
      const {processRpcMessage} = require('../src/cli/mcpServer');

      // 24a. Declarative Checksum (CRC32, CRC16-CCITT, SUM8, XOR8) + validator checks
      const badCs = validateBinsightSchema({
        schemaVersion: '1.0', mode: 'struct-view', name: 'BAD_CS', structSize: 8,
        fields: [{name: 'CRC', offset: 4, size: 4, checksum: {algo: 'md5_nope'}}]
      });
      assert.strictEqual(badCs.valid, false);
      assert(badCs.errors.some((e) => e.code === 'CHECKSUM_ALGO_INVALID'));

      const csSchema = parseBinsightSchema({
        schemaVersion: '1.0', mode: 'struct-view', name: 'CS_HDR', endianness: 'little', structSize: 12,
        fields: [
          {name: 'MAGIC', offset: 0, size: 4, type: 'ascii'},
          {name: 'VAL', offset: 4, size: 4, type: 'uint'},
          {name: 'CRC32', offset: 8, size: 4, type: 'hex', checksum: {algo: 'crc32'}}
        ]
      });
      const csBuf = Buffer.alloc(12);
      csBuf.write('HDR1', 0, 'ascii');
      csBuf.writeUInt32LE(0x12345678, 4);
      const validCrc = computeChecksum(Array.from(csBuf), 'crc32', 0, 8);
      csBuf.writeUInt32LE(validCrc, 8);
      assert.strictEqual(evaluateStructRules(Array.from(csBuf), csSchema).ruleHits.length, 0, 'Matching CRC32 must pass');
      csBuf[4] ^= 0x01; // inject 1-bit flip
      const csFail = evaluateStructRules(Array.from(csBuf), csSchema);
      assert.strictEqual(csFail.severity, 'error');
      assert.deepStrictEqual(csFail.ruleHits[0].fields, ['CRC32']);
      assert(csFail.ruleHits[0].message.includes('crc32 mismatch'));
      assert.strictEqual(computeChecksum([0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39], 'crc16_ccitt'), 0x29b1);
      assert.strictEqual(computeChecksum([0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39], 'crc16_modbus'), 0x4b37);

      // 24b. Slim MCP output (no raw bytes by default) + fixed scanProtocol limit + context_window
      const slimProto = await processRpcMessage({
        jsonrpc: '2.0', id: 201, method: 'tools/call',
        params: {name: 'binsight_scan_protocol', arguments: {filePath: fullTracePath, schemaId: 'builtin-protocol-ufs-upiu', limit: 3, includeCorrelation: true}}
      });
      const slimProtoData = JSON.parse(slimProto.result.content[0].text);
      assert.strictEqual(slimProtoData.packets.length, 3, 'scanProtocol limit must cap returned packets');
      assert.strictEqual(slimProtoData.packets[0].headerBytes, undefined, 'Raw headerBytes must be omitted by default');
      assert(slimProtoData.packets[0].fields && slimProtoData.packets[0].fields.header, 'Decoded fields must be included');
      assert(slimProtoData.correlation && slimProtoData.correlation.totalTransactions >= 1);

      const ctxWinRes = await processRpcMessage({
        jsonrpc: '2.0', id: 202, method: 'tools/call',
        params: {name: 'binsight_context_window', arguments: {filePath: fullTracePath, index: 5, before: 2, after: 1}}
      });
      const ctxWin = JSON.parse(ctxWinRes.result.content[0].text);
      assert.strictEqual(ctxWin.mode, 'protocol-analyze');
      assert.strictEqual(ctxWin.items.length, 4, 'Window [3..6] must have 4 packets');
      assert.strictEqual(ctxWin.items.find((x) => x.isTarget)?.index, 5);

      const cliCtx = await executeCliCommand(['context', fullTracePath, '--index', '5', '--before', '1', '--after', '1']);
      assert.strictEqual(cliCtx.data.items.length, 3);

      // 24c. Record Trace Analytics: Ring Buffer Wrap-Around, Seq Gap, TS Regression & Latency Percentiles
      const ringSch = parseBinsightSchema({
        schemaVersion: '1.0', mode: 'record-trace', name: 'RING_TEST', entrySize: 16, blockSize: 0,
        discriminator: {offset: 0, size: 1, mask: '0xFF'},
        variants: {
          '0x01': {
            name: 'IO',
            fields: [
              {name: 'TYPE', offset: 0, size: 1, type: 'hex'},
              {name: 'SEQ_ID', offset: 4, size: 4, type: 'uint'},
              {name: 'TIMESTAMP_US', offset: 8, size: 4, type: 'uint'},
              {name: 'LATENCY_US', offset: 12, size: 4, type: 'uint', unit: 'us'}
            ]
          }
        }
      });
      const ringPath = path.join(FIXTURE_DIR, 'ring-wrap.bin');
      // 6 entries: newest half [seq 100, 101, 102] then wrap to oldest half [seq 96, 97, 99 (gap!)]
      const rows = [
        [100, 10000, 20],
        [101, 10100, 50],
        [102, 10200, 900], // newest before wrap
        [96, 9600, 30],    // wrap point (oldest)
        [97, 9700, 40],
        [99, 9650, 60]     // seq gap (missing 98) + ts regression (9650 < 9700)
      ];
      const ringBuf = Buffer.alloc(rows.length * 16);
      rows.forEach(([seq, ts, lat], i) => {
        ringBuf[i * 16] = 0x01;
        ringBuf.writeUInt32LE(seq, i * 16 + 4);
        ringBuf.writeUInt32LE(ts, i * 16 + 8);
        ringBuf.writeUInt32LE(lat, i * 16 + 12);
      });
      fs.writeFileSync(ringPath, ringBuf);
      const tAn = analyzeRecordTrace(ringPath, ringSch);
      assert.strictEqual(tAn.wrapAround.detected, true, 'Must detect ring buffer wrap-around');
      assert.strictEqual(tAn.wrapAround.newestIndex, 2);
      assert.strictEqual(tAn.wrapAround.oldestIndex, 3);
      assert.strictEqual(tAn.sequenceGapCount, 1, 'Must detect 1 sequence gap (98 -> 100)');
      assert.strictEqual(tAn.timestampRegressionCount, 1, 'Must detect 1 true TS regression (excluding wrap boundary)');
      assert.strictEqual(tAn.latency.max, 900);
      assert.strictEqual(tAn.latency.topSlowest[0].index, 2);

      // 24d. Protocol Transaction Correlation: Completed, Orphan Request, Duplicate Tag & Unmatched Response
      const corrSch = parseBinsightSchema({
        schemaVersion: '1.0', mode: 'protocol-analyze', name: 'CORR_TEST', endianness: 'big', wordWidth: 4,
        packetFraming: {headerSize: 8, dataSegLenOffset: -1},
        discriminator: {offset: 0, size: 1, mask: '0xFF'},
        correlation: {tagOffset: 3, tagSize: 1, requestTypes: ['0x01'], responseTypes: ['0x21'], dataTypes: ['0x22']},
        variants: {
          '0x01': {name: 'REQ', rows: [{row: 0, fields: [{name: 'TYPE', bits: '31:24', type: 'hex'}, {name: 'TAG', bits: '7:0', type: 'hex'}]}]},
          '0x22': {name: 'DATA', rows: [{row: 0, fields: [{name: 'TYPE', bits: '31:24', type: 'hex'}, {name: 'TAG', bits: '7:0', type: 'hex'}]}]},
          '0x21': {
            name: 'RESP',
            rows: [{row: 0, fields: [{name: 'TYPE', bits: '31:24', type: 'hex'}, {name: 'STATUS', bits: '23:16', type: 'hex', expect: {eq: 0, severity: 'error'}}, {name: 'TAG', bits: '7:0', type: 'hex'}]}]
          }
        }
      });
      const corrPath = path.join(FIXTURE_DIR, 'corr-proto.bin');
      const pkts = [
        [0x01, 0, 0, 0x0a, 0, 0, 0, 0], // #0 REQ tag 0x0A
        [0x22, 0, 0, 0x0a, 0, 0, 0, 0], // #1 DATA tag 0x0A
        [0x21, 0x02, 0, 0x0a, 0, 0, 0, 0], // #2 RESP tag 0x0A (STATUS=2 error!)
        [0x01, 0, 0, 0x0b, 0, 0, 0, 0], // #3 REQ tag 0x0B
        [0x01, 0, 0, 0x0b, 0, 0, 0, 0], // #4 DUP REQ tag 0x0B (left orphan at EOF!)
        [0x21, 0, 0, 0x0c, 0, 0, 0, 0]  // #5 UNMATCHED RESP tag 0x0C
      ];
      fs.writeFileSync(corrPath, Buffer.concat(pkts.map((p) => Buffer.from(p))));
      const cRes = correlateProtocolPackets(corrPath, corrSch, {includePairMap: true});
      assert.strictEqual(cRes.completedCount, 1);
      assert.strictEqual(cRes.orphanCount, 1);
      assert.strictEqual(cRes.duplicateTagCount, 1);
      assert.strictEqual(cRes.unmatchedCount, 1);
      assert.strictEqual(cRes.errorTransactionCount, 1);
      assert.strictEqual(cRes.pairMap[0].partnerIndex, 2);
      assert.strictEqual(cRes.pairMap[2].partnerIndex, 0);

      // Verify diagnoseFile includes trace analytics & protocol correlation
      const traceDiag = await diagnoseFile(path.join(STATIC_SAMPLE_DIR, 'trace-storage-72b-8k.bin'));
      assert(traceDiag.traceSummary.analytics && traceDiag.traceSummary.analytics.latency.count > 0);
      const protoDiag = await diagnoseFile(fullTracePath);
      assert(protoDiag.protocolSummary.correlation && protoDiag.protocolSummary.correlation.totalTransactions >= 1);
      console.log('   ✔ Verified Checksum (CRC32/CRC16), Slim MCP, Context Window, Trace Analytics & Protocol Correlation');
    }

    console.log('\n✅ All 24 Binsight automated test suites passed!');
  } finally {
    fs.rmSync(FIXTURE_DIR, {recursive: true, force: true});
  }
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
