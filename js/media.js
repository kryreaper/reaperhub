/**
 * ReaperHub — media.js  (ReaperStream)
 * ---------------------------------------------------------------------------
 * The video half of the app. Two rules drive the whole file:
 *
 *   1. NEVER fetch a video as a Blob. These files are routinely 1–4 GB and
 *      buffering one will kill the tab. We only ever index metadata.
 *   2. Playback happens inside Google Drive's own /preview iframe, which is
 *      hardware accelerated and range-streams on Drive's side.
 *
 * Everything here is a thin, fast UI over the `streams` slice of the index:
 * category rows, search, a continue-watching shelf in localStorage, and a
 * theatre mode with an episode sidebar.
 */

import { drive, formatBytes, formatDuration } from './drive.js?v=20261201c';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const esc = (value) =>
  String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const Store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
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

const KEYS = {
  continue: 'stream.continue.v1',
};

const state = {
  mounted: false,
  ctx: null,
  view: { type: 'home' },
  categoryId: null,
  query: '',
  cont: Array.isArray(Store.get(KEYS.continue, [])) ? Store.get(KEYS.continue, []) : [],
  theater: { videoId: null, listIds: [] },
  els: {},
};

function formatCount(n) {
  const num = Number(n) || 0;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function metaLine(video) {
  const bits = [];
  if (video.durationMs) bits.push(formatDuration(video.durationMs));
  if (video.size) bits.push(formatBytes(video.size));
  if (video.ext) bits.push(String(video.ext).toUpperCase());
  return bits.join(' · ');
}

/* ===========================================================================
 * Cards
 * =========================================================================== */

function videoCard(video, { badge = true } = {}) {
  const thumb = drive.thumbUrl(video.id, 640);
  return `<button class="nf-card" type="button" data-video-id="${esc(video.id)}">
    <span class="nf-card-art">
      <span class="nf-fallback" aria-hidden="true">
        <svg class="icon" style="width:34px;height:34px"><use href="#i-film" /></svg>
      </span>
      <img src="${esc(thumb)}" alt="" loading="lazy" decoding="async" draggable="false"
        referrerpolicy="no-referrer" data-nf-thumb="1" />
      <span class="nf-card-play" aria-hidden="true"><span>
        <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8V5.2Z"/></svg>
      </span></span>
      ${badge && video.durationMs ? `<span class="nf-card-badge">${esc(formatDuration(video.durationMs))}</span>` : ''}
    </span>
    <span class="nf-card-name clamp-2">${esc(video.name)}</span>
    <span class="nf-card-meta truncate">${esc(video.categoryName || '')}${video.groupName && video.groupName !== video.categoryName ? ` · ${esc(video.groupName)}` : ''}</span>
  </button>`;
}

function applyThumbFallbacks(root) {
  $$('img[data-nf-thumb]', root).forEach((img) => {
    if (img.dataset.bound === '1') return;
    img.dataset.bound = '1';
    img.addEventListener('error', () => img.remove(), { once: true });
  });
}

/* ===========================================================================
 * Views
 * =========================================================================== */

function render() {
  if (!state.mounted) return;
  const { scroll } = state.els;

  if (!drive.library) {
    scroll.innerHTML = `<div class="nf-empty">
      <div class="spinner"></div>
      <div>Indexing your video library…</div>
    </div>`;
    return;
  }

  if (!drive.videos.length) {
    scroll.innerHTML = `<div class="nf-empty">
      <svg class="icon"><use href="#i-film" /></svg>
      <div>No videos indexed.</div>
      <button class="btn btn--filled btn--sm" type="button" data-nf="sync">Sync Drive</button>
    </div>`;
    renderRail();
    return;
  }

  if (state.view.type === 'category') renderCategory();
  else if (state.view.type === 'search') renderSearchView();
  else if (state.view.type === 'continue') renderContinueView();
  else renderHome();

  applyThumbFallbacks(scroll);
  renderRail();
  scroll.scrollTop = 0;
}

function renderRail() {
  const { cats } = state.els;
  if (!cats) return;

  const categories = drive.categories;
  cats.innerHTML = categories
    .map(
      (cat) => `<button class="nf-cat${state.view.type === 'category' && state.categoryId === cat.id ? ' is-active' : ''}"
        type="button" data-nf="category" data-id="${esc(cat.id)}">
        <span class="nf-cat-name truncate">${esc(cat.name)}</span>
        <span class="nf-cat-count">${formatCount(cat.videos.length)}</span>
      </button>`
    )
    .join('');

  $$('[data-nf="home"]').forEach((el) =>
    el.classList.toggle('is-active', state.view.type === 'home')
  );
  $$('[data-nf="continue"]').forEach((el) =>
    el.classList.toggle('is-active', state.view.type === 'continue')
  );
  $$('[data-nf="search"]').forEach((el) =>
    el.classList.toggle('is-active', state.view.type === 'search')
  );
  const continueNav = $('[data-nf="continue"]');
  if (continueNav) continueNav.classList.toggle('is-active', state.view.type === 'continue');
}

function renderHome() {
  const { scroll } = state.els;
  const videos = drive.videos;
  const continueItems = continueList();

  let html = `<div class="nf-hero">
    <h1 class="nf-hero-title">ReaperStream</h1>
    <p class="nf-hero-sub">${videos.length} videos · ${drive.categories.length} collections</p>
  </div>`;

  if (continueItems.length) {
    html += `<section class="nf-section">
      <div class="nf-section-head">
        <h2 class="nf-section-title">Continue watching</h2>
        <button class="rp-section-link" type="button" data-nf="continue">See all</button>
      </div>
      <div class="nf-row">${continueItems.slice(0, 10).map((v) => videoCard(v)).join('')}</div>
    </section>`;
  }

  for (const category of drive.categories) {
    const catVideos = category.videos.map((id) => drive.getVideo(id)).filter(Boolean);
    if (!catVideos.length) continue;
    html += `<section class="nf-section">
      <div class="nf-section-head">
        <h2 class="nf-section-title">${esc(category.name)}</h2>
        <button class="rp-section-link" type="button" data-nf="category" data-id="${esc(category.id)}">
          ${catVideos.length} videos
        </button>
      </div>
      <div class="nf-row">${catVideos.slice(0, 12).map((v) => videoCard(v)).join('')}</div>
    </section>`;
  }

  scroll.innerHTML = html;
}

function renderCategory() {
  const { scroll } = state.els;
  const category = drive.getCategory(state.categoryId);
  if (!category) {
    state.view = { type: 'home' };
    renderHome();
    return;
  }

  const catVideos = category.videos.map((id) => drive.getVideo(id)).filter(Boolean);
  const bytes = catVideos.reduce((sum, v) => sum + (v.size || 0), 0);

  let html = `<div class="nf-hero">
    <h1 class="nf-hero-title">${esc(category.name)}</h1>
    <p class="nf-hero-sub">${catVideos.length} video${catVideos.length === 1 ? '' : 's'}${
    bytes ? ` · ${esc(formatBytes(bytes))}` : ''
  } · ${category.groups.length} group${category.groups.length === 1 ? '' : 's'}</p>
    <div class="nf-chips">
      <button class="nf-chip is-active" type="button" data-nf="play-category">Play first</button>
      <button class="nf-chip" type="button" data-nf="shuffle-category">Shuffle</button>
    </div>
  </div>`;

  if (category.groups.length <= 1) {
    html += `<section class="nf-section">
      <div class="nf-section-head"><h2 class="nf-section-title">All videos</h2></div>
      <div class="nf-row">${catVideos.map((v) => videoCard(v)).join('')}</div>
    </section>`;
  } else {
    for (const group of category.groups) {
      const groupVideos = group.videos.map((id) => drive.getVideo(id)).filter(Boolean);
      if (!groupVideos.length) continue;
      html += `<section class="nf-section">
        <div class="nf-section-head">
          <h2 class="nf-section-title">${esc(group.name)}</h2>
          <span class="nf-section-count">${groupVideos.length} videos</span>
        </div>
        <div class="nf-row">${groupVideos.map((v) => videoCard(v)).join('')}</div>
      </section>`;
    }
  }

  scroll.innerHTML = html;
}

function renderSearchView() {
  const { scroll } = state.els;
  const query = state.query.trim();

  if (!query) {
    state.view = { type: 'home' };
    renderHome();
    return;
  }

  const needle = query.toLowerCase();
  const results = drive.videos.filter(
    (video) =>
      video.name.toLowerCase().includes(needle) ||
      (video.categoryName || '').toLowerCase().includes(needle) ||
      (video.groupName || '').toLowerCase().includes(needle)
  );

  if (!results.length) {
    scroll.innerHTML = `<div class="nf-empty">
      <svg class="icon"><use href="#i-search" /></svg>
      <div>Nothing matches “${esc(query)}”.</div>
    </div>`;
    return;
  }

  scroll.innerHTML = `<div class="nf-hero">
      <h1 class="nf-hero-title">Search</h1>
      <p class="nf-hero-sub">${results.length} result${results.length === 1 ? '' : 's'} for “${esc(query)}”</p>
    </div>
    <section class="nf-section">
      <div class="nf-section-head"><h2 class="nf-section-title">Videos</h2></div>
      <div class="nf-row" style="grid-auto-flow:row;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));overflow:visible">
        ${results.map((v) => videoCard(v)).join('')}
      </div>
    </section>`;
}

function renderContinueView() {
  const { scroll } = state.els;
  const items = continueList();

  if (!items.length) {
    scroll.innerHTML = `<div class="nf-empty">
      <svg class="icon"><use href="#i-clock" /></svg>
      <div>Nothing watched yet.</div>
    </div>`;
    return;
  }

  scroll.innerHTML = `<div class="nf-hero">
      <h1 class="nf-hero-title">Continue watching</h1>
      <p class="nf-hero-sub">Recently opened videos. Drive's player resumes from where you left it.</p>
    </div>
    <section class="nf-section">
      <div class="nf-row" style="grid-auto-flow:row;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));overflow:visible">
        ${items.map((v) => videoCard(v)).join('')}
      </div>
    </section>
    <div style="margin-top:24px">
      <button class="btn btn--danger btn--sm" type="button" data-nf="clear-continue">Clear this list</button>
    </div>`;
}

/* ===========================================================================
 * Continue watching
 * =========================================================================== */

function continueList() {
  const out = [];
  for (const entry of state.cont) {
    const video = drive.getVideo(entry.id);
    if (video) out.push({ ...video, lastOpened: entry.at });
  }
  return out.sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
}

function recordWatch(videoId) {
  state.cont = state.cont.filter((entry) => entry.id !== videoId);
  state.cont.unshift({ id: videoId, at: Date.now() });
  state.cont = state.cont.slice(0, 40);
  Store.set(KEYS.continue, state.cont);
}

/* ===========================================================================
 * Theatre
 * =========================================================================== */

function openTheater(videoId, listIds) {
  const video = drive.getVideo(videoId);
  if (!video) return;

  const ids = (listIds && listIds.length ? listIds : categoryVideoIds(video)).filter((id) =>
    drive.getVideo(id)
  );

  state.theater = { videoId, listIds: ids };
  const els = state.els;

  els.theater.hidden = false;
  els.theaterName.textContent = video.name;
  els.theaterCrumb.textContent = [video.categoryName, video.groupName && video.groupName !== video.categoryName ? video.groupName : '']
    .filter(Boolean)
    .join(' · ');
  els.openDrive.href = drive.openUrl(video.id);

  els.stage.innerHTML = `<iframe
    src="${esc(drive.previewUrl(video.id))}"
    title="${esc(video.name)}"
    allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
    allowfullscreen
    referrerpolicy="no-referrer"
  ></iframe>`;

  els.sideHead.textContent = ids.length > 1 ? `${ids.length} in this list` : 'Playlist';
  els.sideList.innerHTML = ids
    .map((id, index) => {
      const item = drive.getVideo(id);
      if (!item) return '';
      return `<button class="nf-side-item${id === videoId ? ' is-active' : ''}" type="button"
          data-side-id="${esc(id)}">
        <span class="nf-side-num">${index + 1}</span>
        <span class="nf-side-text">
          <span class="nf-side-name truncate">${esc(item.name)}</span>
          <span class="nf-side-meta truncate">${esc(metaLine(item))}</span>
        </span>
      </button>`;
    })
    .join('');

  const index = ids.indexOf(videoId);
  els.nextBtn.disabled = index < 0 || index >= ids.length - 1;

  recordWatch(videoId);
  renderRail();

  document.body.style.overflow = 'hidden';
}

function categoryVideoIds(video) {
  const category = drive.getCategory(video.categoryId);
  if (!category) return [video.id];
  return category.videos.slice();
}

function closeTheater() {
  const els = state.els;
  els.theater.hidden = true;
  els.stage.innerHTML = '';
  els.sideList.innerHTML = '';
  state.theater = { videoId: null, listIds: [] };
  document.body.style.overflow = '';
  if (state.view.type === 'continue' || state.view.type === 'home') render();
}

function theaterNext() {
  const { videoId, listIds } = state.theater;
  const index = listIds.indexOf(videoId);
  if (index < 0 || index >= listIds.length - 1) return;
  openTheater(listIds[index + 1], listIds);
}

/* ===========================================================================
 * Navigation
 * =========================================================================== */

function currentSegments() {
  const raw = String(window.location.hash || '')
    .replace(/^#\/?/, '')
    .trim();
  if (!raw) return [];
  const parts = raw.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
  return parts[0] === 'stream' ? parts.slice(1) : [];
}

function hashForView(view) {
  if (view.type === 'category') return `#/stream/category/${encodeURIComponent(view.id)}`;
  if (view.type === 'continue') return '#/stream/continue';
  if (view.type === 'search') return '#/stream/search';
  return '#/stream';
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

function applyView(view) {
  state.view = view;
  if (view.type === 'category') state.categoryId = view.id;
  if (view.type === 'search') {
    const input = state.els.search;
    if (input && input.value !== state.query) input.value = state.query;
  }
  render();
  if (window.innerWidth <= 900) {
    const rail = state.els.rail;
    if (rail) rail.classList.remove('is-open');
  }
}

/**
 * @param {string[]} parts segments after "stream"
 */
function applyMediaRoute(parts) {
  if (!state.mounted) return;
  const [kind, id] = parts;
  if (kind === 'category' && drive.getCategory(id)) applyView({ type: 'category', id });
  else if (kind === 'continue') applyView({ type: 'continue' });
  else if (kind === 'search') applyView({ type: 'search' });
  else applyView({ type: 'home' });
}

function handleClick(event) {
  const card = event.target.closest('[data-video-id]');
  if (card) {
    const id = card.dataset.videoId;
    const video = drive.getVideo(id);
    if (!video) return;
    // Play inside the same group when possible, so "next" makes sense.
    const category = drive.getCategory(video.categoryId);
    let listIds = category ? category.videos.slice() : [id];
    if (video.groupId) {
      const group = category && category.groups.find((g) => g.id === video.groupId);
      if (group && group.videos.length) listIds = group.videos.slice();
    }
    openTheater(id, listIds);
    return;
  }
}

function bind() {
  const els = state.els;

  els.scroll.addEventListener('click', handleClick);
  if (els.cats) els.cats.addEventListener('click', handleClick);

  els.search.addEventListener('input', () => {
    state.query = els.search.value;
    window.clearTimeout(bind.timer);
    bind.timer = window.setTimeout(() => {
      if (!state.query.trim()) {
        if (state.view.type === 'search') setView({ type: 'home' });
        return;
      }
      if (state.view.type !== 'search') setView({ type: 'search' });
      else render();
    }, 140);
  });

  // Category rows and empty-state buttons are rendered dynamically, so nav
  // handling must be delegated rather than bound once at mount.
  document.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-nf]');
    if (!btn) return;
    const action = btn.dataset.nf;
    if (action === 'home') {
      setView({ type: 'home' });
    } else if (action === 'continue') {
      setView({ type: 'continue' });
    } else if (action === 'search') {
      setView({ type: 'search' });
      els.search.focus();
    } else if (action === 'category') {
      setView({ type: 'category', id: btn.dataset.id });
    } else if (action === 'play-category') {
      const category = drive.getCategory(state.categoryId);
      if (category && category.videos.length) openTheater(category.videos[0], category.videos);
    } else if (action === 'shuffle-category') {
      const category = drive.getCategory(state.categoryId);
      if (category && category.videos.length) {
        const ids = category.videos.slice();
        for (let i = ids.length - 1; i > 0; i -= 1) {
          const j = Math.floor(Math.random() * (i + 1));
          [ids[i], ids[j]] = [ids[j], ids[i]];
        }
        openTheater(ids[0], ids);
      }
    } else if (action === 'clear-continue') {
      state.cont = [];
      Store.set(KEYS.continue, state.cont);
      render();
      state.ctx.toast('Continue watching cleared.', 'success', 1600);
    } else if (action === 'sync') {
      handleSync();
    } else if (action === 'exit-theater') {
      closeTheater();
    }
    event.stopPropagation();
  });

  els.sideList.addEventListener('click', (event) => {
    const item = event.target.closest('[data-side-id]');
    if (item) openTheater(item.dataset.sideId, state.theater.listIds);
  });

  els.nextBtn.addEventListener('click', theaterNext);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !els.theater.hidden) {
      closeTheater();
      return;
    }
    if (els.theater.hidden) return;
    if (event.key === 'ArrowRight' && event.target === document.body) {
      theaterNext();
    }
  });

  els.sync.addEventListener('click', handleSync);
}

async function handleSync() {
  const btn = state.els.sync;
  if (btn.classList.contains('is-busy')) return;
  btn.classList.add('is-busy');
  try {
    await state.ctx.syncLibrary();
    state.ctx.toast('Video index refreshed.', 'success');
    render();
  } catch (err) {
    state.ctx.toast(err && err.message ? err.message : 'Sync failed.', 'error', 6000);
  } finally {
    btn.classList.remove('is-busy');
  }
}

/* ===========================================================================
 * Boot
 * =========================================================================== */

export const media = {
  mount(ctx) {
    if (state.mounted) return;
    state.ctx = ctx;

    state.els = {
      scroll: $('#nf-scroll'),
      cats: $('#nf-cats'),
      search: $('#nf-search'),
      sync: $('#nf-sync'),
      rail: $('.nf-rail'),
      theater: $('#nf-theater'),
      theaterName: $('#nf-theater-name'),
      theaterCrumb: $('#nf-theater-crumb'),
      stage: $('#nf-stage'),
      sideHead: $('#nf-side-head'),
      sideList: $('#nf-side-list'),
      nextBtn: $('#nf-next'),
      openDrive: $('#nf-open-drive'),
      exitTheater: $('[data-nf="exit-theater"]'),
    };

    if (!state.els.scroll) {
      console.error('[media] markup missing');
      return;
    }

    bind();
    state.els.scroll.innerHTML = `<div class="nf-empty"><div class="spinner"></div><div>Loading…</div></div>`;
    state.mounted = true;
  },

  onLibraryUpdated() {
    if (!state.mounted) return;
    applyMediaRoute(currentSegments());
  },

  /** Recent (or first) videos, for the hub card artwork. */
  recentVideos(limit = 2) {
    const list = continueList();
    const pool = list.length ? list : drive.videos;
    return pool.slice(0, limit).map((video) => ({
      id: video.id,
      name: video.name,
      thumb: drive.thumbUrl(video.id, 320),
    }));
  },

  /**
   * Called by app.js for every #/stream/... route.
   * @param {string[]} parts
   */
  applyRoute(parts) {
    applyMediaRoute(parts);
  },

  exitTheater() {
    if (state.mounted && !state.els.theater.hidden) closeTheater();
  },
};

export default media;
