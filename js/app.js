/**
 * ReaperHub - app.js
 * ---------------------------------------------------------------------------
 * The conductor: PIN gate -> Drive bootstrap -> SPA router -> arcade.
 *
 * Load order matters:
 *   crypto (decrypt root folder id)  ->  drive.configure  ->  mount modules
 *   ->  index + metadata  ->  render.
 *
 * Nothing above the fold requires the network; only "Sync" talks to googleapis.com.
 */

import {
  decryptFolderId,
  readSession,
  rememberSession,
  clearSession,
  CryptoErrorCode,
} from './crypto.js?v=20261201h';
import { drive, DRIVE_API_KEY } from './drive.js?v=20261201h';
import { reapify } from './reapify.js?v=20261201h';
import { media } from './media.js?v=20261201h';

/* ===========================================================================
 * Constants
 * =========================================================================== */

const ROUTES = ['hub', 'reapify', 'stream'];
const APP_VERSION = '1.0.0';

/**
 * Where the embedded games live.
 *  - GitHub Pages serves them from a sibling project site.
 *  - A mirror (CloudFront / static host) must serve a same-origin copy under
 *    ./pokesurvivor/ so no request ever leaves the unblocked host.
 * Override with window.REAPERHUB_GAME_BASE before app.js loads.
 */
const ARCADE_SOURCES = {
  pages: 'https://kryreaper.github.io/pokesurvivor-standalone/',
  mirror: './pokesurvivor/',
};

/** Single-file build that runs offline from file:// (double-click it). */
const OFFLINE_GAME = {
  url: 'https://github.com/kryreaper/pokesurvivor-standalone/releases/download/v6.2-offline.1/PokeSurvivor-Standalone.html',
  size: '116 MB',
};

function resolveGameBase() {
  if (typeof window !== 'undefined' && window.REAPERHUB_GAME_BASE) {
    return window.REAPERHUB_GAME_BASE;
  }
  if (location.protocol === 'file:') return ARCADE_SOURCES.mirror;
  const host = location.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.github.io')) {
    return ARCADE_SOURCES.pages;
  }
  return ARCADE_SOURCES.mirror;
}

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
    url: resolveGameBase(),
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
 * About
 * =========================================================================== */

function openAbout() {
  openModal({
    title: 'About',
    subtitle: `ReaperHub ${APP_VERSION}`,
    body: `
      <div class="about-credits">
        <div class="about-name">ReaperHub</div>
        <p class="about-text">Music, video and games in one place, served from Google Drive.</p>
        <p class="about-text" style="margin-top:6px">Built by <strong>Kryreaper</strong>.</p>
      </div>
      <div class="set-group">
        <div class="set-group-title">Stack</div>
        <p class="about-text">Vanilla ES modules · Material Design 3 · inline SVG · no third-party scripts.</p>
      </div>
      <div class="set-group">
        <div class="set-group-title">Links</div>
        <div class="about-links">
          <a href="https://github.com/kryreaper" target="_blank" rel="noopener noreferrer">GitHub</a>
          <a href="${esc(new URL('.', location.href).href)}" target="_blank" rel="noopener noreferrer">This site</a>
          <a href="https://drive.google.com/drive/folders/${esc(state.rootFolderId || '')}" target="_blank" rel="noopener noreferrer">Drive folder</a>
        </div>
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

function hubCoverList(limit) {
  const albums = reapify.recentAlbums(limit);
  return albums
    .map((album) => `<img src="${esc(album.art)}" alt="" loading="lazy" />`)
    .join('');
}

function renderHub() {
  const meta = document.getElementById('hub-meta');
  if (!meta) return;

  const stats = drive.library ? drive.stats : null;
  meta.textContent = stats
    ? `${stats.tracks} tracks · ${stats.albums} albums · ${stats.videos} videos`
    : '';

  if (stats) {
    const set = (id, value) => {
      const el = document.getElementById(id);
      if (el) el.textContent = value;
    };
    set('hub-tracks', stats.tracks);
    set('hub-albums', stats.albums);
    set('hub-videos', stats.videos);
  }

  const reapifyArt = document.getElementById('hub-reapify-art');
  if (reapifyArt) reapifyArt.innerHTML = hubCoverList(3);

  const recentArt = document.getElementById('hub-recent-art');
  if (recentArt) recentArt.innerHTML = hubCoverList(4);

  const streamArt = document.getElementById('hub-stream-art');
  if (streamArt) {
    streamArt.innerHTML = media
      .recentVideos(3)
      .map(
        (video) =>
          `<img src="${esc(video.thumb)}" alt="" loading="lazy" onerror="this.remove()" />`
      )
      .join('');
  }
}

function openArcadePicker() {
  openModal({
    title: 'Arcade',
    subtitle: 'Hosted games · embedded or new tab',
    size: 'lg',
    body: `<div class="arcade-grid">${ARCADE_GAMES.map((game) => arcadeCard(game)).join('')}</div>
      <div class="arcade-offline">
        <div class="arcade-offline-copy">
          <strong>No internet at work?</strong>
          <span>Download the single-file build (${esc(OFFLINE_GAME.size)}) once, then double-click it. It runs entirely from your PC — no server, no CDN.</span>
        </div>
        <a class="btn btn--outlined btn--sm" href="${esc(OFFLINE_GAME.url)}" target="_blank" rel="noopener noreferrer" download>
          <svg class="icon icon--sm"><use href="#i-download" /></svg> Download offline copy
        </a>
      </div>`,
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
 * Sync orchestration
 * =========================================================================== */

async function syncLibrary(options = {}) {
  if (state.syncing) {
    if (options.force) toast('A sync is already running…', 'info', 2000);
    return null;
  }
  state.syncing = true;
  const sources = reapify.getSources();
  const manual = Boolean(options.force);

  if (manual) toast('Scanning Drive for new files…', 'info', 2600);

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
    renderHub();

    if (manual) {
      const stats = drive.stats;
      toast(
        `Library updated — ${stats.tracks} tracks · ${stats.albums} albums · ${stats.videos} videos`,
        'success',
        3400
      );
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

function routeSegments() {
  const raw = String(window.location.hash || '')
    .replace(/^#\/?/, '')
    .trim();
  if (!raw) return [];
  return raw.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
}

function go(route) {
  if (!ROUTES.includes(route)) return;
  const target = `#/${route}`;
  if (window.location.hash === target) applyRoute();
  else window.location.hash = target;
}

function applyRoute() {
  const parts = routeSegments();
  const route = ROUTES.includes(parts[0]) ? parts[0] : 'hub';
  const rest = route === parts[0] ? parts.slice(1) : [];

  state.route = route;

  $$('.view').forEach((view) => view.classList.toggle('is-active', view.id === `view-${route}`));
  $$('[data-route]').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.route === route);
  });

  if (route !== 'stream') media.exitTheater();
  if (route !== 'hub') closeArcade();

  if (route === 'reapify') reapify.applyRoute(rest);
  if (route === 'stream') media.applyRoute(rest);
  if (route === 'hub') renderHub();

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

async function unlock(folderId) {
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
    renderHub();
  }

  applyRoute();

  try {
    await syncLibrary({ force: false });
  } catch (err) {
    toast(err && err.message ? err.message : 'Could not reach Google Drive.', 'error', 7000);
  }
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
  };

  reapify.mount(ctx);
  media.mount(ctx);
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

    if (action === 'about') openAbout();
    else if (action === 'open-arcade') openArcadePicker();
    else if (action === 'open-sources') window.location.hash = '#/reapify/sources';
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
    unlock(session.id).catch((err) => {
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
