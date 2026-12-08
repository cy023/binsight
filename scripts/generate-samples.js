#!/usr/bin/env node
/**
 * Standalone Sample Generator for Binsight.
 * Can be called programmatically by tests (targeting an isolated tmpdir)
 * or executed directly (`node scripts/generate-samples.js`) to regenerate samples/.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_SAMPLE_DIR = path.join(ROOT, 'samples');

function generateAllSamples(targetDir = DEFAULT_SAMPLE_DIR) {
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, {recursive: true});
  }

  // MODE 4: Single-IP 4-Channel DMA Engine Registers (Crash vs Golden)
  function populateDmaBlock(buf, baseOff, ch2Fault = false) {
    buf.writeUInt32LE(0x00000043, baseOff + 0x00);
    buf.writeUInt32LE(0x00000003, baseOff + 0x04);
    buf.writeUInt32LE(ch2Fault ? 0x00040000 : 0x00000000, baseOff + 0x08);
    for (let ch = 0; ch < 4; ch++) {
      const cOff = baseOff + 0x10 + ch * 16;
      const isFaultCh = ch2Fault && ch === 2;
      const xferBytes = (ch + 1) * 512;
      buf.writeUInt32LE((xferBytes << 16) | ((ch + 2) << 3) | (1 << 1) | 1, cOff + 0x00);
      buf.writeUInt32LE(0x20000000 + ch * 0x10000, cOff + 0x04);
      buf.writeUInt32LE(0x80000000 + ch * 0x10000, cOff + 0x08);
      buf.writeUInt32LE(isFaultCh ? (256 << 16) | 0x07 : 0x03, cOff + 0x0c);
    }
  }
  const dmaGolden = Buffer.alloc(128, 0);
  const dmaCrash = Buffer.alloc(128, 0);
  populateDmaBlock(dmaGolden, 0x00, false);
  populateDmaBlock(dmaCrash, 0x00, true);
  fs.writeFileSync(path.join(targetDir, 'reg-dma-golden.bin'), dmaGolden);
  fs.writeFileSync(path.join(targetDir, 'reg-dma-engine.bin'), dmaCrash);

  // MODE 2: Record Trace — 72B Entries inside 8KB Blocks (56B Padding/blk)
  const blockSize = 8192;
  const entrySize = 72;
  const entriesPerBlock = Math.floor(blockSize / entrySize);  // 113
  const numBlocks = 3;
  const repBuf = Buffer.alloc(numBlocks * blockSize, 0xaa);

  let seq = 1000;
  for (let b = 0; b < numBlocks; b++) {
    const blkBase = b * blockSize;
    for (let s = 0; s < entriesPerBlock; s++) {
      const eOff = blkBase + s * entrySize;
      if (s >= entriesPerBlock - 10) {
        repBuf.fill(0xff, eOff, eOff + entrySize);
        continue;
      }
      if (s % 2 === 0) {
        repBuf[eOff + 0] = 0x01;
        repBuf[eOff + 1] = 0x00;
        repBuf.writeUInt16LE(s, eOff + 2);
        repBuf.writeUInt32LE(seq++, eOff + 4);
        repBuf.writeBigUInt64LE(BigInt(1000000 + b * 50000 + s * 120), eOff + 8);
        repBuf[eOff + 16] = s % 4 === 0 ? 0x28 : 0x2a;
        repBuf[eOff + 17] = 0;
        repBuf.writeUInt16LE(8 * ((s % 4) + 1), eOff + 18);
        repBuf.writeBigUInt64LE(BigInt(0x10000 + s * 64), eOff + 20);
        repBuf.writeBigUInt64LE(BigInt(0x80000000 + s * 4096), eOff + 28);
        repBuf.write(`BLK${b}_SLOT${s}_CMD\0`, eOff + 36, 'ascii');
      } else {
        repBuf[eOff + 0] = 0x02;
        repBuf[eOff + 1] = s === 21 && b === 1 ? 0x02 : 0x00;
        repBuf.writeUInt16LE(s - 1, eOff + 2);
        repBuf.writeUInt32LE(seq++, eOff + 4);
        repBuf.writeBigUInt64LE(BigInt(1000050 + b * 50000 + s * 120), eOff + 8);
        repBuf.writeUInt32LE(45 + (s % 15), eOff + 16);
        repBuf.writeInt32LE(0, eOff + 20);
        repBuf.writeUInt32LE(s === 21 && b === 1 ? 0x02031100 : 0, eOff + 24);
        repBuf.write(`BLK${b}_SLOT${s}_DONE\0`, eOff + 28, 'ascii');
      }
    }
  }
  const e2 = 2 * entrySize;
  repBuf.fill(0, e2, e2 + entrySize);
  repBuf[e2] = 0x04;
  repBuf[e2 + 1] = 0x00;
  repBuf.writeUInt16LE(2, e2 + 2);
  repBuf.writeUInt32LE(1002, e2 + 4);
  repBuf.writeBigUInt64LE(1000240n, e2 + 8);
  repBuf[e2 + 16] = 0x01;
  repBuf[e2 + 19] = 0x1a;
  repBuf.writeUInt32BE(4096, e2 + 28);
  repBuf[e2 + 32] = 0x28;
  repBuf.writeUInt32BE(0x1000, e2 + 34);
  repBuf.writeUInt16BE(8, e2 + 39);

  const e3 = 3 * entrySize;
  repBuf.fill(0, e3, e3 + entrySize);
  repBuf[e3] = 0x04;
  repBuf[e3 + 1] = 0x01;
  repBuf.writeUInt16LE(2, e3 + 2);
  repBuf.writeUInt32LE(1003, e3 + 4);
  repBuf.writeBigUInt64LE(1000310n, e3 + 8);
  repBuf[e3 + 16] = 0x21;
  repBuf[e3 + 19] = 0x1a;
  fs.writeFileSync(path.join(targetDir, 'trace-storage-72b-8k.bin'), repBuf);

  // MODE 3: Protocol Analyze — UFS UPIU Basic Stream
  const pktChunks = [];
  const p0 = Buffer.alloc(32, 0);
  p0[0] = 0x01;
  p0[1] = 0x40;
  p0[2] = 0x00;
  p0[3] = 0x1a;
  p0[4] = 0x00;
  p0.writeUInt32BE(4096, 12);
  p0[16] = 0x28;
  p0.writeUInt32BE(0x00001000, 18);
  p0.writeUInt16BE(8, 23);
  pktChunks.push(p0);

  const p1 = Buffer.alloc(48, 0);
  p1[0] = 0x22;
  p1[2] = 0x00;
  p1[3] = 0x1a;
  p1.writeUInt16BE(16, 10);
  p1.writeUInt32BE(0x00000000, 12);
  p1.writeUInt32BE(16, 16);
  Buffer.from('UFS_DATA_PAYLOAD').copy(p1, 32);
  pktChunks.push(p1);

  const p2 = Buffer.alloc(32, 0);
  p2[0] = 0x21;
  p2[2] = 0x00;
  p2[3] = 0x1a;
  p2[6] = 0x00;
  p2[7] = 0x00;
  pktChunks.push(p2);

  const p3 = Buffer.alloc(32, 0);
  p3[0] = 0x16;
  p3[3] = 0x1b;
  p3[6] = 0x01;
  p3[12] = 0x01;
  p3[13] = 0x00;
  p3.writeUInt16BE(0x0059, 18);
  pktChunks.push(p3);

  fs.writeFileSync(path.join(targetDir, 'protocol-ufs-upiu-basic.bin'), Buffer.concat(pktChunks));
}

if (require.main === module) {
  generateAllSamples(DEFAULT_SAMPLE_DIR);
  console.log(`Generated sample files in ${DEFAULT_SAMPLE_DIR}`);
}

module.exports = {generateAllSamples};
