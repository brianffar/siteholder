/* siteholder-promo: Cloudflare Worker for the Siteholder promo pool.

   Public (no login, each person has a private 24-character link):
     /promo/<token>                    the promo page (stream, feedback, downloads)
     /promo/<token>/data               page data as JSON
     /promo/<token>/stream/<track>     MP3 stream (supports seeking)
     /promo/<token>/play               POST, counts a listen
     /promo/<token>/feedback           POST, saves feedback and unlocks downloads
     /promo/<token>/dl/<track>/<fmt>   WAV or MP3 download, signed link that expires
     /promo/<token>/unsubscribe        GET page, POST unsubscribes (also one-click from mail apps)
     /promo/art/<release>              release artwork for emails and pages
     /promo/hooks/brevo/<HOOK_SECRET>  Brevo email events (delivered, opened, bounced...)
   Admin (behind the Cloudflare Access rule on /admin/*):
     /admin/api/promo/...              campaigns, uploads, recipients, test and send

   Bindings: DB (D1 "siteholder-promo"), PROMO (private R2 bucket "siteholder-promo").
   Secrets: BREVO_KEY, SHEET_URL, SHEET_SECRET, LINK_SECRET, HOOK_SECRET, POSTAL_ADDRESS. Never in this repo.
   Vars: SITE, FROM_EMAIL, FROM_NAME. Local testing only: DEV, FAKE_MAIL, FAKE_SHEET, FAKE_SHEET_JSON.

   Labels: each campaign is Siteholder (sh) or Dojostudio (dj, Billy's label). Both send from FROM_EMAIL.
   Siteholder uses column D of the promo list, Dojostudio column H. An unsubscribe changes only that label's
   column; a bounce marks both, since the address is dead for both. */

import PAGE from './promo-page.html';
import { renderEmail, renderOptin } from './email.js';

const enc = new TextEncoder();
const iso = () => new Date().toISOString();
const TOKEN = /^[A-Za-z0-9_-]{24}$/;
const EMAIL = /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/;
const KEY = /^(masters\/c\d+\/t\d+\.(wav|mp3)|art\/r\d+\.(jpg|png|webp))$/;
const PART = 20 * 1024 * 1024;
const LABELS = {
  sh: { key: 'sh', name: 'Siteholder Records', short: 'Siteholder', col: 'D', field: 'status' },
  dj: { key: 'dj', name: 'Dojostudio', short: 'Dojostudio', col: 'H', field: 'dojo' }
};
const labelOf = (k) => LABELS[k] || LABELS.sh;

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const page = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer' } });
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function b64url(buf) { let s = ''; for (const x of new Uint8Array(buf)) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function newToken() { const b = new Uint8Array(18); crypto.getRandomValues(b); return b64url(b); }
async function hmac(env, msg) {
  if (!env.LINK_SECRET) fail(503, 'LINK_SECRET is not set');
  const k = await crypto.subtle.importKey('raw', enc.encode(env.LINK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', k, enc.encode(msg))).slice(0, 32);
}
function same(a, b) { a = String(a || ''); b = String(b || ''); if (a.length !== b.length || !a.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
const site = (env) => (env.SITE || 'https://siteholderrecords.com').replace(/\/$/, '');
const full = (t) => t.title + (t.mix ? ' (' + t.mix + ')' : '');
const one = async (env, sql, ...a) => env.DB.prepare(sql).bind(...a).first();
const all = async (env, sql, ...a) => (await env.DB.prepare(sql).bind(...a).all()).results;
const run = async (env, sql, ...a) => env.DB.prepare(sql).bind(...a).run();

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    try {
      if (p.startsWith('/admin/api/promo')) return await admin(req, env, ctx, url);
      if (p.startsWith('/promo/hooks/brevo/')) return await brevoHook(req, env, ctx, p.slice('/promo/hooks/brevo/'.length));
      let m = p.match(/^\/promo\/optin\/([A-Za-z0-9_-]{24})\/(yes|no)$/);
      if (m) return await optinAnswer(req, env, ctx, m[1], m[2]);
      m = p.match(/^\/promo\/art\/(\d+)$/);
      if (m) return await artwork(env, +m[1]);
      m = p.match(/^\/promo\/([A-Za-z0-9_-]{24})(?:\/(.*))?$/);
      if (m) return await recipient(req, env, ctx, url, m[1], m[2] || '');
      return page(notice('Link not found', 'This promo link doesn’t exist. Check the link in your email, or write to ' + esc(env.FROM_EMAIL || 'info@siteholderrecords.com') + '.'), 404);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e && e.stack || e);
      return json({ error: 'Something went wrong: ' + (e && e.message || e) }, 500);
    }
  },
  async scheduled(_ev, env, ctx) {
    ctx.waitUntil((async () => {
      await run(env, "UPDATE campaigns SET status='sending', updated_at=? WHERE status='scheduled' AND scheduled_at <= ?", iso(), iso());
      await run(env, "UPDATE sends SET status='failed', error='Interrupted while sending. Use Retry failed.' WHERE status='sending' AND is_test=0 AND claimed_at < ?", new Date(Date.now() - 15 * 60e3).toISOString());
      await run(env, "UPDATE optin_sends SET status='failed', error='Interrupted while sending. Use Retry failed.' WHERE status='sending' AND is_test=0 AND claimed_at < ?", new Date(Date.now() - 15 * 60e3).toISOString());
      await processQueue(env, 40).catch((e) => console.error('promo queue', e && e.message));
      await processOptin(env, 40).catch((e) => console.error('opt-in queue', e && e.message));
      await flushSheetWrites(env);
    })());
  }
};

/* ---------------- the Google Sheet (Siteholder Promo List 2026, Contacts tab) ---------------- */

async function sheetRows(env) {
  let rows, v2 = true, v3 = true;
  if (env.FAKE_SHEET === '1') rows = JSON.parse(env.FAKE_SHEET_JSON || '[]');
  else {
    if (!env.SHEET_URL || !env.SHEET_SECRET) fail(503, 'The promo list Sheet isn’t connected yet (SHEET_URL / SHEET_SECRET).');
    const r = await fetch(env.SHEET_URL + '?action=list&secret=' + encodeURIComponent(env.SHEET_SECRET), { redirect: 'follow' });
    const j = await r.json().catch(() => ({ ok: false, error: 'The Sheet script didn’t return JSON (HTTP ' + r.status + ').' }));
    if (!j.ok) fail(502, 'Couldn’t read the promo list Sheet: ' + (j.error || 'unknown error'));
    rows = j.rows;
    v2 = j.version >= 2; v3 = j.version >= 3;
  }
  const seen = new Set(), out = [];
  for (const r of rows || []) {
    const email = String(r.email || '').trim().toLowerCase();
    if (!EMAIL.test(email) || seen.has(email)) continue;
    seen.add(email);
    out.push({ email, first: String(r.first || '').trim(), last: String(r.last || '').trim(), status: String(r.status || '').trim(), dojo: String(r.dojo || '').trim() });
  }
  out.v2 = v2; out.v3 = v3;
  return out;
}
const isOptedIn = (label) => (r) => String(r[labelOf(label).field] || '').toLowerCase() === 'opted in';
/* The Sheet script only returns column H (Dojostudio) from version 2 on. */
function needsH(rows, label) {
  if (labelOf(label).key === 'dj' && !rows.v2) fail(502, 'The promo list script needs its update before it can read column H (Dojostudio). See apps-script/promo-list.gs.');
}

async function syncRecipients(env, rows) {
  const stmt = rows.v2
    ? env.DB.prepare("INSERT INTO recipients (email, first_name, last_name, sheet_status, dojo_status, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET first_name=excluded.first_name, last_name=excluded.last_name, sheet_status=excluded.sheet_status, dojo_status=excluded.dojo_status, updated_at=excluded.updated_at")
    : env.DB.prepare("INSERT INTO recipients (email, first_name, last_name, sheet_status, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET first_name=excluded.first_name, last_name=excluded.last_name, sheet_status=excluded.sheet_status, updated_at=excluded.updated_at");
  const now = iso();
  for (let i = 0; i < rows.length; i += 50) await env.DB.batch(rows.slice(i, i + 50).map((r) => rows.v2 ? stmt.bind(r.email, r.first, r.last, r.status, r.dojo, now) : stmt.bind(r.email, r.first, r.last, r.status, now)));
}

/* cols: 'D' (Siteholder), 'H' (Dojostudio), or both for a bounce */
async function queueSheetWrite(env, ctx, email, status, reason, cols = ['D']) {
  for (const col of cols) {
    await run(env, 'INSERT INTO sheet_writes (email, status, col, reason) VALUES (?, ?, ?, ?)', email, status, col, reason);
    await run(env, 'UPDATE recipients SET ' + (col === 'H' ? 'dojo_status' : 'sheet_status') + '=?, updated_at=? WHERE email=?', status, iso(), email);
  }
  if (ctx) ctx.waitUntil(flushSheetWrites(env));
}

async function flushSheetWrites(env) {
  const list = await all(env, 'SELECT * FROM sheet_writes WHERE done_at IS NULL ORDER BY id LIMIT 20');
  for (const w of list) {
    try {
      if (env.FAKE_SHEET !== '1') {
        if (!env.SHEET_URL || !env.SHEET_SECRET) throw new Error('Sheet not connected');
        const r = await fetch(env.SHEET_URL, { method: 'POST', redirect: 'follow', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(w.col === 'H'
          ? { secret: env.SHEET_SECRET, action: 'set', column: 'H', email: w.email, status: w.status }
          : { secret: env.SHEET_SECRET, action: 'status', email: w.email, status: w.status }) });
        const j = await r.json().catch(() => ({ ok: false, error: 'HTTP ' + r.status }));
        if (!j.ok) throw new Error(j.error || 'failed');
      }
      await run(env, 'UPDATE sheet_writes SET done_at=?, error=NULL WHERE id=?', iso(), w.id);
    } catch (e) {
      await run(env, 'UPDATE sheet_writes SET error=? WHERE id=?', String(e.message || e).slice(0, 300), w.id);
    }
  }
}

/* ---------------- email (Brevo) ---------------- */

async function sendMail(env, m) {
  if (env.FAKE_MAIL === '1') {
    await run(env, 'INSERT INTO outbox (to_email, subject, html, headers) VALUES (?, ?, ?, ?)', m.to, m.subject, m.html, JSON.stringify(Object.assign({ 'X-Test-From-Name': m.fromName || env.FROM_NAME || 'Siteholder Records' }, m.headers || {})));
    return 'fake-' + crypto.randomUUID();
  }
  if (!env.BREVO_KEY) fail(503, 'Brevo isn’t connected yet (BREVO_KEY).');
  const from = m.fromName || env.FROM_NAME || 'Siteholder Records';
  const body = {
    sender: { name: from, email: env.FROM_EMAIL || 'info@siteholderrecords.com' },
    replyTo: { name: from, email: env.FROM_EMAIL || 'info@siteholderrecords.com' },
    to: [m.name ? { email: m.to, name: m.name } : { email: m.to }],
    subject: m.subject, htmlContent: m.html, textContent: m.text, headers: m.headers, tags: m.tags
  };
  const r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': env.BREVO_KEY, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Brevo ' + r.status + ': ' + (j.message || j.code || 'send failed'));
  return j.messageId || '';
}

async function campaignContext(env, id) {
  const c = await one(env, 'SELECT * FROM campaigns WHERE id=?', id);
  if (!c) fail(404, 'Campaign not found');
  const release = await one(env, 'SELECT * FROM releases WHERE id=?', c.release_id);
  const tracks = await all(env, 'SELECT * FROM tracks WHERE release_id=? ORDER BY pos, id', c.release_id);
  return { c, release, tracks };
}
function artUrl(env, release) {
  if (release.artwork_key) return site(env) + '/promo/art/' + release.id;
  if (release.artwork_url) return /^https?:/.test(release.artwork_url) ? release.artwork_url : site(env) + '/' + release.artwork_url.replace(/^\//, '');
  return '';
}

function buildMail(env, ctx, send) {
  const link = site(env) + '/promo/' + send.token, unsub = link + '/unsubscribe', lab = labelOf(ctx.c.label);
  const { subject, html, text } = renderEmail({
    label: lab.key, logo: site(env) + '/images/dojostudio-logo.png', site: site(env), subject: ctx.c.subject, message: ctx.c.message, first: send.first_name,
    release: ctx.release, tracks: ctx.tracks, art: artUrl(env, ctx.release), link, unsub,
    deadline: ctx.c.deadline, streamOnly: !!ctx.c.stream_only, postal: env.POSTAL_ADDRESS || '', test: !!send.is_test
  });
  return {
    to: send.email, name: send.first_name || undefined, fromName: lab.key === 'dj' ? lab.name : undefined, subject, html, text,
    headers: { 'List-Unsubscribe': '<' + unsub + '>, <mailto:' + (env.FROM_EMAIL || 'info@siteholderrecords.com') + '?subject=unsubscribe>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', 'X-Mailin-custom': send.token },
    tags: ['promo', 'campaign-' + ctx.c.id, 'label-' + lab.key].concat(send.is_test ? ['test'] : [])
  };
}

/* Sends up to `limit` queued emails. Rechecks the Sheet first: anyone no longer "Opted In" is skipped. */
async function processQueue(env, limit) {
  const claim = 'claim-' + crypto.randomUUID();
  await run(env, "UPDATE sends SET status='sending', error=?, claimed_at=? WHERE id IN (SELECT s.id FROM sends s JOIN campaigns c ON c.id=s.campaign_id WHERE s.status='queued' AND s.is_test=0 AND c.status='sending' ORDER BY s.id LIMIT ?)", claim, iso(), limit);
  const batch = await all(env, "SELECT s.*, c.label FROM sends s JOIN campaigns c ON c.id=s.campaign_id WHERE s.status='sending' AND s.error=? ORDER BY s.id", claim);
  let sent = 0, skipped = 0, failed = 0;
  if (batch.length) {
    let ok;
    try {
      const rows = await sheetRows(env); await syncRecipients(env, rows);
      if (batch.some((s) => labelOf(s.label).key === 'dj')) needsH(rows, 'dj');
      ok = {}; for (const k in LABELS) ok[k] = new Set(rows.filter(isOptedIn(k)).map((r) => r.email));
    }
    catch (e) { await run(env, "UPDATE sends SET status='queued', error=? WHERE status='sending' AND error=?", 'Waiting: ' + e.message, claim); throw e; }
    const ctxs = new Map();
    for (const s of batch) {
      const lab = labelOf(s.label);
      if (!ok[lab.key].has(s.email.toLowerCase())) { await run(env, "UPDATE sends SET status='skipped', error=? WHERE id=?", 'No longer Opted In' + (lab.key === 'dj' ? ' for Dojostudio' : '') + ' on the promo list', s.id); skipped++; continue; }
      try {
        if (!ctxs.has(s.campaign_id)) ctxs.set(s.campaign_id, await campaignContext(env, s.campaign_id));
        const mid = await sendMail(env, buildMail(env, ctxs.get(s.campaign_id), s));
        await run(env, "UPDATE sends SET status='sent', message_id=?, sent_at=?, error=NULL WHERE id=?", mid, iso(), s.id); sent++;
      } catch (e) {
        await run(env, "UPDATE sends SET status='failed', error=? WHERE id=?", String(e.message || e).slice(0, 300), s.id); failed++;
      }
    }
  }
  await run(env, "UPDATE campaigns SET status='sent', sent_at=COALESCE(sent_at, ?), updated_at=? WHERE status='sending' AND NOT EXISTS (SELECT 1 FROM sends WHERE campaign_id=campaigns.id AND is_test=0 AND status IN ('queued','sending'))", iso(), iso());
  const left = await one(env, "SELECT COUNT(*) n FROM sends s JOIN campaigns c ON c.id=s.campaign_id WHERE s.status IN ('queued','sending') AND s.is_test=0 AND c.status='sending'");
  return { sent, skipped, failed, remaining: left.n };
}

/* ---------------- recipient pages ---------------- */

async function loadToken(env, token) {
  if (!TOKEN.test(token)) return null;
  const send = await one(env, 'SELECT * FROM sends WHERE token=?', token);
  if (!send) return null;
  return Object.assign({ send }, await campaignContext(env, send.campaign_id));
}

async function pageData(env, x) {
  const fb = await one(env, 'SELECT rating, fav_track_id, support, comment, quote_ok FROM feedback WHERE send_id=?', x.send.id);
  const playable = x.tracks.filter((t) => t.mp3_key);
  let downloads = null;
  if (fb && !x.c.stream_only) {
    const exp = Math.floor(Date.now() / 1000) + (x.c.expiry_days || 7) * 86400;
    downloads = [];
    for (const t of x.tracks) {
      const d = { track: t.id };
      for (const fmt of ['wav', 'mp3']) if (t[fmt + '_key']) d[fmt] = '/promo/' + x.send.token + '/dl/' + t.id + '/' + fmt + '?e=' + exp + '&s=' + await hmac(env, [x.send.token, t.id, fmt, exp].join('|'));
      downloads.push(d);
    }
  }
  return {
    first: x.send.first_name || '', test: !!x.send.is_test, label: labelOf(x.c.label).key, labelName: labelOf(x.c.label).name,
    release: { cat: x.release.cat, title: x.release.title, artist: x.release.artist, date: x.release.release_date, art: artUrl(env, x.release) },
    tracks: x.tracks.map((t) => ({ id: t.id, title: t.title, mix: t.mix, playable: !!t.mp3_key })),
    message: x.c.message, deadline: x.c.deadline, streamOnly: !!x.c.stream_only, expiryDays: x.c.expiry_days,
    feedback: fb ? { rating: fb.rating, fav: fb.fav_track_id, support: !!fb.support, comment: fb.comment, quoteOk: !!fb.quote_ok } : null,
    downloads, unsubscribed: !!x.send.unsubscribed_at, playableCount: playable.length,
    contact: env.FROM_EMAIL || 'info@siteholderrecords.com'
  };
}

async function recipient(req, env, ctx, url, token, rest) {
  const x = await loadToken(env, token);
  if (!x) return page(notice('Link not found', 'This promo link doesn’t exist or has been removed. Write to ' + esc(env.FROM_EMAIL || 'info@siteholderrecords.com') + ' if you think that’s a mistake.'), 404);
  const M = req.method, sid = x.send.id, lab = labelOf(x.c.label);
  const touch = () => ctx.waitUntil(run(env, 'UPDATE sends SET visited_at=COALESCE(visited_at, ?), opened_at=COALESCE(opened_at, ?) WHERE id=?', iso(), iso(), sid));

  if (rest === '' && M === 'GET') {
    touch();
    const data = JSON.stringify(await pageData(env, x)).replace(/</g, '\\u003c');
    return page(PAGE.replace('/*__DATA__*/null', data).replace('__LABEL__', lab.key).replace(/__LABELNAME__/g, esc(lab.short)).replace(/__TITLE__/g, esc(x.release.cat + ' · ' + x.release.artist + ' · ' + x.release.title)));
  }
  if (rest === 'data' && M === 'GET') return json(await pageData(env, x));

  let m = rest.match(/^stream\/(\d+)$/);
  if (m && (M === 'GET' || M === 'HEAD')) {
    const t = x.tracks.find((t) => t.id === +m[1]);
    if (!t || !t.mp3_key) fail(404, 'Track not found');
    return serveObject(req, env, t.mp3_key, 'audio/mpeg', null);
  }
  if (rest === 'play' && M === 'POST') {
    const b = await req.json().catch(() => ({}));
    const t = x.tracks.find((t) => t.id === +b.track);
    if (!t) fail(400, 'Unknown track');
    const secs = Math.max(0, Math.min(36000, Math.round(+b.seconds || 0)));
    await run(env, 'INSERT INTO plays (send_id, track_id, seconds) VALUES (?, ?, ?) ON CONFLICT(send_id, track_id) DO UPDATE SET seconds=MAX(seconds, excluded.seconds)', sid, t.id, secs);
    touch();
    return json({ ok: true });
  }
  if (rest === 'feedback' && M === 'POST') {
    const b = await req.json().catch(() => ({}));
    const rating = Math.round(+b.rating);
    if (!(rating >= 1 && rating <= 5)) fail(400, 'Pick a rating from 1 to 5.');
    if (b.support !== true && b.support !== false) fail(400, 'Let us know if you’ll play or support it.');
    const fav = b.fav == null || b.fav === '' ? null : +b.fav;
    if (fav != null && !x.tracks.some((t) => t.id === fav)) fail(400, 'Unknown favourite track');
    const comment = String(b.comment || '').trim().slice(0, 2000);
    await run(env, 'INSERT INTO feedback (send_id, rating, fav_track_id, support, comment, quote_ok) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(send_id) DO UPDATE SET rating=excluded.rating, fav_track_id=excluded.fav_track_id, support=excluded.support, comment=excluded.comment, quote_ok=excluded.quote_ok, updated_at=?',
      sid, rating, fav, b.support ? 1 : 0, comment, b.quoteOk === false ? 0 : 1, iso());
    touch();
    return json(await pageData(env, x));
  }
  m = rest.match(/^dl\/(\d+)\/(wav|mp3)$/);
  if (m && M === 'GET') {
    const t = x.tracks.find((t) => t.id === +m[1]), fmt = m[2], e = +url.searchParams.get('e');
    if (!t || !t[fmt + '_key']) fail(404, 'File not found');
    if (x.c.stream_only) fail(403, 'Downloads aren’t offered for this release.');
    if (!(e > Date.now() / 1000)) return page(notice('Link expired', 'This download link has expired. <a href="/promo/' + token + '">Open your promo page</a> for a fresh one.'), 410);
    if (!same(url.searchParams.get('s'), await hmac(env, [token, t.id, fmt, e].join('|')))) fail(403, 'Invalid download link');
    if (!await one(env, 'SELECT 1 FROM feedback WHERE send_id=?', sid)) fail(403, 'Leave feedback first to unlock downloads.');
    ctx.waitUntil(run(env, 'INSERT INTO downloads (send_id, track_id, fmt) VALUES (?, ?, ?)', sid, t.id, fmt));
    const name = (x.release.cat + ' - ' + x.release.artist + ' - ' + full(t)).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() + '.' + fmt;
    return serveObject(req, env, t[fmt + '_key'], fmt === 'wav' ? 'audio/wav' : 'audio/mpeg', name);
  }
  if (rest === 'unsubscribe') {
    if (M === 'POST') {
      if (!x.send.unsubscribed_at) {
        await run(env, 'UPDATE sends SET unsubscribed_at=? WHERE id=?', iso(), sid);
        await run(env, 'INSERT INTO events (send_id, type, detail) VALUES (?, ?, ?)', sid, 'unsubscribed', 'link');
        if (!x.send.is_test) await queueSheetWrite(env, ctx, x.send.email, 'Opted Out', 'Unsubscribe link, campaign ' + x.c.id, [lab.col]);
      }
      return page(notice('You’re unsubscribed', 'You won’t get any more ' + lab.short + ' promos. Changed your mind? Write to ' + esc(env.FROM_EMAIL || 'info@siteholderrecords.com') + '.', lab.name));
    }
    if (x.send.unsubscribed_at) return page(notice('You’re unsubscribed', 'You won’t get any more ' + lab.short + ' promos.', lab.name));
    return page(notice('Stop receiving promos?', 'You’ll stop getting new releases from ' + lab.name + '. You can still listen to this one.<form method="post" style="margin-top:20px"><button class="btn" type="submit">Unsubscribe</button></form>', lab.name));
  }
  fail(404, 'Not found');
}

async function serveObject(req, env, key, type, downloadName) {
  const head = await env.PROMO.head(key);
  if (!head) fail(404, 'File not found');
  const size = head.size, h = new Headers({ 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600', 'x-robots-tag': 'noindex' });
  if (downloadName) h.set('content-disposition', "attachment; filename=\"" + downloadName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '') + "\"; filename*=UTF-8''" + encodeURIComponent(downloadName));
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
  if (m && (m[1] || m[2])) {
    let start, end;
    if (m[1] === '') { start = Math.max(0, size - +m[2]); end = size - 1; } else { start = +m[1]; end = m[2] ? Math.min(+m[2], size - 1) : size - 1; }
    if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'content-range': 'bytes */' + size } });
    h.set('content-range', 'bytes ' + start + '-' + end + '/' + size); h.set('content-length', String(end - start + 1));
    if (req.method === 'HEAD') return new Response(null, { status: 206, headers: h });
    const obj = await env.PROMO.get(key, { range: { offset: start, length: end - start + 1 } });
    return new Response(obj.body, { status: 206, headers: h });
  }
  h.set('content-length', String(size));
  if (req.method === 'HEAD') return new Response(null, { headers: h });
  return new Response((await env.PROMO.get(key)).body, { headers: h });
}

async function artwork(env, id) {
  const r = await one(env, 'SELECT * FROM releases WHERE id=?', id);
  if (!r) fail(404, 'Not found');
  if (r.artwork_key) {
    const o = await env.PROMO.get(r.artwork_key);
    if (o) return new Response(o.body, { headers: { 'content-type': o.httpMetadata && o.httpMetadata.contentType || 'image/jpeg', 'cache-control': 'public, max-age=86400' } });
  }
  if (r.artwork_url) return Response.redirect(artUrl(env, r), 302);
  fail(404, 'No artwork');
}

function notice(title, body, brand = 'Siteholder Records') {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>' + esc(title) + ' · ' + esc(brand) + '</title>' +
    '<style>:root{--bg:#f2f3f4;--ink:#0e0f11;--muted:#5b5f66;--line:#d8dadd}@media(prefers-color-scheme:dark){:root{--bg:#0e0f11;--ink:#f1f2f3;--muted:#9b9fa7;--line:#2b2d32}}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:16px/1.5 "Helvetica Neue",Arial,sans-serif;padding:24px}main{max-width:460px}h1{font-size:26px;margin:0 0 10px}p{color:var(--muted);margin:0}a{color:inherit}.btn{font:inherit;font-weight:600;padding:11px 18px;border:1.5px solid var(--ink);background:var(--ink);color:var(--bg);border-radius:2px;cursor:pointer}</style></head>' +
    '<body><main><p style="font:12px monospace;letter-spacing:.08em;text-transform:uppercase;margin-bottom:14px">' + esc(brand) + '</p><h1>' + esc(title) + '</h1><p>' + body + '</p></main></body></html>';
}

/* ---------------- Brevo events ---------------- */

async function brevoHook(req, env, ctx, secret) {
  if (!env.HOOK_SECRET || !same(secret, env.HOOK_SECRET)) return json({ error: 'forbidden' }, 403);
  if (req.method !== 'POST') return json({ ok: true });
  const body = await req.json().catch(() => null);
  for (const ev of Array.isArray(body) ? body : body ? [body] : []) {
    const type = String(ev.event || '').toLowerCase().replace(/\s+/g, '_');
    const token = ev['X-Mailin-custom'] || ev['x-mailin-custom'] || '';
    const q = 'SELECT s.*, c.label FROM sends s JOIN campaigns c ON c.id=s.campaign_id WHERE ';
    let s = TOKEN.test(token) ? await one(env, q + 's.token=?', token) : null;
    if (!s && ev['message-id']) s = await one(env, q + 's.message_id=?', ev['message-id']);
    if (!s) { const o = await optinByEvent(env, token, ev['message-id']); if (o) { await optinEvent(env, ctx, o, type, ev); continue; } }
    await run(env, 'INSERT INTO events (send_id, type, detail) VALUES (?, ?, ?)', s ? s.id : null, type || 'unknown', JSON.stringify({ email: ev.email, reason: ev.reason, date: ev.date }).slice(0, 500));
    if (!s) continue;
    const at = iso();
    if (type === 'delivered') await run(env, 'UPDATE sends SET delivered_at=COALESCE(delivered_at, ?) WHERE id=?', at, s.id);
    else if (/open|click/.test(type)) await run(env, 'UPDATE sends SET opened_at=COALESCE(opened_at, ?) WHERE id=?', at, s.id);
    else if (/hard_?bounce|invalid_email/.test(type)) {
      await run(env, "UPDATE sends SET status='bounced', error=? WHERE id=?", String(ev.reason || 'Address bounced').slice(0, 300), s.id);
      if (!s.is_test) await queueSheetWrite(env, ctx, s.email, 'Bounced', 'Brevo ' + type, ['D', 'H']);
    } else if (type === 'blocked') {
      await run(env, "UPDATE sends SET status='failed', error=? WHERE id=?", 'Blocked by Brevo: ' + String(ev.reason || '').slice(0, 250), s.id);
      if (!s.is_test) await sheetForBlock(env, ctx, s.email, ev.reason, [labelOf(s.label).col]);
    }
    else if (/spam|complaint|unsubscri/.test(type) && !s.unsubscribed_at) {
      await run(env, 'UPDATE sends SET unsubscribed_at=? WHERE id=?', at, s.id);
      if (!s.is_test) await queueSheetWrite(env, ctx, s.email, 'Opted Out', 'Brevo ' + type, [labelOf(s.label).col]);
    }
  }
  return json({ ok: true });
}

/* ---------------- admin API ---------------- */

async function admin(req, env, ctx, url) {
  if (env.DEV !== '1' && !req.headers.get('cf-access-jwt-assertion')) return json({ error: 'forbidden' }, 403);
  const user = req.headers.get('cf-access-authenticated-user-email') || 'local';
  const parts = url.pathname.replace(/^\/admin\/api\/promo\/?/, '').split('/').filter(Boolean), M = req.method;
  const body = async () => (await req.json().catch(() => null)) || fail(400, 'Expected JSON');

  if (!parts.length && M === 'GET') return json({
    brevo: env.FAKE_MAIL === '1' ? 'fake' : !!env.BREVO_KEY, sheet: env.FAKE_SHEET === '1' ? 'fake' : !!(env.SHEET_URL && env.SHEET_SECRET),
    postal: !!env.POSTAL_ADDRESS, from: env.FROM_EMAIL || 'info@siteholderrecords.com', dev: env.DEV === '1', user,
    pendingSheetWrites: (await one(env, 'SELECT COUNT(*) n FROM sheet_writes WHERE done_at IS NULL')).n
  });

  if (parts[0] === 'recipients' && M === 'GET') {
    const lab = labelOf(url.searchParams.get('label'));
    const rows = await sheetRows(env);
    needsH(rows, lab.key);
    await syncRecipients(env, rows);
    const counts = {};
    rows.forEach((r) => { const k = r[lab.field] || '(blank)'; counts[k] = (counts[k] || 0) + 1; });
    return json({ label: lab.key, column: lab.col, checkedAt: iso(), total: rows.length, counts, optedIn: rows.filter(isOptedIn(lab.key)).map((r) => ({ email: r.email, first: r.first, last: r.last })) });
  }

  if (parts[0] === 'optin') {
    if (!parts[1] && M === 'GET') return json(await optinStatus(env));
    if (parts[1] === 'test' && M === 'POST') return json(await optinTest(env, await body()));
    if (parts[1] === 'send' && M === 'POST') return json(await optinStart(env, ctx, await body()));
    if (parts[1] === 'retry' && M === 'POST') { const r = await run(env, "UPDATE optin_sends SET status='queued', error=NULL WHERE is_test=0 AND status='failed'"); if (r.meta.changes) ctx.waitUntil(processOptin(env, 40).catch(() => {})); return json({ requeued: r.meta.changes }); }
  }

  if (parts[0] === 'artists' && M === 'GET') return json(await all(env, 'SELECT id, name, instagram FROM artists ORDER BY name'));

  if (parts[0] === 'process' && M === 'POST') { const r = await processQueue(env, 25); await processOptin(env, 25); await flushSheetWrites(env); return json(r); }

  if (parts[0] === 'upload') return upload(req, env, url, M, body);

  if (parts[0] === 'campaigns') {
    const id = parts[1] ? +parts[1] : null, action = parts[2] || '';
    if (!id && M === 'GET') return json(await all(env, `SELECT c.id, c.label, c.status, c.subject, c.created_at, c.sent_at, c.scheduled_at, r.cat, r.title, r.artist,
        (SELECT COUNT(*) FROM sends s WHERE s.campaign_id=c.id AND s.is_test=0) recipients,
        (SELECT COUNT(*) FROM sends s JOIN feedback f ON f.send_id=s.id WHERE s.campaign_id=c.id AND s.is_test=0) feedback
      FROM campaigns c JOIN releases r ON r.id=c.release_id ORDER BY COALESCE(c.sent_at, c.scheduled_at, c.created_at) DESC`));
    if (!id && M === 'POST') { const nid = await saveCampaign(env, null, await body(), user); return json(await campaignDetail(env, nid)); }
    if (!id) fail(404, 'Not found');
    if (!action && M === 'GET') return json(await campaignDetail(env, id));
    if (!action && M === 'PUT') { await saveCampaign(env, id, await body(), user); return json(await campaignDetail(env, id)); }
    if (!action && M === 'DELETE') return json(await deleteCampaign(env, id));
    if (action === 'artwork' && M === 'PUT') return json(await saveArtwork(req, env, id));
    if (action === 'test' && M === 'POST') return json(await sendTest(env, id, await body()));
    if (action === 'send' && M === 'POST') return json(await startSend(env, id, await body()));
    if (action === 'cancel' && M === 'POST') {
      const c = await one(env, 'SELECT status FROM campaigns WHERE id=?', id);
      if (!c || c.status !== 'scheduled') fail(409, 'Only a scheduled campaign can be cancelled.');
      await env.DB.batch([env.DB.prepare("DELETE FROM sends WHERE campaign_id=? AND is_test=0 AND status='queued'").bind(id), env.DB.prepare("UPDATE campaigns SET status='draft', scheduled_at=NULL, updated_at=? WHERE id=?").bind(iso(), id)]);
      return json(await campaignDetail(env, id));
    }
    if (action === 'retry' && M === 'POST') {
      const r = await run(env, "UPDATE sends SET status='queued', error=NULL WHERE campaign_id=? AND is_test=0 AND status='failed'", id);
      if (r.meta.changes) await run(env, "UPDATE campaigns SET status='sending', updated_at=? WHERE id=? AND status='sent'", iso(), id);
      return json({ requeued: r.meta.changes });
    }
    if (action === 'csv' && M === 'GET') return csv(env, id);
  }
  fail(404, 'Not found');
}

async function saveCampaign(env, id, b, user) {
  const r = b.release || {}, cat = String(r.cat || '').trim(), title = String(r.title || '').trim(), artist = String(r.artist || '').trim();
  if (!cat || !title || !artist) fail(400, 'The release needs a catalog number, title and artist.');
  const tracks = (Array.isArray(b.tracks) ? b.tracks : []).map((t) => ({ id: t.id ? +t.id : null, title: String(t.title || '').trim().slice(0, 200), mix: String(t.mix || '').trim().slice(0, 200) })).filter((t) => t.title);
  const fields = {
    subject: String(b.subject || '').slice(0, 250), message: String(b.message || '').slice(0, 5000), stream_only: b.streamOnly ? 1 : 0,
    expiry_days: [7, 14, 30].includes(+b.expiryDays) ? +b.expiryDays : 7, deadline: /^\d{4}-\d\d-\d\d$/.test(b.deadline || '') ? b.deadline : null,
    label: LABELS[b.label] ? b.label : 'sh'
  };
  await run(env, 'INSERT INTO artists (name) VALUES (?) ON CONFLICT(name) DO NOTHING', artist);
  const a = await one(env, 'SELECT id FROM artists WHERE name=?', artist);
  const rel = [r.catalogId || null, cat, title, a.id, artist, /^\d{4}-\d\d-\d\d$/.test(r.date || '') ? r.date : null, r.artworkUrl || null];
  let releaseId;
  if (!id) {
    releaseId = (await one(env, 'INSERT INTO releases (catalog_id, cat, title, artist_id, artist, release_date, artwork_url) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id', ...rel)).id;
    id = (await one(env, 'INSERT INTO campaigns (release_id, label, subject, message, stream_only, expiry_days, deadline, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id', releaseId, fields.label, fields.subject, fields.message, fields.stream_only, fields.expiry_days, fields.deadline, user)).id;
  } else {
    const c = await one(env, 'SELECT * FROM campaigns WHERE id=?', id);
    if (!c) fail(404, 'Campaign not found');
    if (c.status !== 'draft') fail(409, 'This campaign has already been sent or scheduled, so it can’t be changed.');
    releaseId = c.release_id;
    await run(env, 'UPDATE releases SET catalog_id=?, cat=?, title=?, artist_id=?, artist=?, release_date=?, artwork_url=COALESCE(?, artwork_url) WHERE id=?', ...rel, releaseId);
    await run(env, 'UPDATE campaigns SET label=?, subject=?, message=?, stream_only=?, expiry_days=?, deadline=?, updated_at=? WHERE id=?', fields.label, fields.subject, fields.message, fields.stream_only, fields.expiry_days, fields.deadline, iso(), id);
  }
  const existing = await all(env, 'SELECT * FROM tracks WHERE release_id=?', releaseId), keep = new Set();
  const stmts = [];
  tracks.forEach((t, i) => {
    const e = t.id && existing.find((x) => x.id === t.id);
    if (e) { keep.add(e.id); stmts.push(env.DB.prepare('UPDATE tracks SET pos=?, title=?, mix=? WHERE id=?').bind(i + 1, t.title, t.mix, e.id)); }
    else stmts.push(env.DB.prepare('INSERT INTO tracks (release_id, pos, title, mix) VALUES (?, ?, ?, ?)').bind(releaseId, i + 1, t.title, t.mix));
  });
  for (const e of existing) if (!keep.has(e.id)) {
    stmts.push(env.DB.prepare('DELETE FROM tracks WHERE id=?').bind(e.id));
    for (const k of [e.wav_key, e.mp3_key]) if (k) await env.PROMO.delete(k);
  }
  if (stmts.length) await env.DB.batch(stmts);
  return id;
}

async function campaignDetail(env, id) {
  const { c, release, tracks } = await campaignContext(env, id);
  const sends = await all(env, `SELECT s.id, s.email, s.first_name, s.status, s.error, s.sent_at, s.delivered_at, s.opened_at, s.visited_at, s.unsubscribed_at,
      f.rating, f.fav_track_id, f.support, f.comment, f.quote_ok, f.created_at feedback_at,
      (SELECT GROUP_CONCAT(track_id) FROM plays p WHERE p.send_id=s.id) plays,
      (SELECT COUNT(*) FROM downloads d WHERE d.send_id=s.id) downloads,
      CASE WHEN ?='dj' THEN r.dojo_status ELSE r.sheet_status END sheet_status
    FROM sends s LEFT JOIN feedback f ON f.send_id=s.id LEFT JOIN recipients r ON r.email=s.email
    WHERE s.campaign_id=? AND s.is_test=0 ORDER BY s.id`, labelOf(c.label).key, id);
  const tests = await all(env, 'SELECT email, sent_at, status, error FROM sends WHERE campaign_id=? AND is_test=1 ORDER BY id DESC LIMIT 10', id);
  return {
    campaign: Object.assign({}, c, { label: labelOf(c.label).key, labelName: labelOf(c.label).name, column: labelOf(c.label).col }), release: Object.assign({}, release, { art: artUrl(env, release) }),
    tracks: tracks.map((t) => ({ id: t.id, pos: t.pos, title: t.title, mix: t.mix, wav: !!t.wav_key, wavSize: t.wav_size, mp3: !!t.mp3_key, mp3Size: t.mp3_size })),
    sends: sends.map((s) => Object.assign(s, { plays: s.plays ? s.plays.split(',').map(Number) : [] })), tests
  };
}

async function deleteCampaign(env, id) {
  const { c, release, tracks } = await campaignContext(env, id);
  if (c.status !== 'draft') fail(409, 'Only a draft can be deleted.');
  if (await one(env, 'SELECT 1 FROM sends WHERE campaign_id=? AND is_test=0', id)) fail(409, 'This campaign has recipients, so it can’t be deleted.');
  for (const t of tracks) for (const k of [t.wav_key, t.mp3_key]) if (k) await env.PROMO.delete(k);
  if (release.artwork_key) await env.PROMO.delete(release.artwork_key);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sends WHERE campaign_id=?').bind(id),
    env.DB.prepare('DELETE FROM campaigns WHERE id=?').bind(id),
    env.DB.prepare('DELETE FROM tracks WHERE release_id=?').bind(release.id),
    env.DB.prepare('DELETE FROM releases WHERE id=?').bind(release.id)
  ]);
  return { deleted: id };
}

async function saveArtwork(req, env, id) {
  const { c, release } = await campaignContext(env, id);
  if (c.status !== 'draft') fail(409, 'This campaign can’t be changed any more.');
  const type = (req.headers.get('content-type') || '').split(';')[0], ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[type];
  if (!ext) fail(400, 'Artwork must be a JPG, PNG or WebP image.');
  const buf = await req.arrayBuffer();
  if (buf.byteLength > 15 * 1024 * 1024) fail(400, 'Artwork must be under 15 MB.');
  const key = 'art/r' + release.id + '.' + ext;
  if (release.artwork_key && release.artwork_key !== key) await env.PROMO.delete(release.artwork_key);
  await env.PROMO.put(key, buf, { httpMetadata: { contentType: type } });
  await run(env, 'UPDATE releases SET artwork_key=?, artwork_url=NULL WHERE id=?', key, release.id);
  return { art: site(env) + '/promo/art/' + release.id + '?v=' + Date.now() };
}

async function upload(req, env, url, M, body) {
  if (M === 'PUT') {
    const key = url.searchParams.get('key') || '', uploadId = url.searchParams.get('uploadId') || '', part = +url.searchParams.get('part');
    if (!KEY.test(key) || !uploadId || !(part >= 1 && part <= 10000)) fail(400, 'Bad upload request');
    const buf = await req.arrayBuffer();
    if (buf.byteLength > PART + 1024) fail(413, 'Upload part too large');
    const p = await env.PROMO.resumeMultipartUpload(key, uploadId).uploadPart(part, buf);
    return json({ partNumber: p.partNumber, etag: p.etag });
  }
  if (M !== 'POST') fail(405, 'Method not allowed');
  const b = await body();
  if (b.action === 'start') {
    const t = await one(env, "SELECT t.*, c.id campaign_id, c.status FROM tracks t JOIN campaigns c ON c.release_id=t.release_id WHERE t.id=?", +b.track);
    if (!t) fail(404, 'Track not found');
    if (t.status !== 'draft') fail(409, 'This campaign can’t be changed any more.');
    if (!['wav', 'mp3'].includes(b.kind)) fail(400, 'Only WAV and MP3 files');
    const key = 'masters/c' + t.campaign_id + '/t' + t.id + '.' + b.kind;
    const mpu = await env.PROMO.createMultipartUpload(key, { httpMetadata: { contentType: b.kind === 'wav' ? 'audio/wav' : 'audio/mpeg' } });
    return json({ key, uploadId: mpu.uploadId, partSize: PART });
  }
  if (b.action === 'complete') {
    if (!KEY.test(b.key || '') || !b.uploadId || !Array.isArray(b.parts)) fail(400, 'Bad upload request');
    const m = b.key.match(/^masters\/c(\d+)\/t(\d+)\.(wav|mp3)$/);
    if (!m) fail(400, 'Bad key');
    const obj = await env.PROMO.resumeMultipartUpload(b.key, b.uploadId).complete(b.parts.map((p) => ({ partNumber: +p.partNumber, etag: String(p.etag) })));
    await run(env, 'UPDATE tracks SET ' + m[3] + '_key=?, ' + m[3] + '_size=? WHERE id=?', b.key, obj.size, +m[2]);
    return json({ ok: true, size: obj.size });
  }
  if (b.action === 'abort') {
    if (!KEY.test(b.key || '') || !b.uploadId) fail(400, 'Bad upload request');
    await env.PROMO.resumeMultipartUpload(b.key, b.uploadId).abort().catch(() => {});
    return json({ ok: true });
  }
  if (b.action === 'remove') {
    const t = await one(env, "SELECT t.*, c.status FROM tracks t JOIN campaigns c ON c.release_id=t.release_id WHERE t.id=?", +b.track);
    if (!t || !['wav', 'mp3'].includes(b.kind)) fail(404, 'Not found');
    if (t.status !== 'draft') fail(409, 'This campaign can’t be changed any more.');
    if (t[b.kind + '_key']) await env.PROMO.delete(t[b.kind + '_key']);
    await run(env, 'UPDATE tracks SET ' + b.kind + '_key=NULL, ' + b.kind + '_size=NULL WHERE id=?', t.id);
    return json({ ok: true });
  }
  fail(400, 'Unknown upload action');
}

function readiness(env, ctx) {
  const problems = [];
  if (!ctx.c.subject.trim()) problems.push('Add a subject line.');
  if (!ctx.tracks.length) problems.push('Add at least one track.');
  ctx.tracks.forEach((t) => {
    if (!t.mp3_key) problems.push('“' + full(t) + '” needs a file (an MP3 is needed for streaming).');
    else if (!t.wav_key && !ctx.c.stream_only) problems.push('“' + full(t) + '” needs a WAV, or tick Stream only.');
  });
  return problems;
}

async function sendTest(env, id, b) {
  const ctx = await campaignContext(env, id);
  const to = [...new Set((Array.isArray(b.to) ? b.to : [b.to]).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))];
  if (!to.length || to.length > 5) fail(400, 'Enter one to five test addresses.');
  for (const e of to) if (!EMAIL.test(e)) fail(400, 'Not an email address: ' + e);
  const problems = readiness(env, ctx).filter((p) => !/WAV/.test(p));
  if (problems.length) fail(400, problems.join(' '));
  const results = [];
  for (const email of to) {
    const r = await one(env, 'SELECT first_name FROM recipients WHERE email=?', email);
    const send = { email, first_name: r ? r.first_name : '', token: newToken(), is_test: 1 };
    const sid = (await one(env, "INSERT INTO sends (campaign_id, email, first_name, is_test, token, status) VALUES (?, ?, ?, 1, ?, 'sending') RETURNING id", id, email, send.first_name, send.token)).id;
    try {
      const mid = await sendMail(env, buildMail(env, ctx, send));
      await run(env, "UPDATE sends SET status='sent', message_id=?, sent_at=? WHERE id=?", mid, iso(), sid);
      results.push({ email, ok: true, link: site(env) + '/promo/' + send.token });
    } catch (e) {
      await run(env, "UPDATE sends SET status='failed', error=? WHERE id=?", String(e.message).slice(0, 300), sid);
      results.push({ email, ok: false, error: e.message });
    }
  }
  if (results.some((r) => r.ok)) await run(env, 'UPDATE campaigns SET test_sent_at=?, updated_at=? WHERE id=?', iso(), iso(), id);
  return { results };
}

async function startSend(env, id, b) {
  const ctx = await campaignContext(env, id);
  if (!['draft', 'scheduled'].includes(ctx.c.status)) fail(409, 'This campaign has already been sent.');
  if (!ctx.c.test_sent_at) fail(400, 'Send a test to yourself first.');
  if (!env.POSTAL_ADDRESS && env.DEV !== '1') fail(400, 'Add the postal address for the email footer first (POSTAL_ADDRESS). Promo emails need one.');
  const problems = readiness(env, ctx);
  if (problems.length) fail(400, problems.join(' '));
  let when = null;
  if (b.scheduleAt) { when = new Date(b.scheduleAt); if (isNaN(when) || when < Date.now() - 60e3) fail(400, 'Pick a time in the future.'); }
  const lab = labelOf(ctx.c.label);
  const rows = await sheetRows(env);
  needsH(rows, lab.key);
  await syncRecipients(env, rows);
  const exclude = new Set((b.exclude || []).map((e) => String(e).toLowerCase()));
  const list = rows.filter(isOptedIn(lab.key)).filter((r) => !exclude.has(r.email));
  if (!list.length) fail(400, 'No one is marked Opted In for ' + lab.short + ' (column ' + lab.col + ') on the promo list, after the people you unticked.');
  if (b.expect != null && +b.expect !== list.length) fail(409, 'The promo list changed since you last checked: ' + list.length + ' people are Opted In now. Check the list again before sending.');
  const ids = new Map((await all(env, 'SELECT id, email FROM recipients')).map((r) => [r.email.toLowerCase(), r.id]));
  const stmts = [env.DB.prepare("DELETE FROM sends WHERE campaign_id=? AND is_test=0 AND status='queued'").bind(id)];
  for (const r of list) stmts.push(env.DB.prepare('INSERT INTO sends (campaign_id, recipient_id, email, first_name, token) VALUES (?, ?, ?, ?, ?)').bind(id, ids.get(r.email) || null, r.email, r.first, newToken()));
  const status = when && when > Date.now() + 60e3 ? 'scheduled' : 'sending';
  stmts.push(env.DB.prepare('UPDATE campaigns SET status=?, scheduled_at=?, updated_at=? WHERE id=?').bind(status, when ? when.toISOString() : null, iso(), id));
  await env.DB.batch(stmts);
  return { status, queued: list.length, scheduledAt: when && when.toISOString() };
}

async function csv(env, id) {
  const d = await campaignDetail(env, id), name = (t) => t ? full(t) : '';
  const head = ['first name', 'email', 'status', 'opened', 'played tracks', 'rating', 'favourite', 'support', 'comment', 'ok to quote', 'downloads', 'unsubscribed', 'promo list now'];
  const lines = [head].concat(d.sends.map((s) => [s.first_name, s.email, s.status, s.opened_at || '', s.plays.map((t) => name(d.tracks.find((x) => x.id === t))).join('; '), s.rating || '',
    name(d.tracks.find((x) => x.id === s.fav_track_id)), s.rating ? (s.support ? 'yes' : 'no') : '', s.comment || '', s.rating ? (s.quote_ok ? 'yes' : 'no') : '', s.downloads, s.unsubscribed_at || '', s.sheet_status || '']));
  const body = lines.map((l) => l.map((v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"').join(',')).join('\r\n');
  return new Response('﻿' + body, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="' + d.release.cat.replace(/[^\w-]/g, '') + '-promo-feedback.csv"', 'cache-control': 'no-store' } });
}

/* ---------------- opt-in reminder ----------------
   One email to everyone still marked "Sent" in column D (got the relaunch email, never answered).
   "Yes" sets column D to Opted In, "No thanks" to Opted Out. Each tap opens a page with one confirm
   button, so mail scanners that open every link can't answer for anyone. */

const stillSent = (r) => r.status.toLowerCase() === 'sent';
const optinBase = (env, o) => site(env) + '/promo/optin/' + o.token;

function optinMail(env, o) {
  const base = optinBase(env, o), from = env.FROM_EMAIL || 'info@siteholderrecords.com';
  const { subject, html, text } = renderOptin({ first: o.first_name, yes: base + '/yes', no: base + '/no', site: site(env), postal: env.POSTAL_ADDRESS || '', test: !!o.is_test });
  return {
    to: o.email, name: o.first_name || undefined, subject, html, text,
    headers: { 'List-Unsubscribe': '<' + base + '/no>, <mailto:' + from + '?subject=unsubscribe>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', 'X-Mailin-custom': o.token },
    tags: ['optin'].concat(o.is_test ? ['test'] : [])
  };
}

async function processOptin(env, limit) {
  const claim = 'claim-' + crypto.randomUUID();
  await run(env, "UPDATE optin_sends SET status='sending', error=?, claimed_at=? WHERE id IN (SELECT id FROM optin_sends WHERE status='queued' AND is_test=0 ORDER BY id LIMIT ?)", claim, iso(), limit);
  const batch = await all(env, "SELECT * FROM optin_sends WHERE status='sending' AND error=? ORDER BY id", claim);
  let sent = 0, skipped = 0, failed = 0;
  if (!batch.length) return { sent, skipped, failed };
  let still;
  try { const rows = await sheetRows(env); await syncRecipients(env, rows); still = new Set(rows.filter(stillSent).map((r) => r.email)); }
  catch (e) { await run(env, "UPDATE optin_sends SET status='queued', error=? WHERE status='sending' AND error=?", 'Waiting: ' + e.message, claim); throw e; }
  for (const o of batch) {
    if (!still.has(o.email)) { await run(env, "UPDATE optin_sends SET status='skipped', error=? WHERE id=?", 'No longer marked Sent on the promo list (already answered?)', o.id); skipped++; continue; }
    try {
      const mid = await sendMail(env, optinMail(env, o));
      await run(env, "UPDATE optin_sends SET status='sent', message_id=?, sent_at=?, error=NULL WHERE id=?", mid, iso(), o.id); sent++;
    } catch (e) {
      await run(env, "UPDATE optin_sends SET status='failed', error=? WHERE id=?", String(e.message || e).slice(0, 300), o.id); failed++;
    }
  }
  return { sent, skipped, failed };
}

/* Siteholder-branded page for the opt-in taps: site logo, fonts and colours, light or dark like the site. */
function shPage(title, inner) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>' + esc(title) + ' · Siteholder Records</title>' +
    '<link rel="icon" href="/favicon.ico"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>' +
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,300..900&display=swap">' +
    '<style>:root{--bg:#f2f3f4;--surface:#fff;--ink:#0e0f11;--muted:#5b5f66;--line:#d8dadd;--accent:#2536ff;--on-ink:#fff}' +
    '@media(prefers-color-scheme:dark){:root{--bg:#0e0f11;--surface:#17181b;--ink:#f1f2f3;--muted:#9b9fa7;--line:#2b2d32;--accent:#8a95ff;--on-ink:#0e0f11}}' +
    '*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:var(--bg);color:var(--ink);font:16px/1.5 Archivo,"Helvetica Neue",Arial,sans-serif}' +
    'header{border-bottom:1px solid var(--line);padding:16px 20px}header a{display:block;width:max-content}.logo{display:block;height:40px;aspect-ratio:480/272;background-color:var(--ink);-webkit-mask:url(/tools/logo.png) no-repeat center/contain;mask:url(/tools/logo.png) no-repeat center/contain}' +
    'main{flex:1;width:100%;max-width:520px;margin:0 auto;padding:48px 20px 64px}.tick{width:48px;height:48px;border-radius:50%;background:var(--accent);color:#fff;display:grid;place-items:center;font-size:24px;margin-bottom:18px}' +
    'h1{font-size:clamp(32px,8vw,44px);font-weight:800;font-stretch:90%;line-height:1.02;margin:0}p{color:var(--muted);font-size:17px;margin:14px 0 0}a{color:var(--accent)}' +
    'form{margin-top:28px}.btn{display:block;width:100%;font:700 17px Archivo,"Helvetica Neue",Arial,sans-serif;padding:16px 20px;border:0;background:var(--ink);color:var(--on-ink);border-radius:2px;cursor:pointer}.btn:hover{background:var(--accent);color:#fff}' +
    'footer{border-top:1px solid var(--line);padding:16px 20px;font-size:13px;color:var(--muted)}footer a{color:inherit}</style></head>' +
    '<body><header><a href="/" aria-label="Siteholder Records"><span class="logo"></span></a></header><main>' + inner + '</main>' +
    '<footer><a href="/">siteholderrecords.com</a></footer></body></html>';
}

async function optinAnswer(req, env, ctx, token, ans) {
  const o = await one(env, 'SELECT * FROM optin_sends WHERE token=?', token);
  const from = esc(env.FROM_EMAIL || 'info@siteholderrecords.com');
  if (!o) return page(shPage('Link not found', '<h1>Link not found</h1><p>This link doesn’t exist. Write to ' + from + ' and we’ll sort it out.</p>'), 404);
  const yes = ans === 'yes', a = yes ? 'in' : 'out', hi = o.first_name ? esc(o.first_name) : '';
  const done = () => page(yes
    ? shPage('You’re on the list', '<div class="tick" aria-hidden="true">✓</div><h1>You’re on the list.</h1><p>Thanks' + (hi ? ', ' + hi : '') + '. New Siteholder promos will come to this address, each with a private link to stream and download.</p><p>While you wait: <a href="/">the full catalog</a>.</p>')
    : shPage('You’re off the list', '<h1>You’re off the list.</h1><p>You won’t get Siteholder promos. Changed your mind? <a href="' + optinBase(env, o) + '/yes">Stay on the list</a> or write to ' + from + '.</p>'));
  if (req.method === 'POST') {
    if (o.answer !== a) {
      await run(env, 'UPDATE optin_sends SET answer=?, answered_at=? WHERE id=?', a, iso(), o.id);
      if (!o.is_test) await queueSheetWrite(env, ctx, o.email, yes ? 'Opted In' : 'Opted Out', 'Opt-in reminder: tapped ' + (yes ? 'Yes' : 'No thanks'), ['D']);
    }
    return done();
  }
  if (o.answer === a) return done();
  ctx.waitUntil(run(env, 'UPDATE optin_sends SET opened_at=COALESCE(opened_at, ?) WHERE id=?', iso(), o.id));
  return page(yes
    ? shPage('Stay on the promo list?', '<h1>' + (hi ? 'Hi ' + hi + ', one' : 'One') + ' more tap.</h1><p>Confirm and new Siteholder promos will come to this address.</p><form method="post"><button class="btn" type="submit">Yes, keep me on the list</button></form>')
    : shPage('Take you off the list?', '<h1>Take you off the list?</h1><p>You won’t get Siteholder promos.</p><form method="post"><button class="btn" type="submit">Take me off</button></form>'));
}

/* Brevo refuses addresses on its blocklist. "unsubscribed user" -> Opted Out (unsubCols);
   anything else ("blacklist user": an earlier hard bounce) -> Bounced in D and H, like a bounce. */
async function sheetForBlock(env, ctx, email, reason, unsubCols) {
  const r = String(reason || '');
  if (/unsubscri/i.test(r)) await queueSheetWrite(env, ctx, email, 'Opted Out', 'Brevo blocked: ' + r.slice(0, 200), unsubCols);
  else await queueSheetWrite(env, ctx, email, 'Bounced', 'Brevo blocked: ' + r.slice(0, 200), ['D', 'H']);
}

async function optinByEvent(env, token, mid) {
  if (TOKEN.test(token)) { const o = await one(env, 'SELECT * FROM optin_sends WHERE token=?', token); if (o) return o; }
  return mid ? one(env, 'SELECT * FROM optin_sends WHERE message_id=?', mid) : null;
}
async function optinEvent(env, ctx, o, type, ev) {
  const at = iso();
  if (type === 'delivered') await run(env, 'UPDATE optin_sends SET delivered_at=COALESCE(delivered_at, ?) WHERE id=?', at, o.id);
  else if (/open|click/.test(type)) await run(env, 'UPDATE optin_sends SET opened_at=COALESCE(opened_at, ?) WHERE id=?', at, o.id);
  else if (/hard_?bounce|invalid_email/.test(type)) {
    await run(env, "UPDATE optin_sends SET status='bounced', error=? WHERE id=?", String(ev.reason || 'Address bounced').slice(0, 300), o.id);
    if (!o.is_test) await queueSheetWrite(env, ctx, o.email, 'Bounced', 'Brevo ' + type + ' (opt-in reminder)', ['D', 'H']);
  } else if (type === 'blocked') {
    await run(env, "UPDATE optin_sends SET status='blocked', error=? WHERE id=?", 'Blocked by Brevo: ' + String(ev.reason || '').slice(0, 250), o.id);
    if (!o.is_test) await sheetForBlock(env, ctx, o.email, ev.reason, ['D']);
  }
  else if (/spam|complaint|unsubscri/.test(type) && o.answer !== 'out') {
    await run(env, "UPDATE optin_sends SET answer='out', answered_at=? WHERE id=?", at, o.id);
    if (!o.is_test) await queueSheetWrite(env, ctx, o.email, 'Opted Out', 'Brevo ' + type + ' (opt-in reminder)', ['D']);
  }
}

async function optinStatus(env) {
  const rows = await sheetRows(env);
  await syncRecipients(env, rows);
  const had = new Set((await all(env, 'SELECT DISTINCT email FROM optin_sends WHERE is_test=0')).map((r) => r.email));
  const counts = {}; rows.forEach((r) => { const k = r.status || '(blank)'; counts[k] = (counts[k] || 0) + 1; });
  const n = await one(env, `SELECT COUNT(*) total,
      SUM(status IN ('queued','sending')) queued, SUM(status='sent') sent, SUM(status='skipped') skipped, SUM(status='failed') failed, SUM(status='bounced') bounced, SUM(status='blocked') blocked,
      SUM(delivered_at IS NOT NULL) delivered, SUM(opened_at IS NOT NULL) opened, SUM(answer='in') yes, SUM(answer='out') no
    FROM optin_sends WHERE is_test=0`);
  for (const k in n) n[k] = n[k] || 0;
  return {
    checkedAt: iso(), scriptReady: !!rows.v3, sheetCounts: counts,
    eligible: rows.filter(stillSent).filter((r) => !had.has(r.email)).length,
    tested: !!await one(env, "SELECT 1 FROM optin_sends WHERE is_test=1 AND status='sent'"),
    stats: n,
    answers: await all(env, 'SELECT first_name, email, answer, answered_at FROM optin_sends WHERE is_test=0 AND answer IS NOT NULL ORDER BY answered_at DESC LIMIT 300'),
    problems: await all(env, "SELECT first_name, email, status, error FROM optin_sends WHERE is_test=0 AND status IN ('failed','bounced','blocked') ORDER BY id LIMIT 300")
  };
}

async function optinTest(env, b) {
  const to = [...new Set((Array.isArray(b.to) ? b.to : [b.to]).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))];
  if (!to.length || to.length > 5) fail(400, 'Enter one to five test addresses.');
  for (const e of to) if (!EMAIL.test(e)) fail(400, 'Not an email address: ' + e);
  const results = [];
  for (const email of to) {
    const r = await one(env, 'SELECT first_name FROM recipients WHERE email=?', email);
    const o = { email, first_name: r ? r.first_name : '', token: newToken(), is_test: 1 };
    const id = (await one(env, "INSERT INTO optin_sends (email, first_name, is_test, token, status) VALUES (?, ?, 1, ?, 'sending') RETURNING id", email, o.first_name, o.token)).id;
    try {
      const mid = await sendMail(env, optinMail(env, o));
      await run(env, "UPDATE optin_sends SET status='sent', message_id=?, sent_at=? WHERE id=?", mid, iso(), id);
      results.push({ email, ok: true, yes: optinBase(env, o) + '/yes' });
    } catch (e) {
      await run(env, "UPDATE optin_sends SET status='failed', error=? WHERE id=?", String(e.message).slice(0, 300), id);
      results.push({ email, ok: false, error: e.message });
    }
  }
  return { results };
}

async function optinStart(env, ctx, b) {
  if (!await one(env, "SELECT 1 FROM optin_sends WHERE is_test=1 AND status='sent'")) fail(400, 'Send a test to yourself first.');
  if (!env.POSTAL_ADDRESS && env.DEV !== '1') fail(400, 'Add the postal address for the email footer first (POSTAL_ADDRESS).');
  const rows = await sheetRows(env);
  if (!rows.v3) fail(400, 'Update the promo list Sheet script first (version 3, so a “Yes” can write Opted In). See apps-script/promo-list.gs.');
  await syncRecipients(env, rows);
  const had = new Set((await all(env, 'SELECT DISTINCT email FROM optin_sends WHERE is_test=0')).map((r) => r.email));
  const list = rows.filter(stillSent).filter((r) => !had.has(r.email));
  if (!list.length) fail(400, 'No one is left to ask: nobody is marked Sent in column D who hasn’t had the reminder.');
  if (b.expect != null && +b.expect !== list.length) fail(409, 'The promo list changed since you last checked: ' + list.length + ' people are marked Sent now. Check again before sending.');
  const stmts = list.map((r) => env.DB.prepare('INSERT INTO optin_sends (email, first_name, token) VALUES (?, ?, ?)').bind(r.email, r.first, newToken()));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  ctx.waitUntil(processOptin(env, 40).then(() => flushSheetWrites(env)).catch((e) => console.error('opt-in queue', e && e.message)));
  return { queued: list.length };
}
