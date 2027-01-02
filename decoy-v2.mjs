// Decoy method v2 (server side) — reverse-engineered from the reference pair
// IMG_8747.MOV -> IMG_8747_decoy_1080 (3).mp4:
//   video: H.264 High CFR 60 fps re-encode (keyint 60, refs 4, bf 3, VBR+HRD)
//   audio: stream copy, twin tracks — trak id=3 (stsd 1 entry, chunk 1 = K dup
//          samples), trak id=2 (stsd 2 entries, second = decoy ASC channel 0 +
//          2ch PCE, every chunk description #2)
//   layout: ftyp isom(32) | moov(mvhd nextID 4, video, id3, id2, udta) | free(8) | mdat

import fs from 'node:fs';

const CANONICAL_FTYP = Buffer.from(
  '000000206674797069736f6d0000020069736f6d69736f32617663316d703431', 'hex');
const ENCODER_TAG = Buffer.from('Lavf62.0.100', 'latin1');
const DECOY_ASC_TAIL = Buffer.from('050040002000', 'hex');

// ------------------------------------------------------------------ box utils
function* boxes(buf, start, end, tolerant) {
  let i = start;
  while (i + 8 <= end) {
    let sz = buf.readUInt32BE(i);
    const typ = buf.subarray(i + 4, i + 8).toString('latin1');
    let hdr = 8;
    if (sz === 1) { sz = Number(buf.readBigUInt64BE(i + 8)); hdr = 16; }
    else if (sz === 0) sz = end - i;
    if (sz < hdr || (!tolerant && i + sz > end)) break;
    yield { typ, i, sz, hdr };
    i += sz;
  }
}
function box(typ, payload) {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(8 + payload.length, 0);
  out.write(typ, 4, 'latin1');
  payload.copy(out, 8);
  return out;
}
function findBox(buf, start, end, typ) {
  for (const b of boxes(buf, start, end)) if (b.typ === typ) return b;
  return null;
}
function childrenOf(buf, b) {
  return [...boxes(buf, b.i + b.hdr, b.i + b.sz)];
}

// ----------------------------------------------------------------- table read
function readStsz(p) {
  const ssz = p.readUInt32BE(4), n = p.readUInt32BE(8);
  if (ssz) return new Array(n).fill(ssz);
  const out = new Array(n);
  for (let k = 0; k < n; k++) out[k] = p.readUInt32BE(12 + 4 * k);
  return out;
}
function readStsc(p) {
  const n = p.readUInt32BE(4), out = [];
  for (let k = 0; k < n; k++) out.push([p.readUInt32BE(8 + 12 * k), p.readUInt32BE(12 + 12 * k), p.readUInt32BE(16 + 12 * k)]);
  return out;
}
function writeStsc(entries) {
  const out = Buffer.alloc(8 + 12 * entries.length);
  out.writeUInt32BE(entries.length, 4);
  entries.forEach(([f, per, sd], k) => {
    out.writeUInt32BE(f, 8 + 12 * k); out.writeUInt32BE(per, 12 + 12 * k); out.writeUInt32BE(sd, 16 + 12 * k);
  });
  return out;
}
function readStco(p) {
  const n = p.readUInt32BE(4), out = new Array(n);
  for (let k = 0; k < n; k++) out[k] = p.readUInt32BE(8 + 4 * k);
  return out;
}
function writeStco(offsets) {
  const out = Buffer.alloc(8 + 4 * offsets.length);
  out.writeUInt32BE(offsets.length, 4);
  offsets.forEach((v, k) => out.writeUInt32BE(v >>> 0, 8 + 4 * k));
  return out;
}
function sampleOffsets(sizes, stsc, stco) {
  const out = []; let si = 0; const n = sizes.length;
  for (let ci = 0; ci < stco.length; ci++) {
    let spc = 1;
    for (const [first, per] of stsc) { if (first <= ci + 1) spc = per; else break; }
    let off = stco[ci];
    for (let j = 0; j < spc && si < n; j++) { out.push(off); off += sizes[si]; si++; }
  }
  return out;
}

// ------------------------------------------------------------------ esds/stsd
function descrLen(buf, pos) {
  let len = 0;
  for (let k = 0; k < 4; k++) {
    const b = buf[pos++]; len = (len << 7) | (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return [len, pos];
}
function encodeDescrLen(len) {
  return Buffer.from([0x80 | ((len >> 21) & 0x7f), 0x80 | ((len >> 14) & 0x7f),
    0x80 | ((len >> 7) & 0x7f), len & 0x7f]);
}
function decoyAsc(orig) {
  if (orig.length >= 2) {
    const aot = (orig[0] >> 3) & 0x1f;
    const freq = ((orig[0] & 0x07) << 1) | ((orig[1] >> 7) & 0x01);
    return Buffer.concat([Buffer.from([(aot << 3) | (freq >> 1), (freq & 1) << 7]), DECOY_ASC_TAIL]);
  }
  return Buffer.from('1200050040002000', 'hex');
}
function decoyAudioEntry(entry) {
  const i = entry.indexOf('esds', 0, 'latin1');
  if (i < 0) return null;
  const boxOff = i - 4;
  const esSize = entry.readUInt32BE(boxOff);
  let p = boxOff + 12;
  if (entry[p] !== 0x03) return null;
  let [l3, p3] = descrLen(entry, p + 1);
  const p4 = p3 + 3;
  if (entry[p4] !== 0x04) return null;
  let [l4, p4b] = descrLen(entry, p4 + 1);
  const p5 = p4b + 13;
  if (entry[p5] !== 0x05) return null;
  const [l5, p5b] = descrLen(entry, p5 + 1);
  const origAsc = entry.subarray(p5b, p5b + l5);
  const newAsc = decoyAsc(origAsc);
  const delta = newAsc.length - l5;
  const inner = Buffer.concat([
    Buffer.from([0x03]), encodeDescrLen(l3 + delta), entry.subarray(p3, p4),
    Buffer.from([0x04]), encodeDescrLen(l4 + delta), entry.subarray(p4b, p5),
    Buffer.from([0x05]), encodeDescrLen(newAsc.length), newAsc,
    entry.subarray(p5b + l5, boxOff + esSize),
  ]);
  const esds = Buffer.concat([Buffer.alloc(4), Buffer.from('esds'), Buffer.from([0, 0, 0, 0]), inner]);
  esds.writeUInt32BE(esds.length, 0);
  const out = Buffer.concat([entry.subarray(0, boxOff), esds, entry.subarray(boxOff + esSize)]);
  out.writeUInt32BE(out.length, 0);
  return out;
}
function stsdEntries(payload) {
  const n = payload.readUInt32BE(4); let pos = 8; const out = [];
  for (let k = 0; k < n; k++) {
    const esz = payload.readUInt32BE(pos);
    out.push(payload.subarray(pos, pos + esz)); pos += esz;
  }
  return out;
}
function stripBtrt(entry) {
  const i = entry.indexOf('btrt', 0, 'latin1');
  if (i < 4) return entry;
  const boxOff = i - 4;
  const esz = entry.readUInt32BE(boxOff);
  if (esz < 8 || boxOff + esz > entry.length) return entry;
  const out = Buffer.concat([entry.subarray(0, boxOff), entry.subarray(boxOff + esz)]);
  out.writeUInt32BE(out.length, 0);
  return out;
}
function udtaJson(width, height, durationMs) {
  return ('{"aid":"2004","libevc":"1","trans_type":"-1","te_is_reencode":"0",' +
    '"te_is_use_ai_predict":"0","bitrate":"0","maxrate":"0",' +
    '"video_resolution":"{\\"width\\":' + width + ',\\"height\\":' + height + '}",' +
    '"video_duration":"' + durationMs + '","delivery_source":"2",' +
    '"prop_list":"{\\"biz\\":[21],\\"mid\\":[33]}","effect_list":"{}",' +
    '"extra":"{\\"hdr_bit\\":8}"}');
}
function udtaV4(width, height, durationMs) {
  const hdlr = box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from('mdirappl', 'latin1'), Buffer.alloc(9)]));
  const dataBox = box('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(udtaJson(width, height, durationMs), 'utf8')]));
  const too = box('\xa9too', dataBox);
  const ilst = box('ilst', too);
  const meta = box('meta', Buffer.concat([Buffer.alloc(4), hdlr, ilst]));
  return box('udta', meta);
}
function buildStsd(entries) {
  const head = Buffer.alloc(8); head.writeUInt32BE(entries.length, 4);
  return Buffer.concat([head, ...entries]);
}

// --------------------------------------------------------------------- rewrite
export function rewriteToDecoyV2(data, io) {
  const top = [...boxes(data, 0, data.length, !!io)];
  const moov = top.find((b) => b.typ === 'moov');
  const mdat = top.find((b) => b.typ === 'mdat');
  if (!moov || !mdat) throw new Error('rewrite: moov/mdat missing');
  const kids = childrenOf(data, moov);
  const traks = kids.filter((k) => k.typ === 'trak');
  if (traks.length !== 2) throw new Error('rewrite: expected 2 traks, got ' + traks.length);
  const mv = findBox(data, moov.i + moov.hdr, moov.i + moov.sz, 'mvhd');
  const udta = findBox(data, moov.i + moov.hdr, moov.i + moov.sz, 'udta');

  const handlerOf = (tk) => {
    const mdia = findBox(data, tk.i + tk.hdr, tk.i + tk.sz, 'mdia');
    if (!mdia) return '';
    const hdlr = findBox(data, mdia.i + mdia.hdr, mdia.i + mdia.sz, 'hdlr');
    if (!hdlr) return '';
    return data.subarray(hdlr.i + hdlr.hdr + 8, hdlr.i + hdlr.hdr + 12).toString('latin1');
  };
  const vtrak = traks.find((t) => handlerOf(t) === 'vide');
  const atrak = traks.find((t) => handlerOf(t) === 'soun');
  if (!vtrak || !atrak) throw new Error('rewrite: video/audio trak missing');

  const stblFind = (tk, name) => {
    const mdia = findBox(data, tk.i + tk.hdr, tk.i + tk.sz, 'mdia');
    if (!mdia) return null;
    const minf = findBox(data, mdia.i + mdia.hdr, mdia.i + mdia.sz, 'minf');
    if (!minf) return null;
    const stbl = findBox(data, minf.i + minf.hdr, minf.i + minf.sz, 'stbl');
    if (!stbl) return null;
    return findBox(data, stbl.i + stbl.hdr, stbl.i + stbl.sz, name);
  };
  const payloadOf = (b) => data.subarray(b.i + b.hdr, b.i + b.sz);

  const aStsz = stblFind(atrak, 'stsz'), aStsc = stblFind(atrak, 'stsc'), aStco = stblFind(atrak, 'stco'), aStsd = stblFind(atrak, 'stsd');
  if (!aStsz || !aStsc || !aStco || !aStsd) throw new Error('rewrite: audio tables missing');
  const sizes = readStsz(payloadOf(aStsz));
  const stsc = readStsc(payloadOf(aStsc));
  const stco = readStco(payloadOf(aStco));
  const soff = sampleOffsets(sizes, stsc, stco);
  const n = sizes.length;
  if (soff.length !== n || n < 48) throw new Error('rewrite: bad audio tables');

  const mdia = findBox(data, atrak.i + atrak.hdr, atrak.i + atrak.sz, 'mdia');
  const mdhd = findBox(data, mdia.i + mdia.hdr, mdia.i + mdia.sz, 'mdhd');
  const mdhdp = payloadOf(mdhd);
  const mts = mdhdp[0] === 0 ? mdhdp.readUInt32BE(12) : mdhdp.readUInt32BE(20);
  const K = Math.ceil(mts / 1024);

  const dupParts = [];
  for (let k = 0; k < K; k++) {
    dupParts.push(io ? io.readSlice(soff[k], sizes[k]) : data.subarray(soff[k], soff[k] + sizes[k]));
  }
  const dup = Buffer.concat(dupParts);

  const id2Chunks = []; for (let i = 0; i < n; i++) id2Chunks.push(soff[i]);
  const id2Stsc = []; for (let i = 0; i < n; i++) id2Stsc.push([i + 1, 1, 2]);
  const id3Chunks = [0]; for (let i = K; i < n; i++) id3Chunks.push(soff[i]);
  const id3Stsc = [[1, K, 1]]; for (let i = 0; i < n - K; i++) id3Stsc.push([i + 2, 1, 1]);

  const ents = stsdEntries(payloadOf(aStsd));
  if (!ents.length) throw new Error('rewrite: no audio stsd entry');
  const origRaw = ents[0];
  const decoyEntry = decoyAudioEntry(origRaw);
  if (!decoyEntry) throw new Error('rewrite: esds not found');
  const origEntry = stripBtrt(origRaw);
  const stsd1 = buildStsd([origEntry]);
  const stsd2 = buildStsd([origEntry, decoyEntry]);

  const rebuildTrak = (tk, stsdBuf, stscBuf, stcoBuf, tkhdId) => {
    const parts = [];
    for (const c of childrenOf(data, tk)) {
      if (c.typ === 'tkhd' && tkhdId != null) {
        const b = Buffer.from(data.subarray(c.i, c.i + c.sz));
        b.writeUInt32BE(tkhdId, c.hdr + 12);
        parts.push(box('tkhd', b.subarray(c.hdr)));
        continue;
      }
      if (c.typ === 'mdia') {
        const mdiaParts = [];
        for (const m of childrenOf(data, c)) {
          if (m.typ === 'minf') {
            const minfParts = [];
            for (const mi of childrenOf(data, m)) {
              if (mi.typ === 'stbl') {
                const stblParts = [];
                for (const s of childrenOf(data, mi)) {
                  if (s.typ === 'stsd') stblParts.push(box('stsd', stsdBuf));
                  else if (s.typ === 'stsc') stblParts.push(box('stsc', stscBuf));
                  else if (s.typ === 'stco') stblParts.push(box('stco', stcoBuf));
                  else stblParts.push(data.subarray(s.i, s.i + s.sz));
                }
                minfParts.push(box('stbl', Buffer.concat(stblParts)));
              } else minfParts.push(data.subarray(mi.i, mi.i + mi.sz));
            }
            mdiaParts.push(box('minf', Buffer.concat(minfParts)));
          } else mdiaParts.push(data.subarray(m.i, m.i + m.sz));
        }
        parts.push(box('mdia', Buffer.concat(mdiaParts)));
        continue;
      }
      parts.push(data.subarray(c.i, c.i + c.sz));
    }
    return box('trak', Buffer.concat(parts));
  };

  const vStco = stblFind(vtrak, 'stco');
  const vOff = readStco(payloadOf(vStco));

  // Decoy v4 metadata: width/height from the avc1 entry (offsets 32/34),
  // duration from the video mdhd in ms.
  const vStsd = stblFind(vtrak, 'stsd');
  let vW = 0, vH = 0;
  if (vStsd) {
    const ve = stsdEntries(payloadOf(vStsd));
    if (ve.length && ve[0].length >= 36) { vW = ve[0].readUInt16BE(32); vH = ve[0].readUInt16BE(34); }
  }
  let vDurMs = 0;
  {
    const vMdia = findBox(data, vtrak.i + vtrak.hdr, vtrak.i + vtrak.sz, 'mdia');
    const vMdhd = vMdia ? findBox(data, vMdia.i + vMdia.hdr, vMdia.i + vMdia.sz, 'mdhd') : null;
    if (vMdhd) {
      const p = payloadOf(vMdhd);
      const vts = p[0] === 0 ? p.readUInt32BE(12) : p.readUInt32BE(20);
      const vdu = p[0] === 0 ? p.readUInt32BE(16) : Number(p.readBigUInt64BE(24));
      if (vts) vDurMs = Math.floor(vdu * 1000 / vts);
    }
  }
  const udtaV4Box = udtaV4(vW, vH, vDurMs);

  const buildFile = (delta, blockOff) => {
    // video trak with rebased stco
    const vParts = [];
    for (const c of childrenOf(data, vtrak)) {
      if (c.typ === 'mdia') {
        const mdiaParts = [];
        for (const m of childrenOf(data, c)) {
          if (m.typ === 'minf') {
            const minfParts = [];
            for (const mi of childrenOf(data, m)) {
              if (mi.typ === 'stbl') {
                const stblParts = [];
                for (const s of childrenOf(data, mi)) {
                  if (s.typ === 'stco') stblParts.push(box('stco', writeStco(vOff.map((x) => x + delta))));
                  else if (s.typ === 'stsd') {
                    const vsE = stsdEntries(payloadOf(s));
                    stblParts.push(box('stsd', buildStsd(vsE.map((e) => stripBtrt(e)))));
                  } else stblParts.push(data.subarray(s.i, s.i + s.sz));
                }
                minfParts.push(box('stbl', Buffer.concat(stblParts)));
              } else minfParts.push(data.subarray(mi.i, mi.i + mi.sz));
            }
            mdiaParts.push(box('minf', Buffer.concat(minfParts)));
          } else mdiaParts.push(data.subarray(m.i, m.i + m.sz));
        }
        vParts.push(box('mdia', Buffer.concat(mdiaParts)));
      } else vParts.push(data.subarray(c.i, c.i + c.sz));
    }
    const vtrakNew = box('trak', Buffer.concat(vParts));

    const id2 = id2Chunks.map((x) => x + delta);
    const id3 = id3Chunks.map((x, idx) => (idx === 0 ? blockOff : x + delta));
    const t2 = rebuildTrak(atrak, stsd2, writeStsc(id2Stsc), writeStco(id2), 2);
    const t3 = rebuildTrak(atrak, stsd1, writeStsc(id3Stsc), writeStco(id3), 3);

    const mvBytes = Buffer.from(data.subarray(mv.i, mv.i + mv.sz));
    mvBytes.writeUInt32BE(4, mv.sz - 4);

    // Decoy v4: udta (©too JSON) sits right after mvhd, before the traks.
    const moovNew = box('moov', Buffer.concat([mvBytes, udtaV4Box, vtrakNew, t3, t2]));
    const oldPayloadStart = mdat.i + mdat.hdr;
    const oldPayloadLen = mdat.sz - mdat.hdr;
    const newPayloadStart = 32 + moovNew.length + 8 + 8;
    const newDelta = newPayloadStart - oldPayloadStart;
    const newBlockOff = newPayloadStart + oldPayloadLen;
    if (newDelta !== delta || newBlockOff !== blockOff) return { file: null, delta: newDelta, blockOff: newBlockOff };
    const mdatHead = Buffer.alloc(8);
    mdatHead.writeUInt32BE(8 + oldPayloadLen + dup.length, 0);
    mdatHead.write('mdat', 4, 'latin1');
    const headOut = Buffer.concat([CANONICAL_FTYP, moovNew, box('free', Buffer.alloc(0)), mdatHead]);
    if (io) return { file: true, head: headOut, srcStart: oldPayloadStart, srcLen: oldPayloadLen, tail: dup };
    const oldPayload = data.subarray(oldPayloadStart, mdat.i + mdat.sz);
    return { file: Buffer.concat([headOut, oldPayload, dup]) };
  };

  const done = (r) => (r.file ? (io ? r : r.file) : null);
  let r = buildFile(0, 0);
  let ok = done(r); if (ok) return ok;
  r = buildFile(r.delta, r.blockOff);
  ok = done(r); if (ok) return ok;
  r = buildFile(r.delta, r.blockOff);
  ok = done(r); if (ok) return ok;
  throw new Error('rewrite: could not converge offsets');
}

/* Memory-safe variant: reads only the ftyp/moov head and the tiny audio samples,
 * then streams the mdat payload from the source file to the output file.
 * Produces byte-identical output to rewriteToDecoyV2(Buffer). */
export function rewriteToDecoyV2ToFile(inPath, outPath) {
  const fd = fs.openSync(inPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const hdr = Buffer.alloc(16);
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
    if (mdatPos < 0) throw new Error('rewrite: mdat missing');
    const headBuf = Buffer.alloc(mdatPos + mdatHdr);
    fs.readSync(fd, headBuf, 0, headBuf.length, 0);
    const io = {
      readSlice(off, len) {
        const b = Buffer.alloc(len);
        const got = fs.readSync(fd, b, 0, len, off);
        if (got !== len) throw new Error('rewrite: short audio read');
        return b;
      },
    };
    const r = rewriteToDecoyV2(headBuf, io);
    if (!r || !r.head) throw new Error('rewrite: could not converge offsets');
    const outFd = fs.openSync(outPath, 'w');
    try {
      fs.writeSync(outFd, r.head, 0, r.head.length);
      const CH = 1 << 20;
      const buf = Buffer.alloc(CH);
      let left = r.srcLen, p = r.srcStart;
      while (left > 0) {
        const n = fs.readSync(fd, buf, 0, Math.min(CH, left), p);
        if (n <= 0) break;
        fs.writeSync(outFd, buf, 0, n);
        p += n; left -= n;
      }
      if (left !== 0) throw new Error('rewrite: short payload read');
      fs.writeSync(outFd, r.tail, 0, r.tail.length);
      return fs.fstatSync(outFd).size;
    } finally { fs.closeSync(outFd); }
  } finally { fs.closeSync(fd); }
}

function udtaTemplate() {
  const hdlr = box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from('mdirappl', 'latin1'), Buffer.alloc(9)]));
  const dataBox = box('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), ENCODER_TAG]));
  const too = box('\xa9too', dataBox);
  const ilst = box('ilst', too);
  const meta = box('meta', Buffer.concat([Buffer.alloc(4), hdlr, ilst]));
  return box('udta', meta);
}

// ------------------------------------------------------------ ffmpeg presets
export function bitratePlan(width, height) {
  const longSide = Math.max(width, height);
  if (longSide <= 1920) return [15000000, 17250000, 30000000, '4.2'];
  if (longSide <= 2880) return [25000000, 28750000, 50000000, '5.1'];
  return [39657349, 45605952, 79316000, '5.2'];
}
export function buildEncodeArgsV2(input, out, width, height) {
  const [avg, mx, buf, level] = bitratePlan(width, height);
  return ['-hide_banner', '-nostdin', '-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?',
    '-r', '60', '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-level', level,
    '-b:v', String(avg), '-maxrate', String(mx), '-bufsize', String(buf),
    '-refs', '4', '-bf', '3',
    '-x264-params', 'keyint=60:min-keyint=60:scenecut=0:nal-hrd=vbr:rc-lookahead=10:sync-lookahead=0',
    '-threads', '4',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'copy',
    '-video_track_timescale', '90000',
    '-movflags', '+faststart', '-f', 'mp4',
    '-progress', 'pipe:1', '-nostats', out];
}
