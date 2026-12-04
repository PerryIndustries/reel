// Stored text: each file's caption, story line and comments are written once and kept in item_text, keyed by
// the file. Every later post of that file reuses them (comments get new authors, times and order), so the local
// model is only asked about a file that has no stored text yet: new uploads. A post's text belongs to its
// first file.
//
// On first start, the bank is filled from what the model already wrote for earlier posts. Text that is only
// lines from the style file's ready-made pool is not kept, so those files get model-written text once.
import { getSetting, setSetting, tx } from './db.js';
import { loadStyle, normT, refused } from './writer.js';

const MIN_WRITTEN = 3; // a post's comments are kept when at least this many are not pool lines
const MAX_COMMENTS = 20;

const parse = (s, d) => { try { const v = JSON.parse(s); return v ?? d; } catch { return d; } };

// The stored text of file `key`: { caption, story, comments: [] }, null when there is none.
export function bankOf(db, key) {
  if (!key) return null;
  const r = db.prepare('SELECT caption, story, comments FROM item_text WHERE key = ?').get(String(key));
  if (!r) return null;
  const comments = parse(r.comments, []);
  return { caption: r.caption || '', story: r.story || '', comments: Array.isArray(comments) ? comments : [] };
}

// Stores the given parts for file `key` (caption, story, comments); parts left out keep what is stored.
export function saveBank(db, key, parts, now = Date.now()) {
  if (!key) return;
  const c = parts.caption != null && String(parts.caption).trim() ? String(parts.caption) : null;
  const s = parts.story != null && String(parts.story).trim() ? String(parts.story) : null;
  const m = Array.isArray(parts.comments) && parts.comments.length ? JSON.stringify(parts.comments.slice(0, MAX_COMMENTS)) : null;
  if (c == null && s == null && m == null) return;
  db.prepare(`INSERT INTO item_text(key, caption, story, comments, at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET caption = COALESCE(excluded.caption, caption), story = COALESCE(excluded.story, story),
    comments = COALESCE(excluded.comments, comments), at = excluded.at`).run(String(key), c, s, m, now);
}

// Fills the bank from earlier posts, newest first, without asking the model. Never overwrites stored text.
// Returns how many files got something.
export function backfill(ctx, now = Date.now()) {
  const { db } = ctx;
  const pool = (loadStyle(ctx, now) || {}).pool || {};
  const setOf = (l) => new Set((l || []).map(normT));
  const poolCap = setOf(pool.captions); const poolStory = setOf(pool.stories); const poolCom = setOf(pool.comments);
  const ok = (t, poolSet) => { const k = normT(t); return !!k && !poolSet.has(k) && !refused(t); };

  const byPost = new Map();
  for (const c of db.prepare('SELECT post, text FROM comments WHERE mine = 0 AND owner_reply = 0 ORDER BY at, id').all()) {
    if (!byPost.has(c.post)) byPost.set(c.post, []);
    byPost.get(c.post).push(c.text);
  }
  const found = new Map(); // key -> { caption, story, comments, score }
  const posts = db.prepare("SELECT id, items, kind, caption, story_text FROM posts WHERE status IN ('live','down') ORDER BY COALESCE(up_at, due_at) DESC, id").all();
  for (const p of posts) {
    const key = parse(p.items, [])[0];
    if (!key) continue;
    if (!found.has(key)) found.set(key, { caption: null, story: null, comments: null, score: 0 });
    const f = found.get(key);
    if (p.kind === 'story') {
      if (!f.story && ok(p.story_text, poolStory)) f.story = p.story_text;
      continue;
    }
    if (!f.caption && ok(p.caption, poolCap)) f.caption = p.caption;
    const texts = byPost.get(p.id) || [];
    const score = texts.filter((t) => ok(t, poolCom)).length;
    if (score >= MIN_WRITTEN && score > f.score) { f.score = score; f.comments = texts.filter((t) => !refused(t)); }
  }
  let n = 0;
  tx(db, () => {
    for (const [key, f] of found) {
      if (!f.caption && !f.story && !f.comments) continue;
      const have = bankOf(db, key) || {};
      saveBank(db, key, { caption: have.caption ? null : f.caption, story: have.story ? null : f.story, comments: have.comments?.length ? null : f.comments }, now);
      n++;
    }
  });
  return n;
}

export function start(ctx) {
  if (getSetting(ctx.db, 'textBankFilled', false)) return;
  const n = backfill(ctx);
  setSetting(ctx.db, 'textBankFilled', true);
  ctx.log('info', `textbank: stored text for ${n} files from earlier posts`);
}
