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
 *   A Email · B First Name · C Last Name · D Status for Siteholder ("Opted In", "Opted Out", "Bounced", "Sent", ...)
 *   H Dojostudio (Billy's label: "Opted In", "Opted Out", "Bounced")
 *
 * GET  ?action=list&secret=...                          -> {ok, version:3, rows:[{email, first, last, status, dojo}]}
 * POST {secret, action:'set', column:'D'|'H', email, status} -> sets that column for that email. Only "Opted In", "Opted Out" or "Bounced".
 * POST {secret, action:'status', email, status}         -> older form, column D only.
 * Nothing else in the Sheet is ever changed.
 */
var TAB = 'Contacts';
/* "Opted In" is written only when someone taps "Yes, keep me on the list" in the opt-in reminder (version 3). */
var ALLOWED = ['Opted In', 'Opted Out', 'Bounced'];
var COLUMNS = {D: 4, H: 8};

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
    var width = Math.min(8, sh.getLastColumn());
    var v = sh.getRange(2, 1, last - 1, width).getDisplayValues();
    var rows = [];
    v.forEach(function (r) {
      var email = String(r[0]).trim();
      if (email) rows.push({email: email, first: r[1], last: r[2], status: String(r[3] || '').trim(), dojo: String(r[7] || '').trim()});
    });
    return out_({ok: true, version: 3, rows: rows});
  } catch (x) {
    return out_({ok: false, error: String(x.message || x)});
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var b = JSON.parse(e.postData.contents);
    if (!ok_(b.secret)) return out_({ok: false, error: 'forbidden'});
    if (b.action !== 'status' && b.action !== 'set') return out_({ok: false, error: 'unknown action'});
    var col = b.action === 'status' ? 4 : COLUMNS[b.column];
    if (!col) return out_({ok: false, error: 'column not allowed'});
    if (ALLOWED.indexOf(b.status) < 0) return out_({ok: false, error: 'status not allowed'});
    var email = String(b.email || '').trim().toLowerCase();
    if (!email) return out_({ok: false, error: 'no email'});
    lock.waitLock(20000);
    var sh = sheet_(), last = sh.getLastRow();
    if (last < 2) return out_({ok: true, found: 0});
    var emails = sh.getRange(2, 1, last - 1, 1).getDisplayValues(), found = 0;
    for (var i = 0; i < emails.length; i++) {
      if (String(emails[i][0]).trim().toLowerCase() === email) { sh.getRange(i + 2, col).setValue(b.status); found++; }
    }
    return out_({ok: true, found: found});
  } catch (x) {
    return out_({ok: false, error: String(x.message || x)});
  } finally {
    try { lock.releaseLock(); } catch (y) {}
  }
}
