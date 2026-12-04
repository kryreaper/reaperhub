/**
 * ReaperHub — reapify.js
 * ---------------------------------------------------------------------------
 * The music half of the app: a Spotify-shaped client over the Drive index.
 *
 * Sections
 *   1. utilities & storage
 *   2. artwork (metadata covers → Drive images → generative SVG)
 *   3. state
 *   4. player engine (direct stream + blob fallback)
 *   5. lyrics (LRC + plain text)
 *   6. views (home / search / album / artist / playlist / liked / smart)
 *   7. sidebar, queue, sources, playlists
 *   8. boot
 *
 * No frameworks. No network beyond googleapis.com + same-origin JSON.
 */

import { drive, formatBytes } from './drive.js?v=20261201h';

/* ===========================================================================
 * 1. Utilities & storage
 * =========================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const plural = (count, singular, pluralForm) =>
  `${count} ${count === 1 ? singular : pluralForm || `${singular}s`}`;

const esc = (value) =>
  String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

function hashString(input) {
  const str = String(input || 'reaperhub');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function hueFrom(input) {
  return 202 + (hashString(input) % 46);
}

function fmtTimeFromSeconds(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function relativeTime(timestamp) {
  const t = Number(timestamp) || 0;
  if (!t) return 'never';
  const diff = Date.now() - t;
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} d ago`;
  return new Date(t).toLocaleDateString();
}

const Store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw == null) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  },
};

const K = {
  liked: 'reapify.liked.v1',
  playlists: 'reapify.playlists.v1',
  sources: 'reapify.sources.v1',
  durations: 'reapify.durations.v1',
  prefs: 'reapify.prefs.v1',
};

/* ===========================================================================
 * 2. Artwork
 * =========================================================================== */

const coverCache = new Map();

/**
 * Deterministic, high-craft generative cover. Never a broken image.
 * @param {string} seed
 * @returns {string} data URI
 */
function generativeCover(seed) {
  const key = `gen:${seed}`;
  if (coverCache.has(key)) return coverCache.get(key);

  const h = hashString(seed);
  // Obsidian palette: generated art stays inside the blue/indigo family.
  const hue = 202 + (h % 46);
  const hue2 = 186 + ((h >> 7) % 44);
  const rot = (h >> 5) % 60;
  const bars = [0.32, 0.55, 0.78, 0.44, 0.66].map((v, i) => {
    const height = 60 + (((h >> (i * 3)) % 120) + 40);
    return `<rect x="${86 + i * 62}" y="${360 - height}" width="26" height="${height}" rx="6" fill="url(#g2)" opacity="${0.35 + (i % 3) * 0.14}"/>`;
  });

  const monogram = String(seed || '?')
    .replace(/[^\p{L}\p{N} ]/gu, '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 500" role="img">
  <defs>
    <linearGradient id="g1" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="hsl(${hue} 44% 16%)"/>
      <stop offset="1" stop-color="hsl(${hue2} 52% 9%)"/>
    </linearGradient>
    <linearGradient id="g2" x1="0" y1="1" x2="0" y2="0">
      <stop offset="0" stop-color="hsl(${hue} 62% 42%)"/>
      <stop offset="1" stop-color="hsl(${hue2} 58% 26%)"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.28" cy="0.2" r="0.8">
      <stop offset="0" stop-color="hsl(${hue} 70% 55%)" stop-opacity="0.45"/>
      <stop offset="1" stop-color="hsl(${hue} 70% 55%)" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="500" height="500" fill="url(#g1)"/>
  <rect width="500" height="500" fill="url(#glow)"/>
  <g transform="rotate(${rot} 250 250)" opacity="0.5">
    <rect x="118" y="118" width="264" height="264" rx="30" fill="none" stroke="hsl(${hue} 60% 70%)" stroke-opacity="0.16" stroke-width="2"/>
    <rect x="158" y="158" width="184" height="184" rx="22" fill="none" stroke="hsl(${hue2} 60% 72%)" stroke-opacity="0.12" stroke-width="2"/>
  </g>
  <circle cx="250" cy="250" r="150" fill="none" stroke="hsl(${hue} 70% 78%)" stroke-opacity="0.14" stroke-width="2"/>
  <circle cx="250" cy="250" r="92" fill="none" stroke="hsl(${hue} 70% 80%)" stroke-opacity="0.22" stroke-width="2"/>
  <circle cx="250" cy="250" r="54" fill="none" stroke="hsl(${hue2} 70% 80%)" stroke-opacity="0.28" stroke-width="1.5"/>
  <path d="M250 170 330 250 250 330 170 250Z" fill="none" stroke="hsl(${hue} 72% 84%)" stroke-opacity="0.2" stroke-width="2"/>
  <circle cx="250" cy="250" r="10" fill="hsl(${hue} 78% 64%)" opacity="0.75"/>
  <g opacity="0.85">${bars.join('')}</g>
  <text x="40" y="452" font-family="system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif" font-size="34" font-weight="700" fill="hsl(${hue} 60% 82%)" opacity="0.5" letter-spacing="2">${esc(monogram || 'RH')}</text>
</svg>`;

  const uri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  coverCache.set(key, uri);
  return uri;
}

function repoPath(path) {
  const value = String(path || '').trim();
  if (!value) return '';
  if (/^(https?:|data:)/i.test(value)) return value;
  return `./${value.replace(/^\.?\//, '')}`;
}

/**
 * Cover for an album, honouring the offline-first priority order:
 *   catalog_meta.json → image inside the Drive folder → generative SVG.
 * @param {any} album
 * @returns {{ src: string, seed: string, local: boolean, generated: boolean }}
 */
function albumCover(album) {
  const seed = `${(album && album.artistName) || ''} ${(album && album.name) || ''}`.trim() || 'ReaperHub';
  if (!album) return { src: generativeCover(seed), seed, local: true, generated: true };

  const cached = coverCache.get(`album:${album.id}`);
  if (cached) return cached;

  const meta = drive.metaForAlbum(album.id);
  let resolved;
  if (meta && meta.cover) {
    resolved = { src: repoPath(meta.cover), seed, local: true, generated: false };
  } else if (album.imageIds && album.imageIds.length) {
    resolved = { src: drive.coverUrl(album.imageIds[0]), seed, local: false, generated: false };
  } else {
    resolved = { src: generativeCover(seed), seed, local: true, generated: true };
  }
  coverCache.set(`album:${album.id}`, resolved);
  return resolved;
}

function artistCover(artist) {
  const albumIds = (artist && artist.albumIds) || [];
  for (const albumId of albumIds) {
    const album = drive.getAlbum(albumId);
    if (!album) continue;
    const cover = albumCover(album);
    if (!cover.generated) return cover;
  }
  const seed = (artist && artist.name) || 'Artist';
  return { src: generativeCover(seed), seed, local: true, generated: true };
}

function trackCover(track) {
  if (!track) return { src: generativeCover('track'), seed: 'track', local: true, generated: true };
  const album = drive.getAlbum(track.albumId);
  if (album) return albumCover(album);
  return {
    src: generativeCover(`${track.artistName} ${track.name}`),
    seed: `${track.artistName} ${track.name}`,
    local: true,
    generated: true,
  };
}

/** @param {{src:string, seed:string}} cover */
function imgTag(cover, { className = '', alt = '', size = 500, eager = false } = {}) {
  return `<img class="${className}" src="${esc(cover.src)}" alt="${esc(alt)}" data-seed="${esc(
    cover.seed
  )}" loading="${eager ? 'eager' : 'lazy'}" decoding="async" draggable="false" width="${size}" height="${size}" />`;
}

/**
 * Swap any failed <img data-seed> for its generative twin.
 * @param {ParentNode} root
 */
function applyImageFallbacks(root) {
  $$('img[data-seed]', root).forEach((img) => {
    if (img.dataset.bound === '1') return;
    img.dataset.bound = '1';
    img.addEventListener(
      'error',
      () => {
        const seed = img.dataset.seed || 'ReaperHub';
        img.removeAttribute('data-seed');
        img.src = generativeCover(seed);
      },
      { once: true }
    );
  });
}

/**
 * Hero colour, derived from the album seed so every hero stays inside the
 * Obsidian blue family instead of fighting the palette.
 * @param {HTMLElement|null} hero
 * @param {any} album
 */
async function applyHeroTheme(hero, album) {
  if (!hero) return;
  const cover = albumCover(album);
  const hue = 198 + (hashString(cover.seed) % 42);
  hero.style.setProperty('--hero-a', `hsl(${hue} 46% 17%)`);
  hero.style.setProperty('--hero-b', `hsl(${(hue + 10) % 360} 34% 5%)`);
}

/* ===========================================================================
 * 3. State
 * =========================================================================== */

const state = {
  mounted: false,
  ctx: null,
  view: { type: 'home' },
  liked: new Set(Store.get(K.liked, [])),
  playlists: Array.isArray(Store.get(K.playlists, [])) ? Store.get(K.playlists, []) : [],
  sources: Array.isArray(Store.get(K.sources, [])) ? Store.get(K.sources, []) : [],
  prefs: Object.assign({ volume: 0.85, shuffle: false, repeat: 'off', muted: false }, Store.get(K.prefs, {})),
  durations: Store.get(K.durations, {}) || {},
  query: '',
  filter: 'all',
  contexts: new Map(),
  contextSeq: 0,
  scanAbort: null,
  scanning: false,
};

const player = {
  trackId: null,
  queue: [],
  order: [],
  cursor: -1,
  shuffle: Boolean(state.prefs.shuffle),
  repeat: state.prefs.repeat === 'one' || state.prefs.repeat === 'all' ? state.prefs.repeat : 'off',
  muted: Boolean(state.prefs.muted),
  volume: clamp(Number(state.prefs.volume) || 0.85, 0, 1),
  blobUrl: null,
  blobMode: false,
  blobAttempted: false,
  retried: false,
  failStreak: 0,
  buffering: false,
  skipTimer: null,
  previewMode: false,
  loadToken: 0,
  prefetching: null,
  seeking: false,
  lastVolume: 0.85,
  ready: false,
};

const lyrics = {
  trackId: null,
  lines: [],
  mode: 'none',
  activeIndex: -1,
  element: null,
  body: null,
};

let els = {};

/* ===========================================================================
 * 4. Player engine
 * =========================================================================== */

function savePrefs() {
  state.prefs = {
    volume: player.volume,
    shuffle: player.shuffle,
    repeat: player.repeat,
    muted: player.muted,
  };
  Store.set(K.prefs, state.prefs);
}

function cleanupBlob() {
  if (player.blobUrl) {
    try {
      URL.revokeObjectURL(player.blobUrl);
    } catch {
      /* noop */
    }
    player.blobUrl = null;
  }
  player.blobMode = false;
}

/**
 * Start a list of tracks at a given id.
 * @param {string[]} ids
 * @param {string} [startId]
 */
function playContext(ids, startId) {
  const valid = (ids || []).filter((id) => drive.getTrack(id));
  if (!valid.length) {
    state.ctx.toast('Nothing playable in this list.', 'error');
    return;
  }
  player.queue = valid;
  rebuildOrder(startId || valid[0]);
  loadCurrent(true);
}

function rebuildOrder(startId) {
  let order = player.queue.slice();
  if (player.shuffle) {
    // Fisher-Yates
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    if (startId) {
      const at = order.indexOf(startId);
      if (at > 0) {
        order.splice(at, 1);
        order.unshift(startId);
      }
    }
  }
  player.order = order;
  player.cursor = startId ? Math.max(0, order.indexOf(startId)) : 0;
}

function currentTrack() {
  return player.trackId ? drive.getTrack(player.trackId) : null;
}

async function loadCurrent(autoplay) {
  const id = player.order[player.cursor];
  const track = id ? drive.getTrack(id) : null;
  if (!track) return;

  const token = (player.loadToken += 1);
  player.previewMode = false;
  player.trackId = track.id;
  player.blobAttempted = false;
  player.retried = false;
  player.buffering = false;
  if (player.skipTimer) {
    window.clearTimeout(player.skipTimer);
    player.skipTimer = null;
  }
  cleanupBlob();

  setNowPlaying(track);
  renderLyrics(track);
  renderQueueDrawer();
  updateActiveRows();

  // A cached copy always wins: it survives Drive throttling and plays instantly.
  let cached = null;
  try {
    cached = await drive.cachedAudio(track.id);
  } catch {
    cached = null;
  }
  if (token !== player.loadToken) return;

  if (cached) {
    player.blobUrl = URL.createObjectURL(cached);
    player.blobMode = true;
    els.audio.src = player.blobUrl;
  } else {
    els.audio.src = drive.streamUrl(track.id);
  }
  els.audio.load();

  if (autoplay) safePlay();
  updatePlayingUI();
}

function safePlay() {
  if (player.previewMode) return;
  const promise = els.audio.play();
  if (promise && typeof promise.catch === 'function') {
    promise.catch((err) => {
      if (!err) return;
      if (err.name === 'AbortError') return;
      if (err.name === 'NotAllowedError') {
        updatePlayingUI();
        return;
      }
      tryBlobFallback('Playback was blocked by the browser.');
    });
  }
}

/**
 * Last resort: drive.google.com's own player. It uses the browser's Google
 * session, so it keeps working when the API key is throttled (403 + no CORS).
 * @param {any} track
 * @param {string} reason
 */
function showDriveFallback(track, reason) {
  if (!track) return;
  player.failStreak = 0;
  player.previewMode = true;
  try {
    els.audio.pause();
    els.audio.removeAttribute('src');
    els.audio.load();
  } catch {
    /* ignore */
  }
  console.warn('[reapify] using Drive preview fallback', { id: track.id, reason });

  state.ctx.openModal({
    title: track.name,
    size: 'lg',
    body: `<div class="rp-fallback-note">
        <strong>Google is throttling direct playback.</strong>
        <span>This track is playing from Drive's own player instead. Your place in the queue is kept.</span>
      </div>
      <iframe class="rp-fallback-frame" src="${esc(drive.previewUrl(track.id))}"
        title="${esc(track.name)}" allow="autoplay; fullscreen" loading="eager"></iframe>
      <div class="rp-fallback-actions">
        <a class="btn btn--outlined btn--sm" href="${esc(drive.openUrl(track.id))}" target="_blank" rel="noopener noreferrer">
          Open in Drive
        </a>
        <button class="btn btn--filled btn--sm" type="button" data-act="fallback-next">Next track</button>
      </div>`,
    onMount(root, close) {
      root.addEventListener('click', (event) => {
        if (!event.target.closest('[data-act="fallback-next"]')) return;
        close();
        advance(1);
      });
    },
  });
}

function useBlobSource(blob) {
  cleanupBlob();
  player.blobUrl = URL.createObjectURL(blob);
  player.blobMode = true;
  els.audio.src = player.blobUrl;
  els.audio.load();
  safePlay();
}

async function tryBlobFallback(reason) {
  if (player.previewMode) return;
  const track = currentTrack();
  if (!track || player.blobAttempted) {
    skipAfterFailure(reason);
    return;
  }
  player.blobAttempted = true;
  player.buffering = true;

  if (track.size && track.size > 220 * 1024 * 1024) {
    player.buffering = false;
    skipAfterFailure('This file is too large to buffer.');
    return;
  }

  els.audio.classList.add('is-buffering');
  els.seekWrap.classList.add('is-buffering');
  state.ctx.toast('Drive throttled the stream — buffering this track…', 'info', 3200);

  try {
    const result = await drive.fetchMediaBlob(track.id, { mimeType: track.mimeType });
    await drive.storeAudio(track.id, result.blob);
    if (player.trackId !== track.id) {
      result.revoke();
      return;
    }
    result.revoke();
    useBlobSource(result.blob);
  } catch (err) {
    console.warn('[reapify] blob fallback failed', err);
    showDriveFallback(track, 'The track could not be buffered.');
  } finally {
    player.buffering = false;
    els.audio.classList.remove('is-buffering');
    els.seekWrap.classList.remove('is-buffering');
  }
}

/** One retry, then buffer-and-cache, then skip — the player never dies here. */
function handleAudioError() {
  const track = currentTrack();
  if (!track || !player.trackId) return;
  if (player.buffering) return;
  if (els.audio.error && els.audio.error.code === 1) return;

  if (player.blobMode) {
    showDriveFallback(track, 'The buffered copy failed too.');
    return;
  }

  const delays = [800, 2000, 4500];
  if (player.retried < delays.length) {
    const delay = delays[player.retried];
    player.retried += 1;
    state.ctx.toast('Reconnecting…', 'info', 1600);
    window.setTimeout(() => {
      if (player.trackId !== track.id) return;
      els.audio.load();
      safePlay();
    }, delay);
    return;
  }

  tryBlobFallback('The direct stream was rejected.');
}

/** Skip a dead track instead of leaving the player stuck. */
function skipAfterFailure(reason) {
  if (player.previewMode) return;
  const track = currentTrack();
  const audio = els.audio;
  // A duplicate error event must never skip a track that is already playing or
  // still being buffered.
  if (player.buffering) return;
  if (audio && !audio.paused && !audio.error && audio.currentTime > 0.2) return;
  if (player.skipTimer) return;

  player.failStreak += 1;
  console.warn('[reapify] track failed', {
    id: track && track.id,
    reason,
    streak: player.failStreak,
  });

  if (player.failStreak >= 3) {
    state.ctx.toast(
      'Playback is unavailable right now. Check the connection, then press play.',
      'error',
      7000
    );
    updatePlayingUI();
    return;
  }

  state.ctx.toast(`Skipping “${track ? track.name : 'track'}”…`, 'info', 2400);
  const failingId = track ? track.id : null;
  player.skipTimer = window.setTimeout(() => {
    player.skipTimer = null;
    if (player.trackId === failingId) advance(1);
  }, 900);
}

/** Near the end of a track, cache the next one so the transition never fails. */
function maybePrefetchNext() {
  const audio = els.audio;
  if (!audio.duration || !Number.isFinite(audio.duration)) return;
  if (audio.duration - audio.currentTime > 45) return;
  if (player.prefetching) return;
  if (navigator.connection && navigator.connection.saveData) return;

  const nextId = player.order[player.cursor + 1];
  if (!nextId) return;
  const next = drive.getTrack(nextId);
  if (!next || (next.size && next.size > 120 * 1024 * 1024)) return;

  player.prefetching = nextId;
  drive
    .cachedAudio(nextId)
    .then((cached) => {
      if (cached) return null;
      return drive
        .fetchMediaBlob(nextId, { mimeType: next.mimeType })
        .then((result) => {
          result.revoke();
          return drive.storeAudio(nextId, result.blob);
        });
    })
    .catch(() => null)
    .finally(() => {
      if (player.prefetching === nextId) player.prefetching = null;
    });
}

function notifyPlaybackFailure(reason) {
  const track = currentTrack();
  const name = track ? `“${track.name}”` : 'This track';
  state.ctx.toast(`${name} could not be played. ${reason || ''}`.trim(), 'error', 6000);
  updatePlayingUI();
  if (track) {
    console.warn('[reapify] playback failed', {
      id: track.id,
      reason,
      direct: drive.streamUrl(track.id),
      open: drive.openUrl(track.id),
    });
  }
}

function togglePlay() {
  player.previewMode = false;
  if (!player.trackId) {
    // Cold start: play the newest album.
    const albums = sortedAlbums();
    if (albums.length) {
      playContext(albums[0].trackIds, albums[0].trackIds[0]);
      return;
    }
    state.ctx.toast('No tracks indexed yet. Sync Drive first.', 'error');
    return;
  }
  if (els.audio.paused) safePlay();
  else els.audio.pause();
  updatePlayingUI();
}

function advance(direction) {
  if (!player.order.length) return;
  let next = player.cursor + direction;
  if (next >= player.order.length) {
    if (player.repeat === 'all') next = 0;
    else {
      els.audio.pause();
      els.audio.currentTime = 0;
      updatePlayingUI();
      return;
    }
  }
  if (next < 0) next = 0;
  player.cursor = next;
  loadCurrent(true);
}

function handleEnded() {
  if (player.repeat === 'one') {
    els.audio.currentTime = 0;
    safePlay();
    return;
  }
  advance(1);
}

function toggleShuffle() {
  player.shuffle = !player.shuffle;
  const id = player.trackId;
  if (player.queue.length) rebuildOrder(id);
  els.shuffleBtn.classList.toggle('is-on', player.shuffle);
  els.shuffleBtn.setAttribute('aria-pressed', String(player.shuffle));
  savePrefs();
  renderQueueDrawer();
  state.ctx.toast(
    player.shuffle ? 'Shuffle on — Song of Storms' : 'Shuffle off',
    'info',
    1600
  );
}

function cycleRepeat() {
  const order = ['off', 'all', 'one'];
  player.repeat = order[(order.indexOf(player.repeat) + 1) % order.length];
  els.repeatBtn.classList.toggle('is-on', player.repeat !== 'off');
  els.repeatBtn.setAttribute('aria-pressed', String(player.repeat !== 'off'));
  els.repeatBtn.dataset.mode = player.repeat;
  savePrefs();
  const labels = { off: 'Repeat off', all: 'Repeat all', one: 'Repeat one — Song of Time' };
  state.ctx.toast(labels[player.repeat], 'info', 1600);
}

function setVolume(value) {
  player.volume = clamp(Number(value), 0, 1);
  player.muted = player.volume === 0 ? player.muted : false;
  applyVolume();
  savePrefs();
}

function applyVolume() {
  els.audio.volume = player.muted ? 0 : player.volume;
  els.audio.muted = player.muted;
  const pct = player.muted ? 0 : player.volume * 100;
  els.volInput.value = String(player.muted ? 0 : player.volume);
  els.volWrap.style.setProperty('--fill', `${pct}%`);
  els.volIcon.innerHTML = `<use href="#${player.muted || player.volume === 0 ? 'i-volume-x' : 'i-volume'}" />`;
}

function toggleMute() {
  if (player.muted) {
    player.muted = false;
    if (player.volume === 0) player.volume = player.lastVolume || 0.6;
  } else {
    player.lastVolume = player.volume || 0.6;
    player.muted = true;
  }
  applyVolume();
  savePrefs();
}

function updatePlayingUI() {
  const playing = !els.audio.paused && !els.audio.ended;
  els.playBtn.classList.toggle('is-playing', playing);
  els.playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $$('.eq', els.scroll).forEach((eq) => eq.classList.toggle('is-paused', !playing));
  const eqNow = els.player.querySelector('.pl-eq');
  if (eqNow) eqNow.classList.toggle('is-paused', !playing);
}

function setNowPlaying(track) {
  const cover = trackCover(track);
  els.art.innerHTML = imgTag(cover, { alt: '', size: 500, eager: true });
  applyImageFallbacks(els.art);
  els.title.textContent = track.name;
  els.artist.textContent = track.artistName;
  els.likeBtn.classList.toggle('is-liked', state.liked.has(track.id));
  els.likeBtn.setAttribute('aria-pressed', String(state.liked.has(track.id)));
  document.title = `${track.name} · ${track.artistName} — Reapify`;

  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: track.name,
        artist: track.artistName,
        album: track.albumName || 'Reapify',
        artwork: cover.src.startsWith('data:')
          ? [{ src: cover.src, sizes: '500x500', type: 'image/svg+xml' }]
          : [{ src: cover.src, sizes: '500x500' }],
      });
      navigator.mediaSession.setActionHandler('play', () => safePlay());
      navigator.mediaSession.setActionHandler('pause', () => els.audio.pause());
      navigator.mediaSession.setActionHandler('nexttrack', () => advance(1));
      navigator.mediaSession.setActionHandler('previoustrack', () => advance(-1));
    } catch {
      /* mediaSession is best-effort */
    }
  }
}

function updateActiveRows() {
  $$('.rp-track', els.scroll).forEach((row) => {
    const on = row.dataset.trackId === player.trackId;
    row.classList.toggle('is-active', on);
    const indexCell = row.querySelector('.rp-track-index');
    if (!indexCell) return;
    if (on) {
      indexCell.innerHTML = `<span class="eq${els.audio.paused ? ' is-paused' : ''}"><span></span><span></span><span></span><span></span></span>`;
    } else if (indexCell.querySelector('.eq')) {
      indexCell.innerHTML = `<span class="idx">${esc(row.dataset.index || '')}</span>`;
    }
    const likeBtn = row.querySelector('[data-act="like"]');
    if (likeBtn) {
      likeBtn.classList.toggle('is-liked', state.liked.has(row.dataset.trackId));
      likeBtn.setAttribute(
        'aria-label',
        state.liked.has(row.dataset.trackId) ? 'Remove from Liked Songs' : 'Save to Liked Songs'
      );
    }
  });
  $$('.rp-card[data-album-id]', els.scroll).forEach((card) => {
    const album = drive.getAlbum(card.dataset.albumId);
    card.classList.toggle(
      'is-playing',
      Boolean(album && album.trackIds.includes(player.trackId))
    );
  });
}

/* ===========================================================================
 * 5. Lyrics
 * =========================================================================== */

/**
 * Parse LRC into timed lines. Handles multiple tags per line and shared tags.
 * @param {string} raw
 */
function parseLrc(raw) {
  const out = [];
  const text = String(raw || '').replace(/\r\n?/g, '\n');
  for (const rawLine of text.split('\n')) {
    const tags = [...rawLine.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    const content = rawLine.replace(/\[[^\]]*\]/g, '').trim();
    if (!tags.length) {
      if (content) out.push({ time: null, text: content });
      continue;
    }
    for (const tag of tags) {
      const minutes = Number(tag[1]) || 0;
      const seconds = Number(tag[2]) || 0;
      const frac = tag[3] ? Number(`0.${tag[3].padEnd(3, '0')}`) : 0;
      out.push({ time: minutes * 60 + seconds + frac, text: content || '♪' });
    }
  }
  const timed = out.filter((line) => line.time != null).sort((a, b) => a.time - b.time);
  return { timed, all: out };
}

function renderLyrics(track) {
  lyrics.trackId = track ? track.id : null;
  lyrics.activeIndex = -1;
  lyrics.body = els.lyrBody;

  if (!track) {
    els.lyrSource.textContent = 'Synced to playback';
    els.lyrBody.innerHTML = emptyLyrics('Nothing playing', 'Start a track to see its lyrics here.');
    return;
  }

  const data = drive.lyricsFor(track.id);
  const head = `<div class="lyr-head">
      <div class="lyr-head-art">${imgTag(trackCover(track), { alt: '' })}</div>
      <div class="lyr-head-meta">
        <div class="lyr-head-title truncate">${esc(track.name)}</div>
        <div class="lyr-head-artist truncate">${esc(track.artistName)}${track.albumName ? ` · ${esc(track.albumName)}` : ''}</div>
      </div>
    </div>`;

  if (!data || (!data.syncedLyrics && !data.plainLyrics)) {
    els.lyrSource.textContent = 'Not in the offline catalog';
    els.lyrBody.innerHTML =
      head +
      emptyLyrics('No lyrics yet', 'Nothing available for this track.');
    applyImageFallbacks(els.lyrBody);
    return;
  }

  if (data.syncedLyrics) {
    const parsed = parseLrc(data.syncedLyrics);
    if (parsed.timed.length >= 2) {
      lyrics.lines = parsed.timed;
      lyrics.mode = 'synced';
      els.lyrSource.textContent = 'Synced · LRC';
      els.lyrBody.innerHTML =
        head +
        `<div class="lyrics" id="lyr-lines">${parsed.timed
          .map(
            (line, index) =>
              `<div class="lyr-line" data-time="${line.time}" data-line="${index}">${esc(line.text)}</div>`
          )
          .join('')}</div>`;
      lyrics.element = $('#lyr-lines', els.lyrBody);
      lyrics.element.addEventListener('click', (event) => {
        const line = event.target.closest('.lyr-line');
        if (!line) return;
        const time = Number(line.dataset.time);
        if (Number.isFinite(time)) {
          els.audio.currentTime = time;
          if (els.audio.paused) safePlay();
        }
      });
      applyImageFallbacks(els.lyrBody);
      syncLyrics(els.audio.currentTime || 0, true);
      return;
    }
  }

  const plain = (data.plainLyrics || data.syncedLyrics || '').replace(/\[[^\]]*\]/g, '').trim();
  if (plain) {
    lyrics.mode = 'static';
    lyrics.lines = [];
    els.lyrSource.textContent = data.instrumental ? 'Instrumental' : 'Plain text';
    els.lyrBody.innerHTML = head + `<div class="lyrics lyrics--static">${esc(plain)}</div>`;
    applyImageFallbacks(els.lyrBody);
    return;
  }

  els.lyrSource.textContent = 'Instrumental';
  els.lyrBody.innerHTML = head + emptyLyrics('Instrumental', 'No vocals to transcribe for this one.');
  applyImageFallbacks(els.lyrBody);
}

function emptyLyrics(title, detail) {
  return `<div class="lyrics-empty">
      <svg class="icon"><use href="#i-mic" /></svg>
      <strong>${esc(title)}</strong>
      <span>${detail}</span>
    </div>`;
}

function syncLyrics(currentTime, force = false) {
  if (lyrics.mode !== 'synced' || !lyrics.element) return;
  const lines = lyrics.lines;
  let index = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].time <= currentTime + 0.2) index = i;
    else break;
  }
  if (index === lyrics.activeIndex && !force) return;
  lyrics.activeIndex = index;

  const nodes = lyrics.element.children;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    node.classList.toggle('is-active', i === index);
    node.classList.toggle('is-past', i < index);
  }
  if (index < 0) return;

  const active = nodes[index];
  if (!active) return;
  const body = els.lyrBody;
  const target = active.offsetTop - body.clientHeight / 2 + active.clientHeight / 2;
  const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  body.scrollTo({ top: Math.max(0, target), behavior: smooth ? 'smooth' : 'auto' });
}

/* ===========================================================================
 * 6. Derived collections
 * =========================================================================== */

function sortedAlbums() {
  return drive.albums
    .slice()
    .sort((a, b) => albumCreated(b) - albumCreated(a));
}

function albumCreated(album) {
  let max = 0;
  for (const id of album.trackIds) {
    const track = drive.getTrack(id);
    const t = track && track.createdTime ? Date.parse(track.createdTime) : 0;
    if (t > max) max = t;
  }
  return max;
}

function recentTracks(limit = 50) {
  return drive.tracks
    .slice()
    .sort((a, b) => (Date.parse(b.createdTime) || 0) - (Date.parse(a.createdTime) || 0))
    .slice(0, limit);
}

function knownDuration(trackId) {
  const seconds = Number(state.durations[trackId]) || 0;
  return seconds > 0 ? seconds : 0;
}

function extendedTracks() {
  return drive.tracks
    .filter((track) => knownDuration(track.id) > 300)
    .sort((a, b) => knownDuration(b.id) - knownDuration(a.id));
}

const DAILY_MIX_COUNT = 4;
const DAILY_MIX_SIZE = 40;

function dailySeed() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

function seededShuffle(items, seed) {
  const out = items.slice();
  let state32 = (seed >>> 0) || 1;
  const random = () => {
    state32 = (Math.imul(state32, 1664525) + 1013904223) >>> 0;
    return state32 / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Four rotating mixes, re-seeded every day from your most-played artists. */
function dailyMixes() {
  if (!drive.artists.length) return [];
  const seed = dailySeed();
  const artists = drive.artists.slice().sort((a, b) => b.trackIds.length - a.trackIds.length);
  const mixes = [];
  for (let i = 0; i < DAILY_MIX_COUNT; i += 1) {
    mixes.push({
      id: String(i + 1),
      name: `Daily Mix ${i + 1}`,
      seed: `${seed}-${i + 1}`,
      artists: [],
      trackIds: [],
    });
  }
  artists.forEach((artist, index) => {
    const mix = mixes[index % DAILY_MIX_COUNT];
    mix.artists.push(artist.name);
    mix.trackIds.push(...artist.trackIds);
  });
  return mixes
    .map((mix) => ({
      ...mix,
      trackIds: seededShuffle(mix.trackIds, hashString(mix.seed)).slice(0, DAILY_MIX_SIZE),
    }))
    .filter((mix) => mix.trackIds.length > 0);
}

function topArtists(limit = 8) {
  return drive.artists
    .slice()
    .sort((a, b) => b.trackIds.length - a.trackIds.length)
    .slice(0, limit);
}

function likedTracks() {
  return drive.tracks.filter((track) => state.liked.has(track.id));
}

function playlistById(id) {
  return state.playlists.find((p) => p.id === id) || null;
}

function tracksForPlaylist(playlist) {
  return (playlist.trackIds || []).map((id) => drive.getTrack(id)).filter(Boolean);
}

/* ===========================================================================
 * 7. HTML fragments
 * =========================================================================== */

function registerContext(ids) {
  const key = `ctx${++state.contextSeq}`;
  state.contexts.set(key, ids.slice());
  return key;
}

function eqHtml(paused) {
  return `<span class="eq${paused ? ' is-paused' : ''}"><span></span><span></span><span></span><span></span></span>`;
}

function trackRow(track, index, contextKey, playlistId = '', showAlbum = true) {
  const active = player.trackId === track.id;
  const liked = state.liked.has(track.id);
  const duration = knownDuration(track.id);
  const album = drive.getAlbum(track.albumId);
  const albumLabel = album && album.virtual ? 'Singles' : track.albumName || '';
  return `<div class="rp-track${active ? ' is-active' : ''}"
      data-track-id="${esc(track.id)}"
      data-context-key="${esc(contextKey)}"
      data-index="${index + 1}"
      role="button"
      tabindex="0">
    <div class="rp-track-index">
      ${active ? eqHtml(els.audio.paused) : `<span class="idx">${index + 1}</span>`}
      <button class="rp-track-play" type="button" tabindex="-1" aria-label="Play ${esc(track.name)}">
        <svg class="icon-block" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2 19 12 8 18.8V5.2Z" fill="currentColor"/></svg>
      </button>
    </div>
    <div class="rp-track-main">
      <div class="rp-track-thumb">${imgTag(trackCover(track), { alt: '' })}</div>
      <div class="rp-track-text">
        <span class="rp-track-name truncate">${esc(track.name)}</span>
        <span class="rp-track-artist truncate">${esc(track.artistName)}</span>
      </div>
    </div>
    ${showAlbum ? `<div class="rp-track-album col-album truncate">${esc(albumLabel)}</div>` : ''}
    <div class="rp-track-duration" data-dur-id="${esc(track.id)}">${duration ? fmtTimeFromSeconds(duration) : '–'}</div>
    <div class="rp-track-actions col-actions">
      <button type="button" data-act="like" data-id="${esc(track.id)}" class="${liked ? 'is-liked' : ''}"
        aria-label="${liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}" title="${liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}">
        <svg class="icon${liked ? ' icon--fill' : ''}"><use href="#i-heart" /></svg>
      </button>
      ${playlistId
        ? `<button type="button" data-act="remove-from-playlist" data-id="${esc(track.id)}" data-playlist="${esc(playlistId)}" aria-label="Remove from playlist" title="Remove from playlist">
             <svg class="icon"><use href="#i-x" /></svg>
           </button>`
        : ''}
      <button type="button" data-act="more" data-id="${esc(track.id)}" aria-label="More options" title="More options">
        <svg class="icon"><use href="#i-dots" /></svg>
      </button>
    </div>
  </div>`;
}

function trackList(tracks, { showAlbum = true, contextIds, playlistId = '' } = {}) {
  if (!tracks.length) {
    return `<div class="rp-empty">
      <svg class="icon"><use href="#i-music" /></svg>
      <div class="rp-empty-title">Nothing here yet</div>
      <div class="rp-empty-text">Sync Drive to index new uploads.</div>
    </div>`;
  }
  const ids = contextIds || tracks.map((t) => t.id);
  const key = registerContext(ids);
  const head = `<div class="rp-tracks-head">
      <span class="num">#</span>
      <span>Title</span>
      ${showAlbum ? '<span class="col-album">Album</span>' : ''}
      <span class="num">Time</span>
      <span class="col-actions"></span>
    </div>`;
  return `<div class="rp-tracks${showAlbum ? '' : ' rp-tracks--no-album'}">${head}${tracks
    .map((track, index) => trackRow(track, index, key, playlistId, showAlbum))
    .join('')}</div>`;
}

function albumCard(album, { round = false } = {}) {
  const cover = albumCover(album);
  const artist = album.artistName;
  return `<button class="rp-card" type="button" data-act="open-album" data-id="${esc(album.id)}" data-album-id="${esc(album.id)}">
    <span class="rp-card-art${round ? ' is-round' : ''}">
      ${imgTag(cover, { alt: `${album.name} cover` })}
      <span class="rp-card-play" data-act="play-album" data-id="${esc(album.id)}" role="button" tabindex="0" aria-label="Play ${esc(album.name)}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </span>
    </span>
    <span class="rp-card-title truncate">${esc(album.name)}</span>
    <span class="rp-card-sub clamp-2">${
      album.virtual
        ? `${album.trackIds.length} song${album.trackIds.length === 1 ? '' : 's'} · Singles`
        : `${esc(artist)} · ${album.trackIds.length} song${album.trackIds.length === 1 ? '' : 's'}`
    }</span>
  </button>`;
}

function artistCard(artist) {
  const cover = artistCover(artist);
  return `<button class="rp-card rp-card--artist" type="button" data-act="open-artist" data-id="${esc(artist.id)}">
    <span class="rp-card-art is-round">
      ${imgTag(cover, { alt: `${artist.name}` })}
      <span class="rp-card-play" data-act="play-artist" data-id="${esc(artist.id)}" role="button" tabindex="0" aria-label="Play ${esc(artist.name)}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </span>
    </span>
    <span class="rp-card-title truncate">${esc(artist.name)}</span>
    <span class="rp-card-sub">Artist · ${artist.trackIds.length} song${artist.trackIds.length === 1 ? '' : 's'}</span>
  </button>`;
}

function dailyCard(mix) {
  const seed = `${mix.name} ${dailySeed()}`;
  const cover = { src: generativeCover(seed), seed, local: true, generated: true };
  return `<button class="rp-card" type="button" data-act="open-daily" data-id="${esc(mix.id)}">
    <span class="rp-card-art">
      ${imgTag(cover, { alt: `${mix.name} cover` })}
      <span class="rp-card-play" data-act="play-daily" data-id="${esc(mix.id)}" role="button" tabindex="0" aria-label="Play ${esc(mix.name)}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </span>
    </span>
    <span class="rp-card-title truncate">${esc(mix.name)}</span>
    <span class="rp-card-sub clamp-2">${esc(mix.artists.slice(0, 3).join(' · '))}</span>
  </button>`;
}

function quickCard(album) {
  const cover = albumCover(album);
  return `<button class="rp-quick" type="button" data-act="play-album" data-id="${esc(album.id)}">
    <span class="rp-quick-art">${imgTag(cover, { alt: '' })}</span>
    <span class="rp-quick-name truncate">${esc(album.name)}</span>
    <span class="rp-quick-play" aria-hidden="true">
      <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
    </span>
  </button>`;
}

/** Cover for a playlist that comes from Drive (photo) or a generated fallback. */
function drivePlaylistCover(playlist) {
  if (playlist.coverImageId) {
    return { src: drive.thumbUrl(playlist.coverImageId, 640), seed: playlist.name, local: false };
  }
  const first = playlist.trackIds.length ? drive.getTrack(playlist.trackIds[0]) : null;
  if (first) {
    const cover = trackCover(first);
    return { ...cover, seed: cover.seed || playlist.name };
  }
  return { src: generativeCover(playlist.name), seed: playlist.name, local: true, generated: true };
}

function drivePlaylistCard(playlist) {
  const cover = drivePlaylistCover(playlist);
  return `<button class="rp-card" type="button" data-act="open-dp" data-id="${esc(playlist.id)}">
    <span class="rp-card-art">
      ${imgTag(cover, { alt: playlist.name })}
      <span class="rp-card-play" data-act="play-dp" data-id="${esc(playlist.id)}" role="button" tabindex="0" aria-label="Play ${esc(playlist.name)}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </span>
    </span>
    <span class="rp-card-title truncate">${esc(playlist.name)}</span>
    <span class="rp-card-sub">${plural(playlist.trackIds.length, 'song')}</span>
  </button>`;
}

/** Every track in the library, A→Z by title. One flat list, no albums. */
function allTracks() {
  return drive.tracks.slice().sort((a, b) => {
    const byName = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    if (byName !== 0) return byName;
    return String(a.artistName || '').localeCompare(String(b.artistName || ''));
  });
}

function heroHeader({ kind, title, meta, cover, round = false, id = 'rp-hero' }) {
  return `<div class="rp-hero" id="${id}">
    <div class="rp-hero-art${round ? ' is-round' : ''}">${imgTag(cover, { alt: `${title}` , eager: true})}</div>
    <div class="rp-hero-body">
      <span class="rp-hero-kind">${esc(kind)}</span>
      <h1 class="rp-hero-title">${esc(title)}</h1>
      <div class="rp-hero-meta">${meta}</div>
    </div>
  </div>`;
}

function section(title, inner, actionHtml = '') {
  return `<section class="rp-section">
    <div class="rp-section-head">
      <h2 class="rp-section-title">${esc(title)}</h2>
      ${actionHtml}
    </div>
    ${inner}
  </section>`;
}

/* ===========================================================================
 * 8. Views
 * =========================================================================== */

function greeting() {
  const hour = new Date().getHours();
  if (hour < 5) return 'Still up?';
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  if (hour < 23) return 'Good evening';
  return 'Late session';
}

function render() {
  if (!state.mounted) return;
  state.contexts.clear();
  state.contextSeq = 0;

  if (!drive.library) {
    els.scroll.innerHTML = loadingState();
    return;
  }

  switch (state.view.type) {
    case 'search':
      renderSearch();
      break;
    case 'album':
      renderAlbum(state.view.id);
      break;
    case 'artist':
      renderArtist(state.view.id);
      break;
    case 'playlist':
      renderPlaylist(state.view.id);
      break;
    case 'liked':
      renderLiked();
      break;
    case 'smart':
      renderSmart(state.view.id);
      break;
    case 'daily':
      renderDaily(state.view.id);
      break;
    case 'songs':
      renderAllSongs();
      break;
    case 'drive-playlist':
      renderDrivePlaylist(state.view.id);
      break;
    case 'library':
      renderLibrary();
      break;
    case 'home':
    default:
      renderHome();
      break;
  }

  applyImageFallbacks(els.scroll);
  updateActiveRows();
  els.scroll.scrollTop = 0;
}

function loadingState() {
  return `<div class="rp-empty" style="min-height:60vh">
    <div class="spinner"></div>
    <div class="rp-empty-title">Tuning the instruments…</div>
    <div class="rp-empty-text">Reading your Drive index. The first scan takes a moment; after that it opens instantly from cache.</div>
  </div>`;
}

function emptyLibrary() {
  return `<div class="rp-empty" style="min-height:60vh">
    <svg class="icon"><use href="#i-folder" /></svg>
    <div class="rp-empty-title">No music folder found</div>
    <div class="rp-empty-text">No music folder found.</div>
    <button class="btn btn--filled btn--sm" type="button" data-act="sync">Sync Drive</button>
  </div>`;
}

function shortcutCard(kind, title, sub, icon, id = '') {
  const dataId = id ? ` data-id="${esc(id)}"` : '';
  return `<button class="rp-shortcut" type="button" data-act="shortcut" data-kind="${esc(kind)}"${dataId}>
    <span class="rp-shortcut-art"><svg class="icon"><use href="#${icon}" /></svg></span>
    <span class="rp-shortcut-copy">
      <span class="rp-shortcut-name truncate">${esc(title)}</span>
      <span class="rp-shortcut-sub truncate">${esc(sub)}</span>
    </span>
  </button>`;
}

function renderHome() {
  if (!drive.albums.length && !drive.tracks.length) {
    els.scroll.innerHTML = emptyLibrary();
    return;
  }

  const albums = sortedAlbums();
  const artists = topArtists(8);
  const stat = drive.stats;
  const firstPlaylist = state.playlists[0] || null;

  let html = `<div class="rp-home-head">
    <div class="rp-home-copy">
      <div class="rp-greeting">${esc(greeting())}</div>
      <p class="rp-greeting-sub">${plural(stat.tracks, 'track')} · ${plural(
    stat.albums,
    'album'
  )} · ${plural(stat.artists, 'artist')}</p>
    </div>
    <div class="rp-home-actions">
      <button class="btn btn--filled btn--sm" type="button" data-act="shuffle-all">
        <svg class="icon icon--sm"><use href="#i-shuffle" /></svg>
        Shuffle all
      </button>
      <button class="btn btn--outlined btn--sm" type="button" data-act="open-songs">
        <svg class="icon icon--sm"><use href="#i-music" /></svg>
        All songs
      </button>
      <button class="btn btn--outlined btn--sm" type="button" data-act="new-playlist">
        <svg class="icon icon--sm"><use href="#i-plus" /></svg>
        New playlist
      </button>
    </div>
  </div>`;

  const drivePlaylists = drive.playlists || [];
  if (drivePlaylists.length) {
    html += section(
      'Your playlists',
      `<div class="rp-shelf">${drivePlaylists
        .map((playlist) => drivePlaylistCard(playlist))
        .join('')}</div>`
    );
  }

  html += `<div class="rp-shortcuts">
    ${shortcutCard('liked', 'Liked Songs', plural(state.liked.size, 'song'), 'i-heart')}
    ${shortcutCard('recent', 'Recently Added', 'Newest uploads', 'i-clock')}
    ${shortcutCard('extended', 'Extended Sessions', plural(extendedTracks().length, 'track'), 'i-disc')}
    ${
      firstPlaylist
        ? shortcutCard(
            'playlist',
            firstPlaylist.name,
            plural(firstPlaylist.trackIds.length, 'song'),
            'i-list',
            firstPlaylist.id
          )
        : `<button class="rp-shortcut rp-shortcut--new" type="button" data-act="new-playlist">
             <span class="rp-shortcut-art"><svg class="icon"><use href="#i-plus" /></svg></span>
             <span class="rp-shortcut-copy">
               <span class="rp-shortcut-name">New playlist</span>
               <span class="rp-shortcut-sub">Collect tracks</span>
             </span>
           </button>`
    }
  </div>`;

  html += `<button class="rp-banner" type="button" data-act="open-sources">
    <span class="rp-banner-icon"><svg class="icon"><use href="#i-plus" /></svg></span>
    <span class="rp-banner-copy">
      <strong>Add more sources</strong>
      <span>Merge another public Drive folder into your library</span>
    </span>
    <span class="rp-banner-cta">
      Manage sources
      <svg class="icon icon--sm"><use href="#i-arrow-right" /></svg>
    </span>
  </button>`;

  const mixes = dailyMixes();
  if (mixes.length) {
    html += section(
      'Made for you · refreshes daily',
      `<div class="rp-shelf">${mixes.map((mix) => dailyCard(mix)).join('')}</div>`
    );
  }

  if (albums.length) {
    html += section(
      'Recently added',
      `<div class="rp-shelf">${albums
        .slice(0, 12)
        .map((album) => albumCard(album))
        .join('')}</div>`,
      `<a class="rp-section-link" href="#/reapify/smart/recent">See all</a>`
    );
  }

  if (artists.length) {
    html += section('Artist mixes', `<div class="rp-shelf">${artists.map(artistCard).join('')}</div>`);
  }

  els.scroll.innerHTML = html;
}

function renderAllSongs() {
  const tracks = allTracks();
  if (!tracks.length) {
    els.scroll.innerHTML = emptyLibrary();
    return;
  }

  els.scroll.innerHTML = `<div class="rp-home-head">
    <div class="rp-home-copy">
      <div class="rp-greeting">All songs</div>
      <p class="rp-greeting-sub">${plural(tracks.length, 'song')} · A to Z, no albums or artists</p>
    </div>
    <div class="rp-home-actions">
      <button class="btn btn--filled btn--sm" type="button" data-act="play-songs">
        <svg class="icon icon--sm icon--fill"><use href="#i-play" /></svg>
        Play all
      </button>
      <button class="btn btn--outlined btn--sm" type="button" data-act="shuffle-songs">
        <svg class="icon icon--sm"><use href="#i-shuffle" /></svg>
        Shuffle
      </button>
    </div>
  </div>
  <div class="rp-actions">
    <button class="rp-play-fab" type="button" data-act="play-songs" aria-label="Play all songs">
      <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
    </button>
    <button class="rp-icon-btn" type="button" data-act="shuffle-songs" title="Shuffle all songs" aria-label="Shuffle all songs">
      <svg class="icon"><use href="#i-shuffle" /></svg>
    </button>
  </div>
  ${trackList(tracks, { contextIds: tracks.map((track) => track.id), showAlbum: false })}`;
}

function renderDrivePlaylist(playlistId) {
  const playlist = (drive.playlists || []).find((entry) => entry.id === playlistId);
  if (!playlist) {
    els.scroll.innerHTML = `<div class="rp-empty">
      <div class="rp-empty-title">Playlist not found</div>
      <div class="rp-empty-text">It may have been removed from Drive.</div>
    </div>`;
    return;
  }

  const tracks = playlist.trackIds.map((id) => drive.getTrack(id)).filter(Boolean);
  const cover = drivePlaylistCover(playlist);
  const meta = `<span>Drive playlist</span><span class="sep"></span>
    <span>${plural(tracks.length, 'song')}</span>`;

  els.scroll.innerHTML =
    heroHeader({ kind: 'Playlist', title: playlist.name, meta, cover }) +
    `<div class="rp-actions">
      <button class="rp-play-fab" type="button" data-act="play-dp" data-id="${esc(playlist.id)}" aria-label="Play ${esc(playlist.name)}">
        <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </button>
      <button class="rp-icon-btn" type="button" data-act="shuffle-dp" data-id="${esc(playlist.id)}" title="Shuffle" aria-label="Shuffle">
        <svg class="icon"><use href="#i-shuffle" /></svg>
      </button>
    </div>
    ${trackList(tracks, { contextIds: tracks.map((track) => track.id), showAlbum: false })}`;

  applyHeroTheme($('#rp-hero', els.scroll), {
    id: `dp-${playlist.id}`,
    name: playlist.name,
    artistName: 'Playlist',
  });
}

function renderSearch() {
  const query = state.query.trim();
  if (!query) {
    els.scroll.innerHTML = `<div class="rp-greeting">Search</div>
      ${section(
        'Browse everything',
        `<div class="rp-shelf">${sortedAlbums()
          .slice(0, 24)
          .map((album) => albumCard(album))
          .join('')}</div>`
      )}`;
    return;
  }

  const needle = query.toLowerCase();
  const tracks = drive.tracks
    .filter(
      (track) =>
        track.name.toLowerCase().includes(needle) ||
        track.artistName.toLowerCase().includes(needle) ||
        (track.albumName || '').toLowerCase().includes(needle)
    )
    .slice(0, 40);
  const albums = drive.albums
    .filter(
      (album) => album.name.toLowerCase().includes(needle) || album.artistName.toLowerCase().includes(needle)
    )
    .slice(0, 12);
  const artists = drive.artists
    .filter((artist) => artist.name.toLowerCase().includes(needle))
    .slice(0, 12);

  if (!tracks.length && !albums.length && !artists.length) {
    els.scroll.innerHTML = `<div class="rp-empty" style="min-height:50vh">
      <svg class="icon"><use href="#i-search" /></svg>
      <div class="rp-empty-title">No results for “${esc(query)}”</div>
      <div class="rp-empty-text">Try a shorter phrase, or sync Drive in case the album is not indexed yet.</div>
    </div>`;
    return;
  }

  let html = `<div class="rp-greeting">Search</div>
    <p class="rp-greeting-sub">${plural(tracks.length, 'track')} · ${plural(
    albums.length,
    'album'
  )} · ${plural(artists.length, 'artist')} for “${esc(query)}”</p>`;

  if (tracks.length) {
    html += section('Tracks', trackList(tracks.slice(0, 10)));
  }
  if (albums.length) {
    html += section('Albums', `<div class="rp-shelf">${albums.map((a) => albumCard(a)).join('')}</div>`);
  }
  if (artists.length) {
    html += section('Artists', `<div class="rp-shelf">${artists.map(artistCard).join('')}</div>`);
  }

  els.scroll.innerHTML = html;
}

function renderAlbum(albumId) {
  const album = drive.getAlbum(albumId);
  if (!album) {
    els.scroll.innerHTML = `<div class="rp-empty"><div class="rp-empty-title">Album not found</div></div>`;
    return;
  }
  const tracks = album.trackIds.map((id) => drive.getTrack(id)).filter(Boolean);
  const cover = albumCover(album);
  const bytes = tracks.reduce((sum, t) => sum + (t.size || 0), 0);
  const totalSeconds = tracks.reduce((sum, t) => sum + knownDuration(t.id), 0);

  const meta = `${
    album.virtual ? '' : `<strong>${esc(album.artistName)}</strong><span class="sep"></span>`
  }<span>${album.virtual ? 'Singles' : 'Album'}</span>
    <span class="sep"></span><span>${tracks.length} song${tracks.length === 1 ? '' : 's'}</span>
    ${totalSeconds ? `<span class="sep"></span><span>${fmtTimeFromSeconds(totalSeconds)}</span>` : ''}
    ${bytes ? `<span class="sep"></span><span>${esc(formatBytes(bytes))}</span>` : ''}`;

  els.scroll.innerHTML =
    heroHeader({ kind: album.virtual ? 'Artist collection' : 'Album', title: album.name, meta, cover }) +
    `<div class="rp-actions">
      <button class="rp-play-fab" type="button" data-act="play-album" data-id="${esc(album.id)}" aria-label="Play album">
        <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </button>
      <button class="rp-icon-btn" type="button" data-act="shuffle-album" data-id="${esc(album.id)}" title="Shuffle play" aria-label="Shuffle play">
        <svg class="icon"><use href="#i-shuffle" /></svg>
      </button>
      <button class="rp-icon-btn" type="button" data-act="queue-album" data-id="${esc(album.id)}" title="Add to queue" aria-label="Add to queue">
        <svg class="icon"><use href="#i-queue" /></svg>
      </button>
      <button class="rp-icon-btn" type="button" data-act="open-artist" data-id="${esc(album.artistId)}" title="Go to artist" aria-label="Go to artist">
        <svg class="icon"><use href="#i-user" /></svg>
      </button>
    </div>
    ${trackList(tracks, { contextIds: tracks.map((t) => t.id) })}`;

  applyHeroTheme($('#rp-hero', els.scroll), album);
}

function renderDaily(mixId) {
  const mixes = dailyMixes();
  const mix = mixes.find((entry) => entry.id === mixId) || mixes[0];
  if (!mix) {
    els.scroll.innerHTML = emptyLibrary();
    return;
  }

  const tracks = mix.trackIds.map((id) => drive.getTrack(id)).filter(Boolean);
  const seed = `${mix.name} ${dailySeed()}`;
  const cover = { src: generativeCover(seed), seed, local: true, generated: true };
  const meta = `<span>Made for you</span><span class="sep"></span>
    <span>${plural(tracks.length, 'song')}</span>
    <span class="sep"></span><span>Refreshes daily</span>`;

  els.scroll.innerHTML =
    heroHeader({ kind: 'Daily mix', title: mix.name, meta, cover }) +
    `<div class="rp-actions">
      <button class="rp-play-fab" type="button" data-act="play-daily" data-id="${esc(mix.id)}" aria-label="Play ${esc(mix.name)}">
        <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </button>
      <button class="rp-icon-btn" type="button" data-act="shuffle-daily" data-id="${esc(mix.id)}" title="Shuffle" aria-label="Shuffle">
        <svg class="icon"><use href="#i-shuffle" /></svg>
      </button>
    </div>
    ${trackList(tracks, { contextIds: tracks.map((track) => track.id) })}`;

  applyHeroTheme($('#rp-hero', els.scroll), {
    id: `daily-${mix.id}`,
    name: mix.name,
    artistName: 'Daily Mix',
  });
}

function renderArtist(artistId) {
  const artist = drive.getArtist(artistId);
  if (!artist) {
    els.scroll.innerHTML = `<div class="rp-empty"><div class="rp-empty-title">Artist not found</div></div>`;
    return;
  }
  const albums = artist.albumIds.map((id) => drive.getAlbum(id)).filter(Boolean);
  const tracks = artist.trackIds.map((id) => drive.getTrack(id)).filter(Boolean);
  const popular = tracks.slice(0, 10);
  const cover = artistCover(artist);
  const bytes = tracks.reduce((sum, t) => sum + (t.size || 0), 0);

  const meta = `<span>Artist</span><span class="sep"></span>
    <span>${albums.length} album${albums.length === 1 ? '' : 's'}</span>
    <span class="sep"></span><span>${tracks.length} song${tracks.length === 1 ? '' : 's'}</span>
    ${bytes ? `<span class="sep"></span><span>${esc(formatBytes(bytes))}</span>` : ''}`;

  els.scroll.innerHTML =
    heroHeader({ kind: 'Artist', title: artist.name, meta, cover, round: true }) +
    `<div class="rp-actions">
      <button class="rp-play-fab" type="button" data-act="play-artist" data-id="${esc(artist.id)}" aria-label="Play artist">
        <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </button>
      <button class="rp-icon-btn" type="button" data-act="shuffle-artist" data-id="${esc(artist.id)}" title="Shuffle play" aria-label="Shuffle play">
        <svg class="icon"><use href="#i-shuffle" /></svg>
      </button>
    </div>
    ${section('Popular', trackList(popular, { contextIds: popular.map((t) => t.id) }))}
    ${section('Albums', `<div class="rp-shelf">${albums.map((a) => albumCard(a)).join('')}</div>`)}`;

  applyHeroTheme($('#rp-hero', els.scroll), albums[0] || null);
}

function renderPlaylist(playlistId) {
  const playlist = playlistById(playlistId);
  if (!playlist) {
    els.scroll.innerHTML = `<div class="rp-empty"><div class="rp-empty-title">Playlist not found</div></div>`;
    return;
  }
  const tracks = tracksForPlaylist(playlist);
  const cover = tracks.length ? trackCover(tracks[0]) : {
    src: generativeCover(playlist.name),
    seed: playlist.name,
    local: true,
    generated: true,
  };
  const bytes = tracks.reduce((sum, t) => sum + (t.size || 0), 0);
  const meta = `<span>Playlist</span><span class="sep"></span>
    <span>${tracks.length} song${tracks.length === 1 ? '' : 's'}</span>
    ${bytes ? `<span class="sep"></span><span>${esc(formatBytes(bytes))}</span>` : ''}
    <span class="sep"></span><span>Created ${esc(new Date(playlist.createdAt).toLocaleDateString())}</span>`;

  els.scroll.innerHTML =
    heroHeader({ kind: 'Playlist', title: playlist.name, meta, cover }) +
    `<div class="rp-actions">
      <button class="rp-play-fab" type="button" data-act="play-playlist" data-id="${esc(playlist.id)}" aria-label="Play playlist">
        <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </button>
      <button class="rp-icon-btn" type="button" data-act="rename-playlist" data-id="${esc(playlist.id)}" title="Rename" aria-label="Rename playlist">
        <svg class="icon"><use href="#i-pencil" /></svg>
      </button>
      <button class="rp-icon-btn" type="button" data-act="delete-playlist" data-id="${esc(playlist.id)}" title="Delete" aria-label="Delete playlist">
        <svg class="icon"><use href="#i-trash" /></svg>
      </button>
    </div>
    ${tracks.length ? trackList(tracks, { contextIds: tracks.map((t) => t.id), playlistId: playlist.id }) : `<div class="rp-empty">
      <svg class="icon"><use href="#i-list" /></svg>
      <div class="rp-empty-title">This playlist is empty</div>
      <div class="rp-empty-text">Use the ⋯ menu on any track to add it here.</div>
    </div>`}`;

  applyHeroTheme($('#rp-hero', els.scroll), tracks[0] ? drive.getAlbum(tracks[0].albumId) : null);
}

function renderLiked() {
  const tracks = likedTracks();
  const cover = { src: generativeCover('Liked Songs'), seed: 'Liked Songs', local: true, generated: true };
  const meta = `<span>Playlist</span><span class="sep"></span>
    <span>${tracks.length} song${tracks.length === 1 ? '' : 's'}</span>
    <span class="sep"></span><span>Saved on this device</span>`;

  els.scroll.innerHTML =
    heroHeader({ kind: 'Playlist', title: 'Liked Songs', meta, cover }) +
    `<div class="rp-actions">
      <button class="rp-play-fab" type="button" data-act="play-liked" aria-label="Play liked songs">
        <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </button>
      <button class="rp-icon-btn" type="button" data-act="shuffle-liked" title="Shuffle" aria-label="Shuffle liked songs">
        <svg class="icon"><use href="#i-shuffle" /></svg>
      </button>
    </div>
    ${tracks.length ? trackList(tracks, { contextIds: tracks.map((t) => t.id) }) : `<div class="rp-empty">
      <svg class="icon"><use href="#i-heart" /></svg>
      <div class="rp-empty-title">No liked songs yet</div>
      <div class="rp-empty-text">Tap the heart on any track and it lands here — stored in this browser.</div>
    </div>`}`;

  const hero = $('#rp-hero', els.scroll);
  if (hero) {
    hero.style.setProperty('--hero-a', 'hsl(146 44% 20%)');
    hero.style.setProperty('--hero-b', 'hsl(160 30% 6%)');
  }
}

function renderSmart(kind) {
  if (kind === 'recent') {
    const tracks = recentTracks(200);
    els.scroll.innerHTML = heroHeader({
      kind: 'Smart playlist',
      title: 'Recently Added',
      meta: `<span>Sorted by Drive creation time</span><span class="sep"></span><span>${tracks.length} song${
        tracks.length === 1 ? '' : 's'
      }</span>`,
      cover: tracks.length
        ? trackCover(tracks[0])
        : { src: generativeCover('Recently Added'), seed: 'Recently Added', local: true, generated: true },
    }) +
      `<div class="rp-actions">
        <button class="rp-play-fab" type="button" data-act="play-smart" data-id="recent" aria-label="Play">
          <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
        </button>
      </div>` +
      trackList(tracks, { contextIds: tracks.map((t) => t.id) });
    applyHeroTheme($('#rp-hero', els.scroll), tracks[0] ? drive.getAlbum(tracks[0].albumId) : null);
    return;
  }

  // Extended sessions
  const tracks = extendedTracks();
  const scanning = state.scanning;
  els.scroll.innerHTML = heroHeader({
    kind: 'Smart playlist',
    title: 'Extended Sessions',
    meta: `<span>Longer than 5 minutes</span><span class="sep"></span><span>${tracks.length} known</span>`,
    cover: { src: generativeCover('Extended Sessions'), seed: 'Extended Sessions', local: true, generated: true },
  }) +
    `<div class="rp-actions">
      <button class="rp-play-fab" type="button" data-act="play-smart" data-id="extended" aria-label="Play">
        <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </button>
      <button class="btn btn--outlined btn--sm" type="button" data-act="scan-durations" ${scanning ? 'disabled' : ''}>
        ${scanning ? 'Scanning…' : 'Scan durations'}
      </button>
      ${scanning ? '<button class="btn btn--text btn--sm" type="button" data-act="stop-scan">Stop</button>' : ''}
    </div>
    ${
      tracks.length
        ? trackList(tracks, { contextIds: tracks.map((t) => t.id) })
        : `<div class="rp-empty">
            <svg class="icon"><use href="#i-clock" /></svg>
            <div class="rp-empty-title">No long tracks measured yet</div>
            <button class="btn btn--filled btn--sm" type="button" data-act="scan-durations" ${scanning ? 'disabled' : ''}>
              ${scanning ? 'Scanning…' : 'Scan durations'}
            </button>
          </div>`
    }`;
  const hero = $('#rp-hero', els.scroll);
  if (hero) {
    hero.style.setProperty('--hero-a', 'hsl(268 32% 18%)');
    hero.style.setProperty('--hero-b', 'hsl(268 22% 6%)');
  }
}

function renderLibrary() {
  const albums = sortedAlbums();
  const artists = drive.artists.slice().sort((a, b) => a.name.localeCompare(b.name));
  const view =
    state.filter === 'artists' ? 'artists' : state.filter === 'albums' ? 'albums' : 'songs';

  els.scroll.innerHTML = `<div class="rp-home-head">
    <div class="rp-home-copy">
      <div class="rp-greeting">Your Library</div>
      <p class="rp-greeting-sub">${albums.length} albums · ${artists.length} artists · ${drive.tracks.length} tracks</p>
    </div>
    <div class="rp-home-actions">
      <button class="btn btn--filled btn--sm" type="button" data-act="shuffle-all">
        <svg class="icon icon--sm"><use href="#i-shuffle" /></svg>
        Shuffle all
      </button>
      <button class="btn btn--outlined btn--sm" type="button" data-act="new-playlist">
        <svg class="icon icon--sm"><use href="#i-plus" /></svg>
        New playlist
      </button>
    </div>
  </div>
    <div class="nf-chips" style="margin: 16px 0 8px">
      <button class="sp-chip${view === 'songs' ? ' is-active' : ''}" type="button" data-act="lib-view" data-id="songs">Songs</button>
      <button class="sp-chip${view === 'albums' ? ' is-active' : ''}" type="button" data-act="lib-view" data-id="albums">Albums</button>
      <button class="sp-chip${view === 'artists' ? ' is-active' : ''}" type="button" data-act="lib-view" data-id="artists">Artists</button>
    </div>
    ${
      view === 'artists'
        ? `<div class="rp-shelf" style="margin-top:16px">${artists.map(artistCard).join('')}</div>`
        : view === 'albums'
          ? `<div class="rp-shelf" style="margin-top:16px">${albums.map((album) => albumCard(album)).join('')}</div>`
          : trackList(allTracks(), {
              contextIds: allTracks().map((track) => track.id),
              showAlbum: false,
            })
    }`;

  $$('.sp-chip', els.scroll).forEach((chip) => {
    chip.classList.toggle('is-active', chip.dataset.id === view);
  });
}

/* ===========================================================================
 * 9. Sidebar
 * =========================================================================== */

function sidebarEntries() {
  const entries = [];
  entries.push({
    kind: 'songs',
    id: 'all',
    name: 'All songs',
    sub: `${drive.tracks.length} songs · A to Z`,
    icon: 'i-music',
  });
  entries.push({
    kind: 'liked',
    id: 'smart:liked',
    name: 'Liked Songs',
    sub: `${state.liked.size} song${state.liked.size === 1 ? '' : 's'}`,
    icon: 'i-heart',
    tint: true,
  });
  for (const playlist of drive.playlists || []) {
    entries.push({
      kind: 'drive-playlist',
      id: playlist.id,
      name: playlist.name,
      sub: `Playlist · ${playlist.trackIds.length} songs`,
      coverImageId: playlist.coverImageId,
    });
  }

  entries.push({
    kind: 'smart',
    id: 'recent',
    name: 'Recently Added',
    sub: 'Newest uploads',
    icon: 'i-clock',
  });
  entries.push({
    kind: 'smart',
    id: 'extended',
    name: 'Extended Sessions',
    sub: `${extendedTracks().length} over 5 min`,
    icon: 'i-disc',
  });

  for (const mix of dailyMixes()) {
    entries.push({
      kind: 'daily',
      id: mix.id,
      name: mix.name,
      sub: mix.artists.slice(0, 2).join(' · '),
      icon: 'i-sparkle',
    });
  }

  for (const artist of topArtists(6)) {
    if (artist.trackIds.length < 2) continue;
    entries.push({
      kind: 'artist',
      id: artist.id,
      name: `${artist.name} Mix`,
      sub: `Artist mix · ${artist.trackIds.length} songs`,
      artistId: artist.id,
    });
  }

  for (const playlist of state.playlists) {
    entries.push({
      kind: 'playlist',
      id: playlist.id,
      name: playlist.name,
      sub: `Playlist · ${playlist.trackIds.length} songs`,
      deletable: true,
    });
  }

  return entries;
}

function renderSidebar() {
  const all = sidebarEntries();
  let entries = all;
  if (state.filter === 'playlists') {
    entries = all.filter((e) => e.kind === 'liked' || e.kind === 'smart' || e.kind === 'playlist');
  } else if (state.filter === 'albums') {
    entries = sortedAlbums()
      .slice(0, 80)
      .map((album) => ({ kind: 'album', id: album.id, name: album.name, sub: album.artistName }));
  } else if (state.filter === 'artists') {
    entries = drive.artists
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 80)
      .map((artist) => ({ kind: 'artist', id: artist.id, name: artist.name, sub: 'Artist' }));
  }

  if (!entries.length) {
    els.libList.innerHTML = `<div class="sp-lib-empty"><strong>The shelf is empty</strong>Sync Drive to fill your library.</div>`;
    return;
  }

  els.libList.innerHTML = entries
    .map((entry) => {
      let thumb;
      if (entry.kind === 'album') {
        const album = drive.getAlbum(entry.id);
        thumb = album ? imgTag(albumCover(album), { alt: '' }) : '';
      } else if (entry.kind === 'artist') {
        const artist = drive.getArtist(entry.artistId || entry.id);
        thumb = artist ? imgTag(artistCover(artist), { alt: '' }) : '';
      } else if (entry.kind === 'liked') {
        thumb = '<svg class="icon"><use href="#i-heart" /></svg>';
      } else if (entry.kind === 'playlist') {
        thumb = '<svg class="icon"><use href="#i-list" /></svg>';
      } else if (entry.kind === 'songs') {
        thumb = '<svg class="icon"><use href="#i-music" /></svg>';
      } else if (entry.kind === 'drive-playlist') {
        thumb = entry.coverImageId
          ? imgTag({ src: drive.thumbUrl(entry.coverImageId, 96), seed: entry.name }, { alt: '' })
          : '<svg class="icon"><use href="#i-list" /></svg>';
      } else {
        thumb = `<svg class="icon"><use href="#${entry.icon || 'i-music'}" /></svg>`;
      }

      const isActive = isEntryActive(entry);
      const round = entry.kind === 'artist';

      return `<div class="sp-lib-item${isActive ? ' is-active' : ''}" role="button" tabindex="0"
          data-lib-kind="${esc(entry.kind)}" data-lib-id="${esc(entry.id)}"
          data-lib-artist="${esc(entry.artistId || '')}">
        <span class="sp-lib-thumb${round ? ' is-round' : ''}">${thumb}</span>
        <span class="sp-lib-meta">
          <span class="sp-lib-name truncate">${esc(entry.name)}</span>
          <span class="sp-lib-kind truncate">${esc(entry.sub || '')}</span>
        </span>
        ${
          entry.deletable
            ? `<button class="lib-del" type="button" data-del-playlist="${esc(entry.id)}" aria-label="Delete playlist"><svg class="icon icon--sm"><use href="#i-trash" /></svg></button>`
            : ''
        }
      </div>`;
    })
    .join('');

  applyImageFallbacks(els.libList);
}

function isEntryActive(entry) {
  const view = state.view;
  if (entry.kind === 'liked') return view.type === 'liked';
  if (entry.kind === 'songs') return view.type === 'songs';
  if (entry.kind === 'drive-playlist') return view.type === 'drive-playlist' && view.id === entry.id;
  if (entry.kind === 'smart') return view.type === 'smart' && view.id === entry.id;
  if (entry.kind === 'album') return view.type === 'album' && view.id === entry.id;
  if (entry.kind === 'artist') return view.type === 'artist' && view.id === entry.id;
  if (entry.kind === 'playlist') return view.type === 'playlist' && view.id === entry.id;
  if (entry.kind === 'daily') return view.type === 'daily' && view.id === entry.id;
  return false;
}

/* ===========================================================================
 * 10. Navigation
 * =========================================================================== */

function currentSegments() {
  const raw = String(window.location.hash || '')
    .replace(/^#\/?/, '')
    .trim();
  if (!raw) return [];
  const parts = raw.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
  return parts[0] === 'reapify' ? parts.slice(1) : [];
}

/**
 * Canonical hash for a view, e.g. #/reapify/album/<id>.
 * The URL is the single source of truth, so deep links and the browser's
 * back/forward buttons behave exactly like in-app navigation.
 */
function hashForView(view) {
  const base = '#/reapify';
  switch (view && view.type) {
    case 'album':
      return `${base}/album/${encodeURIComponent(view.id)}`;
    case 'artist':
      return `${base}/artist/${encodeURIComponent(view.id)}`;
    case 'playlist':
      return `${base}/playlist/${encodeURIComponent(view.id)}`;
    case 'liked':
      return `${base}/liked`;
    case 'search':
      return `${base}/search`;
    case 'library':
      return `${base}/library`;
    case 'smart':
      return `${base}/smart/${encodeURIComponent(view.id)}`;
    case 'daily':
      return `${base}/daily/${encodeURIComponent(view.id)}`;
    case 'songs':
      return `${base}/songs`;
    case 'drive-playlist':
      return `${base}/collection/${encodeURIComponent(view.id)}`;
    case 'home':
    default:
      return base;
  }
}

/** Navigate by hash; app.js re-enters through applyRoute(). */
function setView(view) {
  const target = hashForView(view);
  if (window.location.hash === target) {
    applyView(view);
    return;
  }
  window.location.hash = target;
}

/** Render the view the URL already points at. */
function applyView(view) {
  state.view = view;
  updateNavButtons();
  render();
  renderSidebar();
  if (window.innerWidth <= 900) {
    els.sidebar.classList.remove('is-open');
    els.shell.classList.remove('is-sidebar-open');
  }
}

/**
 * @param {string[]} parts segments after "reapify"
 */
function applyReapifyRoute(parts) {
  if (!state.mounted) return;
  const [kind, id] = parts;
  let view = { type: 'home' };

  if (kind === 'album' && drive.getAlbum(id)) view = { type: 'album', id };
  else if (kind === 'artist' && drive.getArtist(id)) view = { type: 'artist', id };
  else if (kind === 'playlist' && playlistById(id)) view = { type: 'playlist', id };
  else if (kind === 'liked') view = { type: 'liked' };
  else if (kind === 'search') view = { type: 'search' };
  else if (kind === 'library') view = { type: 'library' };
  else if (kind === 'smart' && (id === 'recent' || id === 'extended')) {
    view = { type: 'smart', id };
  } else if (kind === 'daily' && dailyMixes().some((mix) => mix.id === id)) {
    view = { type: 'daily', id };
  } else if (kind === 'songs') {
    view = { type: 'songs' };
  } else if (kind === 'collection' && (drive.playlists || []).some((entry) => entry.id === id)) {
    view = { type: 'drive-playlist', id };
  } else if (kind === 'sources') {
    applyView({ type: 'home' });
    renderSources();
    if (!els.sourcesDrawer.classList.contains('is-open')) toggleDrawer('sources');
    return;
  }

  applyView(view);
}

function goBack() {
  window.history.back();
}

function goForward() {
  window.history.forward();
}

function updateNavButtons() {
  if (!els.backBtn) return;
  els.backBtn.disabled = false;
  els.fwdBtn.disabled = false;
}

function openAlbum(id) {
  if (!drive.getAlbum(id)) return;
  setView({ type: 'album', id });
}

function openArtist(id) {
  if (!drive.getArtist(id)) return;
  setView({ type: 'artist', id });
}

/* ===========================================================================
 * 11. Track actions
 * =========================================================================== */

function toggleLike(trackId) {
  if (!drive.getTrack(trackId)) return;
  if (state.liked.has(trackId)) state.liked.delete(trackId);
  else state.liked.add(trackId);
  Store.set(K.liked, Array.from(state.liked));
  if (player.trackId === trackId) {
    els.likeBtn.classList.toggle('is-liked', state.liked.has(trackId));
    els.likeBtn.setAttribute('aria-pressed', String(state.liked.has(trackId)));
  }
  renderSidebar();
  if (state.view.type === 'liked') render();
  else updateActiveRows();
  state.ctx.toast(
    state.liked.has(trackId) ? 'Added to Liked Songs' : 'Removed from Liked Songs',
    'success',
    1400
  );
}

function playAlbum(albumId, shuffle = false) {
  const album = drive.getAlbum(albumId);
  if (!album) return;
  const ids = album.trackIds.slice();
  if (shuffle) {
    player.shuffle = true;
    els.shuffleBtn.classList.add('is-on');
    els.shuffleBtn.setAttribute('aria-pressed', 'true');
    savePrefs();
  }
  playContext(ids, ids[0]);
}

function playArtist(artistId, shuffle = false) {
  const artist = drive.getArtist(artistId);
  if (!artist) return;
  if (shuffle) {
    player.shuffle = true;
    els.shuffleBtn.classList.add('is-on');
    els.shuffleBtn.setAttribute('aria-pressed', 'true');
    savePrefs();
  }
  playContext(artist.trackIds.slice());
}

function playAllSongs(shuffle = false) {
  const ids = allTracks().map((track) => track.id);
  if (!ids.length) {
    state.ctx.toast('No songs indexed yet.', 'error');
    return;
  }
  if (shuffle) {
    player.shuffle = true;
    els.shuffleBtn.classList.add('is-on');
    els.shuffleBtn.setAttribute('aria-pressed', 'true');
    savePrefs();
  }
  playContext(ids);
}

function playDrivePlaylist(playlistId, shuffle = false) {
  const playlist = (drive.playlists || []).find((entry) => entry.id === playlistId);
  if (!playlist || !playlist.trackIds.length) {
    state.ctx.toast('That playlist has no playable songs.', 'info');
    return;
  }
  if (shuffle) {
    player.shuffle = true;
    els.shuffleBtn.classList.add('is-on');
    els.shuffleBtn.setAttribute('aria-pressed', 'true');
    savePrefs();
  }
  playContext(playlist.trackIds.slice());
}

function playDaily(mixId, shuffle = false) {
  const mix = dailyMixes().find((entry) => entry.id === mixId);
  if (!mix || !mix.trackIds.length) {
    state.ctx.toast('That mix is empty.', 'info');
    return;
  }
  if (shuffle) {
    player.shuffle = true;
    els.shuffleBtn.classList.add('is-on');
    els.shuffleBtn.setAttribute('aria-pressed', 'true');
    savePrefs();
  }
  playContext(mix.trackIds.slice());
}

/** Play the entire library on shuffle. */
function shuffleAll() {
  const ids = drive.tracks.map((track) => track.id);
  if (!ids.length) {
    state.ctx.toast('No tracks indexed yet. Sync Drive first.', 'error');
    return;
  }
  player.shuffle = true;
  els.shuffleBtn.classList.add('is-on');
  els.shuffleBtn.setAttribute('aria-pressed', 'true');
  savePrefs();
  const start = ids[Math.floor(Math.random() * ids.length)];
  playContext(ids, start);
  state.ctx.toast(`Shuffling ${plural(ids.length, 'track')}`, 'success', 1800);
}

function playSmart(kind) {
  const ids = kind === 'recent' ? recentTracks(200).map((t) => t.id) : extendedTracks().map((t) => t.id);
  if (!ids.length) {
    state.ctx.toast('Nothing in this playlist yet.', 'error');
    return;
  }
  playContext(ids);
}

function addAlbumToQueue(albumId) {
  const album = drive.getAlbum(albumId);
  if (!album) return;
  if (!player.queue.length) {
    playAlbum(albumId);
    state.ctx.toast('Started the album — queue was empty.', 'info');
    return;
  }
  const additions = album.trackIds.filter((id) => !player.queue.includes(id));
  player.queue.push(...additions);
  player.order.push(...additions);
  renderQueueDrawer();
  state.ctx.toast(`Added ${additions.length} track${additions.length === 1 ? '' : 's'} to the queue.`, 'success');
}

function addTrackToQueue(trackId) {
  if (!drive.getTrack(trackId)) return;
  if (!player.queue.length) {
    playContext([trackId], trackId);
    return;
  }
  player.queue.push(trackId);
  player.order.push(trackId);
  renderQueueDrawer();
  state.ctx.toast('Added to the queue.', 'success', 1400);
}

async function openTrackMenu(trackId) {
  const track = drive.getTrack(trackId);
  if (!track) return;
  const album = drive.getAlbum(track.albumId);
  const liked = state.liked.has(trackId);

  const html = `<div class="rp-menu">
    <div class="rp-menu-title truncate">${esc(track.name)}</div>
    <div class="rp-menu-sub truncate">${esc(track.artistName)}${track.albumName ? ` · ${esc(track.albumName)}` : ''}</div>
    <div class="rp-menu-sep"></div>
    <button class="rp-menu-item" type="button" data-menu="like">
      <svg class="icon icon--sm${liked ? ' icon--fill' : ''}"><use href="#i-heart" /></svg>
      ${liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
    </button>
    <button class="rp-menu-item" type="button" data-menu="queue">
      <svg class="icon icon--sm"><use href="#i-queue" /></svg> Add to queue
    </button>
    <button class="rp-menu-item" type="button" data-menu="lyrics">
      <svg class="icon icon--sm"><use href="#i-mic" /></svg> Lyrics
    </button>
    <button class="rp-menu-item" type="button" data-menu="playlist">
      <svg class="icon icon--sm"><use href="#i-list" /></svg> Add to playlist…
    </button>
    ${album ? `<button class="rp-menu-item" type="button" data-menu="album">
      <svg class="icon icon--sm"><use href="#i-disc" /></svg> Go to album
    </button>` : ''}
    ${track.artistId ? `<button class="rp-menu-item" type="button" data-menu="artist">
      <svg class="icon icon--sm"><use href="#i-user" /></svg> Go to artist
    </button>` : ''}
    <div class="rp-menu-sep"></div>
    <div class="rp-menu-meta">
      <span>${esc(track.ext ? track.ext.toUpperCase() : 'Audio')}</span>
      ${track.size ? `<span>${esc(formatBytes(track.size))}</span>` : ''}
      ${track.createdTime ? `<span>${esc(new Date(track.createdTime).toLocaleDateString())}</span>` : ''}
    </div>
    <a class="rp-menu-item" href="${esc(drive.openUrl(trackId))}" target="_blank" rel="noopener noreferrer">
      <svg class="icon icon--sm"><use href="#i-external" /></svg> Open in Drive
    </a>
  </div>`;

  state.ctx.openModal({
    title: 'Track options',
    size: '',
    body: html,
    onMount(root, close) {
      root.addEventListener('click', (event) => {
        const item = event.target.closest('[data-menu]');
        if (!item) return;
        const action = item.dataset.menu;
        close();
        if (action === 'like') toggleLike(trackId);
        else if (action === 'queue') addTrackToQueue(trackId);
        else if (action === 'lyrics') {
          if (player.trackId !== trackId) playContext([trackId], trackId);
          openLyrics();
        }
        else if (action === 'playlist') openAddToPlaylist(trackId);
        else if (action === 'album' && track.albumId) openAlbum(track.albumId);
        else if (action === 'artist' && track.artistId) openArtist(track.artistId);
      });
    },
  });
}

/* ===========================================================================
 * 12. Playlists
 * =========================================================================== */

async function createPlaylist() {
  const name = await state.ctx.prompt({
    title: 'New playlist',
    label: 'Playlist name',
    placeholder: 'Late night drives',
    confirmLabel: 'Create',
  });
  if (!name) return;
  const playlist = {
    id: `pl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name: String(name).trim().slice(0, 80),
    trackIds: [],
    createdAt: Date.now(),
  };
  state.playlists.push(playlist);
  Store.set(K.playlists, state.playlists);
  renderSidebar();
  state.ctx.toast(`Created “${playlist.name}”.`, 'success');
  setView({ type: 'playlist', id: playlist.id });
}

async function renamePlaylist(id) {
  const playlist = playlistById(id);
  if (!playlist) return;
  const name = await state.ctx.prompt({
    title: 'Rename playlist',
    label: 'Playlist name',
    value: playlist.name,
    confirmLabel: 'Save',
  });
  if (!name) return;
  playlist.name = String(name).trim().slice(0, 80);
  Store.set(K.playlists, state.playlists);
  renderSidebar();
  render();
  state.ctx.toast('Playlist renamed.', 'success', 1400);
}

async function deletePlaylist(id) {
  const playlist = playlistById(id);
  if (!playlist) return;
  const ok = await state.ctx.confirm({
    title: 'Delete playlist?',
    message: `“${playlist.name}” will be removed from this browser. Your Drive files are untouched.`,
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  state.playlists = state.playlists.filter((p) => p.id !== id);
  Store.set(K.playlists, state.playlists);
  renderSidebar();
  if (state.view.type === 'playlist' && state.view.id === id) setView({ type: 'home' });
  else render();
  state.ctx.toast('Playlist deleted.', 'success', 1400);
}

function openAddToPlaylist(trackId) {
  const track = drive.getTrack(trackId);
  if (!track) return;

  const items = state.playlists
    .map((playlist) => {
      const has = playlist.trackIds.includes(trackId);
      return `<button class="rp-menu-item" type="button" data-add="${esc(playlist.id)}" ${has ? 'data-has="1"' : ''}>
        <svg class="icon icon--sm"><use href="#${has ? 'i-check' : 'i-plus'}" /></svg>
        <span class="truncate">${esc(playlist.name)}</span>
        <span class="rp-menu-count">${playlist.trackIds.length}</span>
      </button>`;
    })
    .join('');

  state.ctx.openModal({
    title: 'Add to playlist',
    subtitle: track.name,
    body: `<div class="rp-menu">
      ${items || '<div class="rp-menu-empty">No playlists yet.</div>'}
      <div class="rp-menu-sep"></div>
      <button class="rp-menu-item" type="button" data-create="1">
        <svg class="icon icon--sm"><use href="#i-plus" /></svg> New playlist…
      </button>
    </div>`,
    onMount(root, close) {
      root.addEventListener('click', (event) => {
        const add = event.target.closest('[data-add]');
        if (add) {
          const playlist = playlistById(add.dataset.add);
          if (!playlist) return;
          if (playlist.trackIds.includes(trackId)) {
            playlist.trackIds = playlist.trackIds.filter((id) => id !== trackId);
            state.ctx.toast('Removed from playlist.', 'info', 1400);
          } else {
            playlist.trackIds.push(trackId);
            state.ctx.toast(`Added to “${playlist.name}”.`, 'success', 1600);
          }
          Store.set(K.playlists, state.playlists);
          renderSidebar();
          if (state.view.type === 'playlist' && state.view.id === playlist.id) render();
          close();
          return;
        }
        if (event.target.closest('[data-create]')) {
          close();
          createPlaylist();
        }
      });
    },
  });
}

/* ===========================================================================
 * 13. Queue drawer
 * =========================================================================== */

function renderQueueDrawer() {
  if (!els.queueBody) return;
  const upcoming = player.order.slice(player.cursor + 1);
  const now = player.trackId ? drive.getTrack(player.trackId) : null;

  if (!now && !upcoming.length) {
    els.queueBody.innerHTML = `<div class="lyrics-empty">
      <svg class="icon"><use href="#i-queue" /></svg>
      <strong>Queue is empty</strong>
      <span>Play an album or add tracks from the ⋯ menu.</span>
    </div>`;
    els.queueSub.textContent = 'Nothing queued';
    return;
  }

  const rows = [];
  if (now) {
    rows.push(`<div class="queue-item is-current">
      <span class="queue-num">▶</span>
      <span class="queue-text">
        <span class="queue-name truncate">${esc(now.name)}</span>
        <span class="queue-artist truncate">${esc(now.artistName)}</span>
      </span>
      <span class="queue-dur">${knownDuration(now.id) ? fmtTimeFromSeconds(knownDuration(now.id)) : ''}</span>
    </div>`);
  }
  for (const id of upcoming) {
    const track = drive.getTrack(id);
    if (!track) continue;
    rows.push(`<div class="queue-item" data-queue-id="${esc(id)}" role="button" tabindex="0">
      <span class="queue-num">${player.order.indexOf(id) + 1}</span>
      <span class="queue-text">
        <span class="queue-name truncate">${esc(track.name)}</span>
        <span class="queue-artist truncate">${esc(track.artistName)}</span>
      </span>
      <span class="queue-dur">${knownDuration(id) ? fmtTimeFromSeconds(knownDuration(id)) : ''}</span>
      <button class="queue-remove" type="button" data-remove-queue="${esc(id)}" aria-label="Remove from queue">
        <svg class="icon icon--sm"><use href="#i-x" /></svg>
      </button>
    </div>`);
  }

  els.queueBody.innerHTML = `<div class="queue-list">${rows.join('')}</div>`;
  els.queueSub.textContent = `${upcoming.length} up next${player.shuffle ? ' · shuffled' : ''}`;
}

function removeFromQueue(id) {
  player.order = player.order.filter((x) => x !== id);
  player.queue = player.queue.filter((x) => x !== id);
  if (player.cursor >= player.order.length) player.cursor = Math.max(0, player.order.length - 1);
  renderQueueDrawer();
}

/* ===========================================================================
 * 14. Duration scan
 * =========================================================================== */

async function scanDurations() {
  if (state.scanning) return;
  const targets = drive.tracks.filter((track) => !knownDuration(track.id));
  if (!targets.length) {
    state.ctx.toast('All track durations are already known.', 'info');
    return;
  }

  state.scanning = true;
  state.scanAbort = new AbortController();
  render();
  state.ctx.toast(`Reading metadata for ${targets.length} tracks…`, 'info');

  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.muted = true;

  const probe = (track) =>
    new Promise((resolve) => {
      const cleanup = () => {
        audio.onloadedmetadata = null;
        audio.onerror = null;
        audio.src = '';
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(false);
      }, 12000);

      audio.onloadedmetadata = () => {
        clearTimeout(timer);
        const seconds = Math.round(audio.duration);
        if (Number.isFinite(seconds) && seconds > 0) {
          state.durations[track.id] = seconds;
          resolve(true);
        } else {
          resolve(false);
        }
        cleanup();
      };
      audio.onerror = () => {
        clearTimeout(timer);
        cleanup();
        resolve(false);
      };
      audio.src = drive.streamUrl(track.id);
    });

  let done = 0;
  let found = 0;
  for (const track of targets) {
    if (state.scanAbort && state.scanAbort.signal.aborted) break;
    // eslint-disable-next-line no-await-in-loop
    const ok = await probe(track);
    done += 1;
    if (ok) found += 1;
    if (done % 5 === 0 || done === targets.length) {
      Store.set(K.durations, state.durations);
      state.ctx.toast(`Scanned ${done}/${targets.length} · ${found} identified`, 'info', 900);
      // Refresh live duration cells without a full re-render.
      $$('[data-dur-id]', els.scroll).forEach((cell) => {
        const seconds = knownDuration(cell.dataset.durId);
        if (seconds) cell.textContent = fmtTimeFromSeconds(seconds);
      });
    }
  }

  Store.set(K.durations, state.durations);
  state.scanning = false;
  state.scanAbort = null;
  render();
  state.ctx.toast(`Duration scan complete — ${found} tracks measured.`, 'success');
}

/* ===========================================================================
 * 15. Sources drawer
 * =========================================================================== */

function renderSources() {
  if (!els.srcList) return;
  const rows = [
    `<div class="src-item">
      <span class="src-icon"><svg class="icon"><use href="#i-drive" /></svg></span>
      <span class="src-meta">
        <span class="src-name">Root vault</span>
        <span class="src-id">${esc(drive.rootFolderId || '')}</span>
      </span>
      <span class="src-badge">Primary</span>
    </div>`,
  ];

  state.sources.forEach((id) => {
    rows.push(`<div class="src-item">
      <span class="src-icon"><svg class="icon"><use href="#i-folder" /></svg></span>
      <span class="src-meta">
        <span class="src-name">Extra source</span>
        <span class="src-id">${esc(id)}</span>
      </span>
      <button class="queue-remove" type="button" data-remove-source="${esc(id)}" aria-label="Remove source" style="opacity:1">
        <svg class="icon icon--sm"><use href="#i-x" /></svg>
      </button>
    </div>`);
  });

  els.srcList.innerHTML = rows.join('');

  const countEl = document.getElementById('rp-source-count');
  if (countEl) {
    const total = state.sources.length + 1;
    countEl.textContent = `${total} folder${total === 1 ? '' : 's'}`;
  }

  const info = drive.cacheMeta();
  els.srcCacheInfo.textContent = info.cached
    ? `Index cached · ${info.tracks} tracks, ${info.videos} videos · ${(info.bytes / 1024).toFixed(0)} KB · fetched ${relativeTime(info.fetchedAt)}`
    : 'No cached index yet. The next sync will create one.';
}

async function addSource() {
  const input = els.srcInput;
  const id = parseDriveId(input.value);
  if (!id) {
    state.ctx.toast('That does not look like a Drive folder link or ID.', 'error');
    return;
  }
  if (id === drive.rootFolderId) {
    state.ctx.toast('That folder is already the vault root.', 'info');
    return;
  }
  if (state.sources.includes(id)) {
    state.ctx.toast('That source is already merged.', 'info');
    return;
  }
  state.sources.push(id);
  Store.set(K.sources, state.sources);
  input.value = '';
  renderSources();
  state.ctx.toast('Source added — syncing now…', 'info');
  await resync();
}

function parseDriveId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const folder = /\/folders\/([a-zA-Z0-9_-]{10,})/.exec(raw);
  if (folder) return folder[1];
  const idParam = /[?&]id=([a-zA-Z0-9_-]{10,})/.exec(raw);
  if (idParam) return idParam[1];
  if (/^[a-zA-Z0-9_-]{10,}$/.test(raw)) return raw;
  return null;
}

async function removeSource(id) {
  state.sources = state.sources.filter((x) => x !== id);
  Store.set(K.sources, state.sources);
  renderSources();
  await resync();
}

async function resync() {
  try {
    await state.ctx.syncLibrary({ force: true });
    renderSources();
  } catch (err) {
    state.ctx.toast(err && err.message ? err.message : 'Sync failed.', 'error', 5000);
  }
}

/* ===========================================================================
 * 16. Drawers
 * =========================================================================== */

function toggleDrawer(name) {
  const map = { lyrics: els.lyricsDrawer, queue: els.queueDrawer, sources: els.sourcesDrawer };
  const target = map[name];
  if (!target) return;
  const isOpen = target.classList.contains('is-open');

  Object.entries(map).forEach(([key, drawer]) => {
    const open = key === name && !isOpen;
    drawer.classList.toggle('is-open', open);
    drawer.setAttribute('aria-hidden', String(!open));
  });

  els.lyricsBtn.classList.toggle('is-on', name === 'lyrics' && !isOpen);
  els.queueBtn.classList.toggle('is-on', name === 'queue' && !isOpen);
  els.lyricsBtn.setAttribute('aria-pressed', String(name === 'lyrics' && !isOpen));
  els.queueBtn.setAttribute('aria-pressed', String(name === 'queue' && !isOpen));

  if (name === 'queue' && !isOpen) renderQueueDrawer();
  if (name === 'sources' && !isOpen) renderSources();
  if (name === 'lyrics' && !isOpen) {
    if (player.trackId) renderLyrics(currentTrack());
    else renderLyrics(null);
  }
}

function closeDrawer(name) {
  const map = { lyrics: els.lyricsDrawer, queue: els.queueDrawer, sources: els.sourcesDrawer };
  const target = map[name];
  if (!target) return;
  target.classList.remove('is-open');
  target.setAttribute('aria-hidden', 'true');
  if (name === 'lyrics') {
    els.lyricsBtn.classList.remove('is-on');
    els.lyricsBtn.setAttribute('aria-pressed', 'false');
  }
  if (name === 'queue') {
    els.queueBtn.classList.remove('is-on');
    els.queueBtn.setAttribute('aria-pressed', 'false');
  }
}

/* ===========================================================================
 * 17. Event wiring
 * =========================================================================== */

function handleScrollClick(event) {
  const actionEl = event.target.closest('[data-act]');

  if (actionEl) {
    const act = actionEl.dataset.act;
    const id = actionEl.dataset.id;

    switch (act) {
      case 'play-album':
        event.stopPropagation();
        playAlbum(id);
        return;
      case 'play-artist':
        event.stopPropagation();
        playArtist(id);
        return;
      case 'play-playlist': {
        event.stopPropagation();
        const playlist = playlistById(id);
        if (playlist && playlist.trackIds.length) playContext(playlist.trackIds.slice());
        else state.ctx.toast('This playlist has no tracks yet.', 'info');
        return;
      }
      case 'play-liked': {
        event.stopPropagation();
        const ids = likedTracks().map((t) => t.id);
        if (ids.length) playContext(ids);
        else state.ctx.toast('No liked songs yet.', 'info');
        return;
      }
      case 'play-smart':
        event.stopPropagation();
        playSmart(id);
        return;
      case 'open-songs':
        setView({ type: 'songs' });
        return;
      case 'play-songs':
        event.stopPropagation();
        playAllSongs(false);
        return;
      case 'shuffle-songs':
        event.stopPropagation();
        playAllSongs(true);
        return;
      case 'open-dp':
        setView({ type: 'drive-playlist', id });
        return;
      case 'play-dp':
        event.stopPropagation();
        playDrivePlaylist(id, false);
        return;
      case 'shuffle-dp':
        event.stopPropagation();
        playDrivePlaylist(id, true);
        return;
      case 'shuffle-album':
        event.stopPropagation();
        playAlbum(id, true);
        return;
      case 'shuffle-artist':
        event.stopPropagation();
        playArtist(id, true);
        return;
      case 'shuffle-liked': {
        event.stopPropagation();
        const ids = likedTracks().map((t) => t.id);
        if (ids.length) {
          player.shuffle = true;
          els.shuffleBtn.classList.add('is-on');
          savePrefs();
          playContext(ids);
        }
        return;
      }
      case 'open-album':
        openAlbum(id);
        return;
      case 'open-artist':
        openArtist(id);
        return;
      case 'open-library':
        setView({ type: 'library' });
        return;
      case 'open-smart':
        setView({ type: 'smart', id });
        return;
      case 'open-daily':
        setView({ type: 'daily', id });
        return;
      case 'play-daily':
        playDaily(id);
        return;
      case 'shuffle-daily':
        playDaily(id, true);
        return;
      case 'shuffle-all':
        shuffleAll();
        return;
      case 'remove-from-playlist': {
        const playlist = playlistById(actionEl.dataset.playlist);
        if (!playlist) return;
        playlist.trackIds = playlist.trackIds.filter((trackId) => trackId !== id);
        Store.set(K.playlists, state.playlists);
        renderSidebar();
        render();
        state.ctx.toast('Removed from playlist.', 'success', 1400);
        return;
      }
      case 'shortcut': {
        const kind = actionEl.dataset.kind;
        if (kind === 'liked') setView({ type: 'liked' });
        else if (kind === 'recent' || kind === 'extended') setView({ type: 'smart', id: kind });
        else if (kind === 'playlist' && actionEl.dataset.id) {
          setView({ type: 'playlist', id: actionEl.dataset.id });
        }
        return;
      }
      case 'new-playlist':
        createPlaylist();
        return;
      case 'open-sources':
        renderSources();
        toggleDrawer('sources');
        return;
      case 'lib-view':
        state.filter = id;
        renderLibrary();
        return;
      case 'queue-album':
        addAlbumToQueue(id);
        return;
      case 'rename-playlist':
        renamePlaylist(id);
        return;
      case 'delete-playlist':
        deletePlaylist(id);
        return;
      case 'scan-durations':
        scanDurations();
        return;
      case 'stop-scan':
        if (state.scanAbort) state.scanAbort.abort();
        return;
      case 'sync':
        handleSync();
        return;
      case 'like':
        event.stopPropagation();
        toggleLike(id);
        return;
      case 'more':
        event.stopPropagation();
        openTrackMenu(id);
        return;
      default:
        break;
    }
  }

  const row = event.target.closest('[data-track-id]');
  if (row) {
    const ids = state.contexts.get(row.dataset.contextKey) || [];
    playContext(ids.length ? ids : [row.dataset.trackId], row.dataset.trackId);
  }
}

function handleScrollKeydown(event) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const row = event.target.closest('[data-track-id]');
  if (!row) return;
  event.preventDefault();
  const ids = state.contexts.get(row.dataset.contextKey) || [];
  playContext(ids.length ? ids : [row.dataset.trackId], row.dataset.trackId);
}

function handleLibClick(event) {
  const del = event.target.closest('[data-del-playlist]');
  if (del) {
    event.stopPropagation();
    deletePlaylist(del.dataset.delPlaylist);
    return;
  }
  const item = event.target.closest('[data-lib-kind]');
  if (!item) return;
  const kind = item.dataset.libKind;
  const id = item.dataset.libId;
  const artistId = item.dataset.libArtist;

  if (kind === 'liked') setView({ type: 'liked' });
  else if (kind === 'smart') setView({ type: 'smart', id });
  else if (kind === 'playlist') setView({ type: 'playlist', id });
  else if (kind === 'daily') setView({ type: 'daily', id });
  else if (kind === 'songs') setView({ type: 'songs' });
  else if (kind === 'drive-playlist') setView({ type: 'drive-playlist', id });
  else if (kind === 'album') setView({ type: 'album', id });
  else if (kind === 'artist') setView({ type: 'artist', id: artistId || id });
}

function handleLibKeydown(event) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const item = event.target.closest('[data-lib-kind]');
  if (!item) return;
  event.preventDefault();
  item.click();
}

function updateSearchInput() {
  els.searchClear.hidden = !state.query;
}

function onSearchInput(value) {
  state.query = value;
  updateSearchInput();
  window.clearTimeout(onSearchInput.timer);
  onSearchInput.timer = window.setTimeout(() => {
    if (!state.query.trim()) {
      if (state.view.type === 'search') setView({ type: 'home' }, { push: false });
      return;
    }
    if (state.view.type !== 'search') setView({ type: 'search' });
    else render();
  }, 130);
}

async function handleSync() {
  const btn = els.syncBtn;
  if (btn.classList.contains('is-busy')) return;
  btn.classList.add('is-busy');
  btn.setAttribute('aria-busy', 'true');
  try {
    await state.ctx.syncLibrary({ force: true });
    render();
    renderSidebar();
  } catch (err) {
    state.ctx.toast(err && err.message ? err.message : 'Sync failed.', 'error', 6000);
  } finally {
    btn.classList.remove('is-busy');
    btn.removeAttribute('aria-busy');
  }
}

function bindAudio() {
  const audio = els.audio;

  audio.addEventListener('timeupdate', () => {
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (!player.seeking && duration > 0) {
      els.seek.value = String(Math.round((audio.currentTime / duration) * 1000));
      els.seekWrap.style.setProperty('--fill', `${(audio.currentTime / duration) * 100}%`);
    }
    els.cur.textContent = fmtTimeFromSeconds(audio.currentTime);
    syncLyrics(audio.currentTime || 0);
    maybePrefetchNext();
  });

  audio.addEventListener('loadedmetadata', () => {
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    els.dur.textContent = fmtTimeFromSeconds(duration);
    if (player.trackId && duration > 0) {
      state.durations[player.trackId] = Math.round(duration);
      Store.set(K.durations, state.durations);
      $$(`[data-dur-id="${player.trackId}"]`, els.scroll).forEach((cell) => {
        cell.textContent = fmtTimeFromSeconds(duration);
      });
    }
    if (player.pendingSeek != null) {
      const ratio = player.pendingSeek;
      player.pendingSeek = null;
      audio.currentTime = ratio * duration;
    }
  });

  audio.addEventListener('durationchange', () => {
    if (Number.isFinite(audio.duration)) els.dur.textContent = fmtTimeFromSeconds(audio.duration);
  });

  audio.addEventListener('play', () => {
    updatePlayingUI();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  });

  audio.addEventListener('pause', () => {
    updatePlayingUI();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  });

  audio.addEventListener('waiting', () => {
    els.seekWrap.classList.add('is-buffering');
  });

  audio.addEventListener('playing', () => {
    els.seekWrap.classList.remove('is-buffering');
    player.failStreak = 0;
    player.retried = false;
    if (player.skipTimer) {
      window.clearTimeout(player.skipTimer);
      player.skipTimer = null;
    }
    updatePlayingUI();
  });

  audio.addEventListener('ended', handleEnded);

  audio.addEventListener('error', handleAudioError);

  els.seek.addEventListener('input', () => {
    player.seeking = true;
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    const ratio = Number(els.seek.value) / 1000;
    els.seekWrap.style.setProperty('--fill', `${ratio * 100}%`);
    if (duration) els.cur.textContent = fmtTimeFromSeconds(ratio * duration);
  });

  els.seek.addEventListener('change', () => {
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    const ratio = Number(els.seek.value) / 1000;
    player.seeking = false;
    if (duration) {
      audio.currentTime = ratio * duration;
      syncLyrics(audio.currentTime, true);
    } else {
      player.pendingSeek = ratio;
    }
  });

  els.volInput.addEventListener('input', () => setVolume(els.volInput.value));
}

function openLyrics() {
  const track = currentTrack();
  if (!track) {
    state.ctx.toast('Play a track to see its lyrics.', 'info');
    return;
  }
  renderLyrics(track);
  if (!els.lyricsDrawer.classList.contains('is-open')) toggleDrawer('lyrics');
}

function bindUI() {
  els.scroll.addEventListener('click', handleScrollClick);
  els.scroll.addEventListener('keydown', handleScrollKeydown);

  els.libList.addEventListener('click', handleLibClick);
  els.libList.addEventListener('keydown', handleLibKeydown);


  els.playBtn.addEventListener('click', togglePlay);
  els.nextBtn.addEventListener('click', () => advance(1));
  els.prevBtn.addEventListener('click', () => {
    if (els.audio.currentTime > 3) els.audio.currentTime = 0;
    else advance(-1);
  });
  els.shuffleBtn.addEventListener('click', toggleShuffle);
  els.repeatBtn.addEventListener('click', cycleRepeat);
  els.likeBtn.addEventListener('click', () => {
    if (player.trackId) toggleLike(player.trackId);
  });
  els.muteBtn.addEventListener('click', toggleMute);

  els.lyricsBtn.addEventListener('click', () => toggleDrawer('lyrics'));
  els.queueBtn.addEventListener('click', () => toggleDrawer('queue'));

  $$('[data-drawer]').forEach((btn) => {
    btn.addEventListener('click', () => closeDrawer(btn.dataset.drawer));
  });

  els.search.addEventListener('input', (event) => onSearchInput(event.target.value));

  // Tap the dimmed area beside the mobile drawer to close it.
  els.shell.addEventListener('click', (event) => {
    if (event.target !== els.shell) return;
    if (!els.sidebar.classList.contains('is-open')) return;
    els.sidebar.classList.remove('is-open');
    els.shell.classList.remove('is-sidebar-open');
  });

  $$('[data-rp]').forEach((btn) => {
    btn.addEventListener('click', (event) => {
      const action = btn.dataset.rp;
      if (action === 'home') setView({ type: 'home' });
      else if (action === 'search') {
        setView({ type: 'search' });
        els.search.focus();
      } else if (action === 'library') setView({ type: 'library' });
      else if (action === 'new-playlist') {
        event.stopPropagation();
        createPlaylist();
      } else if (action === 'sources') {
        event.stopPropagation();
        renderSources();
        toggleDrawer('sources');
      } else if (action === 'menu') {
        els.sidebar.classList.toggle('is-open');
        els.shell.classList.toggle('is-sidebar-open', els.sidebar.classList.contains('is-open'));
      } else if (action === 'back') goBack();
      else if (action === 'forward') goForward();
      else if (action === 'clear-search') {
        state.query = '';
        els.search.value = '';
        updateSearchInput();
        setView({ type: 'home' }, { push: false });
        els.search.focus();
      }
    });
  });

  $$('[data-filter]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.filter = chip.dataset.filter;
      $$('[data-filter]', els.sidebar).forEach((c) => c.classList.toggle('is-active', c === chip));
      renderSidebar();
    });
  });

  els.syncBtn.addEventListener('click', handleSync);
  els.srcAdd.addEventListener('click', addSource);
  els.srcResync.addEventListener('click', resync);
  els.srcInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') addSource();
  });
  els.srcClear.addEventListener('click', async () => {
    const ok = await state.ctx.confirm({
      title: 'Clear cached index?',
      message: 'The next open will re-crawl Drive and take longer. Nothing is deleted from Drive.',
      confirmLabel: 'Clear cache',
      danger: true,
    });
    if (!ok) return;
    drive.clearCache();
    renderSources();
    state.ctx.toast('Index cache cleared.', 'success');
  });

  els.srcList.addEventListener('click', (event) => {
    const remove = event.target.closest('[data-remove-source]');
    if (remove) removeSource(remove.dataset.removeSource);
  });

  els.queueBody.addEventListener('click', (event) => {
    const removeBtn = event.target.closest('[data-remove-queue]');
    if (removeBtn) {
      event.stopPropagation();
      removeFromQueue(removeBtn.dataset.removeQueue);
      return;
    }
    const item = event.target.closest('[data-queue-id]');
    if (item) {
      const id = item.dataset.queueId;
      const at = player.order.indexOf(id);
      if (at >= 0) {
        player.cursor = at;
        loadCurrent(true);
        renderQueueDrawer();
      }
    }
  });

  els.scroll.addEventListener('scroll', () => {
    const scrolled = els.scroll.scrollTop > 24;
    els.topbar.classList.toggle('is-scrolled', scrolled);
  });

  document.addEventListener('keydown', (event) => {
    const tag = (event.target && event.target.tagName) || '';
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || event.target.isContentEditable;
    if (typing) return;

    if (event.code === 'Space') {
      event.preventDefault();
      togglePlay();
    } else if (event.key === 'ArrowRight' && event.shiftKey) {
      advance(1);
    } else if (event.key === 'ArrowLeft' && event.shiftKey) {
      advance(-1);
    } else if (event.key === 'ArrowRight') {
      els.audio.currentTime = Math.min(els.audio.duration || 0, els.audio.currentTime + 5);
    } else if (event.key === 'ArrowLeft') {
      els.audio.currentTime = Math.max(0, els.audio.currentTime - 5);
    } else if (event.key === 'Escape') {
      closeDrawer('lyrics');
      closeDrawer('queue');
      closeDrawer('sources');
      els.sidebar.classList.remove('is-open');
    }
  });

  window.addEventListener('resize', () => {
    if (window.innerWidth > 900) {
      els.sidebar.classList.remove('is-open');
      els.shell.classList.remove('is-sidebar-open');
    }
  });
}

/* ===========================================================================
 * 18. Boot
 * =========================================================================== */

export const reapify = {
  /**
   * @param {{ toast: Function, openModal: Function, prompt: Function, confirm: Function, syncLibrary: Function }} ctx
   */
  mount(ctx) {
    if (state.mounted) return;
    state.ctx = ctx;

    els = {
      shell: $('#rp-shell'),
      sidebar: $('#rp-sidebar'),
      scroll: $('#rp-scroll'),
      libList: $('#rp-lib-list'),
      topbar: $('#rp-topbar'),
      search: $('#rp-search'),
      searchClear: $('[data-rp="clear-search"]'),
      backBtn: $('[data-rp="back"]'),
      fwdBtn: $('[data-rp="forward"]'),
      syncBtn: $('#rp-sync'),

      audio: $('#rp-audio'),
      player: $('#rp-player'),
      art: $('#pl-art'),
      title: $('#pl-title'),
      artist: $('#pl-artist'),
      likeBtn: $('#pl-like'),
      playBtn: $('#pl-play'),
      nextBtn: $('#pl-next'),
      prevBtn: $('#pl-prev'),
      shuffleBtn: $('#pl-shuffle'),
      repeatBtn: $('#pl-repeat'),
      seek: $('#pl-seek'),
      seekWrap: $('#pl-seek-wrap'),
      cur: $('#pl-cur'),
      dur: $('#pl-dur'),
      volInput: $('#pl-volume'),
      volWrap: $('#pl-vol-wrap'),
      volIcon: $('#pl-vol-icon'),
      muteBtn: $('#pl-mute'),

      lyricsBtn: $('#pl-lyrics'),
      queueBtn: $('#pl-queue'),
      lyricsDrawer: $('#rp-lyrics'),
      queueDrawer: $('#rp-queue'),
      sourcesDrawer: $('#rp-sources'),
      lyrBody: $('#lyr-body'),
      lyrSource: $('#lyr-source'),
      queueBody: $('#queue-body'),
      queueSub: $('#queue-sub'),

      srcList: $('#src-list'),
      srcInput: $('#src-input'),
      srcAdd: $('#src-add'),
      srcResync: $('#src-resync'),
      srcClear: $('#src-clear'),
      srcCacheInfo: $('#src-cache-info'),
    };

    if (!els.scroll) {
      console.error('[reapify] markup missing');
      return;
    }

    bindUI();
    bindAudio();

    player.shuffle = Boolean(state.prefs.shuffle);
    player.repeat = ['off', 'all', 'one'].includes(state.prefs.repeat) ? state.prefs.repeat : 'off';
    els.shuffleBtn.classList.toggle('is-on', player.shuffle);
    els.shuffleBtn.setAttribute('aria-pressed', String(player.shuffle));
    els.repeatBtn.classList.toggle('is-on', player.repeat !== 'off');
    els.repeatBtn.setAttribute('aria-pressed', String(player.repeat !== 'off'));
    els.repeatBtn.dataset.mode = player.repeat;

    applyVolume();
    updateSearchInput();
    updateNavButtons();
    els.scroll.innerHTML = loadingState();
    state.mounted = true;
  },

  /** Called after app.js finished loading the index. */
  onLibraryUpdated() {
    if (!state.mounted) return;
    renderSources();
    applyReapifyRoute(currentSegments());
  },

  /**
   * Called by app.js for every #/reapify/... route.
   * @param {string[]} parts
   */
  applyRoute(parts) {
    applyReapifyRoute(parts);
  },

  /** Persisted extra Drive sources, used by app.js for the initial crawl. */
  getSources() {
    return state.sources.slice();
  },

  /** Recently added albums, for the hub cards. */
  recentAlbums(limit = 4) {
    return sortedAlbums()
      .slice(0, limit)
      .map((album) => ({
        id: album.id,
        name: album.name,
        artist: album.artistName,
        art: albumCover(album).src,
      }));
  },

  /** Number of liked tracks (hub could use it later). */
  likedCount() {
    return state.liked.size;
  },

  /** Primary folder plus extra sources. */
  sourceCount() {
    return state.sources.length + 1;
  },

  /** Library counters, used by callers that need them. */
  stats() {
    return drive.stats;
  },
};

export default reapify;
