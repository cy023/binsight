#!/usr/bin/env node
/**
 * Automated test suite for scripts/import-schema.js.
 * Generates temporary CSV, CMSIS-SVD XML, and C header fixtures in os.tmpdir(),
 * verifies strict Schema 1.0 validation and real binary decoding via Binsight core.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');

const {importCsvRegisters, importSvdRegisters, importCHeaderStruct} = require('./import-schema');
const {validateBinsightSchema} = require('../src/core/schemaValidator');
const {diagnoseFile} = require('../src/cli/diagnose');

const ROOT = path.resolve(__dirname, '..');
const IMPORTER_SCRIPT = path.join(ROOT, 'scripts', 'import-schema.js');

function assertStrictValid(schema, label) {
  const res = validateBinsightSchema(schema);
  assert.strictEqual(
      res.errors.length, 0, `${label}: expected 0 schema errors, got: ${JSON.stringify(res.errors, null, 2)}`);
  assert.strictEqual(
      res.warnings.length, 0, `${label}: expected 0 schema warnings, got: ${JSON.stringify(res.warnings, null, 2)}`);
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'binsight-importer-test-'));
  try {
    console.log('1. Testing CSV Register Table Importer -> registers Schema 1.0...');
    const csvSample = [
      '# Sample register table',
      'register,offset,bitwidth,access,reset,count,stride,field,bits,type,enums,description',
      'CTRL,0x00,32,RW,0x00000001,,,EN,0,uint,,"Enable controller, active high"',
      ',,,,,,,MODE,3:1,enum,0=IDLE;1=RUN;2=FAULT,Operating mode',
      ',,,,,,,RSVD,31:4,hex,,Reserved bits',
      'IRQ_STAT,0x04,32,W1C,0x00000000,,,DONE,0,uint,,Transfer done',
      'IRQ_STAT,0x04,32,W1C,0x00000000,,,ERR,1,uint,,Transfer error',
      'CH_CFG,0x10,32,RW,0x00000000,4,0x04,LEN,15:0,uint,,Channel transfer length'
    ].join('\n');

    const csvSchema = importCsvRegisters(csvSample, {
      name: 'DEMO_CSV_IP',
      baseAddress: '0x40010000',
      endianness: 'little'
    });
    assertStrictValid(csvSchema, 'CSV registers');
    assert.strictEqual(csvSchema.mode, 'registers');
    assert.strictEqual(csvSchema.baseAddress, '0x40010000');
    assert.strictEqual(csvSchema.registers.length, 3);
    assert.strictEqual(csvSchema.registers[0].fields.length, 3);
    assert.strictEqual(csvSchema.registers[0].fields[0].description, 'Enable controller, active high');
    assert.deepStrictEqual(csvSchema.registers[0].fields[1].enums, {'0': 'IDLE', '1': 'RUN', '2': 'FAULT'});
    assert.strictEqual(csvSchema.registers[0].fields[2].reserved, true);
    assert.strictEqual(csvSchema.registers[1].access, 'W1C');
    assert.strictEqual(csvSchema.registers[2].count, 4);
    assert.strictEqual(csvSchema.registers[2].stride, '0x04');

    // End-to-end decode verification against a synthetic binary
    const csvOutDir = path.join(tmpDir, 'csv-e2e');
    fs.mkdirSync(csvOutDir, {recursive: true});
    const csvSchemaPath = path.join(csvOutDir, 'reg-demo-csv.binsight.json');
    fs.writeFileSync(csvSchemaPath, JSON.stringify(csvSchema, null, 2), 'utf8');
    const csvBinPath = path.join(csvOutDir, 'demo_csv_ip.bin');
    const csvBuf = Buffer.alloc(0x20, 0);
    csvBuf.writeUInt32LE(0x00000005, 0x00);  // EN=1, MODE=2 (FAULT)
    csvBuf.writeUInt32LE(0x00000003, 0x04);  // DONE=1, ERR=1
    csvBuf.writeUInt32LE(0x00000100, 0x18);  // CH_CFG[2].LEN=256
    fs.writeFileSync(csvBinPath, csvBuf);

    const csvDiag = await diagnoseFile(csvBinPath, {workspaceDirs: [csvOutDir]});
    assert.strictEqual(csvDiag.detectedMode, 'registers');
    const ctrlReg = csvDiag.registersSummary[0].flagged.find((r) => r.name === 'CTRL');
    assert(ctrlReg, 'Expected CTRL register in diagnose output');
    const modeField = ctrlReg.fields.find((f) => f.name === 'MODE');
    assert.strictEqual(modeField.meaning, 'FAULT');
    console.log('   ✔ Verified CSV aggregation, enums, reserved detection, strict validation & live decode');

    console.log('\n2. Testing CMSIS-SVD XML Importer (derivedFrom, clusters, 3 bit encodings, enums)...');
    const svdSample = `<?xml version="1.0" encoding="utf-8"?>
<device schemaVersion="1.3">
  <name>DEMO_SOC</name>
  <cpu><endian>little</endian></cpu>
  <size>32</size>
  <access>read-write</access>
  <resetValue>0x00000000</resetValue>
  <peripherals>
    <peripheral>
      <name>SPI0</name>
      <description>Primary SPI Controller</description>
      <baseAddress>0x40020000</baseAddress>
      <registers>
        <register>
          <name>CR1</name>
          <description>Control Register 1</description>
          <addressOffset>0x00</addressOffset>
          <resetValue>0x00000004</resetValue>
          <fields>
            <field>
              <name>SPE</name>
              <bitOffset>0</bitOffset>
              <bitWidth>1</bitWidth>
              <description>SPI Enable</description>
            </field>
            <field>
              <name>BR</name>
              <bitRange>[5:3]</bitRange>
              <enumeratedValues>
                <enumeratedValue><name>DIV2</name><value>0</value></enumeratedValue>
                <enumeratedValue><name>DIV4</name><value>1</value></enumeratedValue>
                <enumeratedValue><name>WILD</name><value>#1x</value></enumeratedValue>
              </enumeratedValues>
            </field>
            <field>
              <name>MSTR</name>
              <lsb>2</lsb>
              <msb>2</msb>
            </field>
          </fields>
        </register>
        <register>
          <name>SR</name>
          <addressOffset>0x04</addressOffset>
          <access>read-only</access>
          <fields>
            <field><name>BUSY</name><bitOffset>7</bitOffset><bitWidth>1</bitWidth></field>
          </fields>
        </register>
        <cluster>
          <name>CH%s</name>
          <addressOffset>0x10</addressOffset>
          <dim>2</dim>
          <dimIncrement>0x08</dimIncrement>
          <register>
            <name>CFG</name>
            <addressOffset>0x00</addressOffset>
            <fields><field><name>EN</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields>
          </register>
          <register>
            <name>CNT</name>
            <addressOffset>0x04</addressOffset>
          </register>
        </cluster>
      </registers>
    </peripheral>
    <peripheral derivedFrom="SPI0">
      <name>SPI1</name>
      <baseAddress>0x40021000</baseAddress>
    </peripheral>
  </peripherals>
</device>`;

    const spi0 = importSvdRegisters(svdSample, {peripheral: 'spi0'});
    assertStrictValid(spi0, 'SVD SPI0');
    assert.strictEqual(spi0.name, 'SPI0');
    assert.strictEqual(spi0.baseAddress, '0x40020000');
    assert.strictEqual(spi0.registers.length, 2);
    assert.strictEqual(spi0.registers[0].fields[0].bits, '0');
    assert.strictEqual(spi0.registers[0].fields[1].bits, '5:3');
    assert.deepStrictEqual(spi0.registers[0].fields[1].enums, {'0': 'DIV2', '1': 'DIV4'});
    assert.strictEqual(spi0.registers[0].fields[2].bits, '2');
    assert.strictEqual(spi0.registers[1].access, 'RO');
    assert.strictEqual(spi0.groups.length, 1);
    assert.strictEqual(spi0.groups[0].name, 'CH');
    assert.strictEqual(spi0.groups[0].count, 2);
    assert.strictEqual(spi0.groups[0].stride, '0x08');

    const spi1 = importSvdRegisters(svdSample, {peripheral: 'SPI1'});
    assertStrictValid(spi1, 'SVD SPI1 derivedFrom');
    assert.strictEqual(spi1.baseAddress, '0x40021000');
    assert.strictEqual(spi1.registers.length, 2);
    assert.strictEqual(spi1.groups.length, 1);
    console.log('   ✔ Verified CMSIS-SVD derivedFrom, clusters->groups, bit encodings & strict validation');

    console.log('\n3. Testing C Header Struct Importer (natural align, packed, arrays, comments)...');
    const cHeaderSample = `
/* Multi-line header comment
 * with {braces} inside
 */
#include <stdint.h>

typedef struct {
  char magic[4];       // Magic header tag
  uint8_t version;     /* Firmware version */
  uint32_t timestamp;  // Aligned to +0x08 (3B padding)
  float voltage;       // Supply rail in V
  uint16_t samples[2]; // Dual ADC readings
} NaturalTelemetry;

#pragma pack(push, 1)
typedef struct __attribute__((packed)) {
  char tag[4];
  uint8_t flags;
  uint32_t seq;        // Packed at +0x05 (zero padding)
  uint8_t digest[4];   // Raw hex bytes
} PackedFrame;
#pragma pack(pop)
`;

    const natRes = importCHeaderStruct(cHeaderSample, {struct: 'NaturalTelemetry'});
    assertStrictValid(natRes.schema, 'C Header NaturalTelemetry');
    assert.strictEqual(natRes.warnings.length, 0);
    assert.strictEqual(natRes.schema.mode, 'struct-view');
    assert.strictEqual(natRes.schema.structSize, 20);
    assert.strictEqual(natRes.schema.fields[0].offset, '0x00');
    assert.strictEqual(natRes.schema.fields[0].type, 'ascii');
    assert.strictEqual(natRes.schema.fields[1].offset, '0x04');
    assert.strictEqual(natRes.schema.fields[2].offset, '0x08');  // aligned!
    assert.strictEqual(natRes.schema.fields[3].offset, '0x0C');
    assert.strictEqual(natRes.schema.fields[3].type, 'float');
    assert.strictEqual(natRes.schema.fields[4].name, 'samples_0');
    assert.strictEqual(natRes.schema.fields[5].name, 'samples_1');
    assert.strictEqual(natRes.schema.fields[5].offset, '0x12');

    const packRes = importCHeaderStruct(cHeaderSample, {struct: 'PackedFrame'});
    assertStrictValid(packRes.schema, 'C Header PackedFrame');
    assert.strictEqual(packRes.schema.structSize, 13);
    assert.strictEqual(packRes.schema.fields[2].offset, '0x05');  // packed!
    assert.strictEqual(packRes.schema.fields[3].type, 'hex');
    assert.strictEqual(packRes.schema.fields[3].size, 4);

    // End-to-end decode verification against a synthetic struct binary
    const cOutDir = path.join(tmpDir, 'c-e2e');
    fs.mkdirSync(cOutDir, {recursive: true});
    fs.writeFileSync(path.join(cOutDir, 'struct-packed-frame.binsight.json'), JSON.stringify(packRes.schema, null, 2));
    const frameBuf = Buffer.alloc(13, 0);
    frameBuf.write('FRAM', 0, 'ascii');
    frameBuf.writeUInt8(0x07, 4);
    frameBuf.writeUInt32LE(42, 5);
    frameBuf.writeUInt32BE(0xDEADBEEF, 9);
    const frameBinPath = path.join(cOutDir, 'packed_frame.bin');
    fs.writeFileSync(frameBinPath, frameBuf);

    const frameDiag = await diagnoseFile(frameBinPath, {workspaceDirs: [cOutDir]});
    assert.strictEqual(frameDiag.detectedMode, 'struct-view');
    assert.strictEqual(frameDiag.structFields.find((f) => f.name === 'tag').decoded, '"FRAM"');
    assert.strictEqual(frameDiag.structFields.find((f) => f.name === 'seq').dec, '42');
    console.log('   ✔ Verified C Header natural alignment, packed layout, array expansion & live decode');

    console.log('\n4. Testing CLI End-to-End Invocation (--out, --out-dir, --strict)...');
    const svdFile = path.join(tmpDir, 'demo.svd');
    const svdBatchDir = path.join(tmpDir, 'svd-batch');
    fs.writeFileSync(svdFile, svdSample, 'utf8');
    const batchProc = spawnSync(process.execPath, [IMPORTER_SCRIPT, svdFile, '--out-dir', svdBatchDir, '--strict'], {
      encoding: 'utf8'
    });
    assert.strictEqual(batchProc.status, 0, `CLI batch SVD import failed: ${batchProc.stderr}`);
    assert(fs.existsSync(path.join(svdBatchDir, 'reg-spi0.binsight.json')), 'Missing reg-spi0.binsight.json');
    assert(fs.existsSync(path.join(svdBatchDir, 'reg-spi1.binsight.json')), 'Missing reg-spi1.binsight.json');

    const hdrFile = path.join(tmpDir, 'telemetry.h');
    const outFile = path.join(tmpDir, 'struct-nat.binsight.json');
    fs.writeFileSync(hdrFile, cHeaderSample, 'utf8');
    const singleProc = spawnSync(
        process.execPath, [IMPORTER_SCRIPT, hdrFile, '--struct', 'NaturalTelemetry', '--out', outFile, '--strict'],
        {encoding: 'utf8'});
    assert.strictEqual(singleProc.status, 0, `CLI C-header import failed: ${singleProc.stderr}`);
    const parsedOut = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.strictEqual(parsedOut.id, 'struct-naturaltelemetry');

    // Warning in C bitfield must cause non-zero exit under --strict
    const bitfieldHdr = path.join(tmpDir, 'bitfield.h');
    fs.writeFileSync(bitfieldHdr, 'typedef struct { uint32_t a : 4; uint32_t b; } HasBitfield;\n', 'utf8');
    const warnProc = spawnSync(process.execPath, [IMPORTER_SCRIPT, bitfieldHdr, '--strict'], {encoding: 'utf8'});
    assert.notStrictEqual(warnProc.status, 0, 'Expected non-zero exit under --strict when C bitfield is skipped');
    console.log('   ✔ Verified CLI --out, --out-dir batch export & --strict warning gate');

    console.log('\n✅ All Binsight offline schema importer tests passed!');
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
