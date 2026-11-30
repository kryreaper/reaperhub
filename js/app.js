/**
 * ReaperHub — app.js
 * ---------------------------------------------------------------------------
 * The conductor: PIN gate → Drive bootstrap → SPA router → settings → arcade.
 *
 * Load order matters:
 *   crypto (decrypt root folder id)  →  drive.configure  →  mount modules
 *   →  index + metadata  →  render.
 *
 * Nothing above the fold requires the network. Even the settings modal works
 * offline; only "Sync" talks to googleapis.com.
 */

import {
  decryptFolderId,
  encryptFolderId,
  readSession,
  rememberSession,
  clearSession,
  ratePin,
  pinHint,
  MIN_PIN_LENGTH,
  CryptoErrorCode,
} from './crypto.js';
import { drive, DRIVE_API_KEY } from './drive.js';
import { reapify } from './reapify.js';
import { media } from './media.js';

/* ===========================================================================
 * Constants
 * =========================================================================== */

const ROUTES = ['hub', 'reapify', 'stream'];
const APP_VERSION = '1.0.0';
const ROOT_FOLDER_HINT = '1rRAIh…4RRV2L';

/**
 * Arcade catalogue. Append an object here to add a game — nothing else.
 *   id          stable slug
 *   name        card title
 *   description one line
 *   url         https URL (same origin preferred)
 *   tag         small badge
 *   icon        sprite id (i-gamepad, i-sparkle, …)
 */
const ARCADE_GAMES = [
  {
    id: 'pokesurvivor',
    name: 'PokeSurvivor',
    description: 'Auto-battler survivor run through a pocket-monster gauntlet.',
    url: 'https://kryreaper.github.io/pokesurvivor-standalone/',
    tag: 'Survivor',
    icon: 'i-gamepad',
  },
];

/* ===========================================================================
 * Tiny DOM helpers
 * =========================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const esc = (value) =>
  String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

function relativeTime(timestamp) {
  const t = Number(timestamp) || 0;
  if (!t) return '—';
  const diff = Date.now() - t;
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} d`;
  return new Date(t).toLocaleDateString();
}

function mask(value) {
  const str = String(value || '');
  if (str.length <= 10) return str;
  return `${str.slice(0, 6)}…${str.slice(-4)}`;
}

/* ===========================================================================
 * App state
 * =========================================================================== */

const state = {
  unlocked: false,
  rootFolderId: null,
  booted: false,
  syncing: false,
  arcadeGame: null,
  route: 'hub',
};

let activeModalClose = null;

/* ===========================================================================
 * Toasts
 * =========================================================================== */

const TOAST_ICONS = {
  success: 'i-check',
  error: 'i-alert',
  info: 'i-info',
};

/**
 * @param {string} message
 * @param {'success'|'error'|'info'} [type]
 * @param {number} [duration]
 */
function toast(message, type = 'success', duration = 2600) {
  const stack = $('#toast-stack');
  if (!stack) return;

  const el = document.createElement('div');
  el.className = `toast${type === 'error' ? ' toast--error' : type === 'info' ? ' toast--info' : ''}`;
  el.innerHTML = `<svg class="icon"><use href="#${TOAST_ICONS[type] || 'i-check'}" /></svg><span>${esc(
    message
  )}</span>`;
  stack.appendChild(el);

  const remove = () => {
    el.classList.add('is-out');
    window.setTimeout(() => el.remove(), 320);
  };
  const timer = window.setTimeout(remove, duration);
  el.addEventListener('click', () => {
    window.clearTimeout(timer);
    remove();
  });

  while (stack.children.length > 4) stack.firstElementChild.remove();
}

/* ===========================================================================
 * Modals
 * =========================================================================== */

/**
 * @param {{ title: string, subtitle?: string, body?: string, footer?: string, size?: string,
 *           onMount?: (root: HTMLElement, close: () => void) => void }} options
 * @returns {() => void} close
 */
function openModal(options) {
  const root = $('#modal-root');
  const shell = $('#modal-shell');
  const content = $('#modal-content');
  if (!root || !shell || !content) return () => {};

  const close = () => {
    root.hidden = true;
    content.innerHTML = '';
    activeModalClose = null;
  };

  shell.className = `modal${options.size === 'lg' ? ' modal--lg' : ''}`;
  content.innerHTML = `
    <div class="modal-head">
      <div class="modal-head-text">
        <h2 class="modal-title" id="modal-title">${esc(options.title || '')}</h2>
        ${options.subtitle ? `<p class="modal-sub">${esc(options.subtitle)}</p>` : ''}
      </div>
      <button class="modal-close" type="button" data-close="1" aria-label="Close dialog">
        <svg class="icon"><use href="#i-x" /></svg>
      </button>
    </div>
    <div class="modal-body" id="modal-body">${options.body || ''}</div>
    ${options.footer ? `<div class="modal-foot">${options.footer}</div>` : ''}
  `;

  root.hidden = false;
  activeModalClose = close;

  $$('[data-close]', content).forEach((btn) => btn.addEventListener('click', close));
  if (typeof options.onMount === 'function') options.onMount(content, close);

  const autoFocus = content.querySelector('[data-autofocus]');
  if (autoFocus) window.setTimeout(() => autoFocus.focus(), 40);

  return close;
}

function closeModal() {
  if (activeModalClose) activeModalClose();
}

/**
 * Resolve when the modal root is hidden, however it was hidden
 * (button, scrim, Escape, or programmatic close).
 * @param {() => void} callback
 * @returns {() => void} unsubscribe
 */
function watchModalClose(callback) {
  const root = $('#modal-root');
  if (!root) return () => {};
  const observer = new MutationObserver(() => {
    if (root.hidden) {
      observer.disconnect();
      callback();
    }
  });
  observer.observe(root, { attributes: true, attributeFilter: ['hidden'] });
  return () => observer.disconnect();
}

/**
 * @param {{ title: string, message: string, confirmLabel?: string, danger?: boolean }} options
 * @returns {Promise<boolean>}
 */
function confirmDialog(options) {
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe = () => {};

    const finish = (value) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      resolve(value);
      close();
    };

    const close = openModal({
      title: options.title,
      body: `<p class="about-text" style="padding-top:4px">${esc(options.message)}</p>`,
      footer: `<button class="btn btn--text" type="button" data-cancel>Cancel</button>
        <button class="btn ${options.danger ? 'btn--danger' : 'btn--filled'}" type="button" data-confirm>
          ${esc(options.confirmLabel || 'Confirm')}
        </button>`,
      onMount(root) {
        root.querySelector('[data-cancel]').addEventListener('click', () => finish(false));
        root.querySelector('[data-confirm]').addEventListener('click', () => finish(true));
      },
    });

    unsubscribe = watchModalClose(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    });
  });
}

/**
 * @param {{ title: string, label: string, value?: string, placeholder?: string, confirmLabel?: string, hint?: string }} options
 * @returns {Promise<string|null>}
 */
function promptDialog(options) {
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe = () => {};

    const finish = (value) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      resolve(value);
      close();
    };

    const close = openModal({
      title: options.title,
      body: `<form id="prompt-form" autocomplete="off">
        <div class="field">
          <label class="field-label" for="prompt-input">${esc(options.label || 'Value')}</label>
          <input class="input" id="prompt-input" type="text" maxlength="120" data-autofocus
            value="${esc(options.value || '')}" placeholder="${esc(options.placeholder || '')}" />
          ${options.hint ? `<span class="field-hint">${esc(options.hint)}</span>` : ''}
        </div>
      </form>`,
      footer: `<button class="btn btn--text" type="button" data-cancel>Cancel</button>
        <button class="btn btn--filled" type="submit" form="prompt-form">
          ${esc(options.confirmLabel || 'Save')}
        </button>`,
      onMount(root) {
        const form = root.querySelector('#prompt-form');
        const input = root.querySelector('#prompt-input');
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          const value = input.value.trim();
          if (!value) {
            input.focus();
            return;
          }
          finish(value);
        });
        root.querySelector('[data-cancel]').addEventListener('click', () => finish(null));
        input.select();
      },
    });

    unsubscribe = watchModalClose(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    });
  });
}

/* ===========================================================================
 * Settings & About
 * =========================================================================== */

function settingsHtml() {
  const stats = drive.library ? drive.stats : { tracks: 0, albums: 0, artists: 0, videos: 0, categories: 0, bytes: 0 };
  const session = readSession();
  const cache = drive.cacheMeta();

  return `
    <div class="set-group">
      <div class="set-group-title"><svg class="icon icon--sm"><use href="#i-lock" /></svg> Session</div>
      <div class="set-row">
        <div class="set-row-text">
          <div class="set-row-title">Vault unlocked</div>
          <div class="set-row-desc">Root folder decrypted in memory with AES-GCM. It is never written to disk in plaintext.</div>
        </div>
        <span class="src-badge">Unlocked</span>
      </div>
      <div class="set-row">
        <div class="set-row-text">
          <div class="set-row-title">Root folder ID</div>
          <div class="set-mono">${esc(mask(state.rootFolderId || ''))}</div>
        </div>
        <div class="set-row-control">
          <button class="btn btn--text btn--sm" type="button" data-copy="${esc(state.rootFolderId || '')}">Copy</button>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-text">
          <div class="set-row-title">Drive API key</div>
          <div class="set-mono">${esc(mask(DRIVE_API_KEY))}</div>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-text">
          <div class="set-row-title">Tab session cache</div>
          <div class="set-row-desc">${
            session
              ? `Unlocked until this tab closes (PIN fingerprint ${esc(session.hint || '—')}).`
              : 'Not cached — a PIN will be required on the next reload.'
          }</div>
        </div>
        <div class="set-row-control">
          <button class="btn btn--outlined btn--sm" type="button" data-lock-now>Lock now</button>
        </div>
      </div>
    </div>

    <div class="set-group">
      <div class="set-group-title"><svg class="icon icon--sm"><use href="#i-drive" /></svg> Library</div>
      <div class="set-row">
        <div class="set-row-text">
          <div class="set-row-title">${stats.tracks} tracks · ${stats.albums} albums · ${stats.videos} videos</div>
          <div class="set-row-desc">
            ${
              cache.cached
                ? `Cached index: ${(cache.bytes / 1024).toFixed(0)} KB, fetched ${esc(relativeTime(cache.fetchedAt))}.`
                : 'No cached index yet.'
            }
          </div>
        </div>
        <div class="set-row-control">
          <button class="btn btn--tonal btn--sm" type="button" data-sync-now>
            <svg class="icon icon--sm"><use href="#i-refresh" /></svg> Sync
          </button>
        </div>
      </div>
    </div>

    <div class="set-group">
      <div class="set-group-title"><svg class="icon icon--sm"><use href="#i-lock" /></svg> Change access PIN</div>
      <p class="about-text" style="margin-bottom:12px">
        The PIN never touches the server. This tool re-encrypts your root folder ID locally and prints
        the new <span class="kbd">LOCKBOX</span> block for <span class="kbd">js/crypto.js</span>. Until you
        commit that change, the old PIN keeps working.
      </p>
      <div class="set-pin-form">
        <div class="field">
          <label class="field-label" for="pin-new">New PIN</label>
          <input class="input" id="pin-new" type="password" autocomplete="new-password" spellcheck="false"
            placeholder="At least ${MIN_PIN_LENGTH} characters" />
        </div>
        <div class="field">
          <label class="field-label" for="pin-confirm">Repeat PIN</label>
          <input class="input" id="pin-confirm" type="password" autocomplete="new-password" spellcheck="false"
            placeholder="Repeat" />
        </div>
        <button class="btn btn--filled btn--sm" type="button" data-generate-pin>Generate</button>
      </div>
      <div class="field-hint" id="pin-strength" style="margin-top:8px"></div>
      <div class="snippet" id="pin-snippet" hidden>
        <button class="btn btn--tonal btn--sm snippet-copy" type="button" data-copy-snippet>Copy</button>
        <pre id="pin-snippet-code"></pre>
      </div>
      <div id="pin-warning"></div>
    </div>

    <div class="set-group">
      <div class="set-group-title"><svg class="icon icon--sm"><use href="#i-trash" /></svg> Local data</div>
      <div class="set-row">
        <div class="set-row-text">
          <div class="set-row-title">Cached Drive index</div>
          <div class="set-row-desc">Clearing forces a full re-crawl on the next open. Nothing is deleted from Drive.</div>
        </div>
        <div class="set-row-control">
          <button class="btn btn--outlined btn--sm" type="button" data-clear-index>Clear</button>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-text">
          <div class="set-row-title">Liked songs &amp; playlists</div>
          <div class="set-row-desc">Stored in this browser only. This cannot be undone.</div>
        </div>
        <div class="set-row-control">
          <button class="btn btn--danger btn--sm" type="button" data-clear-local>Wipe</button>
        </div>
      </div>
    </div>

    <div class="set-group">
      <div class="set-group-title"><svg class="icon icon--sm"><use href="#i-sparkle" /></svg> About</div>
      <div class="about-credits">
        <div class="about-name">ReaperHub <span style="color:var(--on-surface-faint);font-weight:500">v${APP_VERSION}</span></div>
        <p class="about-text">
          A private, zero-dependency media workspace built for <strong>Kryreaper</strong>. Reapify and
          ReaperStream read a single Google Drive vault; catalog metadata is served from this repo so
          nothing third-party is ever contacted.
        </p>
        <div class="about-links">
          <a href="https://github.com/kryreaper" target="_blank" rel="noopener noreferrer">GitHub</a>
          <a href="https://kryreaper.github.io/" target="_blank" rel="noopener noreferrer">kryreaper.github.io</a>
          <button class="btn btn--text btn--sm" type="button" data-open-about style="padding:0;height:auto">Credits</button>
        </div>
      </div>
    </div>
  `;
}

function openSettings() {
  openModal({
    title: 'Settings',
    subtitle: 'ReaperHub · private workspace',
    size: 'lg',
    body: settingsHtml(),
    footer: `<button class="btn btn--text" type="button" data-close="1">Close</button>
      <button class="btn btn--danger" type="button" data-lock-now>Lock</button>`,
    onMount(root, close) {
      const newPin = root.querySelector('#pin-new');
      const confirmPin = root.querySelector('#pin-confirm');
      const strength = root.querySelector('#pin-strength');

      const refreshStrength = () => {
        const value = newPin.value;
        if (!value) {
          strength.textContent = '';
          return;
        }
        const rating = ratePin(value);
        const color = ['var(--danger)', 'var(--danger)', 'var(--warning)', 'var(--emerald)', 'var(--emerald)'][
          rating.score
        ];
        strength.innerHTML = `<span style="color:${color};font-weight:600">${esc(rating.label)}</span>${
          rating.reasons.length ? ` · ${esc(rating.reasons[0])}` : ''
        }`;
      };
      newPin.addEventListener('input', refreshStrength);

      root.querySelectorAll('[data-copy]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const ok = await copyText(btn.dataset.copy);
          toast(ok ? 'Copied.' : 'Copy blocked by the browser.', ok ? 'success' : 'error', 1600);
        });
      });

      root.querySelectorAll('[data-lock-now]').forEach((btn) =>
        btn.addEventListener('click', () => {
          close();
          lock();
        })
      );

      const syncBtn = root.querySelector('[data-sync-now]');
      if (syncBtn) {
        syncBtn.addEventListener('click', async () => {
          syncBtn.disabled = true;
          syncBtn.classList.add('is-busy');
          try {
            await syncLibrary({ force: true });
            toast('Library synced.', 'success');
            close();
            openSettings();
          } catch (err) {
            toast(err && err.message ? err.message : 'Sync failed.', 'error', 5000);
            syncBtn.disabled = false;
            syncBtn.classList.remove('is-busy');
          }
        });
      }

      root.querySelector('[data-generate-pin]').addEventListener('click', async () => {
        const pin = newPin.value;
        const repeat = confirmPin.value;
        const warning = root.querySelector('#pin-warning');
        const snippet = root.querySelector('#pin-snippet');
        const code = root.querySelector('#pin-snippet-code');

        warning.innerHTML = '';
        if (pin.length < MIN_PIN_LENGTH) {
          warning.innerHTML = `<div class="field-hint" style="color:var(--danger);margin-top:8px">Use at least ${MIN_PIN_LENGTH} characters.</div>`;
          return;
        }
        if (pin !== repeat) {
          warning.innerHTML = `<div class="field-hint" style="color:var(--danger);margin-top:8px">The two PINs do not match.</div>`;
          return;
        }

        try {
          const result = await encryptFolderId(state.rootFolderId, pin);
          code.textContent = result.snippet;
          snippet.hidden = false;
          snippet.dataset.snippet = result.snippet;
          warning.innerHTML = `<div class="field-hint" style="color:var(--warning);margin-top:8px">
            Paste this over the <span class="kbd">LOCKBOX</span> object in <span class="kbd">js/crypto.js</span>,
            then commit &amp; push. The new PIN only takes effect after the site redeploys.
          </div>`;
          toast('New lockbox generated — copy the snippet.', 'info', 3600);
        } catch (err) {
          warning.innerHTML = `<div class="field-hint" style="color:var(--danger);margin-top:8px">${esc(
            err && err.message ? err.message : 'Encryption failed.'
          )}</div>`;
        }
      });

      root.querySelector('[data-copy-snippet]').addEventListener('click', async () => {
        const snippet = root.querySelector('#pin-snippet');
        const ok = await copyText(snippet.dataset.snippet || '');
        toast(ok ? 'Snippet copied.' : 'Copy blocked by the browser.', ok ? 'success' : 'error', 1600);
      });

      root.querySelector('[data-clear-index]').addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: 'Clear cached index?',
          message: 'The next open will re-crawl Drive and take longer. Drive itself is untouched.',
          confirmLabel: 'Clear cache',
          danger: true,
        });
        if (!ok) return;
        drive.clearCache();
        toast('Index cache cleared. Press Sync to rebuild.', 'success');
      });

      root.querySelector('[data-clear-local]').addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: 'Wipe local library data?',
          message:
            'Liked songs, custom playlists, cached durations, extra sources and the Drive index will be removed from this browser. This cannot be undone.',
          confirmLabel: 'Wipe everything',
          danger: true,
        });
        if (!ok) return;
        ['reapify.liked.v1', 'reapify.playlists.v1', 'reapify.sources.v1', 'reapify.durations.v1', 'reapify.prefs.v1', 'stream.continue.v1', 'reaperhub.drive.index.v3'].forEach(
          (key) => {
            try {
              localStorage.removeItem(key);
            } catch {
              /* noop */
            }
          }
        );
        toast('Local data wiped. Reloading…', 'success', 1600);
        window.setTimeout(() => window.location.reload(), 900);
      });

      root.querySelector('[data-open-about]').addEventListener('click', () => {
        close();
        openAbout();
      });
    },
  });
}

function openAbout() {
  openModal({
    title: 'About ReaperHub',
    subtitle: `Version ${APP_VERSION}`,
    body: `
      <div class="about-credits">
        <div class="about-name">Built for Kryreaper</div>
        <p class="about-text">
          ReaperHub is a single-page, zero-dependency workspace over a Google Drive vault. Music is
          indexed recursively from the <strong>music</strong> folder; everything else becomes
          ReaperStream. Album art and synced lyrics are served from this repository, never from a
          third-party API, so it keeps working on a locked-down network.
        </p>
      </div>
      <div class="set-group">
        <div class="set-group-title">Privacy</div>
        <p class="about-text">
          The PIN is never stored. Your root folder ID is encrypted with PBKDF2-SHA256 (210 000 rounds)
          and AES-GCM-256; it is decrypted in memory only, and optionally cached in
          <span class="kbd">sessionStorage</span> for this tab. No analytics, no fonts, no CDNs, no
          cookies, no telemetry.
        </p>
      </div>
      <div class="set-group">
        <div class="set-group-title">Stack</div>
        <p class="about-text">
          Vanilla ES modules · Material Design 3 tokens · Spotify-dark Reapify · Drive /preview theatre.
          Icons are inline SVG. Artwork falls back to deterministic generative covers so a broken image
          never appears.
        </p>
      </div>
      <div class="set-group">
        <div class="set-group-title">Links</div>
        <div class="about-links">
          <a href="https://github.com/kryreaper" target="_blank" rel="noopener noreferrer">github.com/kryreaper</a>
          <a href="https://kryreaper.github.io/" target="_blank" rel="noopener noreferrer">kryreaper.github.io</a>
          <a href="https://drive.google.com/drive/folders/${esc(state.rootFolderId || '')}" target="_blank" rel="noopener noreferrer">Open the vault in Drive</a>
        </div>
      </div>
      <div class="set-group">
        <div class="set-group-title">Keyboard</div>
        <p class="about-text">
          <span class="kbd">Space</span> play/pause ·
          <span class="kbd">←</span>/<span class="kbd">→</span> seek ·
          <span class="kbd">Shift</span>+<span class="kbd">←</span>/<span class="kbd">→</span> previous/next ·
          <span class="kbd">Esc</span> close panels
        </p>
      </div>
    `,
    footer: `<button class="btn btn--text" type="button" data-close="1">Close</button>`,
  });
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/* ===========================================================================
 * Arcade
 * =========================================================================== */

function arcadeCard(game, { compact = false } = {}) {
  return `<div class="arcade-card">
    <div class="arcade-card-art">
      <svg class="icon icon--lg"><use href="#${esc(game.icon || 'i-gamepad')}" /></svg>
    </div>
    <div class="arcade-card-name">${esc(game.name)}</div>
    <div class="arcade-card-desc">${esc(game.description)}</div>
    <div class="arcade-card-actions">
      <button class="btn btn--filled btn--sm" type="button" data-arcade-play="${esc(game.id)}">
        <svg class="icon icon--sm icon--fill"><use href="#i-play" /></svg> Play
      </button>
      ${
        compact
          ? ''
          : `<a class="btn btn--outlined btn--sm" href="${esc(game.url)}" target="_blank" rel="noopener noreferrer">
              <svg class="icon icon--sm"><use href="#i-external" /></svg> New tab
            </a>`
      }
    </div>
  </div>`;
}

function renderArcade() {
  const grid = $('#hub-arcade-grid');
  if (grid) {
    grid.innerHTML = ARCADE_GAMES.map((game) => arcadeCard(game)).join('');
  }
  const desc = $('#hub-arcade-desc');
  if (desc) {
    desc.textContent =
      ARCADE_GAMES.length === 1
        ? `${ARCADE_GAMES[0].name} is loaded and ready — embedded fullscreen with an exit bar.`
        : `${ARCADE_GAMES.length} hosted games, embedded fullscreen with an escape hatch.`;
  }
}

function openArcadePicker() {
  openModal({
    title: 'Arcade',
    subtitle: 'Hosted games · embedded or new tab',
    size: 'lg',
    body: `<div class="arcade-grid">${ARCADE_GAMES.map((game) => arcadeCard(game)).join('')}</div>`,
    footer: `<button class="btn btn--text" type="button" data-close="1">Close</button>`,
    onMount(root, close) {
      root.addEventListener('click', (event) => {
        const play = event.target.closest('[data-arcade-play]');
        if (!play) return;
        close();
        launchArcade(play.dataset.arcadePlay);
      });
    },
  });
}

function launchArcade(gameId) {
  const game = ARCADE_GAMES.find((g) => g.id === gameId);
  if (!game) return;

  const modal = $('#arcade-modal');
  const frame = $('#arcade-frame');
  const loading = $('#arcade-loading');
  const title = $('#arcade-title');
  if (!modal || !frame) return;

  state.arcadeGame = game;
  title.textContent = game.name;
  loading.classList.remove('is-done');
  modal.hidden = false;
  document.body.style.overflow = 'hidden';

  frame.onload = () => {
    window.setTimeout(() => loading.classList.add('is-done'), 250);
  };
  frame.src = game.url;

  // If the iframe is blocked or slow, fail soft rather than staring at a spinner.
  window.setTimeout(() => loading.classList.add('is-done'), 6000);
}

function closeArcade() {
  const modal = $('#arcade-modal');
  const frame = $('#arcade-frame');
  if (!modal) return;
  modal.hidden = true;
  if (frame) frame.src = 'about:blank';
  state.arcadeGame = null;
  document.body.style.overflow = '';
}

/* ===========================================================================
 * Hub stats
 * =========================================================================== */

function updateHubStats() {
  const stats = drive.library ? drive.stats : null;
  const set = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  };

  if (!stats) {
    set('stat-tracks', '—');
    set('stat-albums', '—');
    set('stat-videos', '—');
    set('stat-sync', '—');
    return;
  }

  set('stat-tracks', stats.tracks.toLocaleString());
  set('stat-albums', stats.albums.toLocaleString());
  set('stat-videos', stats.videos.toLocaleString());
  set('stat-sync', drive.fetchedAt ? relativeTime(drive.fetchedAt) : '—');
}

/* ===========================================================================
 * Sync orchestration
 * =========================================================================== */

/**
 * @param {{ force?: boolean }} [options]
 */
async function syncLibrary(options = {}) {
  if (state.syncing) return null;
  state.syncing = true;
  const sources = reapify.getSources();

  try {
    const result = await drive.loadIndex({
      force: Boolean(options.force),
      sources,
      onProgress(progress) {
        if (progress.phase === 'warn') toast(progress.message, 'info', 4200);
      },
    });

    await drive.loadMeta({ force: true });

    reapify.onLibraryUpdated();
    media.onLibraryUpdated();
    updateHubStats();

    if (!result.fromCache) {
      const stats = drive.stats;
      toast(`Indexed ${stats.tracks} tracks · ${stats.videos} videos.`, 'success', 3200);
    }
    return result;
  } catch (err) {
    console.error('[app] sync failed', err);
    if (drive.library) {
      toast('Drive unreachable — showing the cached library.', 'info', 4200);
      reapify.onLibraryUpdated();
      media.onLibraryUpdated();
      return null;
    }
    throw err;
  } finally {
    state.syncing = false;
  }
}

/* ===========================================================================
 * Router
 * =========================================================================== */

function currentRoute() {
  const raw = String(window.location.hash || '').replace(/^#\/?/, '').trim();
  const route = raw.split('/')[0];
  return ROUTES.includes(route) ? route : 'hub';
}

function go(route) {
  if (!ROUTES.includes(route)) return;
  const target = `#/${route}`;
  if (window.location.hash === target) {
    applyRoute();
  } else {
    window.location.hash = target;
  }
}

function applyRoute() {
  const route = currentRoute();
  state.route = route;

  $$('.view').forEach((view) => view.classList.toggle('is-active', view.id === `view-${route}`));
  $$('[data-route]').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.route === route);
  });

  if (route !== 'stream') media.exitTheater();
  if (route !== 'hub') closeArcade();

  if (route === 'reapify') reapify.show();
  if (route === 'stream') media.show();
  if (route === 'hub') updateHubStats();

  document.title =
    route === 'reapify' ? 'Reapify — ReaperHub' : route === 'stream' ? 'ReaperStream — ReaperHub' : 'ReaperHub';
}

/* ===========================================================================
 * PIN gate
 * =========================================================================== */

function pinElements() {
  return {
    screen: $('#pin-screen'),
    card: $('#pin-card'),
    input: $('#pin-input'),
    form: $('#pin-form'),
    error: $('#pin-error'),
    keypad: $('#pin-keypad'),
    submit: $('.pin-submit'),
  };
}

function showPinError(message) {
  const { error, card, input } = pinElements();
  if (error) {
    error.textContent = message;
    error.classList.add('is-visible');
  }
  if (card) {
    card.classList.remove('is-shaking');
    // Force reflow so the animation can restart on consecutive failures.
    void card.offsetWidth;
    card.classList.add('is-shaking');
  }
  if (input) {
    input.value = '';
    input.focus();
  }
}

function clearPinError() {
  const { error } = pinElements();
  if (error) {
    error.textContent = '';
    error.classList.remove('is-visible');
  }
}

function setPinBusy(busy) {
  const { input, submit, keypad } = pinElements();
  if (input) input.disabled = busy;
  if (submit) submit.disabled = busy;
  if (keypad) {
    $$('button', keypad).forEach((btn) => {
      btn.disabled = busy;
    });
  }
}

async function handlePinSubmit(event) {
  event.preventDefault();
  const { input, error } = pinElements();
  const pin = String(input ? input.value : '').trim();

  if (!pin) {
    showPinError('Enter your PIN to continue.');
    return;
  }

  clearPinError();
  setPinBusy(true);
  if (error) {
    error.textContent = 'Decrypting…';
    error.classList.add('is-visible');
  }

  try {
    const folderId = await decryptFolderId(pin);
    rememberSession(folderId, pin);
    await unlock(folderId);
  } catch (err) {
    const isWrong = err && err.code === CryptoErrorCode.WRONG_PIN;
    showPinError(
      isWrong
        ? 'Wrong PIN. Try again.'
        : err && err.code === CryptoErrorCode.NO_WEB_CRYPTO
          ? 'Web Crypto unavailable — open this site over https.'
          : 'Could not unlock. Check the console for details.'
    );
    if (!isWrong) console.error('[app] unlock failed', err);
  } finally {
    setPinBusy(false);
  }
}

function bindPinScreen() {
  const { form, keypad, input, card } = pinElements();
  if (form) form.addEventListener('submit', handlePinSubmit);

  if (keypad) {
    keypad.addEventListener('click', (event) => {
      const button = event.target.closest('[data-key]');
      if (!button || !input) return;
      const key = button.dataset.key;
      clearPinError();
      if (key === 'back') input.value = input.value.slice(0, -1);
      else if (key === 'clear') input.value = '';
      else if (input.value.length < 24) input.value += key;
      input.focus();
    });
  }

  if (input) {
    input.addEventListener('input', clearPinError);
    window.setTimeout(() => input.focus(), 120);
  }

  if (card) {
    card.addEventListener('animationend', () => card.classList.remove('is-shaking'));
  }
}

/* ===========================================================================
 * Unlock / lock
 * =========================================================================== */

async function unlock(folderId, { fromSession = false } = {}) {
  state.rootFolderId = folderId;
  state.unlocked = true;

  drive.configure({ apiKey: DRIVE_API_KEY, rootFolderId: folderId });

  const pin = pinElements();
  if (pin.screen) pin.screen.hidden = true;
  const app = $('#app');
  if (app) app.hidden = false;

  if (!state.booted) {
    state.booted = true;
    mountModules();
    bindGlobal();
    renderArcade();
    go(currentRoute());
  }

  applyRoute();
  updateHubStats();

  // Restore the player's remembered position at a sane level.
  if (!fromSession) {
    toast('Unlocked. Decrypting your vault…', 'info', 1800);
  }

  try {
    await syncLibrary({ force: false });
  } catch (err) {
    toast(err && err.message ? err.message : 'Could not reach Google Drive.', 'error', 7000);
  }

  updateHubStats();
}

let modulesMounted = false;

function mountModules() {
  if (modulesMounted) return;
  modulesMounted = true;

  const ctx = {
    toast,
    openModal,
    confirm: confirmDialog,
    prompt: promptDialog,
    syncLibrary,
    go,
    lock,
    openSettings,
  };

  reapify.mount(ctx);
  media.mount(ctx);
}

function lock() {
  clearSession();
  state.unlocked = false;

  const audio = document.getElementById('rp-audio');
  if (audio) audio.pause();
  if (modulesMounted) media.exitTheater();
  closeArcade();
  closeModal();

  const app = $('#app');
  if (app) app.hidden = true;

  const pin = pinElements();
  if (pin.screen) pin.screen.hidden = false;
  if (pin.input) {
    pin.input.value = '';
    window.setTimeout(() => pin.input.focus(), 80);
  }
  clearPinError();
  document.title = 'ReaperHub';
}

/* ===========================================================================
 * Global bindings
 * =========================================================================== */

function bindGlobal() {
  document.addEventListener('click', (event) => {
    const routeEl = event.target.closest('[data-route]');
    if (routeEl) {
      event.preventDefault();
      go(routeEl.dataset.route);
      return;
    }

    const playGame = event.target.closest('[data-arcade-play]');
    if (playGame) {
      launchArcade(playGame.dataset.arcadePlay);
      return;
    }

    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;

    if (action === 'settings') openSettings();
    else if (action === 'about') openAbout();
    else if (action === 'lock') lock();
    else if (action === 'open-arcade') openArcadePicker();
  });

  const scrim = $('.modal-scrim');
  if (scrim) scrim.addEventListener('click', closeModal);

  const arcadeModal = $('#arcade-modal');
  if (arcadeModal) {
    arcadeModal.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-arcade]');
      if (!btn) return;
      const action = btn.dataset.arcade;
      if (action === 'exit') closeArcade();
      else if (action === 'newtab' && state.arcadeGame) {
        window.open(state.arcadeGame.url, '_blank', 'noopener,noreferrer');
      } else if (action === 'reload') {
        const frame = $('#arcade-frame');
        if (frame && state.arcadeGame) {
          const loading = $('#arcade-loading');
          if (loading) loading.classList.remove('is-done');
          frame.src = state.arcadeGame.url;
        }
      }
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (activeModalClose) {
      closeModal();
      return;
    }
    if (arcadeModal && !arcadeModal.hidden) closeArcade();
  });

  window.addEventListener('hashchange', applyRoute);
}

/* ===========================================================================
 * Boot
 * =========================================================================== */

function boot() {
  bindPinScreen();

  const session = readSession();
  if (session && session.id) {
    // Same tab, already unlocked once: skip the PIN prompt.
    unlock(session.id, { fromSession: true }).catch((err) => {
      console.error('[app] session restore failed', err);
      clearSession();
      const pin = pinElements();
      if (pin.screen) pin.screen.hidden = false;
      const app = $('#app');
      if (app) app.hidden = true;
    });
    return;
  }

  // Cold start: only the lock screen is visible.
  const app = $('#app');
  if (app) app.hidden = true;
  const pin = pinElements();
  if (pin.screen) pin.screen.hidden = false;
  const audio = document.getElementById('rp-audio');
  if (audio) audio.pause();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}

/* Expose a tiny debug surface — handy in DevTools, harmless in production. */
window.ReaperHub = {
  version: APP_VERSION,
  get state() {
    return state;
  },
  drive,
  reapify,
  media,
  lock,
  go,
  sync: () => syncLibrary({ force: true }),
  pins: { hint: pinHint, rate: ratePin },
};
