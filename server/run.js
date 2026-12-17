// Supervisor: keeps `node main.js` running.
// - restarts it when it exits, waiting 2 s doubling to 60 s (reset after 10 min up)
// - every 2 min checks `git rev-parse HEAD` of the checkout and restarts it when HEAD moved
// - every minute asks the engine for /reel/api/status; 3 misses in a row (no answer in 10 s) = hung, so it is
//   stopped and restarted like a crash (a frozen engine keeps its port but answers nothing, and never exits)
// - runs the engine above normal priority, so renders and other busy programs on the PC cannot starve the feed
//   (its ffmpeg children still start at normal priority)
// - refuses to start a second copy when the engine port already listens
// - logs to <data>/logs/supervisor.log
//   node server/run.js
import net from 'node:net';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './lib/config.js';
import { makeLog } from './lib/log.js';

const MIN_BACKOFF = 2000;
const MAX_BACKOFF = 60_000;
const RESET_AFTER = 10 * 60_000;
const HEAD_EVERY = 2 * 60_000;
const PROBE_EVERY = 60_000;
const PROBE_TIMEOUT = 10_000;
const PROBE_GRACE = 3 * 60_000;
const PROBE_STRIKES = 3;

// One watchdog look. Returns the new miss count and whether to stop the engine as hung.
// A fresh engine gets a grace period (startup work), and an answer of any kind resets the count.
export function watchdogStep(misses, answered, upMs, { grace = PROBE_GRACE, strikes = PROBE_STRIKES } = {}) {
  if (upMs < grace) return { misses: 0, hung: false };
  if (answered) return { misses: 0, hung: false };
  const n = misses + 1;
  return n >= strikes ? { misses: 0, hung: true } : { misses: n, hung: false };
}

// Whether the engine answers GET /reel/api/status within timeoutMs (any HTTP status counts as an answer).
export function probeStatus(port, host = '127.0.0.1', timeoutMs = PROBE_TIMEOUT) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const req = http.get({ host, port, path: '/reel/api/status', timeout: timeoutMs, agent: false }, (res) => {
      res.resume();
      done(true);
    });
    req.on('timeout', () => { req.destroy(); done(false); });
    req.on('error', () => done(false));
  });
}

// Wait before the next restart, given the previous wait (0 = none yet) and how long the child ran.
export function computeBackoff(prevMs, upMs) {
  if (!prevMs || upMs >= RESET_AFTER) return MIN_BACKOFF;
  return Math.min(prevMs * 2, MAX_BACKOFF);
}

// Stops the engine and everything it started (ffmpeg, rclone). On Windows child.kill() is TerminateProcess on
// the engine alone, so its children would survive; taskkill /T takes the whole tree.
export function stopChild(child, platform = process.platform, spawn_ = spawnSync) {
  if (!child) return;
  if (platform === 'win32' && child.pid) {
    spawn_('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 });
    return;
  }
  child.kill();
}

// Whether a HEAD change touched the supervisor itself (it never reloads its own code, so it must replace itself).
export function needsSelfRestart(changedFiles) {
  return (changedFiles ?? []).some((f) => /(^|\/)server\/run\.js$/.test(String(f).split(String.fromCharCode(92)).join("/")));
}

// Puts the engine one step above normal priority. Returns true when it was set.
export function raisePriority(pid, setPriority = os.setPriority) {
  try {
    setPriority(pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
    return true;
  } catch {
    return false;
  }
}

export function portListening(port, host = '127.0.0.1', timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function gitHead(repoDir) {
  try {
    return execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).trim() || null;
  } catch {
    return null;
  }
}

function changedBetween(repoDir, a, b) {
  if (!a || !b) return [];
  try {
    return execFileSync('git', ['-C', repoDir, 'diff', '--name-only', a, b], {
      encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function supervise() {
  const cfg = loadConfig(process.env);
  if (cfg.port && await portListening(cfg.port)) {
    console.log(`reel-engine already running on 127.0.0.1:${cfg.port}; not starting another`);
    process.exit(0);
  }
  const log = makeLog(cfg.logDir, { name: 'supervisor.log' });
  const mainPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'main.js');
  let child = null;
  let startedAt = 0;
  let backoff = 0;
  let restartNow = false;
  let stopping = false;
  let selfRestart = false;
  let head = gitHead(cfg.repoDir);

  const pipeLines = (stream, level) => {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
      buf += d;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const l of lines) if (l) log(level, `[engine] ${l}`);
    });
  };

  function handOver() {
    // the engine is gone and its port is free: hand over to a fresh copy of this supervisor
    log('info', 'run.js changed; starting a fresh supervisor');
    try {
      spawn(process.execPath, [fileURLToPath(import.meta.url)], {
        cwd: process.cwd(), env: process.env, detached: true, stdio: 'ignore', windowsHide: true,
      }).unref();
    } catch (e) {
      log('error', `could not start a fresh supervisor: ${e.message}`);
    }
    process.exit(0);
  }

  function launch() {
    if (stopping) return;
    startedAt = Date.now();
    misses = 0;
    child = spawn(process.execPath, [mainPath], {
      env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const raised = child.pid ? raisePriority(child.pid) : false;
    log('info', `engine started pid=${child.pid} head=${head ?? 'unknown'} priority=${raised ? 'above-normal' : 'normal'}`);
    pipeLines(child.stdout, 'out');
    pipeLines(child.stderr, 'err');
    child.on('error', (e) => log('error', `engine spawn error: ${e.message}`));
    child.on('exit', (code, signal) => {
      child = null;
      if (stopping) return;
      const up = Date.now() - startedAt;
      if (selfRestart) { handOver(); return; }
      if (restartNow) {
        restartNow = false;
        backoff = 0;
        log('info', 'engine stopped for update; starting the new code');
        launch();
        return;
      }
      backoff = computeBackoff(backoff, up);
      log('warn', `engine exited code=${code} signal=${signal} after ${Math.round(up / 1000)}s; restart in ${backoff / 1000}s`);
      setTimeout(launch, backoff);
    });
  }

  setInterval(() => {
    const h = gitHead(cfg.repoDir);
    if (!h || h === head) return;
    log('info', `HEAD moved ${head ?? 'unknown'} -> ${h}; restarting engine`);
    const changed = changedBetween(cfg.repoDir, head, h);
    head = h;
    if (needsSelfRestart(changed)) selfRestart = true;
    if (child) { restartNow = true; stopChild(child); }
    else if (selfRestart) handOver();
  }, HEAD_EVERY);

  let misses = 0;
  let probing = false;
  setInterval(async () => {
    if (!child || probing || stopping || !cfg.port) return;
    probing = true;
    const watched = child;
    try {
      const answered = await probeStatus(cfg.port);
      if (child !== watched) return;
      const r = watchdogStep(misses, answered, Date.now() - startedAt);
      if (!answered && !r.hung) log('warn', `engine did not answer /reel/api/status within ${PROBE_TIMEOUT / 1000}s (${r.misses}/${PROBE_STRIKES})`);
      misses = r.misses;
      if (r.hung) {
        log('error', `engine pid=${watched.pid} hung (${PROBE_STRIKES} status checks unanswered); stopping it to restart`);
        stopChild(watched);
      }
    } finally {
      probing = false;
    }
  }, PROBE_EVERY);

  const shutdown = () => {
    stopping = true;
    log('info', 'supervisor stopping');
    if (child) stopChild(child);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  log('info', `supervisor started pid=${process.pid} port=${cfg.port} data=${cfg.dataDir}`);
  launch();
}

function isMain() {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isMain()) await supervise();
