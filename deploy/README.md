# Running ReaperHub on a restricted network

ReaperHub is a static site. It needs no server code, so the only question is
**which host the firewall allows** and **how the game is delivered**.

This folder documents the deployment options and the checks that keep them
working. Nothing here requires changing application code.

---

## What was verified (this workstation)

| Check | Result |
| --- | --- |
| ReaperHub relative paths | Pass — no root-absolute `src`/`href`/`url()` anywhere (`scripts/check-mirror-paths.mjs`) |
| Arcade game on a mirror | Resolves to same-origin `./pokesurvivor/` on any host that is not `*.github.io` or localhost |
| Offline single-file game | **Runs from `file://`** — 116,628,589 bytes, headless Chrome renders the main menu, zero CSP/fetch errors |
| Game build uses network | No — the standalone HTML contains no `fetch(`, no `XMLHttpRequest`, no `.pck` reference |
| jsDelivr serving `index.html` | `200 text/plain` — browsers render it as text, so it cannot host the app page |
| AWS / Cloudflare / Vercel credentials on this machine | None — distributions must be created by whoever owns the account |

### Important correction to the CDN-offload plan

jsDelivr enforces a **20 MB per-file limit** (GitHub raw is 100 MB, Cloudflare
Pages is 25 MB). The game's runtime asset (`.pck`) is roughly 77 MB, so:

- a jsDelivr-hosted **fetch interceptor cannot deliver the game's pck** — the
  CDN will reject the file before the game starts;
- the interceptor is unnecessary anyway: the published single-file build is
  fully inlined and boots from `file://` with no network at all.

Use CloudFront (no practical per-file limit) when you need the game online.

---

## Option A — S3 + CloudFront (recommended)

No per-file limits, valid `text/html`, one origin, enterprise-whitelisted domain.

```bash
# 1. Upload the static site
aws s3 sync . s3://reaperhub-site \
  --exclude ".git/*" --exclude ".venv/*" --exclude "docs/*" \
  --exclude "scripts/*" --exclude "deploy/*" --exclude "*.pyc"

# 2. Upload the game build (copy it from the game repo's build output)
aws s3 sync ../pokesurvivor-build s3://reaperhub-site/pokesurvivor

# 3. Cache policy: HTML short, hashed assets long
aws s3 cp index.html s3://reaperhub-site/index.html \
  --cache-control "no-cache" --content-type "text/html; charset=utf-8"

# 4. CloudFront: default root object = index.html, HTTPS only, compress on
```

The app then requests `./pokesurvivor/` on the same origin automatically — no
configuration needed.

## Option B — CloudFront in front of GitHub Pages (no re-upload)

1. Distribution origin: `kryreaper.github.io`, **Origin path**: `/reaperhub`.
2. Default root object: `index.html`.
3. Add a second cache behavior, path pattern `/pokesurvivor/*`, pointing at the
   same origin with **Origin path**: `/pokesurvivor-standalone`.
4. Because the game is served under the distribution origin, the app's
   `./pokesurvivor/` path stays same-origin.

Pages updates are picked up when the CloudFront TTL expires; invalidate
`/index.html` and `/js/*` after a deploy.

## Option C — Cloudflare Pages / Vercel / Netlify

The hub shell works, but the per-file size limit (25 MB on Pages) blocks the
77 MB game. Use one of those hosts for the shell and CloudFront for the game, or
skip C for the game entirely.

## Option D — Google Apps Script

Apps Script can serve a small launcher page, but it cannot host a 116 MB file or
this multi-file site. Its only useful role is a redirect to the CloudFront URL.

---

## Offline copy (file:// on a locked-down PC)

1. Download the single-file build (116 MB):
   <https://github.com/kryreaper/pokesurvivor-standalone/releases/download/v6.2-offline.1/PokeSurvivor-Standalone.html>
2. Double-click it. Verified: the game boots from `file://` with no server.
3. Saves are stored per-origin. Browsers isolate `file://` from the mirror, so
   use the in-game **Save files** export/import to move progress between the
   offline copy and the online mirror.

The Arcade panel now has a **Download offline copy** button that points at the
same release.

---

## Before shipping a mirror

```bash
node scripts/check-mirror-paths.mjs   # must print "clean"
```

It fails on root-absolute URLs and stray `kryreaper.github.io` links, which are
exactly what breaks a subpath mirror.

If the game lives somewhere else, set an override before the app module loads:

```html
<script>window.REAPERHUB_GAME_BASE = 'https://games.example.com/pokesurvivor/';</script>
```

## Same-origin Google API proxy (when the browser cannot reach googleapis)

If a network, proxy or browser policy blocks direct calls to
`www.googleapis.com`, let CloudFront fetch it on the browser's behalf. The app
detects a `*.cloudfront.net` host and calls `/drive/v3/files` first, falling
back to Google automatically if the behavior is missing.

On the distribution that serves the site (e.g. `d3cvwdeox953uy.cloudfront.net`):

1. **Origins → Create origin**
   * Origin domain: `www.googleapis.com`
   * Protocol: HTTPS only
   * Origin path: *(empty)*
   * Add no custom headers
2. **Behaviors → Create behavior**
   * Path pattern: `drive/v3/files*`
   * Origin: the `www.googleapis.com` origin
   * Viewer protocol policy: Redirect HTTP to HTTPS
   * Allowed HTTP methods: GET, HEAD, OPTIONS
   * Cache policy: **CachingDisabled** (this is media and API traffic)
   * Origin request policy: **AllViewer** (forwards the query string and headers)
   * Response headers policy: none
3. Wait for **Deployed**, then invalidate `/*`.

The app then performs every Drive call same-origin: no CORS, no referrer
filtering, and no dependence on the browser being able to reach Google
directly. `window.REAPERHUB_API_BASE` can override the base manually.
