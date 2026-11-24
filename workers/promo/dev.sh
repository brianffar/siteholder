#!/bin/bash
# Local test server for the promo Worker, with the site's pages beside it. Nothing here touches Cloudflare.
# Uses .dev.vars (local only, never committed): DEV=1, FAKE_MAIL=1, FAKE_SHEET=1, sample Sheet rows, test secrets.
cd "$(dirname "$0")"
SITE=.wrangler/site
mkdir -p "$SITE"
rsync -a --delete --exclude .git --exclude .claude --exclude workers --exclude node_modules --exclude .DS_Store ../../ "$SITE/"
exec npx wrangler dev --local --persist-to .wrangler/state --assets "$SITE" --port "${PORT:-8792}" --test-scheduled
