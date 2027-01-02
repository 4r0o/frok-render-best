import fs from 'node:fs';
import { rewriteToDecoyV2 } from './decoy-v2.mjs';
const enc = 'C:/Temp/opencode/test_enc.mp4';
const size = fs.statSync(enc).size;
const hdr = Buffer.alloc(16);
const fd = fs.openSync(enc, 'r');
let pos = 0, mdatPos = -1, mdatHdr = 8, mdatSize = 0;
while (pos + 8 <= size) {
  const n = fs.readSync(fd, hdr, 0, 16, pos);
  if (n < 8) break;
  let sz = hdr.readUInt32BE(0);
  const typ = hdr.subarray(4, 8).toString('latin1');
  let h = 8;
  if (sz === 1) { sz = Number(hdr.readBigUInt64BE(8)); h = 16; }
  else if (sz === 0) sz = size - pos;
  if (sz < h) break;
  if (typ === 'mdat') { mdatPos = pos; mdatHdr = h; mdatSize = sz; break; }
  pos += sz;
}
fs.closeSync(fd);
const headBuf = Buffer.alloc(mdatPos + mdatHdr);
const fd2 = fs.openSync(enc, 'r');
const got = fs.readSync(fd2, headBuf, 0, headBuf.length, 0);
fs.closeSync(fd2);
console.log({ size, mdatPos, mdatHdr, mdatSize, headLen: headBuf.length, got });
const io = { readSlice(off, len) { const b = Buffer.alloc(len); const f = fs.openSync(enc, 'r'); fs.readSync(f, b, 0, len, off); fs.closeSync(f); return b; } };
try { const r = rewriteToDecoyV2(headBuf, io); console.log('ok', Object.keys(r)); }
catch (e) { console.log('ERR', e.message); }
