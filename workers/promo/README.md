# Promo pool Worker (siteholder-promo)

Sends new releases to everyone marked **Opted In** in column D of the Google Sheet "Siteholder Promo List 2026" (Contacts tab).
Each person gets a private link at `siteholderrecords.com/promo/<token>` to stream, leave feedback and then download WAV/MP3.
Brian and Billy run it from `/admin/promo/` (behind the existing Cloudflare Access rule on `/admin/*`).

| Piece | Where |
|---|---|
| Worker code | `workers/promo/src/` (`index.js` server, `promo-page.html` recipient page, `email.js` email) |
| Database | Cloudflare D1 `siteholder-promo`, tables in `schema.sql` |
| Masters and artwork | Private R2 bucket `siteholder-promo` (not public, not the preview audio bucket) |
| Admin pages | `admin/promo/` (dashboard) and `admin/promo/new/` (campaign builder) |
| Sheet connector | `apps-script/promo-list.gs` (Google Apps Script web app) |
| Email | Brevo transactional API, from info@siteholderrecords.com |

Rules it follows:
- Only column D = "Opted In" gets a promo. The Sheet is read again when you press Send **and** again as each batch goes out.
- Unsubscribes and spam complaints set column D to "Opted Out". Hard bounces set it to "Bounced". Nothing else in the Sheet changes.
- **Labels.** Each campaign is Siteholder or Dojostudio (Billy's label). Both send from info@siteholderrecords.com. Dojostudio campaigns go to column H = "Opted In", show the Dojostudio logo (`/images/dojostudio-logo.png` in the email, inline SVG on the page) in black and white, and come from the sender name "Dojostudio". A Dojostudio unsubscribe sets only column H to "Opted Out"; a Siteholder one only column D. A hard bounce sets both D and H to "Bounced".
- Test sends are kept apart from real stats, and Send stays locked until a test has gone out.
- Downloads unlock only after feedback, through signed links that expire (7, 14 or 30 days, per campaign).
- No email addresses, keys or Sheet IDs live in this public repo.

## Secrets (never in this repo)

| Name | What it is |
|---|---|
| `BREVO_KEY` | Brevo API key (SMTP & API → API keys) |
| `SHEET_URL` | Web app URL of the Apps Script |
| `SHEET_SECRET` | Same value as the Apps Script property `SECRET` |
| `LINK_SECRET` | Random value used to sign download links |
| `HOOK_SECRET` | Random value at the end of the Brevo webhook URL |
| `POSTAL_ADDRESS` | Postal address printed in the email footer (required for promo email) |

Set each with `npx wrangler secret put NAME` from this folder.

## One-time setup

1. `npm install`, then `npx wrangler login` (approve in the browser).
2. `npx wrangler d1 create siteholder-promo` and put the `database_id` it prints into `wrangler.toml`.
3. `npx wrangler r2 bucket create siteholder-promo`
4. `npm run db:remote` (creates the tables).
5. Apps Script: new standalone project, paste `apps-script/promo-list.gs`, add Script properties `SHEET_ID` and `SECRET`,
   Deploy → New deployment → Web app (Execute as: Me, Who has access: Anyone). Copy the URL.
6. Set the six secrets above.
7. `npx wrangler deploy` (adds the routes `siteholderrecords.com/promo/*` and `siteholderrecords.com/admin/api/promo*`, plus a 5-minute cron).
8. Brevo → Transactional → Settings → Webhooks: add `https://siteholderrecords.com/promo/hooks/brevo/<HOOK_SECRET>` with the events
   delivered, opened, hard bounce, soft bounce, blocked, spam, invalid email and unsubscribed.
9. Check that `https://siteholderrecords.com/admin/api/promo` asks for the admin login (Access), then send a test to your own address.

## Adding labels to an existing setup (once, December 2026)

1. `npx wrangler d1 execute siteholder-promo --remote --file migrations/001-labels.sql` (adds the label columns).
2. Paste the new `apps-script/promo-list.gs` into the Apps Script project, then **Deploy > Manage deployments > edit (pencil) > Version: New version > Deploy**. Editing the existing deployment keeps the same web app URL, so SHEET_URL doesn't change.
3. `npx wrangler deploy`.

Until step 2 is done, Dojostudio campaigns stop with a message asking for the script update, and Siteholder campaigns keep working.

## Opt-in reminder (/admin/promo/optin/)

One email, "Still want Siteholder promos?", to everyone still marked Sent in column D. It sends through Brevo, 40 every 5 minutes.
Each button opens a page with one confirm button, so mail scanners that open links can't answer for anyone.
Yes sets D to Opted In, No thanks to Opted Out; a bounce marks D and H Bounced. Test taps never touch the Sheet.
Setup, once: apply `migrations/002-optin.sql` to the live database, and redeploy the Sheet script as version 3 (it now accepts "Opted In").

## Local testing (nothing touches Cloudflare, Brevo or the Sheet)

Create `.dev.vars` (ignored by git) with `DEV=1`, `FAKE_MAIL=1`, `FAKE_SHEET=1`, `LINK_SECRET=...`, `HOOK_SECRET=...` and
`FAKE_SHEET_JSON='[{"email":"a@example.com","first":"A","last":"","status":"Opted In"}]'`, then:

```
npm run db:local
npm run dev        # http://localhost:8792/admin/promo/
```

Emails land in the local `outbox` table instead of being sent.

## Not in version 1

- "Download all" as one ZIP (each file downloads on its own).
- Picking recipients by tag (the Sheet has no tags yet; everyone Opted In gets it, minus anyone you untick).
