/**
 * Siteholder promo list API (Google Apps Script web app).
 * Lets the promo Worker (siteholder-promo) read who is Opted In and mark unsubscribes and bounces.
 * Called only by the Cloudflare Worker, never by a browser. Separate from the Gmail mail-merge script.
 *
 * Setup (standalone script, signed in as the owner of "Siteholder Promo List 2026"):
 *   Project Settings > Script properties:
 *     SHEET_ID = the ID from the Sheet's address (the long part between /d/ and /edit). Kept out of this public repo.
 *     SECRET   = a long random password. The Worker secret SHEET_SECRET must be the same value.
 *   Deploy > New deployment > Web app, Execute as: Me, Who has access: Anyone. The web app URL becomes the Worker secret SHEET_URL.
 *
 * Sheet layout it relies on (tab "Contacts", header in row 1):
 *   A Email · B First Name · C Last Name · D Status ("Opted In", "Opted Out", "Bounced", "Sent", ...)
 *
 * GET  ?action=list&secret=...                     -> {ok, rows:[{email, first, last, status}]}
 * POST {secret, action:'status', email, status}    -> sets column D for that email. Only "Opted Out" or "Bounced".
 * Nothing else in the Sheet is ever changed.
 */
var TAB = 'Contacts';
var ALLOWED = ['Opted Out', 'Bounced'];

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function props_() { return PropertiesService.getScriptProperties(); }
function ok_(s) { var k = props_().getProperty('SECRET'); return !!k && s === k; }
function sheet_() {
  var id = props_().getProperty('SHEET_ID');
  if (!id) throw new Error('Script property SHEET_ID is not set');
  var sh = SpreadsheetApp.openById(id).getSheetByName(TAB);
  if (!sh) throw new Error('No tab named ' + TAB);
  return sh;
}

function doGet(e) {
  try {
    if (!ok_(e.parameter.secret)) return out_({ok: false, error: 'forbidden'});
    if (e.parameter.action !== 'list') return out_({ok: false, error: 'unknown action'});
    var sh = sheet_(), last = sh.getLastRow();
    if (last < 2) return out_({ok: true, rows: []});
    var v = sh.getRange(2, 1, last - 1, 4).getDisplayValues();
    var rows = [];
    v.forEach(function (r) {
      var email = String(r[0]).trim();
      if (email) rows.push({email: email, first: r[1], last: r[2], status: String(r[3]).trim()});
    });
    return out_({ok: true, rows: rows});
  } catch (x) {
    return out_({ok: false, error: String(x.message || x)});
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var b = JSON.parse(e.postData.contents);
    if (!ok_(b.secret)) return out_({ok: false, error: 'forbidden'});
    if (b.action !== 'status') return out_({ok: false, error: 'unknown action'});
    if (ALLOWED.indexOf(b.status) < 0) return out_({ok: false, error: 'status not allowed'});
    var email = String(b.email || '').trim().toLowerCase();
    if (!email) return out_({ok: false, error: 'no email'});
    lock.waitLock(20000);
    var sh = sheet_(), last = sh.getLastRow();
    if (last < 2) return out_({ok: true, found: 0});
    var emails = sh.getRange(2, 1, last - 1, 1).getDisplayValues(), found = 0;
    for (var i = 0; i < emails.length; i++) {
      if (String(emails[i][0]).trim().toLowerCase() === email) { sh.getRange(i + 2, 4).setValue(b.status); found++; }
    }
    return out_({ok: true, found: found});
  } catch (x) {
    return out_({ok: false, error: String(x.message || x)});
  } finally {
    try { lock.releaseLock(); } catch (y) {}
  }
}
