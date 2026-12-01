/* The promo email. Table layout and inline styles so it looks right in Gmail, Apple Mail and Outlook.
   Always light, the way most mail apps show email. */

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const full = (t) => t.title + (t.mix ? ' (' + t.mix + ')' : '');

function fmtDate(d) {
  if (!d) return '';
  const x = new Date(d + 'T12:00:00Z');
  return isNaN(x) ? d : x.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/* o.label: 'sh' (Siteholder Records) or 'dj' (Dojostudio, black and white with its pixel logo). */
export function renderEmail(o) {
  const dj = o.label === 'dj', brand = dj ? 'Dojostudio' : 'Siteholder Records', short = dj ? 'Dojostudio' : 'Siteholder';
  const accent = dj ? '#0e0f11' : '#2536ff';
  const hello = o.first ? o.first : 'there';
  const msg = String(o.message || '').replace(/\{first name\}/gi, hello).trim();
  const paras = msg.split(/\n{2,}/).map((p) => '<p style="margin:0 0 14px">' + esc(p).replace(/\n/g, '<br>') + '</p>').join('');
  const subject = (o.test ? '[TEST] ' : '') + String(o.subject || '').replace(/\{first name\}/gi, hello);
  const r = o.release;
  const rows = o.tracks.map((t) => '<tr><td style="padding:8px 0;border-bottom:1px solid #d8dadd;font-size:14px;color:#0e0f11">' + esc(full(t)) + '</td></tr>').join('');
  const cta = o.streamOnly ? 'Listen now' : 'Listen &amp; download';
  const deadline = o.deadline ? '<p style="margin:16px 0 0;font-size:13px;color:#5b5f66;text-align:center">Feedback by ' + esc(fmtDate(o.deadline)) + ', please.</p>' : '';
  const testBar = o.test ? '<tr><td style="background:${accent};color:#ffffff;font:600 12px Helvetica,Arial,sans-serif;padding:8px 16px;text-align:center">TEST EMAIL · only you received this</td></tr>' : '';

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f2f3f4">
<div style="display:none;max-height:0;overflow:hidden">${esc(r.artist + ' · ' + r.title + ' [' + r.cat + ']. Your private link inside.')}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f3f4"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #d8dadd;border-radius:6px;overflow:hidden">
${testBar}
<tr><td style="padding:32px 32px 8px;text-align:center">${dj
  ? `<img src="${esc(o.logo)}" width="170" height="30" alt="dojostudio" style="display:block;margin:0 auto;width:170px;height:30px;border:0">`
  : '<span style="font:800 13px Helvetica,Arial,sans-serif;letter-spacing:.16em;color:#0e0f11">SITEHOLDER RECORDS</span>'}</td></tr>
${o.art ? `<tr><td style="padding:20px 32px 0;text-align:center"><img src="${esc(o.art)}" width="240" height="240" alt="${esc(r.title)}" style="display:block;margin:0 auto;width:240px;height:240px;border-radius:4px;object-fit:cover"></td></tr>` : ''}
<tr><td style="padding:22px 32px 0;text-align:center;font-family:Helvetica,Arial,sans-serif">
<p style="margin:0;font:500 12px Menlo,Consolas,monospace;color:${dj ? '#5b5f66' : accent};letter-spacing:.06em">${esc(r.cat)} · ${short.toUpperCase()}</p>
<h1 style="margin:6px 0 0;font-size:28px;line-height:1.15;color:#0e0f11">${esc(r.title)}</h1>
<p style="margin:4px 0 0;font-size:18px;font-weight:600;color:#0e0f11">${esc(r.artist)}</p>
${r.release_date ? `<p style="margin:4px 0 0;font-size:13px;color:#5b5f66">Out ${esc(fmtDate(r.release_date))}</p>` : ''}
</td></tr>
<tr><td style="padding:24px 32px 0;font:15px/1.55 Helvetica,Arial,sans-serif;color:#0e0f11">${paras}</td></tr>
<tr><td style="padding:10px 32px 0;text-align:center"><a href="${esc(o.link)}" style="display:inline-block;background:#0e0f11;color:#ffffff;font:700 15px Helvetica,Arial,sans-serif;text-decoration:none;padding:14px 30px;border-radius:2px">${cta}</a>${deadline}
<p style="margin:14px 0 0;font:12px/1.5 Helvetica,Arial,sans-serif;color:#5b5f66">Button not opening? Tap or copy your private link:<br><span style="font:12px Menlo,Consolas,monospace;color:#0e0f11;word-break:break-all">${esc(o.link)}</span></p></td></tr>
<tr><td style="padding:24px 32px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #d8dadd;font-family:Helvetica,Arial,sans-serif">${rows}</table></td></tr>
<tr><td style="padding:26px 32px 30px;font:12px/1.6 Helvetica,Arial,sans-serif;color:#5b5f66;text-align:center">
This link is just for you. Please don't forward it.<br>
You're getting this because you opted in to ${brand} promos.<br>
<a href="${esc(o.unsub)}" style="color:#5b5f66">Unsubscribe${dj ? ' from Dojostudio' : ''}</a> · ${dj ? 'Sent by Siteholder Records for Dojostudio' : `<a href="${esc(o.site)}" style="color:#5b5f66">siteholderrecords.com</a>`}${o.postal ? '<br>' + esc(o.postal) : ''}
</td></tr>
</table></td></tr></table></body></html>`;

  const text = [
    brand.toUpperCase(), '', r.cat + ' · ' + r.artist + ' · ' + r.title, r.release_date ? 'Out ' + fmtDate(r.release_date) : '', '',
    msg, '', (o.streamOnly ? 'Listen: ' : 'Listen & download: ') + o.link, o.deadline ? 'Feedback by ' + fmtDate(o.deadline) + ', please.' : '', '',
    o.tracks.map((t, i) => (i + 1) + '. ' + full(t)).join('\n'), '',
    "This link is just for you. Please don't forward it.", 'Unsubscribe' + (dj ? ' from Dojostudio' : '') + ': ' + o.unsub, dj ? 'Sent by Siteholder Records for Dojostudio' : '', o.postal || ''
  ].filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');

  return { subject, html, text };
}

/* The opt-in reminder: one email to people who never answered the relaunch email.
   o: {first, yes, no, site, postal, test} */
export function renderOptin(o) {
  const hello = o.first ? o.first : 'there';
  const subject = (o.test ? '[TEST] ' : '') + 'Still want Siteholder promos?';
  const testBar = o.test ? '<tr><td style="background:#2536ff;color:#ffffff;font:600 12px Helvetica,Arial,sans-serif;padding:8px 16px;text-align:center">TEST EMAIL · only you received this</td></tr>' : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f2f3f4">
<div style="display:none;max-height:0;overflow:hidden">Siteholder Records is back. One tap to stay on the promo list.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f3f4"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #d8dadd;border-radius:6px;overflow:hidden">
${testBar}
<tr><td style="padding:32px 32px 0;text-align:center"><span style="font:800 13px Helvetica,Arial,sans-serif;letter-spacing:.16em;color:#0e0f11">SITEHOLDER RECORDS</span></td></tr>
<tr><td style="padding:24px 32px 0;font:15px/1.55 Helvetica,Arial,sans-serif;color:#0e0f11">
<p style="margin:0 0 14px">Hey ${esc(hello)},</p>
<p style="margin:0 0 14px">A few weeks ago I wrote that Billy Dalessandro and I have relaunched Siteholder Records. In case that email got lost: new music is coming, and I'm only sending promos to people who want them.</p>
<p style="margin:0">Want to stay on the list? One tap:</p>
</td></tr>
<tr><td style="padding:22px 32px 0;text-align:center"><a href="${esc(o.yes)}" style="display:block;background:#0e0f11;color:#ffffff;font:700 16px Helvetica,Arial,sans-serif;text-decoration:none;padding:15px 20px;border-radius:2px">Yes, keep me on the list</a>
<p style="margin:14px 0 0;font:13px Helvetica,Arial,sans-serif"><a href="${esc(o.no)}" style="color:#5b5f66">No thanks, take me off</a></p></td></tr>
<tr><td style="padding:24px 32px 0;font:15px/1.5 Helvetica,Arial,sans-serif;color:#0e0f11">Brian Ffar<br>Siteholder Records</td></tr>
<tr><td style="padding:26px 32px 30px;font:12px/1.6 Helvetica,Arial,sans-serif;color:#5b5f66;text-align:center">
You're getting this because you were on the Siteholder promo list.<br>If you don't tap anything, you won't get promos.<br>
<a href="${esc(o.site)}" style="color:#5b5f66">siteholderrecords.com</a>${o.postal ? ' · ' + esc(o.postal) : ''}
</td></tr>
</table></td></tr></table></body></html>`;
  const text = [
    'SITEHOLDER RECORDS', '', 'Hey ' + hello + ',', '',
    "A few weeks ago I wrote that Billy Dalessandro and I have relaunched Siteholder Records. In case that email got lost: new music is coming, and I'm only sending promos to people who want them.", '',
    'Want to stay on the list? One tap:', 'Yes, keep me on the list: ' + o.yes, 'No thanks, take me off: ' + o.no, '',
    'Brian Ffar', 'Siteholder Records', '',
    "You're getting this because you were on the Siteholder promo list. If you don't tap anything, you won't get promos.", o.site, o.postal || ''
  ].join('\n');
  return { subject, html, text };
}
