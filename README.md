# ReaperHub

A private, zero-dependency media workspace that lives entirely on GitHub Pages and streams
everything from one Google Drive vault.

**Live site:** <https://kryreaper.github.io/reaperhub/>
**Owner:** Kryreaper

Three modules behind one PIN:

| Module | What it is |
| --- | --- |
| **Reapify** | A Spotify-shaped music client over your Drive `music` folder — smart playlists, queue, synced LRC lyrics, offline artwork. |
| **ReaperStream** | A Netflix/YouTube-shaped video client for every other folder — Drive's own hardware player in a theatre shell, zero RAM. |
| **Arcade** | Hosted browser games, embedded fullscreen with an exit bar. Currently ships PokeSurvivor. |

No frameworks. No CDNs. No Google Fonts. No FontAwesome. No analytics. Inline SVG icons, system
fonts, vanilla ES modules.

**Obsidian** is the design language: a black-blue canvas, a single electric-blue accent, cyan as
the only highlight, tight radii and 1 px hairlines. The same tokens drive the hub, the lock
screen, Reapify, ReaperStream and the arcade.

![Hub](docs/screenshots/hub.png)

| Reapify | Album view |
| --- | --- |
| ![Reapify](docs/screenshots/reapify.png) | ![Album](docs/screenshots/album.png) |

![ReaperStream](docs/screenshots/stream.png)

---

## 1. Project layout

```text
/
├── index.html                 # SPA shell: PIN lock + Hub + Reapify + ReaperStream + Arcade
├── css/
│   ├── theme.css              # Obsidian tokens: black canvas, electric blue, cyan
│   └── components.css         # Cards, sidebar, player, drawers, modals, grids, responsive
├── js/
│   ├── crypto.js              # PBKDF2 + AES-GCM lockbox for the root folder id
│   ├── drive.js               # Drive v3 client, recursive crawl, localStorage index cache
│   ├── reapify.js             # Music UI + audio engine + lyrics sync
│   ├── media.js               # Video UI + Drive /preview theatre
│   └── app.js                 # Router, PIN gate, settings, arcade, sync orchestration
├── data/
│   └── catalog_meta.json      # Covers + lyrics manifest (written by the Python script)
├── assets/
│   └── covers/                # 500×500 album art, named {album_id}.jpg
├── scripts/
│   ├── sync_metadata.py       # Local PC: fetch covers + lyrics, then git push
│   └── requirements.txt
└── .nojekyll                  # Serve files as-is on GitHub Pages
```

---

## 2. Run it locally

Any static server works. The only hard requirement is **http(s)**, because the Web Crypto API is
unavailable on `file://`.

```powershell
cd reaperhub
python -m http.server 8765
# open http://127.0.0.1:8765/
```

Default PIN: **`2026`**

### Routes

`#/hub`, `#/reapify` and `#/stream` are the top level. Every inner view has a URL as well:
`#/reapify/album/<id>`, `#/reapify/artist/<id>`, `#/reapify/playlist/<id>`, `#/reapify/liked`,
`#/reapify/search`, `#/reapify/library`, `#/stream/category/<id>`, `#/stream/continue`,
`#/stream/search`. The URL is the single source of truth, so the browser's back/forward buttons,
refresh and bookmarks all behave like normal navigation.

---

## 3. How the PIN lock works

`js/crypto.js` holds a single `LOCKBOX` object:

```js
export const LOCKBOX = {
  version: 2,
  kdf: 'PBKDF2-SHA256',
  iterations: 210000,
  salt: '…',        // 16 random bytes, base64
  iv: '…',          // 12 random bytes, base64
  ciphertext: '…',  // AES-GCM( root folder id )
};
```

* Derivation: **PBKDF2-HMAC-SHA256, 210 000 iterations → 256-bit key**.
* Encryption: **AES-GCM-256** with a 12-byte IV and a 128-bit auth tag.
* The PIN is never stored. The folder id is never stored in plaintext.
* A wrong PIN fails the GCM tag check — that *is* the verifier, so there is no oracle to attack.
* The decrypted id lives in memory; optionally it is cached in `sessionStorage` for the tab
  (`SESSION_CACHE = true` in `crypto.js`). Set that to `false` if you want the PIN on every reload.

### Change the PIN

The published site has no settings screen, so rotation is a local, offline operation:

```powershell
node scripts\rotate-pin.mjs            # prompts for the current and new PIN
node scripts\rotate-pin.mjs --write    # same, and patches js/crypto.js
```

The script decrypts the current lockbox, re-encrypts the folder id with a fresh salt and IV under the
new PIN, and prints (or writes) the new `LOCKBOX` block. The folder id is never printed, and nothing
leaves the machine. Commit and push afterwards — the new PIN takes effect once Pages redeploys.

---

## 4. Drive layout

`drive.js` decrypts the root folder id, lists its children and then splits the vault in two:

* **`music`** (case-insensitive) is the *only* folder Reapify reads. Everything else is ignored for
  music.
* Every other **top-level folder** becomes a ReaperStream collection. A loose video file sitting in
  the vault root is collected into a **Loose videos** shelf.

Inside `music`, both shapes are supported and may coexist:

1. **Tidy:** `music / Artist / Album / tracks`
2. **Flat:** audio files directly in `music`, named `Title - Artist.ext`

Flat files are grouped into **virtual per-artist albums**. The id is deterministic, so the Python
script can target the same albums:

```text
virtual_album_id = "flat_" + fnv1a32(container_folder_id + "|" + lowercase(NFC(artist))).hex8
```

> Your library is currently the flat kind: one `music` folder with ~590 loose `Title - Artist` files.
> Reapify therefore shows one "Artist collection" per artist. If you later reorganise into
> Artist/Album folders, both the app and the sync script pick it up with no changes.

### Index cache

The crawl result is stored in `localStorage` (`reaperhub.drive.index.v3`, ~300 KB for this library) so
Reapify opens instantly. **Sync Drive** re-crawls. The Reapify *Sources* drawer has a **Clear cached
index** action that forces a rebuild.

---

## 5. Cover art & lyrics (offline-first)

Reapify never calls a metadata API. Priority for every album:

1. `data/catalog_meta.json` → `albums[albumId].cover` → `assets/covers/…`
2. Any image file inside the Drive album folder (Drive thumbnail)
3. A deterministic **generative SVG cover** derived from the artist + album name — never a broken
   image icon

Lyrics live in `catalog_meta.json` under `lyrics[drive_file_id]`:

* `syncedLyrics` — LRC `[mm:ss.xx]` lines → highlighted in real time, auto-scrolled, click-to-seek
* `plainLyrics` — shown as static text
* `instrumental: true` — shown as instrumental

### Network reality check

Only `github.io`, `googleapis.com` and `drive.google.com` are reachable from the target network.

* API calls and audio streaming (`www.googleapis.com/drive/v3/files/{id}?alt=media`) — fine.
* Video playback (`drive.google.com/file/d/{id}/preview`) — fine.
* Video thumbnails: `drive.google.com/thumbnail?id=…` **302-redirects to `lh3.googleusercontent.com`**,
  which is blocked there. Cards fall back to a clean film-icon tile. On unrestricted networks the
  thumbnails load normally. Album covers are unaffected because they are served from this repo.

---

## 6. Metadata sync script (`scripts/sync_metadata.py`)

Runs on your home PC (no firewall), keeps the repo current, and pushes to GitHub Pages.

### One-time setup

```powershell
cd reaperhub
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r scripts\requirements.txt
```

### Usage

```powershell
# See what it would do, without writing or pushing
python scripts\sync_metadata.py --dry-run --verbose

# Normal incremental sync: only new albums/tracks, then commit + push
python scripts\sync_metadata.py

# Useful switches
python scripts\sync_metadata.py --only-covers
python scripts\sync_metadata.py --only-lyrics
python scripts\sync_metadata.py --force --max-tracks 20
python scripts\sync_metadata.py --no-git
```

What it does:

1. Crawls `music` with the Drive API key (read-only, no OAuth), supporting both layouts above.
2. Loads `data/catalog_meta.json` and skips anything already processed (incremental).
3. **Covers:** iTunes Search API → MusicBrainz + Cover Art Archive fallback → centre-crop to
   500×500 JPEG q86 → `assets/covers/{album_id}.jpg`.
4. **Lyrics:** LRCLIB `/api/get` → `/api/search` fallback → stores `syncedLyrics` / `plainLyrics`
   keyed by Drive file id, with polite rate limits.
5. `git add -- assets/covers data/catalog_meta.json` → commit
   `chore(reapify): sync covers and lyrics YYYY-MM-DD` → `git push`, but only when something changed.

### Schedule it (optional)

Windows Task Scheduler — daily at 03:00 (single line; run in PowerShell):

```powershell
schtasks /Create /SC DAILY /ST 03:00 /TN "ReaperHub metadata sync" /TR "\"C:\Users\bendy\Desktop\reaperhub\.venv\Scripts\python.exe\" \"C:\Users\bendy\Desktop\reaperhub\scripts\sync_metadata.py\" --quiet"
```

Linux cron:

```cron
0 3 * * * cd ~/reaperhub && .venv/bin/python scripts/sync_metadata.py --quiet >> /tmp/reaperhub.log 2>&1
```

---

## 7. Deploy to GitHub Pages

This repo is published as a **project site**: `https://kryreaper.github.io/reaperhub/`.
Every path is relative, so it works both under `/<repo>/` and at a domain root.

```powershell
cd C:\Users\bendy\Desktop\reaperhub
git remote add origin https://github.com/kryreaper/reaperhub.git
git push -u origin main
```

Or, with the GitHub CLI:

```powershell
gh repo create reaperhub --public --source . --remote origin --push
```

Then **Settings → Pages → Build and deployment**:

* Source: **Deploy from a branch**
* Branch: **main**, folder: **/ (root)**
* Custom domain: none

Pages serves the site in under a minute. `.nojekyll` is already there.

> Deployed at <https://kryreaper.github.io/reaperhub/>. Renaming the repo to `kryreaper.github.io`
> would move it to the domain root with no code changes.

### Blocked network? Mirror it

If `github.io` is filtered, serve the same files from an allowed host. The app
is mirror-ready: paths are relative, and on any non-Pages host the Arcade loads
the game from the same origin (`./pokesurvivor/`).

* **[deploy/README.md](deploy/README.md)** — S3 + CloudFront (recommended), CloudFront in
  front of Pages, static hosts, and the offline single-file game.
* `deploy/upload-aws.ps1` — upload + cache headers + invalidation.
* `node scripts/check-mirror-paths.mjs` — fails the build if a root-absolute URL
  or a `kryreaper.github.io` link creeps back in.

The game also ships as a **116 MB single-file HTML** that runs offline from
`file://` (double-click, no server). The Arcade panel links to it under
“Download offline copy”.

---

## 8. Security notes

* The **Drive API key is public by design** and visible in `js/drive.js`. Restrict it in Google Cloud
  Console to the *Drive API* and to your site's HTTP referrers so it cannot be abused elsewhere.
  Everything it can reach is already public: the vault must be shared "anyone with the link".
* The **PIN is client-side**. It stops casual visitors, not someone who can run DevTools on an
  already-unlocked tab. That is inherent to a static, serverless page — the alternative is a real
  backend. Cached sessions vanish when the tab closes.
* There is **no settings UI and no admin surface**: nothing a visitor can click changes anything for
  anyone else. Likes, playlists, extra sources and the index cache are all `localStorage`, per browser.
* The page sends `noindex` and never contacts a third party.

---

## 9. Keyboard shortcuts

| Key | Action |
| --- | --- |
| `Space` | Play / pause |
| `←` / `→` | Seek 5s |
| `Shift` + `←` / `→` | Previous / next track |
| `Esc` | Close drawers, modals, theatre |

---

## 10. Credits

Built for **Kryreaper** — self-hosted, private, zero-dependency.
Reapify is an unapologetic Spotify clone with a hint of Ocarina of Time; the rest is Material
Design 3 and Netflix dark.
