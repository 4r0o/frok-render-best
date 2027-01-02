import fs from 'node:fs';
import { rewriteToDecoyV2 } from './decoy-v2.mjs';
const enc = 'C:/Temp/opencode/test_enc.mp4';
const buf = fs.readFileSync(enc);
try {
  const mem = rewriteToDecoyV2(buf);
  console.log('mem ok', mem.length);
} catch (e) { console.log('mem err', e.message); }
// inspect top-level boxes
let i = 0;
while (i + 8 <= buf.length) {
  let sz = buf.readUInt32BE(i);
  const typ = buf.subarray(i + 4, i + 8).toString('latin1');
  let h = 8;
  if (sz === 1) { sz = Number(buf.readBigUInt64BE(i + 8)); h = 16; }
  else if (sz === 0) sz = buf.length - i;
  console.log('box', typ, 'at', i, 'sz', sz, 'hdr', h);
  if (sz < h) break;
  i += sz;
}
