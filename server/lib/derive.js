// Derivative queue: turns mirrored source files into the small files the phone streams.
// One ffmpeg/ffprobe process at a time, lowest priority, writes to <dir>.tmp then renames.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ensureColumn } from './db.js';

export const CLIP = Object.freeze({ maxKeep: 180, min: 15, max: 60, count: 3 });
// The opening: a small copy of a video's first few seconds (open.mp4) that the phone plays at once while the full file
// loads under it. Videos shorter than minDur don't get one (the full file is small already). Old videos get theirs from
// the backfill, a few per tick once the main queue is empty, so the PC stays usable.
export const OPENING = Object.freeze({ secs: 4, minDur: 6, kbps: 400, perTick: 4 });

const DAY = 24 * 3600_000;
const TICK_MS = 20_000;
const BUDGET_MS = 15_000;
const PHOTO_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.gif']);

export function slug(key) {
  return String(key).replace(/[#:]/g, '_');
}

export function derivedPaths(ctx, key) {
  const dir = path.join(ctx.cfg.derivedDir, slug(key));
  return {
    dir,
    thumb: path.join(dir, 'thumb.jpg'),
    full: path.join(dir, 'full.jpg'),
    video: path.join(dir, 'video.mp4'),
    poster: path.join(dir, 'poster.jpg'),
    open: path.join(dir, 'open.mp4'),
  };
}

// ---- one process at a time ----------------------------------------------------------------

let chain = Promise.resolve();
function serial(fn) {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

// Runs argv (array) -> {code, stdout, stderr}. Lowest priority right after spawn.
function run(argv) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: `${e.message}\n` });
      return;
    }
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* already gone */ }
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => resolve({ code: -1, stdout: '', stderr: `${e.message}\n` }));
    child.on('close', (code) => resolve({
      code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
    }));
  });
}

const ffmpeg = (ctx, args) => serial(() => run([...ctx.cfg.ffmpeg, '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]));
const ffprobe = (ctx, args) => serial(() => run([...ctx.cfg.ffprobe, '-v', 'error', ...args]));

function firstLine(r) {
  const line = (r.stderr || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  return line || `exit code ${r.code}`;
}

async function probeDims(ctx, file) {
  const r = await ffprobe(ctx, ['-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', file]);
  if (r.code !== 0) throw new Error(firstLine(r));
  let j;
  try { j = JSON.parse(r.stdout); } catch { throw new Error('ffprobe gave no JSON'); }
  const s = j.streams?.[0];
  if (!s?.width || !s?.height) throw new Error('no video stream');
  const dur = Number(j.format?.duration);
  return { w: s.width, h: s.height, dur: Number.isFinite(dur) ? dur : null };
}

// ---- schema + picking ---------------------------------------------------------------------

const prepared = new WeakSet();
function ensureCols(ctx) {
  if (prepared.has(ctx.db)) return;
  ensureColumn(ctx.db, 'items', 'clip_start', 'REAL');
  ensureColumn(ctx.db, 'items', 'clip_dur', 'REAL');
  // NULL = not looked at yet, 1 = open.mp4 made, 0 = none (too short, or it could not be made)
  ensureColumn(ctx.db, 'items', 'opening', 'INT');
  prepared.add(ctx.db);
}

function sourceFile(ctx, item) {
  let rel = item.path;
  if (item.parent) {
    const p = ctx.db.prepare('SELECT path FROM items WHERE key = ?').get(item.parent);
    rel = p?.path ?? item.path;
  }
  return rel ? path.join(ctx.cfg.sourceDir, rel) : null;
}

// Next item to derive, or null. Skips items whose source is not on disk yet.
export function pickNext(ctx, now) {
  ensureCols(ctx);
  const rows = ctx.db.prepare(
    `SELECT * FROM items WHERE derived = 0 AND gone = 0 AND (err IS NULL OR err_at < ?)
     ORDER BY added_at ASC, parent IS NULL ASC, key ASC`,
  ).all(now - DAY);
  for (const row of rows) {
    const src = sourceFile(ctx, row);
    if (src && fs.existsSync(src)) return row;
  }
  return null;
}

function kindOf(item) {
  if (item.kind === 'photo' || item.kind === 'video') return item.kind;
  return PHOTO_EXT.has(path.extname(item.path || '').toLowerCase()) ? 'photo' : 'video';
}

// ---- processing ---------------------------------------------------------------------------

function freshTmp(dir) {
  const tmp = `${dir}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  return tmp;
}

function publish(tmp, dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
}

const PHOTO_FIT = (n) => `scale='min(${n},iw)':'min(${n},ih)':force_original_aspect_ratio=decrease`;

// ffmpeg argv tail (after the ffmpeg base flags) for one photo output. iPhone HEICs open in
// ffmpeg 8 as a "Tile Grid" stream group, which ffmpeg wires into its own complex graph, so -vf
// conflicts with it: grids go through -filter_complex on group 0 instead.
export function photoArgs(src, grid, fit, q, out) {
  const head = ['-i', src, '-frames:v', '1'];
  const tail = ['-q:v', String(q), '-threads', '2', out];
  return grid
    ? [...head, '-filter_complex', `[0:g:0]${fit}[o]`, '-map', '[o]', ...tail]
    : [...head, '-vf', fit, ...tail];
}

async function isTileGrid(ctx, src) {
  const r = await ffprobe(ctx, ['-show_entries', 'stream_group=type', '-of', 'json', src]);
  if (r.code !== 0) return false;
  try {
    return (JSON.parse(r.stdout).stream_groups || []).some((g) => g.type === 'Tile Grid');
  } catch { return false; }
}

// ---- zoom copy: a sharper photo made the first time the phone zooms in --------------------------------------
// full.jpg is 1080 px, about a phone screen, so zooming into it only blurs. zoom.jpg (up to 2560 px) is cut from
// the source on first request and kept next to the other files. It runs outside the derive queue (a video
// encode there can take minutes) and one request per photo at a time. Anything that can't be made answers with
// full.jpg instead, so the phone always gets a picture.
export const ZOOM_PX = 2560;
const zooming = new Map();
export function zoomFile(ctx, s) {
  const row = ctx.db.prepare("SELECT * FROM items WHERE kind = 'photo' AND replace(replace(key, '#', '_'), ':', '_') = ?").get(s);
  if (!row) return Promise.resolve(null);
  const p = derivedPaths(ctx, row.key);
  const zoom = path.join(p.dir, 'zoom.jpg');
  if (fs.existsSync(zoom)) return Promise.resolve(zoom);
  if (zooming.has(row.key)) return zooming.get(row.key);
  const job = (async () => {
    const src = sourceFile(ctx, row);
    if (!src || !fs.existsSync(src) || !fs.existsSync(p.dir)) return fs.existsSync(p.full) ? p.full : null;
    const tmp = path.join(p.dir, 'zoom.tmp.jpg');
    const ff = (args) => run([...ctx.cfg.ffmpeg, '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]);
    const probe = await run([...ctx.cfg.ffprobe, '-v', 'error', '-show_entries', 'stream_group=type', '-of', 'json', src]);
    let grid = false;
    try { grid = probe.code === 0 && (JSON.parse(probe.stdout).stream_groups || []).some((g) => g.type === 'Tile Grid'); } catch { /* plain photo */ }
    const r = await ff(photoArgs(src, grid, PHOTO_FIT(ZOOM_PX), 3, tmp));
    if (r.code !== 0 || !fs.existsSync(tmp)) {
      fs.rmSync(tmp, { force: true });
      ctx.log('warn', `zoom copy of ${row.key} failed: ${firstLine(r)}`);
      return fs.existsSync(p.full) ? p.full : null;
    }
    fs.renameSync(tmp, zoom);
    return zoom;
  })().finally(() => zooming.delete(row.key));
  zooming.set(row.key, job);
  return job;
}

async function derivePhoto(ctx, item, src, dir) {
  const tmp = freshTmp(dir);
  try {
    const full = path.join(tmp, 'full.jpg');
    const thumb = path.join(tmp, 'thumb.jpg');
    const grid = await isTileGrid(ctx, src);
    let r = await ffmpeg(ctx, photoArgs(src, grid, PHOTO_FIT(1080), 3, full));
    if (r.code !== 0) throw new Error(firstLine(r));
    r = await ffmpeg(ctx, grid ? photoArgs(src, true, PHOTO_FIT(480), 5, thumb) : photoArgs(full, false, PHOTO_FIT(480), 5, thumb));
    if (r.code !== 0) throw new Error(firstLine(r));
    const d = await probeDims(ctx, full);
    publish(tmp, dir);
    ctx.db.prepare('UPDATE items SET derived = 1, err = NULL, err_at = NULL, w = ?, h = ?, kind = ? WHERE key = ?')
      .run(d.w, d.h, 'photo', item.key);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

// open.mp4 from a finished video.mp4: the same picture size (so it lines up exactly over the full file), a low bitrate,
// a keyframe every second, faststart. -> true when made.
async function makeOpening(ctx, video, out) {
  const kb = `${OPENING.kbps}k`;
  const enc = (v) => ffmpeg(ctx, [
    '-t', String(OPENING.secs), '-i', video, '-map', '0:v:0', '-map', '0:a:0?', ...v, '-b:v', kb, '-maxrate', kb, '-bufsize', kb,
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k', '-ac', '2', '-movflags', '+faststart', '-threads', '2', '-f', 'mp4', '-y', out,
  ]);
  let r = await enc(['-c:v', 'h264_nvenc', '-preset', 'p5', '-profile:v', 'high', '-rc', 'vbr', '-g', '25']);
  if (r.code !== 0) r = await enc(['-c:v', 'libx264', '-profile:v', 'high', '-g', '25']);
  if (r.code !== 0) { fs.rmSync(out, { force: true }); return false; }
  return true;
}

const VIDEO_VF = "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2";

// A video that is already what the phone plays (H.264 4:2:0 in an mp4/mov, at most 1280x720 with even sides, not rotated,
// starting at 0, at most 2 Mbps, about the most the encoder itself writes, so files stay as light on the phone's link)
// keeps its picture as it is: it is only repackaged (faststart, sound made AAC). ~1.7 s instead of ~9 s for a 2.5 min
// video, and the graphics card stays free. Keyframe spacing matches the encoder's (~8 s), so the phone plays both alike.
// Anything else is re-encoded as before.
export const COPY = Object.freeze({ maxW: 1280, maxH: 720, maxKbps: 2000, profiles: ['High', 'Main', 'Constrained Baseline'] });

// -> true when src's picture can be kept as it is (see COPY).
export async function copyable(ctx, src) {
  const r = await ffprobe(ctx, ['-select_streams', 'v:0', '-show_entries',
    'stream=codec_name,profile,pix_fmt,width,height,bit_rate:stream_tags=rotate:stream_side_data=rotation:format=format_name,bit_rate,start_time',
    '-of', 'json', src]);
  if (r.code !== 0) return false;
  let j;
  try { j = JSON.parse(r.stdout); } catch { return false; }
  const s = j.streams?.[0];
  const f = j.format || {};
  if (!s || s.codec_name !== 'h264' || s.pix_fmt !== 'yuv420p' || !COPY.profiles.includes(s.profile)) return false;
  if (!(s.width <= COPY.maxW && s.height <= COPY.maxH) || s.width % 2 || s.height % 2) return false;
  if (!/(^|,)(mov|mp4)(,|$)/.test(String(f.format_name || ''))) return false;
  if (Math.abs(Number(f.start_time) || 0) > 0.05) return false;
  const rot = [s.tags?.rotate, ...(s.side_data_list || []).map((d) => d.rotation)].filter((x) => x != null);
  if (rot.some((x) => Number(x) % 360 !== 0)) return false;
  const bps = Number(s.bit_rate) || Number(f.bit_rate);
  return Number.isFinite(bps) && bps > 0 && bps <= COPY.maxKbps * 1000;
}

// The last keyframe at or before t (seconds), or null. A clip whose picture is kept must start on one, or it would
// start with a stretch of pictures the phone cannot show.
export async function keyframeAtOrBefore(ctx, src, t) {
  const from = Math.max(0, t - 20);
  const r = await ffprobe(ctx, ['-read_intervals', `${from}%${t + 0.05}`, '-select_streams', 'v:0', '-skip_frame', 'nokey',
    '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', src]);
  if (r.code !== 0) return null;
  const ks = r.stdout.split(/\r?\n/).map((x) => parseFloat(x)).filter((x) => Number.isFinite(x) && x <= t + 0.05);
  return ks.length ? Math.max(0, Math.max(...ks)) : null;
}

async function deriveVideo(ctx, item, src, dir) {
  const tmp = freshTmp(dir);
  try {
    const video = path.join(tmp, 'video.mp4');
    const poster = path.join(tmp, 'poster.jpg');
    const thumb = path.join(tmp, 'thumb.jpg');
    const isClip = !!(item.parent && item.clip_dur);
    const cutAt = (start) => (isClip ? ['-ss', String(start), '-t', String(item.clip_dur)] : []);
    const enc = (cut, v) => ffmpeg(ctx, [
      ...cut, '-i', src, '-map', '0:v:0', '-map', '0:a:0?', ...v,
      '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', '-threads', '2', '-y', video,
    ]);
    let r = { code: -1, stderr: '' };
    let kept = false;
    let clipStart = item.clip_start ?? 0;
    if (await copyable(ctx, src)) {
      // a clip moves back to the keyframe before its start (a few seconds at most) and keeps its length
      const k = isClip ? await keyframeAtOrBefore(ctx, src, clipStart) : 0;
      if (k != null) {
        r = await enc(cutAt(k), ['-c:v', 'copy']);
        kept = r.code === 0;
        if (kept) clipStart = k;
      }
    }
    // Otherwise the graphics card encodes (much faster); the CPU is the fallback when NVENC is missing or fails.
    const reenc = ['-pix_fmt', 'yuv420p', '-vf', VIDEO_VF];
    if (!kept) r = await enc(cutAt(clipStart), ['-c:v', 'h264_nvenc', '-preset', 'p5', '-profile:v', 'high', '-rc', 'vbr', '-cq', '26', '-b:v', '0', ...reenc]);
    if (!kept && r.code !== 0) r = await enc(cutAt(clipStart), ['-c:v', 'libx264', '-profile:v', 'high', '-crf', '24', ...reenc]);
    if (r.code !== 0) throw new Error(firstLine(r));
    const d = await probeDims(ctx, video);
    const at = d.dur != null && d.dur > 1.5 ? '1' : '0';
    r = await ffmpeg(ctx, ['-ss', at, '-i', video, '-frames:v', '1', '-q:v', '3', '-threads', '2', poster]);
    if (r.code !== 0) throw new Error(firstLine(r));
    r = await ffmpeg(ctx, ['-i', poster, '-frames:v', '1', '-vf', PHOTO_FIT(480), '-q:v', '5', '-threads', '2', thumb]);
    if (r.code !== 0) throw new Error(firstLine(r));
    // an opening that fails is not a failed video: the phone just plays the full file as before
    const opening = d.dur != null && d.dur >= OPENING.minDur && await makeOpening(ctx, video, path.join(tmp, 'open.mp4')) ? 1 : 0;
    publish(tmp, dir);
    ctx.db.prepare(`UPDATE items SET derived = 1, err = NULL, err_at = NULL, w = ?, h = ?, dur = ?, kind = ?, opening = ?,
      clip_start = CASE WHEN parent IS NULL THEN clip_start ELSE ? END WHERE key = ?`)
      .run(d.w, d.h, d.dur, 'video', opening, clipStart, item.key);
    return { kept };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

// Random non-overlapping [start, len] windows, each CLIP.min..CLIP.max seconds, inside `dur`.
function pickWindows(dur, rand) {
  const lens = [];
  for (let i = 0; i < CLIP.count; i++) lens.push(Math.round(CLIP.min + rand() * (CLIP.max - CLIP.min)));
  const total = lens.reduce((a, b) => a + b, 0);
  const free = Math.max(0, dur - total);
  const offs = lens.map(() => rand() * free).sort((a, b) => a - b);
  let before = 0;
  return lens.map((len, i) => {
    const start = Math.floor((offs[i] + before) * 10) / 10;
    before += len;
    return { start, len };
  });
}

function splitVideo(ctx, item, dur, now) {
  const windows = pickWindows(dur, ctx.rand);
  const ins = ctx.db.prepare(
    `INSERT OR IGNORE INTO items (key, path, folder, kind, parent, acct, derived, gone, added_at, clip_start, clip_dur)
     VALUES (?, ?, ?, 'video', ?, NULL, 0, 0, ?, ?, ?)`,
  );
  ctx.db.exec('BEGIN');
  try {
    // clips keep their video's place in line (and its "new" age), not the back of the queue
    const addedAt = item.added_at ?? now;
    windows.forEach((w, i) => ins.run(`${item.key}#c${i + 1}`, item.path, item.folder ?? null, item.key, addedAt, w.start, w.len));
    ctx.db.prepare("UPDATE items SET derived = 1, err = 'split', err_at = NULL, dur = ? WHERE key = ?").run(dur, item.key);
    ctx.db.exec('COMMIT');
  } catch (e) {
    if (ctx.db.isTransaction) ctx.db.exec('ROLLBACK');
    throw e;
  }
}

// -> 'ok' | 'err' | 'split'
export async function deriveOne(ctx, item, now) {
  ensureCols(ctx);
  item = ctx.db.prepare('SELECT * FROM items WHERE key = ?').get(item.key) ?? item;
  const src = sourceFile(ctx, item);
  const { dir } = derivedPaths(ctx, item.key);
  try {
    if (!src || !fs.existsSync(src)) throw new Error('source file missing');
    if (kindOf(item) === 'photo') {
      await derivePhoto(ctx, item, src, dir);
      markOk(ctx, now);
      ready(ctx, now);
      return 'ok';
    }
    if (!item.parent) {
      const p = await ffprobe(ctx, ['-show_entries', 'format=duration', '-of', 'json', src]);
      if (p.code !== 0) throw new Error(firstLine(p));
      const dur = Number(JSON.parse(p.stdout || '{}').format?.duration);
      if (!Number.isFinite(dur)) throw new Error('unreadable video duration');
      if (dur > CLIP.maxKeep) {
        splitVideo(ctx, item, dur, now);
        return 'split';
      }
    }
    const { kept } = await deriveVideo(ctx, item, src, dir);
    markOk(ctx, now);
    ctx.state.derive.kept = (ctx.state.derive.kept ?? 0) + (kept ? 1 : 0);
    ready(ctx, now);
    return 'ok';
  } catch (e) {
    const msg = String(e.message || e).slice(0, 500);
    ctx.db.prepare('UPDATE items SET err = ?, err_at = ? WHERE key = ?').run(msg, now, item.key);
    ctx.log('error', `derive ${item.key} failed: ${msg}`);
    ctx.state.derive = { ...ctx.state.derive, lastErr: { key: item.key, msg, at: now }, lastErrAt: now };
    return 'err';
  }
}

// The backfill: openings for videos derived before openings existed, `limit` at a time, newest first.
export async function backfillOpenings(ctx, limit = OPENING.perTick) {
  ensureCols(ctx);
  const rows = ctx.db.prepare(
    `SELECT key, dur FROM items WHERE kind = 'video' AND derived = 1 AND err IS NULL AND gone = 0 AND opening IS NULL
     ORDER BY added_at DESC, key ASC LIMIT ?`,
  ).all(limit);
  const set = ctx.db.prepare('UPDATE items SET opening = ? WHERE key = ?');
  let made = 0;
  for (const it of rows) {
    const p = derivedPaths(ctx, it.key);
    let ok = false;
    if (it.dur != null && it.dur >= OPENING.minDur && fs.existsSync(p.video)) {
      const part = path.join(p.dir, 'open.part.mp4');
      ok = await makeOpening(ctx, p.video, part);
      if (ok) { try { fs.renameSync(part, p.open); } catch { fs.rmSync(part, { force: true }); ok = false; } }
    }
    set.run(ok ? 1 : 0, it.key);
    if (ok) made++;
  }
  return { tried: rows.length, made };
}

function markOk(ctx, now) {
  ctx.state.derive = { lastErr: null, lastErrAt: ctx.state.derive?.lastErrAt ?? null, lastOkAt: now, kept: ctx.state.derive?.kept };
}

// A file just became postable: ctx.hooks.ready functions run (accounts gives it an account at once, so the feed can show
// it now rather than at the next 10-minute round). A failing hook never fails the derive.
function ready(ctx, now) {
  for (const fn of ctx.hooks?.ready ?? []) {
    try { fn(now); } catch (e) { ctx.log('error', `ready hook failed: ${e.message}`, { stack: e.stack }); }
  }
}

async function tick(ctx) {
  const t0 = Date.now();
  while (Date.now() - t0 < BUDGET_MS) {
    const item = pickNext(ctx, Date.now());
    if (!item) return backfillOpenings(ctx);
    await deriveOne(ctx, item, Date.now());
  }
}

export function start(ctx) {
  ensureCols(ctx);
  ctx.ticks.push({ name: 'derive', everyMs: TICK_MS, fn: () => tick(ctx) });
}
