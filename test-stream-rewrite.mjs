// local parity test: rewriteToDecoyV2(Buffer) vs rewriteToDecoyV2ToFile(path)
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { rewriteToDecoyV2, rewriteToDecoyV2ToFile, buildEncodeArgsV2 } from './decoy-v2.mjs';
import crypto from 'node:crypto';

const src = process.argv[2] || 'C:/Users/rogal/Downloads/Download.mp4';
const enc = 'C:/Temp/opencode/test_enc.mp4';
const outA = 'C:/Temp/opencode/test_out_mem.mp4';
const outB = 'C:/Temp/opencode/test_out_file.mp4';

execFileSync('ffmpeg', ['-y', '-v', 'error', ...buildEncodeArgsV2(src, enc, 1080, 1920)], { stdio: 'inherit' });
console.log('encoded', fs.statSync(enc).size);

const buf = fs.readFileSync(enc);
const mem = rewriteToDecoyV2(buf);
fs.writeFileSync(outA, mem);
rewriteToDecoyV2ToFile(enc, outB);
const h = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
console.log('mem ', mem.length, h(outA));
console.log('file', fs.statSync(outB).size, h(outB));
console.log('IDENTICAL', h(outA) === h(outB));
