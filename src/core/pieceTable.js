const fs = require('fs');
const path = require('path');

const MAX_UNDO = 200;

/**
 * Lightweight Piece Table for O(pieces) Insert, Delete, Overwrite, Undo/Redo,
 * and zero-copy 64MB+ random-access reads.
 * Piece objects are treated as immutable so undo/redo snapshots are cheap shallow array copies.
 */
class PieceTable {
  constructor(diskSize = 0) {
    this.diskSize = Math.max(0, Number(diskSize) || 0);
    this.pieces = this.diskSize > 0 ? [{source: 'file', offset: 0, length: this.diskSize}] : [];
    this.undoStack = [];
    this.redoStack = [];
    this._dirty = false;
  }

  get totalSize() {
    let sum = 0;
    for (let i = 0; i < this.pieces.length; i++) sum += this.pieces[i].length;
    return sum;
  }

  isDirty() {
    return this._dirty;
  }

  canUndo() {
    return this.undoStack.length > 0;
  }

  canRedo() {
    return this.redoStack.length > 0;
  }

  _pushUndo(label) {
    this.undoStack.push({label, pieces: this.pieces.slice(), dirty: this._dirty});
    if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  /**
   * Split pieces at virtual byte offset `pos` and return the piece index starting at `pos`.
   */
  _splitAt(pos) {
    let cursor = 0;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      if (pos === cursor) return i;
      if (pos > cursor && pos < cursor + p.length) {
        const leftLen = pos - cursor;
        const rightLen = p.length - leftLen;
        const left = p.source === 'file' ? {source: 'file', offset: p.offset, length: leftLen} :
                                           {source: 'mem', offset: p.offset, length: leftLen, data: p.data};
        const right = p.source === 'file' ? {source: 'file', offset: p.offset + leftLen, length: rightLen} :
                                            {source: 'mem', offset: p.offset + leftLen, length: rightLen, data: p.data};
        this.pieces.splice(i, 1, left, right);
        return i + 1;
      }
      cursor += p.length;
    }
    return this.pieces.length;
  }

  insert(pos, bytes, label = 'Insert') {
    const buf = Buffer.isBuffer(bytes) ? Buffer.from(bytes) : Buffer.from(bytes || []);
    if (buf.length === 0) return false;
    const clamped = Math.max(0, Math.min(Number(pos) || 0, this.totalSize));
    this._pushUndo(label);
    const idx = this._splitAt(clamped);
    this.pieces.splice(idx, 0, {source: 'mem', offset: 0, length: buf.length, data: buf});
    this._dirty = true;
    return true;
  }

  delete(pos, length, label = 'Delete') {
    const size = this.totalSize;
    const start = Math.max(0, Math.min(Number(pos) || 0, size));
    const end = Math.max(start, Math.min(start + (Number(length) || 0), size));
    if (end <= start) return false;
    this._pushUndo(label);
    const startIdx = this._splitAt(start);
    const endIdx = this._splitAt(end);
    this.pieces.splice(startIdx, endIdx - startIdx);
    this._dirty = true;
    return true;
  }

  overwrite(pos, bytes, label = 'Overwrite') {
    const buf = Buffer.isBuffer(bytes) ? Buffer.from(bytes) : Buffer.from(bytes || []);
    if (buf.length === 0) return false;
    const start = Math.max(0, Number(pos) || 0);
    const size = this.totalSize;
    this._pushUndo(label);
    if (start > size) {
      const gap = Buffer.alloc(start - size, 0);
      this.pieces.push({source: 'mem', offset: 0, length: gap.length, data: gap});
    }
    const delEnd = Math.min(this.totalSize, start + buf.length);
    const startIdx = this._splitAt(start);
    const endIdx = this._splitAt(delEnd);
    this.pieces.splice(startIdx, endIdx - startIdx, {source: 'mem', offset: 0, length: buf.length, data: buf});
    this._dirty = true;
    return true;
  }

  undo() {
    const snap = this.undoStack.pop();
    if (!snap) return null;
    this.redoStack.push({label: snap.label, pieces: this.pieces.slice(), dirty: this._dirty});
    this.pieces = snap.pieces.slice();
    this._dirty = snap.dirty;
    return snap.label;
  }

  redo() {
    const snap = this.redoStack.pop();
    if (!snap) return null;
    this.undoStack.push({label: snap.label, pieces: this.pieces.slice(), dirty: this._dirty});
    this.pieces = snap.pieces.slice();
    this._dirty = snap.dirty;
    return snap.label;
  }

  revert() {
    this.pieces = this.diskSize > 0 ? [{source: 'file', offset: 0, length: this.diskSize}] : [];
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this._dirty = false;
  }

  resetToDisk(newDiskSize) {
    this.diskSize = Math.max(0, Number(newDiskSize) || 0);
    this.revert();
  }

  /**
   * Read `len` bytes at virtual `fileOffset` into `destBuf[0..len)`.
   */
  readInto(fd, destBuf, fileOffset, len) {
    if (len <= 0) return;
    let written = 0;
    let cursor = 0;
    const targetEnd = fileOffset + len;

    for (let i = 0; i < this.pieces.length && written < len; i++) {
      const p = this.pieces[i];
      const pEnd = cursor + p.length;
      if (pEnd <= fileOffset) {
        cursor = pEnd;
        continue;
      }
      if (cursor >= targetEnd) break;

      const sliceStart = Math.max(fileOffset, cursor);
      const sliceEnd = Math.min(targetEnd, pEnd);
      const copyLen = sliceEnd - sliceStart;
      const inPieceOff = sliceStart - cursor;
      const destOff = sliceStart - fileOffset;

      if (p.source === 'file') {
        const readN = fs.readSync(fd, destBuf, destOff, copyLen, p.offset + inPieceOff);
        if (readN < copyLen) destBuf.fill(0, destOff + readN, destOff + copyLen);
      } else {
        p.data.copy(destBuf, destOff, p.offset + inPieceOff, p.offset + inPieceOff + copyLen);
      }
      written += copyLen;
      cursor = pEnd;
    }

    if (written < len) {
      destBuf.fill(0, written, len);
    }
  }

  /**
   * Stream all pieces to `destPath` (atomically via temp file if overwriting `srcPath`).
   */
  saveToFile(srcPath, destPath, createBackup = false) {
    const sameFile = path.resolve(srcPath) === path.resolve(destPath);
    if (sameFile && createBackup && fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, `${srcPath}.bak`);
    }

    const writeTarget = sameFile ?
        path.join(path.dirname(destPath), `.binsight-tmp-${Date.now()}-${path.basename(destPath)}`) :
        destPath;
    const srcFd = fs.existsSync(srcPath) ? fs.openSync(srcPath, 'r') : null;
    const dstFd = fs.openSync(writeTarget, 'w');
    const CHUNK = 256 * 1024;
    const buf = Buffer.alloc(CHUNK);

    try {
      for (const p of this.pieces) {
        if (p.source === 'file') {
          let rem = p.length;
          let off = p.offset;
          while (rem > 0) {
            const n = Math.min(CHUNK, rem);
            const r = srcFd !== null ? fs.readSync(srcFd, buf, 0, n, off) : 0;
            if (r < n) buf.fill(0, r, n);
            fs.writeSync(dstFd, buf, 0, n);
            off += n;
            rem -= n;
          }
        } else {
          fs.writeSync(dstFd, p.data, p.offset, p.length);
        }
      }
      fs.fsyncSync(dstFd);
    } finally {
      if (srcFd !== null) fs.closeSync(srcFd);
      fs.closeSync(dstFd);
    }

    if (sameFile) {
      fs.renameSync(writeTarget, destPath);
    }
    return this.totalSize;
  }
}

module.exports = {PieceTable};
