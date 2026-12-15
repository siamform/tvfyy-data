# tvfyy-data

Public data feed for TVfyy. A scheduled GitHub Action builds JSON files and publishes them on GitHub Pages:

**Base URL:** `https://siamform.github.io/tvfyy-data/v1/`

| File | Content |
|---|---|
| `manifest.json` | Generation times and counts |
| `status.json` | Last job results, used for health/monitoring |
| `channels.json` | All checked public channels with up to 6 sources each, used by the apps |
| `channels.web.json` | Only channels that play directly in a browser, used by the website |
| `categories.json`, `countries.json` | Facets with counts |
| `matches.json` | Fixtures and live scores (yesterday to +3 days) linked to channels |
| `hosts.json` | Allow-list of stream hosts for the optional relay |
| `state.json` | Health-check history (used to drop channels after repeated failures) |

## Sources

- Channels: [iptv-org](https://github.com/iptv-org/iptv), publicly available streams only. NSFW, blocklisted and closed channels are excluded.
- Fixtures/scores: ESPN public scoreboard endpoints (football leagues, NBA, NFL, MLB, NHL, cricket and more).

PRO channels are **not** here. They are added manually in the TVfyy admin panel and served only to subscribers.

## Schedule

- Every 2 hours: full build (channels plus a health check of every stream, then matches).
- Every 15 minutes: matches/live scores only (channels are reused from the last full build).
- A run that fails or produces bad data never replaces good data: `scripts/validate.mjs` blocks the deploy and the previous files stay live.

## Health-check rules

Each stream gets a real request (redirects followed, CORS checked on every hop, first variant playlist checked, 15 s deadline):

- `web`: plays in a browser.
- `app`: works, but only in the app (http://, no CORS, or needs headers).
- `geo`: returns 401/403/451 (may work in other countries).
- A stream is dropped after 3 failed checks in a row, or if it hasn't been OK for 48 hours.

## Run locally

```bash
node scripts/build.mjs                   # full
node scripts/build.mjs --matches         # matches only (needs a previous publish)
PROBE_LIMIT=300 node scripts/build.mjs   # quick test
node scripts/validate.mjs
```

## Optional: Cloudflare relay (free tier)

Without the relay, channels that browsers can't play show "Watch in the TVfyy app" on the website. With the relay, the website tries those channels through Cloudflare automatically.

1. Create a free Cloudflare account, then:
   ```bash
   cd worker
   npx wrangler login
   npx wrangler secret put SIGNING_SECRET   # any long random string
   npx wrangler deploy
   ```
2. Copy the worker URL (e.g. `https://tvfyy-relay.<you>.workers.dev`) into the website env var `NEXT_PUBLIC_HLS_RELAY_URL` on Vercel, then redeploy.

Limits and caveats:
- Free plan: 100,000 requests/day. Every playlist refresh and video segment is one request, so one viewer uses roughly 900 to 1,800 requests per hour. The free tier covers a small number of concurrent relay viewers.
- Cloudflare's terms restrict serving large amounts of video through Workers on the free plan. Use the relay only as a fallback, never as the main path.
- The relay only serves hosts in `hosts.json`, and every child URL is HMAC-signed, so it can't be used as an open proxy.

## Security

- Workflow permissions are least-privilege. Actions are pinned to commit SHAs.
- Each published file gets a build-provenance attestation (SLSA).
- Only one publish runs at a time (concurrency group).
