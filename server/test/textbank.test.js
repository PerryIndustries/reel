// Stored text: a file's caption, story line and comments, filled once from earlier posts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempEnv, removeTempDir } from './helpers.js';
import { loadConfig } from '../lib/config.js';
import { openDb, getSetting } from '../lib/db.js';
import * as bank from '../lib/textbank.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'writer-style.json');
const STYLE = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const T = Date.UTC(2026, 11, 4, 12, 0, 0);
const H = 3600_000;

function makeCtx(t) {
  const env = tempEnv();
  env.REEL_STYLE = path.join(env.REEL_DATA, 'style.json');
  fs.copyFileSync(FIXTURE, env.REEL_STYLE);
  const cfg = loadConfig(env);
  const db = openDb(cfg.dbPath);
  const logs = [];
  const ctx = { cfg, db, log: (lvl, msg) => logs.push(msg), logs, state: {}, ticks: [], hooks: { gone: [] } };
  t.after(() => { try { db.close(); } catch { /* closed */ } removeTempDir(env.REEL_DATA); });
  return ctx;
}

let n = 0;
function addPost(ctx, { items, kind = 'post', status = 'down', upAt, caption = '', story = '', comments = [] }) {
  const id = `p${++n}`;
  ctx.db.prepare('INSERT INTO posts(id, acct, items, kind, status, due_at, up_at, caption, story_text, seed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)')
    .run(id, 'a1', JSON.stringify(items), kind, status, upAt, upAt, caption, story, upAt);
  comments.forEach((c, k) => ctx.db.prepare('INSERT INTO comments(post, author, text, at, owner_reply, mine) VALUES (?, ?, ?, ?, 0, 0)').run(id, 'fan', c, upAt + k));
  return id;
}

const pool = STYLE.pool.comments;
const written = (tag) => [`${tag} one`, `${tag} two`, `${tag} three`, `${tag} four`];

test('saveBank keeps parts it is not given, and bankOf reads them back', (t) => {
  const ctx = makeCtx(t);
  assert.equal(bank.bankOf(ctx.db, 'k1'), null);
  bank.saveBank(ctx.db, 'k1', { caption: 'cap', comments: ['a', 'b'] }, T);
  bank.saveBank(ctx.db, 'k1', { story: 'st' }, T);
  assert.deepEqual(bank.bankOf(ctx.db, 'k1'), { caption: 'cap', story: 'st', comments: ['a', 'b'] });
});

test('backfill takes the post with the most model-written comments and skips pool-only text', (t) => {
  const ctx = makeCtx(t);
  // k1: an older post with 4 written comments, a newer one with 3 written + pool lines: the 4 win
  addPost(ctx, { items: ['k1', 'k9'], upAt: T - 5 * H, caption: 'old cap', comments: written('old') });
  addPost(ctx, { items: ['k1'], upAt: T - H, caption: 'new cap', comments: [...written('new').slice(0, 3), pool[0], pool[1]] });
  // k2: only pool comments and a pool caption -> nothing kept, the model writes it once later
  addPost(ctx, { items: ['k2'], upAt: T - H, caption: STYLE.pool.captions[0], comments: pool.slice(0, 6) });
  // k3: a story line
  addPost(ctx, { items: ['k3'], kind: 'story', upAt: T - H, story: 'come say hi' });
  // a queued post is not text that was shown
  addPost(ctx, { items: ['k4'], status: 'queued', upAt: T, caption: 'queued cap', comments: written('q') });
  bank.backfill(ctx, T);
  const k1 = bank.bankOf(ctx.db, 'k1');
  assert.equal(k1.caption, 'new cap', 'the newest real caption');
  assert.deepEqual(k1.comments, written('old'));
  assert.equal(bank.bankOf(ctx.db, 'k9'), null, 'text belongs to the first file of a post');
  assert.equal(bank.bankOf(ctx.db, 'k2'), null);
  assert.equal(bank.bankOf(ctx.db, 'k3').story, 'come say hi');
  assert.equal(bank.bankOf(ctx.db, 'k4'), null);
});

test('backfill never overwrites stored text, and start runs it only once', (t) => {
  const ctx = makeCtx(t);
  bank.saveBank(ctx.db, 'k1', { caption: 'mine' }, T);
  addPost(ctx, { items: ['k1'], upAt: T - H, caption: 'other', comments: written('x') });
  bank.start(ctx);
  assert.equal(bank.bankOf(ctx.db, 'k1').caption, 'mine');
  assert.deepEqual(bank.bankOf(ctx.db, 'k1').comments, written('x'));
  assert.equal(getSetting(ctx.db, 'textBankFilled', false), true);
  addPost(ctx, { items: ['k2'], upAt: T - H, caption: 'later', comments: written('y') });
  bank.start(ctx);
  assert.equal(bank.bankOf(ctx.db, 'k2'), null, 'second start does nothing');
});

test('on a tie in written comments the newest post wins', (t) => {
  const ctx = makeCtx(t);
  addPost(ctx, { items: ['k1'], upAt: T - 5 * H, caption: 'c', comments: written('old') });
  addPost(ctx, { items: ['k1'], upAt: T - H, caption: 'c', comments: written('new') });
  bank.backfill(ctx, T);
  assert.deepEqual(bank.bankOf(ctx.db, 'k1').comments, written('new'));
});
