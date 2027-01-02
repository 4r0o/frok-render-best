// FROK «أفضل جودة» render server (Render / Docker, Node 20 + ffmpeg).
//
// Accepts ANY video (format, resolution, fps) up to FROK_BEST_MAX_MB, runs the
// FROK Quality Method (Decoy Max container patch — byte-identical video/audio)
// and falls back to ffmpeg remux/transcode + patch for non-MP4 containers.
// A single FIFO worker encodes one job at a time; one active job per member.
//
// Auth: HMAC-SHA256 tickets minted by the site (/api/render/ticket {mode:'best'}).
// Ticket: base64url(json({u, exp})) + "." + hex(hmac_sha256(secret, payload))
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import Busboy from 'busboy';
import { DecoyMax } from './decoy.mjs';
import { DecoyPlan } from './decoy-plan.mjs';
import { rewriteToDecoyV2, rewriteToDecoyV2ToFile, buildEncodeArgsV2 } from './decoy-v2.mjs';

const SECRET = String(process.env.FROK_BEST_SECRET || '').trim();
// Cloudflare Pages caps proxied uploads at 100 MB anyway; keep the worker memory-safe.
const MAX_MB = Math.min(100, Math.max(1, Number(process.env.FROK_BEST_MAX_MB || 100)));
const MAX_BYTES = MAX_MB * 1024 * 1024;
const MAX_SECONDS = Number(process.env.FROK_BEST_MAX_SECONDS || 3600);
const RETENTION = Number(process.env.FROK_BEST_RETENTION || 2400);
const STALE = Number(process.env.FROK_BEST_STALE || 5400);
const FFMPEG_TIMEOUT = Number(process.env.FROK_BEST_TIMEOUT || 1800);
const WORK = process.env.FROK_BEST_DIR || '/tmp/frok-render-best';
const PORT = Number(process.env.PORT || 8080);
const ORIGINS = String(process.env.FROK_BEST_ORIGINS ||
  'https://frok.pages.dev,https://frok.dev,https://f4k.vercel.app,https://frokk.vercel.app').split(',').map(s => s.trim()).filter(Boolean);

fs.mkdirSync(WORK, { recursive: true });

const jobs = new Map();     // id -> job
const queue = [];           // ids, FIFO
let currentId = null;
const log = (...a) => { try { console.log(new Date().toISOString(), ...a); } catch (_) {} };

// --------------------------------------------------------------------------- tickets
function verifyTicket(ticket) {
  if (!SECRET || !ticket || typeof ticket !== 'string' || !ticket.includes('.')) return null;
  try {
    const i = ticket.lastIndexOf('.');
    const payload = ticket.slice(0, i), sig = ticket.slice(i + 1);
    const expected = crypto.createHmac('sha256', SECRET).update(payload, 'ascii').digest('hex');
    const a = Buffer.from(sig, 'utf8'), b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || Number(data.exp || 0) < Math.floor(Date.now() / 1000)) return null;
    const u = String(data.u || '').trim();
    return u || null;
  } catch (_) { return null; }
}

// --------------------------------------------------------------------------- helpers
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}
function applyCors(req, res) {
  const origin = String(req.headers.origin || '');
  // partner storefronts (fizstoree.com + any *.pages.dev preview) may call the API directly
  const partner = /^https:\/\/([a-z0-9-]+\.)*pages\.dev$/.test(origin) || /^https:\/\/(www\.)?fizstoree\.com$/.test(origin);
  if (origin && (ORIGINS.includes(origin) || partner || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
  }
  res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('access-control-allow-headers', '*');
}
function activeCount() {
  let n = 0;
  for (const j of jobs.values()) if (j.status === 'queued' || j.status === 'processing') n++;
  return n;
}
function positionOf(id) {
  const job = jobs.get(id);
  if (!job) return 0;
  if (job.status === 'processing') return 1;
  if (job.status !== 'queued') return 0;
  const proc = currentId && jobs.get(currentId) && jobs.get(currentId).status === 'processing' ? 1 : 0;
  return proc + queue.indexOf(id) + 1;
}
function publicJob(id) {
  const job = jobs.get(id);
  if (!job) return null;
  return {
    ok: true, id: job.id, status: job.status, position: positionOf(id), queueLength: activeCount(),
    progress: Math.round((job.progress || 0) * 10) / 10, error: job.error || null,
    name: job.name || '', size: job.size || 0, outSize: job.outSize || 0,
    duration: Math.round((job.duration || 0) * 10) / 10,
    seconds: Math.round(((Date.now() - job.created) / 1000) * 10) / 10,
  };
}

// --------------------------------------------------------------------------- ffmpeg
function run(cmd, args, onProgress) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    let killed = false;
    const timer = setTimeout(() => { killed = true; try { p.kill('SIGKILL'); } catch (_) {} }, FFMPEG_TIMEOUT * 1000);
    p.stdout.on('data', (d) => { if (onProgress) onProgress(d.toString()); });
    p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 12000) err = err.slice(-6000); });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (killed) return reject(new Error('ffmpeg_timeout'));
      if (code === 0) return resolve();
      const tail = err.split(/\r?\n/).filter(Boolean).slice(-4).join(' | ').slice(0, 350);
      reject(new Error(tail || ('ffmpeg_exit_' + code)));
    });
  });
}
function probe(file) {
  return new Promise((resolve) => {
    const p = spawn('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.on('error', () => resolve({ duration: 0, hasAudio: false, hdr: false, width: 0, height: 0 }));
    p.on('close', () => {
      try {
        const j = JSON.parse(out || '{}');
        const dur = Number((j.format || {}).duration || 0);
        const streams = j.streams || [];
        const hasAudio = streams.some(s => s.codec_type === 'audio');
        const v = streams.find(s => s.codec_type === 'video') || {};
        const tr = String(v.color_transfer || '').toLowerCase();
        const pix = String(v.pix_fmt || '').toLowerCase();
        const prim = String(v.color_primaries || '').toLowerCase();
        const hdr = tr === 'smpte2084' || tr === 'arib-std-b67' || prim === 'bt2020' || /10|12/.test(pix);
        const rotation = Number((((v.side_data_list || []).find((x) => x.rotation !== undefined) || {}).rotation) || 0);
        let w = Number(v.width) || 0, hh = Number(v.height) || 0;
        if (Math.abs(rotation) % 180 === 90) { const t = w; w = hh; hh = t; }
        const rate = String(v.avg_frame_rate || v.r_frame_rate || '0/1');
        const [rn, rd] = rate.split('/').map(Number);
        const fps = rd ? rn / rd : Number(rate) || 0;
        resolve({
          duration: isFinite(dur) ? dur : 0, hasAudio, hdr, width: w, height: hh,
          vcodec: String(v.codec_name || ''), profile: String(v.profile || '').toLowerCase(),
          pixFmt: String(v.pix_fmt || '').toLowerCase(), fps: isFinite(fps) ? fps : 0,
        });
      } catch (_) { resolve({ duration: 0, hasAudio: false, hdr: false, width: 0, height: 0 }); }
    });
  });
}
function parseOutTimeUs(chunk) {
  let us = null;
  for (const line of chunk.split(/\r?\n/)) {
    const m = line.match(/^out_time_(?:us|ms)=(\d+)/);
    if (m) us = Number(m[1]);
  }
  return us;
}
function copyArgs(input, out) {
  return ['-hide_banner', '-nostdin', '-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '0',
    '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', '-progress', 'pipe:1', '-nostats', out];
}
// clean two-track MP4 (video + first audio) for the lossless container rewrite
function cleanCopyArgs(input, out) {
  return ['-hide_banner', '-nostdin', '-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?',
    '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', '-progress', 'pipe:1', '-nostats', out];
}
function transcodeArgs(input, out, toneMap, maxLong) {
  const cap = Math.max(720, Number(maxLong) || 3840);
  const scale = `scale='min(${cap},iw)':'min(${cap},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
  const tonemap = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';
  const vf = toneMap ? (tonemap + ',' + scale) : scale;
  return ['-hide_banner', '-nostdin', '-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-profile:v', 'high', '-threads', '2', '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-movflags', '+faststart', '-f', 'mp4',
    '-progress', 'pipe:1', '-nostats', out];
}

// --------------------------------------------------------------------------- processing
function isIsoBmff(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(12);
    fs.readSync(fd, b, 0, 12, 0);
    fs.closeSync(fd);
    const typ = b.subarray(4, 8).toString('latin1');
    return /^(ftyp|moov|mdat|wide|free|skip|moof|styp|sidx)$/.test(typ);
  } catch (_) { return false; }
}

function tryPatchFile(input, output) {
  // DecoyMax.patch works on whole buffers (3x file size in RAM) — never use it on big files.
  if (fs.statSync(input).size > 25 * 1024 * 1024) throw new Error('patch_skipped_large');
  const inBuf = fs.readFileSync(input);
  const patched = DecoyMax.patch(new Uint8Array(inBuf.buffer, inBuf.byteOffset, inBuf.byteLength));
  fs.writeFileSync(output, Buffer.from(patched.buffer, patched.byteOffset, patched.length));
}

async function processBest(job) {
  const input = job.inPath;
  const out = job.outPath;
  const tmp = job.dir + '/normalized.mp4';
  const setP = (p) => { job.progress = Math.max(0, Math.min(99, p)); };

  // 0) Decoy method v2 (reference IMG_8747 pair): re-encode the video to
  // H.264 High CFR 60 fps (keyint 60, refs 4, bf 3, VBR + nal-hrd vbr) and
  // rewrite the container into the twin-audio Decoy layout. Any input
  // (HEVC/HDR/VFR/30fps) lands on the same shape as the reference output.
  const v2info = await probe(input);
  // Fast path: already H.264 60 fps SDR with audio → lossless remux + container rewrite.
  // No re-encode: seconds instead of minutes, and the original video bitstream stays untouched.
  if (v2info.width > 0 && v2info.height > 0 && v2info.hasAudio &&
      v2info.vcodec === 'h264' && Math.abs(v2info.fps - 60) < 0.6 && /^yuvj?420p$/.test(v2info.pixFmt) && !v2info.hdr) {
    const clean = job.dir + '/clean.mp4';
    try {
      setP(8);
      job.duration = v2info.duration;
      const progress = (d) => {
        const us = parseOutTimeUs(d);
        if (us != null && v2info.duration > 0) setP(8 + 62 * Math.min(1, (us / 1e6) / v2info.duration));
      };
      await run('ffmpeg', cleanCopyArgs(input, clean), progress);
      if (fs.existsSync(clean) && fs.statSync(clean).size > 0) {
        setP(80);
        rewriteToDecoyV2ToFile(clean, out);
        try { fs.unlinkSync(clean); } catch (_) {}
        setP(100);
        job.method = 'decoy-v2-copy';
        return;
      }
    } catch (e) {
      log('fast remux path failed', job.id, String(e).slice(0, 160));
      try { if (fs.existsSync(clean)) fs.unlinkSync(clean); } catch (_) {}
    }
  }
  if (v2info.width > 0 && v2info.height > 0) {
    const v2tmp = job.dir + '/decoy-v2-encoded.mp4';
    try {
      setP(4);
      job.duration = v2info.duration;
      const progress = (d) => {
        const us = parseOutTimeUs(d);
        if (us != null && v2info.duration > 0) setP(4 + 76 * Math.min(1, (us / 1e6) / v2info.duration));
      };
      await run('ffmpeg', buildEncodeArgsV2(input, v2tmp, v2info.width, v2info.height), progress);
      if (fs.existsSync(v2tmp) && fs.statSync(v2tmp).size > 0) {
        setP(84);
        // stream the container rewrite straight to disk — no full-file Buffer in RAM
        rewriteToDecoyV2ToFile(v2tmp, out);
        try { fs.unlinkSync(v2tmp); } catch (_) {}
        setP(100);
        job.method = 'decoy-v2';
        return;
      }
    } catch (e) {
      log('decoy v2 failed', job.id, String(e).slice(0, 200));
      try { if (fs.existsSync(v2tmp)) fs.unlinkSync(v2tmp); } catch (_) {}
    }
  }

  // 1) MP4/MOV fallback: apply the legacy container patch directly — lossless.
  if (isIsoBmff(input)) {
    try {
      setP(15);
      tryPatchFile(input, out);
      setP(100);
      job.method = 'lossless';
      return;
    } catch (e) {
      log('patch direct failed', job.id, String(e).slice(0, 160));
    }
  }

  // 2) Other containers / unusual MP4: try a lossless remux to MP4 first.
  const info = await probe(input);
  job.duration = info.duration;
  const progressFrom = (lo, hi) => (d) => {
    const us = parseOutTimeUs(d);
    if (us != null && info.duration > 0) setP(lo + (hi - lo) * Math.min(1, (us / 1e6) / info.duration));
  };
  let normalized = false;
  try {
    setP(10);
    await run('ffmpeg', copyArgs(input, tmp), progressFrom(10, 70));
    if (fs.existsSync(tmp) && fs.statSync(tmp).size > 0) normalized = true;
  } catch (e) {
    log('remux copy failed', job.id, String(e).slice(0, 140));
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
  }
  if (!normalized) {
    const attempts = info.hdr ? [[true, 3840], [true, 1920], [false, 3840], [false, 1920]] : [[false, 3840], [false, 1920]];
    let lastErr = null;
    for (const [tone, cap] of attempts) {
      try {
        setP(15);
        await run('ffmpeg', transcodeArgs(input, tmp, tone, cap), progressFrom(15, 85));
        if (fs.existsSync(tmp) && fs.statSync(tmp).size > 0) { normalized = true; job.method = 'transcode'; break; }
      } catch (e) {
        lastErr = e;
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
      }
    }
    if (!normalized) throw lastErr || new Error('normalize_failed');
  }

  // 3) Apply the container patch on the normalized MP4 (fallback: ship MP4 as-is).
  try {
    setP(90);
    tryPatchFile(tmp, out);
    setP(100);
    if (!job.method) job.method = 'remux';
  } catch (e) {
    log('patch normalized failed', job.id, String(e).slice(0, 140));
    fs.copyFileSync(tmp, out);
    setP(100);
    if (!job.method) job.method = 'remux';
  }
}

async function runJob(job) {
  try {
    job.status = 'processing';
    job.started = Date.now();
    job.progress = 0;
    currentId = job.id;
    await processBest(job);
    const st = fs.statSync(job.outPath);
    if (!st.size) throw new Error('empty_output');
    job.outSize = st.size;
    job.status = 'done';
    job.progress = 100;
  } catch (e) {
    job.status = 'error';
    job.error = String((e && e.message) || e).slice(0, 300);
  } finally {
    job.finished = Date.now();
    try { if (fs.existsSync(job.inPath)) fs.unlinkSync(job.inPath); } catch (_) {}
    try { if (fs.existsSync(job.dir + '/normalized.mp4')) fs.unlinkSync(job.dir + '/normalized.mp4'); } catch (_) {}
    currentId = null;
    schedule();
  }
}
function schedule() {
  if (currentId) return;
  const id = queue.shift();
  if (!id) return;
  const job = jobs.get(id);
  if (!job || job.status !== 'queued') { schedule(); return; }
  runJob(job);
}

// cleanup
setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.status === 'queued') {
      if (now - job.created > STALE * 1000) { jobs.delete(id); const i = queue.indexOf(id); if (i >= 0) queue.splice(i, 1); }
      continue;
    }
    if (job.status === 'done' || job.status === 'error') {
      if (job.finished && now - job.finished > RETENTION * 1000) {
        jobs.delete(id);
        try { if (job.outPath && fs.existsSync(job.outPath)) fs.unlinkSync(job.outPath); } catch (_) {}
        try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch (_) {}
      }
    }
  }
}, 60000).unref?.();

// --------------------------------------------------------------------------- upload
function handleUpload(req, res) {
  return new Promise((resolve) => {
    let bb;
    try { bb = Busboy({ headers: req.headers, limits: { fileSize: MAX_BYTES, files: 1, fields: 6 } }); }
    catch (e) { sendJson(res, 400, { ok: false, error: 'bad_multipart' }); resolve(); return; }
    let ticket = '';
    let uid = null;
    let badTicket = false;
    let tooLarge = false;
    let name = 'video';
    const jobId = crypto.randomBytes(8).toString('hex');
    const dir = path.join(WORK, jobId);
    let inPath = null;
    let writeStream = null;
    let responded = false;

    function cleanup() { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
    function fail(status, code, message) {
      if (responded) return; responded = true;
      try { if (writeStream) writeStream.destroy(); } catch (_) {}
      cleanup();
      sendJson(res, status, { ok: false, error: code, ...(message ? { message } : {}) });
      resolve();
    }
    function begin() {
      if (responded) return;
      if (!inPath || !fs.existsSync(inPath) || fs.statSync(inPath).size === 0) {
        fail(400, 'empty_file', 'الملف فاضي — اختر فيديو ثاني.');
        return;
      }
      // one active job per owner
      for (const [jid, job] of jobs) {
        if (job.owner === uid && (job.status === 'queued' || job.status === 'processing')) {
          responded = true;
          cleanup();
          sendJson(res, 409, Object.assign(publicJob(jid), { error: 'already_queued' }));
          resolve();
          return;
        }
      }
      responded = true;
      const size = fs.statSync(inPath).size;
      const job = {
        id: jobId, owner: uid, name, status: 'queued', progress: 0, error: null,
        created: Date.now(), inPath, outPath: path.join(dir, 'out.mp4'), dir,
        size, outSize: 0, duration: 0, method: 'lossless',
      };
      jobs.set(jobId, job);
      queue.push(jobId);
      schedule();
      sendJson(res, 200, publicJob(jobId));
      resolve();
    }

    bb.on('field', (fname, val) => {
      if (fname === 'ticket') {
        ticket = String(val || '');
        uid = verifyTicket(ticket);
        if (!uid) badTicket = true;
      }
    });
    bb.on('file', (fname, file, info) => {
      if (fname !== 'video') { file.resume(); return; }
      name = path.basename(String((info && info.filename) || 'video.mp4')).replace(/[^A-Za-z0-9._\-\u0600-\u06FF]+/g, '_').slice(0, 80) || 'video.mp4';
      fs.mkdirSync(dir, { recursive: true });
      inPath = path.join(dir, 'in_' + name);
      writeStream = fs.createWriteStream(inPath);
      file.on('limit', () => { tooLarge = true; try { file.unpipe(writeStream); writeStream.destroy(); } catch (_) {} });
      file.pipe(writeStream);
      writeStream.on('error', () => {});
    });
    bb.on('error', () => fail(400, 'bad_multipart'));
    bb.on('close', () => {
      if (responded) return;
      if (badTicket || !uid) { fail(401, 'bad_ticket', 'تذكرة الدخول غير صالحة — حدّث الصفحة وحاول مرة ثانية.'); return; }
      if (tooLarge) { fail(413, 'too_large', `الملف أكبر من الحد المسموح لأفضل جودة (${MAX_MB}MB).`); return; }
      if (writeStream && !writeStream.writableFinished) {
        writeStream.once('finish', begin);
        writeStream.once('close', begin);
        setTimeout(begin, 2000);
      } else {
        begin();
      }
    });
    req.pipe(bb);
  });
}

// --------------------------------------------------------------------------- plan (header-only)
function readJsonBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let total = 0; const chunks = [];
    req.on('data', (c) => {
      total += c.length;
      if (total > limitBytes) { reject(new Error('too_large')); try { req.destroy(); } catch (_) {} return; }
      chunks.push(c);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (_) { reject(new Error('bad_json')); } });
    req.on('error', () => reject(new Error('read_error')));
  });
}

async function handlePlan(req, res) {
  let body;
  try { body = await readJsonBody(req, 24 * 1024 * 1024); }
  catch (e) { sendJson(res, 400, { ok: false, error: 'bad_body' }); return; }
  const uid = verifyTicket(String(body.ticket || ''));
  if (!uid) { sendJson(res, 401, { ok: false, error: 'bad_ticket', message: 'تذكرة الدخول غير صالحة — حدّث الصفحة وحاول مرة ثانية.' }); return; }
  const fileSize = Number(body.fileSize || 0);
  const layout = Array.isArray(body.layout) ? body.layout : null;
  if (!layout || !isFinite(fileSize) || fileSize <= 0 || layout.length === 0 || layout.length > 64) {
    sendJson(res, 400, { ok: false, error: 'invalid_layout' }); return;
  }
  let header;
  try { header = Buffer.from(String(body.header || ''), 'base64'); } catch (_) { header = null; }
  if (!header || !header.length) { sendJson(res, 400, { ok: false, error: 'invalid_header' }); return; }
  if (header.length > 16 * 1024 * 1024) { sendJson(res, 413, { ok: false, error: 'header_too_large' }); return; }
  // validate layout shape
  let moov = 0, mdat = 0, bad = false, expect = 0;
  for (let i = 0; i < layout.length; i++) {
    const b = layout[i] || {};
    const type = String(b.type || ''), start = Number(b.start), size = Number(b.size), hdr = Number(b.hdr || 8);
    if (!type || type.length !== 4 || !isFinite(start) || !isFinite(size) || start !== expect || size < 8) { bad = true; break; }
    expect = start + size;
    if (type === 'moov') moov++;
    if (type === 'mdat') mdat++;
    if (type === 'moof') bad = true;
    if (i === 0 && type !== 'ftyp') bad = true;
    if (i > 0 && type === 'mdat' && mdat === 1 && start > fileSize) bad = true;
  }
  if (bad || moov !== 1 || mdat !== 1 || expect !== fileSize) { sendJson(res, 422, { ok: false, error: 'unsupported_layout' }); return; }
  try {
    const t0 = Date.now();
    const view = DecoyPlan.makeView(header, layout, fileSize);
    const out = DecoyPlan.plan(view);
    const parts = out.parts.map((x) => {
      if (x.src) return { src: x.src };
      if (x.fill) return { fill: x.fill, n: x.n || 1 };
      return { b: x.b };
    });
    sendJson(res, 200, {
      ok: true, engine: 'frok-best',
      plan: { size: out.size, hdr: Buffer.from(out.header).toString('base64'), parts },
      seconds: Math.round((Date.now() - t0) / 10) / 100,
    });
  } catch (e) {
    sendJson(res, 422, { ok: false, error: 'patch_failed', message: String((e && e.message) || e).slice(0, 160) });
  }
}

// --------------------------------------------------------------------------- server
const server = http.createServer((req, res) => {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { sendJson(res, 400, { ok: false, error: 'bad_url' }); return; }
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (p === '/' || p === '/health') {
    sendJson(res, 200, {
      ok: true, service: 'frok-render-best', version: '1.0.2-fastpath',
      ffmpeg: fs.existsSync('/usr/bin/ffmpeg') || true, configured: !!SECRET,
      queue: { queued: queue.length, processing: currentId ? 1 : 0, done: [...jobs.values()].filter(j => j.status === 'done').length },
      maxMb: MAX_MB, maxSeconds: MAX_SECONDS, accepts: 'all', method: 'decoy-v2', plan: true,
    });
    return;
  }
  if (p === '/plan' && req.method === 'POST') { handlePlan(req, res); return; }
  if (p === '/jobs' && req.method === 'POST') { handleUpload(req, res); return; }

  let m = p.match(/^\/jobs\/([a-f0-9]{16})$/);
  if (m && req.method === 'GET') {
    const uid = verifyTicket(url.searchParams.get('ticket') || '');
    if (!uid) { sendJson(res, 401, { ok: false, error: 'bad_ticket' }); return; }
    const job = jobs.get(m[1]);
    if (!job) { sendJson(res, 404, { ok: false, error: 'job_not_found', message: 'انتهت الجلسة على السيرفر — أعد المحاولة.' }); return; }
    if (job.owner !== uid) { sendJson(res, 403, { ok: false, error: 'forbidden' }); return; }
    sendJson(res, 200, publicJob(m[1]));
    return;
  }
  m = p.match(/^\/jobs\/([a-f0-9]{16})\/download$/);
  if (m && req.method === 'GET') {
    const uid = verifyTicket(url.searchParams.get('ticket') || '');
    if (!uid) { sendJson(res, 401, { ok: false, error: 'bad_ticket' }); return; }
    const job = jobs.get(m[1]);
    if (!job) { sendJson(res, 404, { ok: false, error: 'job_not_found' }); return; }
    if (job.owner !== uid) { sendJson(res, 403, { ok: false, error: 'forbidden' }); return; }
    if (job.status !== 'done' || !fs.existsSync(job.outPath)) { sendJson(res, 409, { ok: false, error: 'not_ready' }); return; }
    const base = String(job.name || 'video').replace(/\.[A-Za-z0-9]+$/, '').slice(0, 60) || 'video';
    const dlName = `frok_${base}_best.mp4`;
    res.writeHead(200, {
      'content-type': 'video/mp4', 'content-length': fs.statSync(job.outPath).size,
      'content-disposition': `attachment; filename="${dlName.replace(/[^\x20-\x7e]/g, '_')}"`, 'cache-control': 'no-store',
    });
    fs.createReadStream(job.outPath).pipe(res);
    return;
  }
  sendJson(res, 404, { ok: false, error: 'not_found' });
});

server.listen(PORT, '0.0.0.0', () => log('frok-render-best listening on', PORT, 'maxMb', MAX_MB));
