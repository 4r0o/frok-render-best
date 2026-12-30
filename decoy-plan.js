/* Decoy Max Quality — verified reference container method (browser).
 * Layout derived byte-for-byte from the original/decoy reference pair:
 *   ftyp | moov(mvhd, trak id=1 vide, trak id=4 soun, trak id=2 soun, trak id=3 soun, udta) | free(8) | mdat
 *   video: bit-identical stream copy (stsd/stts/ctts/stss/stsc/stsz preserved, stco rebased)
 *   id=2 & id=3: two physical decoy tracks sharing ONE copy of <primary real AAC frames> + 17 x 6B silence
 *   id=4: primary AAC frames with one 6B silence frame inserted at index 1 (or freshly AAC-encoded by ffmpeg)
 *   no unreferenced bytes in mdat, all v0 boxes at exact ISO lengths (mvhd 108, tkhd 92, elst 28, mdhd 32).
 */
(function () {
  'use strict';
  var GHOST = new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]);
  var GHOST_TAIL = 16;
  var SPLIT_LAST = 8;
  var SLSR_PCE_SUFFIX = new Uint8Array([0x05, 0x00, 0x40, 0x00, 0x20, 0x00]);
  var ENCODER_TAG = 'Lavf62.12.104';
  var CANONICAL_FTYP = new Uint8Array([
    0,0,0,0x20, 0x66,0x74,0x79,0x70, 0x69,0x73,0x6f,0x6d, 0,0,2,0,
    0x69,0x73,0x6f,0x6d, 0x69,0x73,0x6f,0x32, 0x61,0x76,0x63,0x31, 0x6d,0x70,0x34,0x31
  ]);
  var MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];

  function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
  function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
  function u64(b, o) { return u32(b, o) * 4294967296 + u32(b, o + 4); }
  function p32(v) { return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; }
  function w32(a, o, v) { a[o] = (v >>> 24) & 255; a[o + 1] = (v >>> 16) & 255; a[o + 2] = (v >>> 8) & 255; a[o + 3] = v & 255; }
  function w16(a, o, v) { a[o] = (v >>> 8) & 255; a[o + 1] = v & 255; }
  function str4(s) { return [s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)]; }
  function concat(arrs) {
    var n = 0; for (var i = 0; i < arrs.length; i++) n += arrs[i].length;
    var out = new Uint8Array(n), o = 0;
    for (var j = 0; j < arrs.length; j++) { out.set(arrs[j], o); o += arrs[j].length; }
    return out;
  }
  function box(typ, payload) {
    var out = new Uint8Array(8 + payload.length);
    w32(out, 0, 8 + payload.length); out.set(str4(typ), 4); out.set(payload, 8);
    return out;
  }
  function full(typ, ver, flags, payload) {
    var h = new Uint8Array(4 + payload.length);
    h[0] = ver & 255; h[1] = (flags >>> 16) & 255; h[2] = (flags >>> 8) & 255; h[3] = flags & 255;
    h.set(payload, 4);
    return box(typ, h);
  }

  function iterBoxes(data, start, end) {
    var res = [], i = start;
    while (i + 8 <= end) {
      var sz = u32(data, i), typ = String.fromCharCode(data[i + 4], data[i + 5], data[i + 6], data[i + 7]), hdr = 8;
      if (sz === 1) { if (i + 16 > end) break; sz = u64(data, i + 8); hdr = 16; }
      else if (sz === 0) sz = end - i;
      if (sz < hdr || i + sz > end) { sz = end - i; if (sz < hdr) break; }
      res.push({ typ: typ, i: i, sz: sz, hdr: hdr }); i += sz;
    }
    return res;
  }
  function findBox(data, start, end, name) {
    var kids = iterBoxes(data, start, end);
    for (var k = 0; k < kids.length; k++) if (kids[k].typ === name) return kids[k];
    for (var j = 0; j < kids.length; j++) {
      var t = kids[j].typ;
      if (t === 'moov' || t === 'trak' || t === 'mdia' || t === 'minf' || t === 'stbl' ||
          t === 'edts' || t === 'udta' || t === 'meta') {
        var r = findBox(data, kids[j].i + kids[j].hdr, kids[j].i + kids[j].sz, name);
        if (r) return r;
      }
    }
    return null;
  }
  function boxBytes(data, b) { return data.slice(b.i, b.i + b.sz); }

  function readStsc(d, b) {
    var p = b.i + b.hdr + 4, n = u32(d, p), out = [];
    p += 4;
    for (var i = 0; i < n; i++) { out.push([u32(d, p), u32(d, p + 4), u32(d, p + 8)]); p += 12; }
    return out;
  }
  function readStts(d, b) {
    var p = b.i + b.hdr + 4, n = u32(d, p), out = [];
    p += 4;
    for (var i = 0; i < n; i++) { out.push([u32(d, p), u32(d, p + 4)]); p += 8; }
    return out;
  }
  function readStsz(d, b) {
    var p = b.i + b.hdr, ss = u32(d, p + 4), n = u32(d, p + 8), sizes = [];
    if (ss === 0) {
      var q = p + 12;
      for (var i = 0; i < n; i++) { sizes.push(u32(d, q)); q += 4; }
    } else for (var j = 0; j < n; j++) sizes.push(ss);
    return { sampleSize: ss, count: n, sizes: sizes };
  }
  function readStco(d, b) {
    var is64 = b.typ === 'co64', p = b.i + b.hdr + 4, n = u32(d, p), out = [];
    p += 4;
    for (var i = 0; i < n; i++) { out.push(is64 ? u64(d, p) : u32(d, p)); p += is64 ? 8 : 4; }
    return out;
  }
  function readElst(d, b) {
    var p = b.i + b.hdr, ver = d[p], n = u32(d, p + 4);
    p += 8; var out = [];
    for (var i = 0; i < n; i++) {
      if (ver === 1) {
        var seg = u64(d, p), mtHi = u32(d, p + 8), mtLo = u32(d, p + 12);
        var mt = (mtHi & 0x80000000) ? -(((~mtHi) >>> 0) * 4294967296 + (((~mtLo) >>> 0) + 1)) : mtHi * 4294967296 + mtLo;
        out.push([seg, mt, u16(d, p + 16), u16(d, p + 18)]); p += 20;
      } else {
        var seg2 = u32(d, p), mt2 = u32(d, p + 4);
        if (mt2 & 0x80000000) mt2 = mt2 - 4294967296;
        out.push([seg2, mt2, u16(d, p + 8), u16(d, p + 10)]); p += 12;
      }
    }
    return out;
  }
  function readTkhd(d, b) {
    var p = b.i + b.hdr, ver = d[p];
    var mOff = p + (ver === 1 ? 52 : 40);
    var matrix = [];
    for (var i = 0; i < 9; i++) matrix.push(u32(d, mOff + i * 4));
    if (ver === 1) return { ver: 1, tid: u32(d, p + 20), dur: u64(d, p + 24), vol: u16(d, p + 40),
      matrix: matrix,
      w: u32(d, p + 88) >>> 16, h: u32(d, p + 92) >>> 16, alt: u16(d, p + 38), flags: (d[p + 1] << 16) | (d[p + 2] << 8) | d[p + 3] };
    return { ver: 0, tid: u32(d, p + 12), dur: u32(d, p + 20), vol: u16(d, p + 36),
      matrix: matrix,
      w: u32(d, p + 76) >>> 16, h: u32(d, p + 80) >>> 16, alt: u16(d, p + 34), flags: (d[p + 1] << 16) | (d[p + 2] << 8) | d[p + 3] };
  }
  function readMdhd(d, b) {
    var p = b.i + b.hdr, ver = d[p];
    if (ver === 1) return { ver: 1, ts: u32(d, p + 20), dur: u64(d, p + 24), lang: u16(d, p + 28) };
    return { ver: 0, ts: u32(d, p + 12), dur: u32(d, p + 16), lang: u16(d, p + 20) };
  }
  function handlerOf(d, trak) {
    var h = findBox(d, trak.i + trak.hdr, trak.i + trak.sz, 'hdlr');
    return h ? String.fromCharCode(d[h.i + h.hdr + 8], d[h.i + h.hdr + 9], d[h.i + h.hdr + 10], d[h.i + h.hdr + 11]) : '';
  }
  function parseStsdEntries(d, trak) {
    var stsd = findBox(d, trak.i + trak.hdr, trak.i + trak.sz, 'stsd');
    if (!stsd) return [];
    var pos = stsd.i + stsd.hdr + 8, end = stsd.i + stsd.sz, out = [];
    while (pos + 8 <= end) {
      var sz = u32(d, pos);
      if (sz < 8 || pos + sz > end) break;
      out.push(d.slice(pos, pos + sz)); pos += sz;
    }
    return out;
  }
  function makeStsd(entries) {
    var body = new Uint8Array(4 + entries.reduce(function (a, e) { return a + e.length; }, 0));
    w32(body, 0, entries.length);
    var o = 4;
    for (var i = 0; i < entries.length; i++) { body.set(entries[i], o); o += entries[i].length; }
    return full('stsd', 0, 0, body);
  }
  function collectSamples(d, trak) {
    var stscB = findBox(d, trak.i + trak.hdr, trak.i + trak.sz, 'stsc');
    var stszB = findBox(d, trak.i + trak.hdr, trak.i + trak.sz, 'stsz');
    var stcoB = findBox(d, trak.i + trak.hdr, trak.i + trak.sz, 'stco') || findBox(d, trak.i + trak.hdr, trak.i + trak.sz, 'co64');
    if (!stscB || !stszB || !stcoB) return [];
    var stsc = readStsc(d, stscB), stsz = readStsz(d, stszB), stco = readStco(d, stcoB);
    var spc = []; for (var i = 0; i < stco.length; i++) spc.push(0);
    for (var e = 0; e < stsc.length; e++) {
      var first = stsc[e][0], n = stsc[e][1];
      var nextFirst = e + 1 < stsc.length ? stsc[e + 1][0] : stco.length + 1;
      for (var c = first - 1; c < Math.min(nextFirst - 1, stco.length); c++) spc[c] = n;
    }
    var out = [], si = 0;
    for (var ci = 0; ci < stco.length; ci++) {
      var pos = stco[ci];
      for (var k = 0; k < spc[ci]; k++) {
        if (si >= stsz.sizes.length) break;
        var sz = stsz.sizes[si];
        out.push({ abs: pos, sz: sz });
        pos += sz; si++;
      }
      if (si >= stsz.sizes.length) break;
    }
    return out;
  }
  function sampleBytes(d, s) { return { src: s.abs, len: s.sz }; }
  function isGhost(d, s) { return s.sz === GHOST.length; }

  /* ---- exact v0 box builders (byte-compatible with the reference decoy) ---- */
  function buildMvhd(ts, dur, nextId) {
    var p = new Uint8Array(96);
    w32(p, 8, ts); w32(p, 12, dur); w32(p, 16, 0x00010000); w16(p, 20, 0x0100);
    for (var i = 0; i < 9; i++) w32(p, 32 + i * 4, MATRIX[i]);
    w32(p, 92, nextId || 0);
    return full('mvhd', 0, 0, p);
  }
  function buildTkhd(tid, dur, w, h, flags, vol, alt, matrix) {
    var p = new Uint8Array(80);
    w32(p, 8, tid); w32(p, 16, dur);
    w16(p, 30, alt || 0); w16(p, 32, vol || 0);
    var m = matrix && matrix.length === 9 ? matrix : MATRIX;
    for (var i = 0; i < 9; i++) w32(p, 36 + i * 4, m[i]);
    w32(p, 72, (w << 16) >>> 0); w32(p, 76, (h << 16) >>> 0);
    return full('tkhd', 0, flags == null ? 3 : flags, p);
  }
  function buildMdhd(ts, dur, lang) {
    var p = new Uint8Array(20);
    w32(p, 8, ts); w32(p, 12, dur); w16(p, 16, lang == null ? 0x55c4 : lang);
    return full('mdhd', 0, 0, p);
  }
  function buildElst(entries) {
    var body = new Uint8Array(4 + entries.length * 12);
    w32(body, 0, entries.length);
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i], o = 4 + i * 12;
      w32(body, o, e[0]); w32(body, o + 4, e[1] < 0 ? (e[1] + 4294967296) : e[1]);
      w16(body, o + 8, e[2]); w16(body, o + 10, e[3]);
    }
    return full('elst', 0, 0, body);
  }
  function buildStts(entries) {
    var body = new Uint8Array(4 + entries.length * 8);
    w32(body, 0, entries.length);
    for (var i = 0; i < entries.length; i++) { w32(body, 4 + i * 8, entries[i][0]); w32(body, 8 + i * 8, entries[i][1]); }
    return full('stts', 0, 0, body);
  }
  function buildStsc(entries) {
    var body = new Uint8Array(4 + entries.length * 12);
    w32(body, 0, entries.length);
    for (var i = 0; i < entries.length; i++) {
      w32(body, 4 + i * 12, entries[i][0]); w32(body, 8 + i * 12, entries[i][1]); w32(body, 12 + i * 12, entries[i][2]);
    }
    return full('stsc', 0, 0, body);
  }
  function buildStsz(sizes) {
    var body = new Uint8Array(8 + sizes.length * 4);
    w32(body, 4, sizes.length);
    for (var i = 0; i < sizes.length; i++) w32(body, 8 + i * 4, sizes[i]);
    return full('stsz', 0, 0, body);
  }
  function buildStco(offs) {
    var body = new Uint8Array(4 + offs.length * 4);
    w32(body, 0, offs.length);
    for (var i = 0; i < offs.length; i++) w32(body, 4 + i * 4, offs[i] >>> 0);
    return full('stco', 0, 0, body);
  }
  function buildUdta(tag) {
    var bytes = [], i;
    for (i = 0; i < tag.length; i++) bytes.push(tag.charCodeAt(i));
    var data = concat([new Uint8Array(4), new Uint8Array(bytes)]); // 4-byte locale + UTF-8 tag
    var ilst = box('ilst', box('\u00a9too', full('data', 0, 1, data)));
    var hdlr = new Uint8Array(25);
    hdlr.set(str4('mdir'), 8); hdlr.set(str4('appl'), 12); hdlr[24] = 0; // mdir + appl + reserved + name
    var meta = full('meta', 0, 0, concat([box('hdlr', hdlr), ilst]));
    return box('udta', meta);
  }

  function buildTrak(opts) {
    var d = opts.data, t = opts.template;
    function get(n) { return findBox(d, t.i + t.hdr, t.i + t.sz, n); }
    var tkhd = buildTkhd(opts.tid, opts.tkhdDur, opts.w || 0, opts.h || 0, opts.flags, opts.vol, opts.alt || 0, opts.matrix);
    var mdhd = buildMdhd(opts.mdhdTs, opts.mdhdDur, opts.lang);
    var parts = [tkhd];
    if (opts.elst) parts.push(box('edts', buildElst(opts.elst)));
    var stblKids = [opts.stsd, buildStts(opts.stts)];
    if (opts.ctts) stblKids.push(opts.ctts);
    stblKids.push(buildStsc(opts.stsc), buildStsz(opts.stsz), buildStco(opts.stco));
    if (opts.stss) stblKids.push(opts.stss);
    var sgpd = get('sgpd'), sbgp = get('sbgp');
    if (sgpd) stblKids.push(boxBytes(d, sgpd));
    if (opts.sbgpOverride) stblKids.push(opts.sbgpOverride);
    else if (sbgp) stblKids.push(boxBytes(d, sbgp));
    parts.push(box('mdia', concat([mdhd, boxBytes(d, get('hdlr')),
      box('minf', concat([boxBytes(d, get('vmhd') || get('smhd')),
        boxBytes(d, get('dinf')), box('stbl', concat(stblKids))]))])));
    return box('trak', concat(parts));
  }

  /* esds/btrt carry a 7-byte bitrate pair: avg(24-bit) + 00 + max(24-bit).
   * Patch both occurrences so the decoy stsd declares the real bitrate. */
  function patchBitrate(entry, avgBps, maxBps) {
    var out = entry.slice();
    var avg = avgBps & 0xffffff, max = maxBps & 0xffffff;
    var pat = [0x03, 0x04, 0xc2, 0x00, 0x02, 0xf1, 0x6a];
    var rep = [(avg >>> 16) & 255, (avg >>> 8) & 255, avg & 255, 0, (max >>> 16) & 255, (max >>> 8) & 255, max & 255];
    for (var i = 0; i + 7 <= out.length; i++) {
      var ok = true;
      for (var k = 0; k < 7; k++) if (out[i + k] !== pat[k]) { ok = false; break; }
      if (ok) for (var j = 0; j < 7; j++) out[i + j] = rep[j];
    }
    return out;
  }

  /* Build an mp4a stsd entry[1] whose AudioSpecificConfig switches
   * channelConfiguration to 0 with an explicit PCE for 2 channels (SL+SR). */
  function readDescrLen(buf, pos) {
    var len = 0;
    for (var i = 0; i < 4 && pos < buf.length; i++) {
      var b = buf[pos++];
      len = (len << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return { len: len, pos: pos };
  }
  function encodeDescrLen(len) {
    return new Uint8Array([
      0x80 | ((len >>> 21) & 0x7f),
      0x80 | ((len >>> 14) & 0x7f),
      0x80 | ((len >>> 7) & 0x7f),
      len & 0x7f
    ]);
  }
  function parseDescr(buf, pos, end) {
    var tag = buf[pos];
    var lr = readDescrLen(buf, pos + 1);
    var bend = Math.min(end, lr.pos + lr.len);
    return { tag: tag, body: buf.slice(lr.pos, bend), next: bend };
  }
  function patchEsdsBoxSlsr(esdsBox) {
    if (!esdsBox || esdsBox.length < 16) return { box: esdsBox, changed: false };
    var verFlags = esdsBox.slice(8, 12), raw = esdsBox.slice(12);
    var d3 = parseDescr(raw, 0, raw.length);
    if (d3.tag !== 0x03 || d3.body.length < 3) return { box: esdsBox, changed: false };
    var b3 = d3.body, esFlags = b3[2], o3 = 3, changed = false;
    if (esFlags & 0x80) o3 += 2;
    if (esFlags & 0x40) o3 += 1 + b3[o3];
    if (esFlags & 0x20) o3 += 2;
    var esHdr = b3.slice(0, o3), sub3 = [];
    while (o3 < b3.length) {
      var ch = parseDescr(b3, o3, b3.length); o3 = ch.next;
      if (ch.tag === 0x04 && ch.body.length >= 13) {
        var dcHdr = ch.body.slice(0, 13), o4 = 13, sub4 = [];
        while (o4 < ch.body.length) {
          var s = parseDescr(ch.body, o4, ch.body.length); o4 = s.next;
          if (s.tag === 0x05 && s.body.length >= 2) {
            var newAsc = concat([new Uint8Array([s.body[0], s.body[1] & 0x80]), SLSR_PCE_SUFFIX]);
            sub4.push(new Uint8Array([0x05]), encodeDescrLen(newAsc.length), newAsc);
            changed = true;
          } else {
            sub4.push(new Uint8Array([s.tag]), encodeDescrLen(s.body.length), s.body);
          }
        }
        var dcBody = concat([dcHdr].concat(sub4));
        sub3.push(new Uint8Array([0x04]), encodeDescrLen(dcBody.length), dcBody);
      } else {
        sub3.push(new Uint8Array([ch.tag]), encodeDescrLen(ch.body.length), ch.body);
      }
    }
    if (!changed) return { box: esdsBox, changed: false };
    var esBody = concat([esHdr].concat(sub3));
    var newEsds = concat([verFlags, new Uint8Array([0x03]), encodeDescrLen(esBody.length), esBody]);
    return { box: box('esds', newEsds), changed: true };
  }
  function patchChildrenSlsr(buf) {
    var kids = [], pos = 0, changed = false;
    while (pos + 8 <= buf.length) {
      var asz = u32(buf, pos);
      var afmt = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
      if (asz < 8 || pos + asz > buf.length) { kids.push(buf.slice(pos)); break; }
      var child = buf.slice(pos, pos + asz);
      if (afmt === 'esds') {
        var r = patchEsdsBoxSlsr(child);
        if (r.changed) changed = true;
        kids.push(r.box);
      } else if (afmt === 'wave') {
        var w = patchChildrenSlsr(child.slice(8));
        if (w.changed) { changed = true; kids.push(box('wave', w.buf)); }
        else kids.push(child);
      } else {
        kids.push(child);
      }
      pos += asz;
    }
    return { buf: concat(kids), changed: changed };
  }
  function synthesizeSlsrEntry(entry) {
    if (!entry || entry.length < 44) return entry;
    if (String.fromCharCode(entry[4], entry[5], entry[6], entry[7]) !== 'mp4a') return entry;
    var ver = u16(entry, 16);
    var hdrLen = ver === 1 ? 52 : (ver === 2 ? 72 : 36);
    if (hdrLen >= entry.length) return entry;
    var res = patchChildrenSlsr(entry.slice(hdrLen));
    if (!res.changed) return entry;
    var out = concat([entry.slice(0, hdrLen), res.buf]);
    w32(out, 0, out.length);
    return out;
  }

  function patch(view) {
    var d = view;
    var tops = iterBoxes(d, 0, d.length);
    var ftyp = null, moov = null, mdat = null;
    for (var i = 0; i < tops.length; i++) {
      if (tops[i].typ === 'ftyp' && !ftyp) ftyp = tops[i];
      else if (tops[i].typ === 'moov' && !moov) moov = tops[i];
      else if (tops[i].typ === 'mdat' && !mdat) mdat = tops[i];
    }
    if (!ftyp || !moov || !mdat) throw new Error('invalid mp4');
    var mvhdB = findBox(d, moov.i + moov.hdr, moov.i + moov.sz, 'mvhd');
    var mv = readMdhd(d, mvhdB), mvTs = mv.ts || 1000;
    var traks = iterBoxes(d, moov.i + moov.hdr, moov.i + moov.sz).filter(function (b) { return b.typ === 'trak'; });
    var video = null, audios = [];
    for (var t = 0; t < traks.length; t++) {
      var h = handlerOf(d, traks[t]);
      if (h === 'vide' && !video) video = traks[t];
      else if (h === 'soun') audios.push(traks[t]);
    }
    if (!video || !audios.length) throw new Error('missing tracks');

    // Pick the audio track with the fewest 6-byte silence frames — that is the real primary audio.
    var primary = null, realSamples = [];
    for (var a = 0; a < audios.length; a++) {
      var s = collectSamples(d, audios[a]), ghosts = 0;
      for (var g = 0; g < s.length; g++) if (isGhost(d, s[g])) ghosts++;
      var real = s.filter(function (x) { return !isGhost(d, x); });
      if (!primary || ghosts < primary.ghosts || (ghosts === primary.ghosts && real.length > realSamples.length)) {
        primary = { trak: audios[a], ghosts: ghosts }; realSamples = real;
      }
    }
    if (!realSamples.length) throw new Error('no real audio samples');

    var srcStts = readStts(d, findBox(d, primary.trak.i + primary.trak.hdr, primary.trak.i + primary.trak.sz, 'stts'));
    var frameDur = srcStts.length ? srcStts[0][1] : 1024;
    var srcMdhd = readMdhd(d, findBox(d, primary.trak.i + primary.trak.hdr, primary.trak.i + primary.trak.sz, 'mdhd'));
    var srcTkhd = readTkhd(d, findBox(d, primary.trak.i + primary.trak.hdr, primary.trak.i + primary.trak.sz, 'tkhd'));
    var audioTs = srcMdhd.ts || 48000;
    var audioLang = srcMdhd.lang;
    var vTkhd = readTkhd(d, findBox(d, video.i + video.hdr, video.i + video.sz, 'tkhd'));
    var vMdhd = readMdhd(d, findBox(d, video.i + video.hdr, video.i + video.sz, 'mdhd'));
    var vElstB = findBox(d, video.i + video.hdr, video.i + video.sz, 'elst');
    var vElst = vElstB ? readElst(d, vElstB) : null;
    var vStsc = readStsc(d, findBox(d, video.i + video.hdr, video.i + video.sz, 'stsc'));
    var vStsz = readStsz(d, findBox(d, video.i + video.hdr, video.i + video.sz, 'stsz')).sizes;
    var vStco = readStco(d, findBox(d, video.i + video.hdr, video.i + video.sz, 'stco') ||
      findBox(d, video.i + video.hdr, video.i + video.sz, 'co64'));
    var vStssB = findBox(d, video.i + video.hdr, video.i + video.sz, 'stss');
    var vCttsB = findBox(d, video.i + video.hdr, video.i + video.sz, 'ctts');
    var vStsd = boxBytes(d, findBox(d, video.i + video.hdr, video.i + video.sz, 'stsd'));
    var vSamples = collectSamples(d, video);

    var realBytes = realSamples.reduce(function (a, s) { return a + s.sz; }, 0);
    var twinCount = realSamples.length + GHOST_TAIL;
    var twinPayloadBytes = realBytes + GHOST_TAIL * GHOST.length;
    var twinDurTicks = twinCount * frameDur;
    var twinTkhdDur = Math.round(twinDurTicks * mvTs / audioTs);
    var twinMaxBps = Math.round(8 * twinPayloadBytes / (twinDurTicks / audioTs));
    var twinAvgBps = Math.round(twinMaxBps * 1.076916); // AAC VBR avg/max ratio from reference esds

    var primaryCount = realSamples.length + 1;
    var primaryDurTicks = primaryCount * frameDur;
    var primaryTkhdDur = srcTkhd.dur + Math.ceil(frameDur * mvTs / audioTs);
    var primaryElst = [[primaryTkhdDur, 1024, 1, 0]];
    var twinElst = [[twinTkhdDur, 0, 1, 0]];
    // If the video has an edit list, drop 1 ms exactly as in the reference decoy.
    var vElstNew = null;
    if (vElst && vElst.length) {
      vElstNew = vElst.map(function (e) { return e.slice(); });
      vElstNew[0][0] = Math.max(0, vElstNew[0][0] - 1);
    }

    // stsd: prefer a 2-entry audio stsd already in the file, then patch its esds/btrt bitrates.
    var srcEntries = parseStsdEntries(d, primary.trak);
    var primaryBps = Math.round(8 * (realBytes + GHOST.length) / (primaryDurTicks / audioTs));
    var primaryEntry = patchBitrate(srcEntries[0], primaryBps, primaryBps);
    var entry0 = srcEntries[0], entry1 = null;
    for (var u = 0; u < audios.length; u++) {
      var ents = parseStsdEntries(d, audios[u]);
      if (ents.length > 1) { entry0 = ents[0]; entry1 = ents[1]; break; }
    }
    if (!entry0) entry0 = srcEntries[0];
    if (!entry1) entry1 = synthesizeSlsrEntry(entry0);
    entry0 = patchBitrate(entry0, twinAvgBps, twinMaxBps);
    entry1 = patchBitrate(entry1, twinAvgBps, twinMaxBps);
    var stsdPrimary = makeStsd([primaryEntry]);
    var stsdOne = makeStsd([entry0]), stsdTwo = makeStsd([entry0, entry1]);

    var twinSizes = [], twinBytes = [];
    for (var r = 0; r < realSamples.length; r++) {
      twinSizes.push(realSamples[r].sz); twinBytes.push(sampleBytes(d, realSamples[r]));
    }
    for (var gt = 0; gt < GHOST_TAIL; gt++) { twinSizes.push(GHOST.length); twinBytes.push({ fill: '211004608c1c', n: 1, len: GHOST.length }); }
    var primarySizes = [], primaryBytes = [];
    primarySizes.push(realSamples[0].sz); primaryBytes.push(sampleBytes(d, realSamples[0]));
    primarySizes.push(GHOST.length); primaryBytes.push({ fill: '211004608c1c', n: 1, len: GHOST.length });
    for (var rp = 1; rp < realSamples.length; rp++) {
      primarySizes.push(realSamples[rp].sz); primaryBytes.push(sampleBytes(d, realSamples[rp]));
    }

    var twinStsc = [[1, 1, 1]];
    if (twinCount > SPLIT_LAST) twinStsc.push([twinCount - SPLIT_LAST + 1, 1, 2]);
    var vFrameDur = readStts(d, findBox(d, video.i + video.hdr, video.i + video.sz, 'stts'))[0][1];
    var vMdhdDurNew = vMdhd.dur + 2 * vFrameDur;
    var pSbgpB = findBox(d, primary.trak.i + primary.trak.hdr, primary.trak.i + primary.trak.sz, 'sbgp');
    var pSbgp = pSbgpB ? boxBytes(d, pSbgpB).slice() : null;
    if (pSbgp) { w32(pSbgp, 20, primaryCount); w32(pSbgp, 24, 1); }
    var twinSbgpB = findBox(d, primary.trak.i + primary.trak.hdr, primary.trak.i + primary.trak.sz, 'sbgp');
    var twinSbgp = twinSbgpB ? boxBytes(d, twinSbgpB).slice() : null;
    if (twinSbgp) { w32(twinSbgp, 20, twinCount); w32(twinSbgp, 24, 1); }

    function buildMoov(vOff, t4Off, twOff) {
      var mvhd = buildMvhd(mvTs, twinTkhdDur, 5);
      var vTrak = buildTrak({ data: d, template: video, tid: vTkhd.tid, tkhdDur: vTkhd.dur,
        w: vTkhd.w, h: vTkhd.h, flags: vTkhd.flags, vol: 0, alt: vTkhd.alt, matrix: vTkhd.matrix,
        mdhdTs: vMdhd.ts, mdhdDur: vMdhdDurNew, lang: vMdhd.lang, elst: vElstNew,
        stsd: vStsd, stts: readStts(d, findBox(d, video.i + video.hdr, video.i + video.sz, 'stts')),
        ctts: vCttsB ? boxBytes(d, vCttsB) : null, stss: vStssB ? boxBytes(d, vStssB) : null,
        stsc: vStsc, stsz: vStsz, stco: vOff });
      var t4Trak = buildTrak({ data: d, template: primary.trak, tid: 4, tkhdDur: primaryTkhdDur,
        w: 0, h: 0, flags: 3, vol: 0x0100, alt: 2,
        mdhdTs: audioTs, mdhdDur: primaryDurTicks, lang: audioLang, elst: primaryElst,
        stsd: stsdPrimary, stts: [[primaryCount, frameDur]], stsc: [[1, 1, 1]],
        stsz: primarySizes, stco: t4Off, sbgpOverride: pSbgp });
      var twA = buildTrak({ data: d, template: primary.trak, tid: 2, tkhdDur: twinTkhdDur,
        w: 0, h: 0, flags: 3, vol: 0x0100, alt: 1,
        mdhdTs: audioTs, mdhdDur: twinDurTicks, lang: audioLang, elst: twinElst,
        stsd: stsdTwo, stts: [[twinCount, frameDur]], stsc: twinStsc,
        stsz: twinSizes, stco: twOff, sbgpOverride: twinSbgp });
      var twB = buildTrak({ data: d, template: primary.trak, tid: 3, tkhdDur: twinTkhdDur,
        w: 0, h: 0, flags: 3, vol: 0x0100, alt: 1,
        mdhdTs: audioTs, mdhdDur: twinDurTicks, lang: audioLang, elst: twinElst,
        stsd: stsdOne, stts: [[twinCount, frameDur]], stsc: [[1, 1, 1]],
        stsz: twinSizes, stco: twOff, sbgpOverride: twinSbgp });
      return box('moov', concat([mvhd, vTrak, t4Trak, twA, twB, buildUdta(ENCODER_TAG)]));
    }

    var freeB = new Uint8Array([0, 0, 0, 8, 102, 114, 101, 101]);
    var zeroV = [], zeroT4 = [], zeroTw = [];
    for (var z = 0; z < vStco.length; z++) zeroV.push(0);
    for (var z2 = 0; z2 < primarySizes.length; z2++) zeroT4.push(0);
    for (var z3 = 0; z3 < twinSizes.length; z3++) zeroTw.push(0);
    var moov0 = buildMoov(zeroV, zeroT4, zeroTw);
    var payStart = CANONICAL_FTYP.length + moov0.length + freeB.length + 8;

    // FFmpeg-style DTS interleaving of video chunks + twin audio, primary at tail.
    var vBytes = vSamples.map(function (s) { return sampleBytes(d, s); });
    var vChunks = [];
    for (var c = 0; c < vStsc.length; c++) {
      var first = vStsc[c][0], spp = vStsc[c][1];
      var nextFirst = c + 1 < vStsc.length ? vStsc[c + 1][0] : vStco.length + 1;
      for (var cc = first - 1; cc < Math.min(nextFirst - 1, vStco.length); cc++) vChunks.push(spp);
    }
    var vDts = vElst && vElst.length ? -(vElst[0][1] / vMdhd.ts) : 0;
    var vStep = vFrameDur / vMdhd.ts, aStep = frameDur / audioTs;
    var vi = 0, ti = 0, chunks = [], curRel = 0;
    var newRelByAbs = new Map(), twRel = [];
    function pushChunk(item) { chunks.push(item); curRel += item.len; }
    function pushV(n) {
      for (var k = 0; k < n && vi < vBytes.length; k++, vi++) {
        newRelByAbs.set(vSamples[vi].abs, curRel);
        pushChunk(vBytes[vi]);
      }
    }
    function pushT() { twRel[ti] = curRel; pushChunk(twinBytes[ti]); ti++; }
    while (vi < vBytes.length && ti < twinBytes.length) {
      if (vDts + vi * vStep <= ti * aStep) pushV(vChunks.length ? vChunks.shift() : 1);
      else pushT();
    }
    while (vi < vBytes.length) pushV(vChunks.length ? vChunks.shift() : 1);
    while (ti < twinBytes.length) pushT();
    var vOff = [], twOff = [], t4Off = [];
    for (var vc = 0; vc < vStco.length; vc++) {
      var mapped = newRelByAbs.get(vStco[vc]);
      if (mapped === undefined) throw new Error('video chunk offset mismatch');
      vOff.push((payStart + mapped) >>> 0);
    }
    for (var tii = 0; tii < twinSizes.length; tii++) twOff.push((payStart + twRel[tii]) >>> 0);
    var relT4 = curRel;
    for (var pi = 0; pi < primarySizes.length; pi++) { t4Off.push((payStart + relT4) >>> 0); relT4 += primarySizes[pi]; }
    for (var pb = 0; pb < primaryBytes.length; pb++) pushChunk(primaryBytes[pb]);
    var payloadLen = curRel;
    var moov1 = buildMoov(vOff, t4Off, twOff);
    if (moov1.length !== moov0.length) throw new Error('moov size drift');
    var mdatHdr = new Uint8Array(8);
    w32(mdatHdr, 0, 8 + payloadLen); mdatHdr.set(str4('mdat'), 4);
    var header = concat([CANONICAL_FTYP, moov1, freeB, mdatHdr]);
    function b64(u8) {
      if (typeof Buffer !== 'undefined') return Buffer.from(u8.buffer, u8.byteOffset, u8.length).toString('base64');
      var s = ''; for (var i2 = 0; i2 < u8.length; i2++) s += String.fromCharCode(u8[i2]); return btoa(s);
    }
    var parts = [], total = header.length;
    function pushPart(p) {
      var last = parts.length ? parts[parts.length - 1] : null;
      if (last && p.src && last.src && last.src[1] === p.src[0]) { last.src = [last.src[0], p.src[1]]; total += p.len; return; }
      if (last && p.fill && last.fill === p.fill) { last.n += p.n; total += p.len; return; }
      parts.push(p); total += p.len;
    }
    for (var ci = 0; ci < chunks.length; ci++) {
      var ch = chunks[ci];
      if (ch.src != null) pushPart({ src: [ch.src, ch.src + ch.len], len: ch.len });
      else if (ch.fill) pushPart({ fill: ch.fill, n: ch.n || 1, len: ch.len });
      else pushPart({ b: b64(ch.bytes || ch), len: ch.len });
    }
    return { size: total, header: header, parts: parts };
  }

  function makeView(headerBytes, layout, fileSize) {
    var hdr = headerBytes;
    var segs = [], off = 0;
    for (var i = 0; i < layout.length; i++) {
      var b = layout[i];
      if (b.type === 'mdat') {
        var hb;
        if (b.hdr === 16) {
          hb = new Uint8Array(16);
          hb[0] = 0; hb[1] = 0; hb[2] = 0; hb[3] = 1;
          hb[4] = 0x6d; hb[5] = 0x64; hb[6] = 0x61; hb[7] = 0x74; // mdat
          var sz = BigInt(Math.round(b.size));
          for (var k = 0; k < 8; k++) hb[8 + k] = Number((sz >> BigInt(56 - 8 * k)) & 0xFFn);
        } else {
          hb = new Uint8Array(8);
          hb[0] = (b.size >>> 24) & 255; hb[1] = (b.size >>> 16) & 255; hb[2] = (b.size >>> 8) & 255; hb[3] = b.size & 255;
          hb[4] = 0x6d; hb[5] = 0x64; hb[6] = 0x61; hb[7] = 0x74;
        }
        segs.push({ start: b.start, end: b.start + hb.length, bytes: hb });
        continue;
      }
      segs.push({ start: b.start, end: b.start + b.size, bytes: hdr.subarray(off, off + b.size) });
      off += b.size;
    }
    function byteAt(pos) {
      for (var i = 0; i < segs.length; i++) {
        var s = segs[i];
        if (pos >= s.start && pos < s.end) return s.bytes[pos - s.start];
      }
      return 0;
    }
    function readRange(a, b) {
      if (a === undefined) a = 0;
      if (b === undefined) b = fileSize;
      var len = Math.max(0, Math.min(b, fileSize) - a);
      var out = new Uint8Array(len);
      for (var i = 0; i < segs.length; i++) {
        var s = segs[i];
        var lo = Math.max(a, s.start), hi = Math.min(a + len, s.end);
        if (hi > lo) out.set(s.bytes.subarray(lo - s.start, hi - s.start), lo - a);
      }
      return out;
    }
    return new Proxy({}, {
      get: function (_, prop) {
        if (prop === 'length') return fileSize;
        if (prop === 'slice' || prop === 'subarray') return readRange;
        if (prop === 'byteLength') return fileSize;
        var n = Number(prop);
        if (prop !== '' && !isNaN(n)) return byteAt(n);
        return undefined;
      }
    });
  }

  window.DecoyPlan = { plan: patch, makeView: makeView, GHOST: GHOST };
})();
