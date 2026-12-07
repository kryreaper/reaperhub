/**
 * ReaperHub — drive.js
 * ---------------------------------------------------------------------------
 * A deliberately small Google Drive v3 client that runs with a plain API key.
 * No OAuth, no SDK, no redirect flows — just fetch() against googleapis.com,
 * which is one of the three hosts this app is allowed to reach.
 *
 * Responsibilities
 *   · crawl the decrypted root folder
 *   · isolate the `music` subtree  (Artist → Album → tracks)
 *   · ingest every OTHER top-level folder as ReaperStream content
 *   · flatten both into one JSON-serialisable index, cached in localStorage
 *   · hand out playback / thumbnail / preview URLs
 *
 * The index is intentionally a flat, boring data structure: arrays of plain
 * objects. Maps are rebuilt on load for O(1) lookups. That keeps the cache
 * portable across code changes and cheap to JSON.stringify.
 */

/* ===========================================================================
 * Configuration
 * =========================================================================== */

/** Public API key for the ReaperHub Drive project. Referrer-restricted. */
export const DRIVE_API_KEYS = [
  // Two projects: when one key's quota is exhausted the other takes over.
  'AIzaSyA-W4wsdQxmMqz7srWjdeRd2I2uVJd9NRc',
  'AIzaSyCNxoaDgxetdYNpURduaL2Y59PWVrfCKYE',
];
export const DRIVE_API_KEY = DRIVE_API_KEYS[0];

/** Swap the `key` query parameter without touching anything else. */
function withApiKey(url, key) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set('key', key);
    return parsed.toString();
  } catch {
    return url;
  }
}

const GOOGLE_API_BASE = 'https://www.googleapis.com/drive/v3/files';
const PROXY_API_PATH = '/drive/v3/files';

/**
 * Where Drive API calls go.
 *
 * A CloudFront distribution can proxy www.googleapis.com under /drive/v3/files
 * (see deploy/README.md). That makes every call same-origin, which survives
 * CORS-hostile networks, referrer filters and proxies that strip the API key.
 * Elsewhere the app talks to Google directly.
 */
function resolveApiBase() {
  if (typeof window !== 'undefined' && window.REAPERHUB_API_BASE) {
    return String(window.REAPERHUB_API_BASE).replace(/\/$/, '');
  }
  if (typeof location !== 'undefined' && /\.cloudfront\.net$/.test(location.hostname)) {
    return `${location.origin}${PROXY_API_PATH}`;
  }
  return GOOGLE_API_BASE;
}

const API_BASE = resolveApiBase();
const CACHE_KEY = 'reaperhub.drive.index.v3';
const CACHE_VERSION = 6;
const MEDIA_CACHE_DB = 'reaperhub-media';
const MEDIA_CACHE_STORE = 'audio';
const MEDIA_CACHE_BUDGET = 4096 * 1024 * 1024;

/** Hard ceiling so a pathological folder cannot hang a phone. */
const MAX_ITEMS = 20000;
const MAX_VIDEO_DEPTH = 4;
const MAX_ALBUM_DEPTH = 3;
const CONCURRENCY = 4;

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

const AUDIO_EXT = new Set([
  'mp3', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'wma', 'aiff', 'aif', 'alac', 'm4b', 'ape', 'dsf',
]);

const VIDEO_EXT = new Set(['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'mpg', 'mpeg', 'wmv', 'flv', 'ts', 'm2ts', 'ogv']);

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'heic']);

const LIST_FIELDS =
  'nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,hasThumbnail,' +
  'videoMediaMetadata(durationMillis,width,height),' +
  'imageMediaMetadata(width,height),' +
  'shortcutDetails(targetId,targetMimeType))';

/* ===========================================================================
 * Errors
 * =========================================================================== */
export class DriveError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'DriveError';
    this.code = code || 'drive-error';
    this.status = status || 0;
  }
}

/* ===========================================================================
 * Small helpers
 * =========================================================================== */
export function extOf(name) {
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

export function isAudio(file) {
  if (!file) return false;
  const mime = String(file.mimeType || '');
  if (mime.startsWith('audio/')) return true;
  if (mime === 'application/ogg' || mime === 'application/x-ogg') return true;
  return AUDIO_EXT.has(extOf(file.name));
}

export function isVideo(file) {
  if (!file) return false;
  const mime = String(file.mimeType || '');
  if (mime.startsWith('video/')) return true;
  return VIDEO_EXT.has(extOf(file.name));
}

export function isImage(file) {
  if (!file) return false;
  const mime = String(file.mimeType || '');
  if (mime.startsWith('image/')) return true;
  return IMAGE_EXT.has(extOf(file.name));
}

export function isFolder(file) {
  return !!file && (file.mimeType === FOLDER_MIME || file.mimeType === SHORTCUT_MIME);
}

const isRealFolder = (file) => file && file.mimeType === FOLDER_MIME;

/** Strip an extension. */
export function playlistKey(name) {
  return String(name || '')
    .normalize('NFC')
    .replace(/\.[a-z0-9]{1,5}$/i, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripExt(name) {
  return String(name || '').replace(/\.[a-z0-9]{1,8}$/i, '');
}

/**
 * Turn "01 - Artist - Title [FLAC]" into { trackNo: 1, title: "Artist - Title" }.
 * Kept conservative: the Python sync script owns authoritative parsing, this is
 * only what the UI displays.
 */
export function cleanTrackName(fileName, fallbackArtist) {
  let name = stripExt(fileName).replace(/_/g, ' ').replace(/\s+/g, ' ').trim();

  let trackNo = 0;
  const lead = /^(\d{1,3})\s*[-.)\]]\s*(.+)$/.exec(name);
  if (lead) {
    trackNo = Number(lead[1]);
    name = lead[2].trim();
  } else {
    const bare = /^(\d{1,3})\s+(.+)$/.exec(name);
    if (bare && Number(bare[1]) <= 199) {
      trackNo = Number(bare[1]);
      name = bare[2].trim();
    }
  }

  // Drop trailing tag brackets: [320kbps], (Official Audio), {Deluxe}
  name = name
    .replace(/\s*[\[(](?:official|lyrics?|audio|video|hd|hq|mv|m\/v|explicit|remaster(?:ed)?|deluxe|bonus)[^\])]*[\])]\s*$/gi, '')
    .replace(/\s*[\[(](?:\d{2,4}\s*kbps|flac|mp3|wav|320|192|128)[^\])]*[\])]\s*$/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!name) name = stripExt(fileName);

  let title = name;
  let artist = fallbackArtist || '';
  const dash = /^(.{2,80}?)\s+[-–—]\s+(.+)$/.exec(name);
  if (dash && fallbackArtist) {
    const left = dash[1].trim();
    // Only treat it as an artist prefix when it echoes the folder artist.
    if (left.toLowerCase() === String(fallbackArtist).toLowerCase()) {
      title = dash[2].trim();
    }
  } else if (dash) {
    artist = dash[1].trim();
    title = dash[2].trim();
  }

  return { title, artist, trackNo };
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!n || n < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const value = n / Math.pow(1024, i);
  return `${value >= 10 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

/* ---------------------------------------------------------------------------
 * 32-bit FNV-1a. Stable across JS and Python, which is what lets the local
 * metadata sync script address the very same "virtual album" ids.
 * ------------------------------------------------------------------------- */
export function hash32(input) {
  const bytes = new TextEncoder().encode(String(input));
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function normalizeArtistKey(artist) {
  return String(artist || '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Deterministic id for an artist-grouped "album" that has no folder of its own.
 * Mirrors scripts/sync_metadata.py::virtual_album_id exactly.
 *
 * @param {string} containerId  Drive id of the folder holding the loose files
 * @param {string} artist
 * @returns {string} e.g. "flat_3f9a1c02"
 */
export function virtualAlbumId(containerId, artist) {
  return `flat_${hash32(`${containerId}|${normalizeArtistKey(artist)}`).toString(16).padStart(8, '0')}`;
}

/**
 * Parse a loose filename in the "Title - Artist" convention used by flat
 * download-style libraries, e.g.
 *   "California Love - Original Version - 2Pac, Roger, Dr. Dre.flac"
 *     → { title: "California Love - Original Version", artist: "2Pac" }
 * The LAST " - " is the separator; everything before it is the title.
 *
 * @param {string} fileName
 * @returns {{ title: string, artist: string, trackNo: number }}
 */
export function parseFlatName(fileName) {
  let name = stripExt(fileName)
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let trackNo = 0;
  const lead = /^(\d{1,3})\s*[-.)\]]\s+(.+)$/.exec(name);
  if (lead) {
    trackNo = Number(lead[1]);
    name = lead[2].trim();
  }

  let title = name;
  let artist = '';

  const split = /^(.*?)\s+[-–—]\s+((?:(?!\s[-–—]\s).){2,90})$/.exec(name);
  if (split) {
    title = split[1].trim();
    artist = split[2].trim();
  }

  // "2Pac, Roger, Dr. Dre" → "2Pac"; drop feature credits and CV lists.
  artist = artist
    .split(',')[0]
    .replace(/\s*\((?:feat|ft|with|prod|cv)[^)]*\)\s*/gi, ' ')
    .replace(/\(.*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  title = title
    .replace(/\s*[\[(](?:\d{2,4}\s*kbps|flac|mp3|wav|320|192|128|official|lyrics?|audio|video|hd|hq)[^\])]*[\])]\s*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!title) title = stripExt(fileName);
  return { title, artist, trackNo };
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Accept a bare id, a /folders/<id> URL, or an open?id= URL.
 * @param {string} input
 * @returns {string|null}
 */
export function parseFolderId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const folders = /\/folders\/([a-zA-Z0-9_-]{10,})/.exec(raw);
  if (folders) return folders[1];
  const idParam = /[?&]id=([a-zA-Z0-9_-]{10,})/.exec(raw);
  if (idParam) return idParam[1];
  const bare = /^[a-zA-Z0-9_-]{10,}$/.exec(raw);
  if (bare) return raw;
  return null;
}

function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.min(limit, items.length || 1)).fill(0).map(async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ===========================================================================
 * The client
 * =========================================================================== */
let mediaDbPromise = null;

function openMediaDb() {
  if (mediaDbPromise) return mediaDbPromise;
  mediaDbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable'));
      return;
    }
    const request = indexedDB.open(MEDIA_CACHE_DB, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(MEDIA_CACHE_STORE)) {
        db.createObjectStore(MEDIA_CACHE_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB open failed'));
  });
  mediaDbPromise.catch(() => {
    mediaDbPromise = null;
  });
  return mediaDbPromise;
}

class DriveClient {
  constructor() {
    /** @type {string} */
    this._keyIndex = 0;
    this.apiKey = DRIVE_API_KEYS[0];
    this._apiBase = API_BASE;
    this._proxyTried = false;
    /** @type {string|null} */
    this.rootFolderId = null;
    /** @type {object|null} */
    this._library = null;
    /** @type {Map<string, object>} */
    this._folderCache = new Map();
    /** @type {any} */
    this._meta = null;
    /** @type {{ tracks: Map<string, any>, albums: Map<string, any>, artists: Map<string, any>, videos: Map<string, any>, categories: Map<string, any> }} */
    this._index = {
      tracks: new Map(),
      albums: new Map(),
      artists: new Map(),
      videos: new Map(),
      categories: new Map(),
    };
    this._lastError = null;
  }

  /* ---------------------------------------------------------------------- */
  /* Configuration                                                          */
  /* ---------------------------------------------------------------------- */

  /**
   * @param {{ apiKey?: string, rootFolderId: string }} options
   */
  configure({ apiKey, rootFolderId }) {
    if (apiKey) this.apiKey = apiKey;
    if (!rootFolderId || String(rootFolderId).length < 10) {
      throw new DriveError('A valid root folder id is required.', 'bad-root');
    }
    if (this.rootFolderId !== rootFolderId) {
      this.rootFolderId = rootFolderId;
      this._folderCache.clear();
      this._library = null;
    }
  }

  get configured() {
    return Boolean(this.apiKey && this.rootFolderId);
  }

  get keyCount() {
    return DRIVE_API_KEYS.length;
  }

  get usingProxy() {
    return this._apiBase !== GOOGLE_API_BASE;
  }

  /** Use Google directly if the CloudFront proxy is not configured. */
  useDirectApi() {
    if (this._apiBase === GOOGLE_API_BASE) return false;
    this._apiBase = GOOGLE_API_BASE;
    console.warn('[drive] API proxy unavailable; using googleapis directly');
    return true;
  }

  /**
   * Move to the next API key. Returns false when there is nothing to rotate to.
   * @param {string} reason
   */
  rotateKey(reason = '') {
    if (DRIVE_API_KEYS.length < 2) return false;
    this._keyIndex = (this._keyIndex + 1) % DRIVE_API_KEYS.length;
    this.apiKey = DRIVE_API_KEYS[this._keyIndex];
    console.warn('[drive] switched API key', this._keyIndex + 1, reason);
    return true;
  }

  get library() {
    return this._library;
  }

  get lastError() {
    return this._lastError;
  }

  /** @returns {number} epoch ms of the cached index, or 0 */
  get fetchedAt() {
    return this._library ? Number(this._library.fetchedAt) || 0 : 0;
  }

  /* ---------------------------------------------------------------------- */
  /* Raw API                                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * @param {string} folderId
   * @returns {Promise<object[]>}
   */
  async listChildren(folderId) {
    if (this._folderCache.has(folderId)) return this._folderCache.get(folderId);

    const files = [];
    let pageToken = '';
    let guard = 0;

    do {
      const params = new URLSearchParams({
        q: `'${folderId}' in parents and trashed = false`,
        key: this.apiKey,
        fields: LIST_FIELDS,
        pageSize: '1000',
        orderBy: 'folder,name_natural',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      if (pageToken) params.set('pageToken', pageToken);

      let payload;
      try {
        payload = await this._request(`${this._apiBase}?${params.toString()}`);
      } catch (err) {
        if (this.useDirectApi()) {
          payload = await this._request(`${this._apiBase}?${params.toString()}`);
        } else {
          throw err;
        }
      }
      const batch = Array.isArray(payload.files) ? payload.files : [];
      files.push(...batch);
      pageToken = payload.nextPageToken || '';
      guard += 1;

      if (files.length > MAX_ITEMS) {
        console.warn('[drive] folder item ceiling reached', folderId);
        break;
      }
    } while (pageToken && guard < 40);

    const normalized = files.map((file) => this._normalizeFile(file)).filter(Boolean);
    this._folderCache.set(folderId, normalized);
    return normalized;
  }

  /**
   * Fetch a single folder/file description.
   * @param {string} fileId
   */
  async getFile(fileId) {
    const params = new URLSearchParams({
      key: this.apiKey,
      fields: 'id,name,mimeType,size,createdTime,modifiedTime,hasThumbnail,parents,videoMediaMetadata(durationMillis)',
      supportsAllDrives: 'true',
    });
    return this._request(`${this._apiBase}/${encodeURIComponent(fileId)}?${params.toString()}`);
  }

  /**
   * @param {string} url
   * @param {{ signal?: AbortSignal }} [options]
   */
  async _request(url, options = {}) {
    let attempt = 0;
    const maxAttempts = 6;

    for (;;) {
      attempt += 1;
      const attemptUrl = withApiKey(url, this.apiKey);
      let response;
      try {
        response = await fetch(attemptUrl, { signal: options.signal, cache: 'no-store' });
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        if (attempt >= maxAttempts) {
          throw new DriveError(
            'Could not reach Google Drive. Check the network and try again.',
            'network',
            0
          );
        }
        await sleep(400 * attempt);
        continue;
      }

      if (response.ok) return response.json();

      const status = response.status;
      let detail = '';
      try {
        const body = await response.json();
        detail = (body && body.error && body.error.message) || '';
      } catch {
        /* non-JSON error body */
      }

      // A 403 is usually this key's quota: try the other key before waiting.
      if (status === 403 && this.rotateKey('request')) {
        continue;
      }

      if ((status === 403 || status === 429 || status >= 500) && attempt < maxAttempts) {
        await sleep(500 * Math.pow(2, attempt - 1) + Math.random() * 300);
        continue;
      }

      if (status === 404) {
        throw new DriveError(
          'Folder not found. It may have been deleted, or it is not shared "anyone with the link".',
          'not-found',
          404
        );
      }
      if (status === 403) {
        throw new DriveError(
          detail ||
            'Drive refused the request. The folder must be public, and the API key must allow this site.',
          'forbidden',
          403
        );
      }
      if (status === 400) {
        throw new DriveError(detail || 'Drive rejected the query (400).', 'bad-request', 400);
      }
      throw new DriveError(detail || `Drive request failed (${status}).`, 'http', status);
    }
  }

  /**
   * Resolve shortcuts to their targets and drop Google-native docs.
   * @param {any} file
   * @returns {any|null}
   */
  _normalizeFile(file) {
    if (!file || !file.id || !file.name) return null;

    let resolved = file;
    if (file.mimeType === SHORTCUT_MIME && file.shortcutDetails && file.shortcutDetails.targetId) {
      resolved = {
        ...file,
        id: file.shortcutDetails.targetId,
        mimeType: file.shortcutDetails.targetMimeType || file.mimeType,
      };
    }

    const mime = String(resolved.mimeType || '');
    // Skip Google Docs/Sheets/Slides/Forms — they have no media to stream.
    if (mime.startsWith('application/vnd.google-apps.') && mime !== FOLDER_MIME) return null;

    return {
      id: resolved.id,
      name: String(resolved.name).trim(),
      mimeType: resolved.mimeType,
      size: Number(resolved.size) || 0,
      createdTime: resolved.createdTime || '',
      modifiedTime: resolved.modifiedTime || '',
      hasThumbnail: Boolean(resolved.hasThumbnail),
      durationMs:
        (resolved.videoMediaMetadata && Number(resolved.videoMediaMetadata.durationMillis)) || 0,
      width: (resolved.videoMediaMetadata && resolved.videoMediaMetadata.width) || 0,
      height: (resolved.videoMediaMetadata && resolved.videoMediaMetadata.height) || 0,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Crawling                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Load the index: cache first, then network when forced or absent.
   * @param {{ force?: boolean, onProgress?: (p: object) => void, sources?: string[] }} [options]
   */
  async loadIndex(options = {}) {
    if (!this.configured) throw new DriveError('Drive is not configured.', 'not-configured');

    const sources = Array.isArray(options.sources) ? options.sources.filter(Boolean) : [];

    if (!options.force) {
      const cached = this.readCache(sources);
      if (cached) {
        this._library = cached;
        this._finalize(cached);
        return { library: cached, fromCache: true };
      }
    }

    const library = await this.crawl({ onProgress: options.onProgress, sources });
    this._library = library;
    this._finalize(library);
    this.writeCache(library);
    return { library, fromCache: false };
  }

  /**
   * Full (re)crawl of the root folder.
   * @param {{ onProgress?: (p: object) => void, sources?: string[] }} [options]
   */
  async crawl(options = {}) {
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const started = Date.now();
    this._folderCache.clear();
    this._lastError = null;

    onProgress({ phase: 'start', message: 'Reading root folder…' });

    const rootFiles = await this.listChildren(this.rootFolderId);
    const rootFolders = rootFiles.filter(isRealFolder);

    const musicFolder = rootFolders.find((f) => f.name.trim().toLowerCase() === 'music') || null;
    let playlistsFolder = rootFolders.find((f) => f.name.trim().toLowerCase() === 'playlists') || null;
    let musicPlaylistsId = null;
    if (!playlistsFolder && musicFolder) {
      const musicChildren = await this.listChildren(musicFolder.id);
      const inner = musicChildren.find(
        (f) => isRealFolder(f) && f.name.trim().toLowerCase() === 'playlists'
      );
      if (inner) {
        playlistsFolder = inner;
        musicPlaylistsId = inner.id;
      }
    }
    const streamFolders = rootFolders.filter(
      (f) => f !== musicFolder && f !== playlistsFolder
    );

    const music = {
      artists: [],
      albums: [],
      tracks: [],
      playlists: [],
      sourceFolderId: musicFolder ? musicFolder.id : null,
      found: Boolean(musicFolder),
    };

    if (musicFolder) {
      onProgress({ phase: 'music', message: `Scanning “${musicFolder.name}”…` });
      await this._crawlMusic(musicFolder, music, onProgress, musicPlaylistsId);
    }

    // Additional public folders merged into the library.
    for (let i = 0; i < options.sources.length; i += 1) {
      const sourceId = options.sources[i];
      if (!sourceId || sourceId === (musicFolder && musicFolder.id)) continue;
      try {
        onProgress({
          phase: 'music',
          message: `Merging source ${i + 1} of ${options.sources.length}…`,
        });
        const folder = await this.getFile(sourceId).catch(() => null);
        const pseudo = {
          id: sourceId,
          name: (folder && folder.name) || `Source ${i + 1}`,
        };
        const directChildren = await this.listChildren(sourceId);
        // A source folder can be either an "artist-style" container or a single
        // album. Detect audio directly inside it.
        if (directChildren.some(isAudio)) {
          await this._scanAlbum(sourceId, pseudo.name, pseudo.name, music, onProgress, 0);
        } else {
          const artistDirs = directChildren.filter(isRealFolder);
          for (const artistDir of artistDirs) {
            await this._scanArtist(artistDir, music, onProgress, 0);
          }
        }
      } catch (err) {
        console.warn('[drive] extra source failed', sourceId, err);
        onProgress({
          phase: 'warn',
          message: `Could not merge a source folder (${err && err.message ? err.message : 'unknown error'}).`,
        });
      }
    }

    if (playlistsFolder) {
      onProgress({ phase: 'playlists', message: `Reading “${playlistsFolder.name}”…` });
      try {
        await this._crawlPlaylists(playlistsFolder, music, onProgress);
      } catch (err) {
        console.warn('[drive] playlists failed', err);
        onProgress({
          phase: 'warn',
          message: `Could not read the Playlists folder (${err && err.message ? err.message : 'error'}).`,
        });
      }
    }

    const streams = { categories: [], videos: [] };
    for (let i = 0; i < streamFolders.length; i += 1) {
      const folder = streamFolders[i];
      onProgress({
        phase: 'videos',
        message: `Indexing “${folder.name}” (${i + 1}/${streamFolders.length})…`,
      });
      try {
        const category = await this._crawlCategory(folder, onProgress);
        if (category && category.videos.length > 0) {
          streams.videos.push(...category.videoObjects);
          const stored = { ...category };
          delete stored.videoObjects;
          streams.categories.push(stored);
        }
      } catch (err) {
        console.warn('[drive] category failed', folder.id, err);
        onProgress({
          phase: 'warn',
          message: `Skipped “${folder.name}” (${err && err.message ? err.message : 'error'}).`,
        });
      }
    }

    // Videos sitting loose in the vault root get their own collection.
    const looseRootVideos = rootFiles.filter(isVideo);
    if (looseRootVideos.length) {
      const looseGroup = { id: '__loose__', name: 'Loose videos', path: [], videos: [] };
      for (const file of looseRootVideos) {
        const video = {
          id: file.id,
          name: cleanVideoName(file.name),
          rawName: file.name,
          mimeType: file.mimeType,
          size: file.size,
          createdTime: file.createdTime,
          modifiedTime: file.modifiedTime,
          durationMs: file.durationMs || 0,
          ext: extOf(file.name),
          categoryId: '__loose__',
          categoryName: 'Loose videos',
          groupId: '__loose__',
          groupName: 'Loose videos',
          path: [],
        };
        looseGroup.videos.push(video.id);
        streams.videos.push(video);
      }
      streams.categories.push({
        id: '__loose__',
        name: 'Loose videos',
        groups: [looseGroup],
        videos: looseGroup.videos.slice(),
        coverImageId: null,
      });
    }

    // De-duplicate by id, keep first occurrence.
    const seenTracks = new Set();
    music.tracks = music.tracks.filter((t) => (seenTracks.has(t.id) ? false : (seenTracks.add(t.id), true)));
    const seenVideos = new Set();
    streams.videos = streams.videos.filter((v) => (seenVideos.has(v.id) ? false : (seenVideos.add(v.id), true)));

    const library = {
      version: CACHE_VERSION,
      rootFolderId: this.rootFolderId,
      fetchedAt: Date.now(),
      elapsedMs: Date.now() - started,
      sources: options.sources,
      music,
      streams,
    };

    onProgress({
      phase: 'done',
      message: `Indexed ${music.tracks.length} tracks and ${streams.videos.length} videos.`,
      tracks: music.tracks.length,
      videos: streams.videos.length,
    });

    return library;
  }

  /**
   * Scan the `music` folder. Two shapes are supported, and they can coexist:
   *   · Artist folders → Album folders → tracks   (the tidy case)
   *   · loose audio files directly in `music`     (a flat download library)
   *
   * Loose files use the "Title - Artist" convention and are grouped into
   * virtual per-artist albums with deterministic ids, so covers and lyrics
   * fetched by the Python script can still target them.
   *
   * @param {any} musicFolder
   * @param {{ artists: any[], albums: any[], tracks: any[] }} music
   * @param {(p: object) => void} onProgress
   */
  async _crawlMusic(musicFolder, music, onProgress, excludeId = null) {
    const children = await this.listChildren(musicFolder.id);

    const artistDirs = children.filter((f) => isRealFolder(f) && f.id !== excludeId);
    const looseAudio = children.filter(isAudio);

    if (looseAudio.length > 0) {
      await this._scanFlat(looseAudio, musicFolder.id, music, onProgress);
    }

    for (let i = 0; i < artistDirs.length; i += 1) {
      const dir = artistDirs[i];
      onProgress({
        phase: 'music',
        message: `Artist ${i + 1}/${artistDirs.length}: ${dir.name}`,
        done: i + 1,
        total: artistDirs.length,
      });
      try {
        await this._scanArtist(dir, music, onProgress, 0);
      } catch (err) {
        console.warn('[drive] artist failed', dir.name, err);
      }
    }
  }

  /**
   * Group loose audio files into one virtual album per artist.
   * @param {any[]} files
   * @param {string} containerId
   * @param {{ albums: any[], tracks: any[] }} music
   * @param {(p: object) => void} onProgress
   */
  async _scanFlat(files, containerId, music, onProgress) {
    /** @type {Map<string, { artist: string, files: any[] }>} */
    const groups = new Map();

    for (const file of files) {
      const parsed = parseFlatName(file.name);
      const artist = parsed.artist || 'Unknown artist';
      const key = normalizeArtistKey(artist);
      if (!groups.has(key)) groups.set(key, { artist, files: [] });
      groups.get(key).files.push({ file, parsed });
    }

    let done = 0;
    for (const { artist, files: group } of groups.values()) {
      const albumId = virtualAlbumId(containerId, artist);
      done += 1;

      if (music.albums.some((a) => a.id === albumId)) continue;

      const album = {
        id: albumId,
        name: artist,
        artistName: artist,
        artistId: '',
        virtual: true,
        trackIds: [],
        imageIds: [],
        folderPath: '',
      };
      music.albums.push(album);

      const tracks = group
        .map(({ file, parsed }) => ({
          id: file.id,
          fileName: file.name,
          name: parsed.title,
          title: parsed.title,
          artistName: artist,
          albumId,
          albumName: artist,
          artistId: '',
          mimeType: file.mimeType,
          size: file.size,
          createdTime: file.createdTime,
          trackNo: parsed.trackNo,
          ext: extOf(file.name),
          durationMs: 0,
          imageIds: [],
        }))
        .sort((a, b) => {
          if (a.trackNo !== b.trackNo) return (a.trackNo || 9999) - (b.trackNo || 9999);
          return a.name.localeCompare(b.name);
        });

      for (const track of tracks) {
        album.trackIds.push(track.id);
        music.tracks.push(track);
      }

      onProgress({
        phase: 'music',
        message: `${artist} — ${tracks.length} track${tracks.length === 1 ? '' : 's'}`,
        done,
        total: groups.size,
      });
    }
  }

  /**
   * An artist folder: either albums, or a flat folder of audio.
   * @param {any} dir
   * @param {any} music
   * @param {(p: object) => void} onProgress
   * @param {number} depth
   */
  async _scanArtist(dir, music, onProgress, depth) {
    const children = await this.listChildren(dir.id);
    const albumDirs = children.filter(isRealFolder);
    const directAudio = children.filter(isAudio);

    if (albumDirs.length === 0) {
      // Treat this folder as a single album by this artist.
      await this._scanAlbum(dir.id, dir.name, dir.name, music, onProgress, depth, children);
      return;
    }

    if (directAudio.length > 0) {
      // Loose tracks at artist level → an "Untitled" album. Do not descend into
      // the album subfolders here: those are scanned on their own below.
      await this._scanAlbum(
        dir.id,
        `${dir.name} — Singles`,
        dir.name,
        music,
        onProgress,
        depth,
        children,
        false
      );
    }

    for (const albumDir of albumDirs) {
      try {
        await this._scanAlbum(albumDir.id, albumDir.name, dir.name, music, onProgress, depth);
      } catch (err) {
        console.warn('[drive] album failed', albumDir.name, err);
      }
    }
  }

  /**
   * @param {string} albumId
   * @param {string} albumName
   * @param {string} artistName
   * @param {any} music
   * @param {(p: object) => void} onProgress
   * @param {number} depth
   * @param {any[]} [preloaded]
   * @param {boolean} [recurse]
   */
  async _scanAlbum(albumId, albumName, artistName, music, onProgress, depth, preloaded, recurse = true) {
    if (depth > MAX_ALBUM_DEPTH) return;
    if (music.albums.some((a) => a.id === albumId)) return;

    const children = preloaded || (await this.listChildren(albumId));
    const images = children.filter(isImage);

    const album = {
      id: albumId,
      name: cleanAlbumName(albumName),
      artistName: artistName || 'Unknown artist',
      artistId: '',
      trackIds: [],
      imageIds: images.map((i) => i.id),
      folderPath: '',
    };
    music.albums.push(album);

    const collected = [];

    const collect = async (files, currentDepth) => {
      const audio = files.filter(isAudio);
      for (const file of audio) {
        const parsed = cleanTrackName(file.name, album.artistName);
        const track = {
          id: file.id,
          fileName: file.name,
          name: parsed.title || stripExt(file.name),
          title: parsed.title || stripExt(file.name),
          artistName: parsed.artist || album.artistName,
          albumId: album.id,
          albumName: album.name,
          artistId: album.artistId,
          mimeType: file.mimeType,
          size: file.size,
          createdTime: file.createdTime,
          trackNo: parsed.trackNo,
          ext: extOf(file.name),
          durationMs: file.durationMs || 0,
          imageIds: album.imageIds.slice(0, 1),
        };
        album.trackIds.push(track.id);
        collected.push(track);
        music.tracks.push(track);
      }

      if (!recurse || currentDepth >= 1) return;
      const subfolders = files.filter(isRealFolder);
      for (const sub of subfolders) {
        // Disc folders ("CD1", "Disc 2") fold into the same album.
        const subFiles = await this.listChildren(sub.id);
        if (album.imageIds.length === 0) {
          album.imageIds.push(...subFiles.filter(isImage).map((i) => i.id));
        }
        await collect(subFiles, currentDepth + 1);
      }
    };

    await collect(children, 0);

    album.trackIds.sort((a, b) => {
      const ta = collected.find((t) => t.id === a);
      const tb = collected.find((t) => t.id === b);
      const na = ta ? ta.trackNo || 9999 : 9999;
      const nb = tb ? tb.trackNo || 9999 : 9999;
      if (na !== nb) return na - nb;
      return (ta ? ta.name : '').localeCompare(tb ? tb.name : '');
    });

    if (album.trackIds.length === 0) {
      // Nothing playable — remove the empty album entry.
      const at = music.albums.indexOf(album);
      if (at >= 0) music.albums.splice(at, 1);
      return;
    }

    onProgress({
      phase: 'music',
      message: `${album.artistName} — ${album.name}`,
      album: album.name,
    });
  }

  /**
   * A top-level non-music folder becomes a ReaperStream category.
   * @param {any} folder
   * @param {(p: object) => void} onProgress
   */
  /**
   * Index a Playlists folder.
   *
   * Layout supported (either works):
   *   Playlists/<Name>/            audio files (+ optional cover image inside)
   *   Playlists/<Name>.jpg         cover next to a folder or .m3u of the same name
   *   Playlists/<Name>.m3u         playlist file listing track filenames
   *
   * @param {any} folder
   * @param {any} music
   * @param {(p: object) => void} onProgress
   */
  async _crawlPlaylists(folder, music, onProgress) {
    const entries = await this.listChildren(folder.id);
    const coversByName = new Map();
    for (const entry of entries) {
      if (isImage(entry)) coversByName.set(stripExt(entry.name).toLowerCase().trim(), entry);
    }

    const playlists = [];
    const add = (playlist) => {
      if (playlist && playlist.trackIds.length) playlists.push(playlist);
    };

    const dirs = entries.filter(isRealFolder);
    for (let i = 0; i < dirs.length; i += 1) {
      const dir = dirs[i];
      onProgress({
        phase: 'playlists',
        message: `Playlist ${i + 1}/${dirs.length}: ${dir.name}`,
        done: i + 1,
        total: dirs.length,
      });
      try {
        const children = await this.listChildren(dir.id);
        const audio = children.filter(isAudio);
        const m3u = children.find((f) => /\.m3u8?$/i.test(f.name));
        const cover =
          children.find(isImage) ||
          coversByName.get(dir.name.trim().toLowerCase()) ||
          null;

        let trackIds = [];
        if (m3u) trackIds = await this._playlistIdsFromM3u(m3u, music);
        if (!trackIds.length && audio.length) {
          trackIds = this._playlistTrackIds(audio, music, folder.id);
        }

        add({
          id: `dp_${dir.id}`,
          name: dir.name,
          sourceId: dir.id,
          kind: 'folder',
          coverImageId: cover ? cover.id : null,
          trackIds,
        });
      } catch (err) {
        console.warn('[drive] playlist folder failed', dir.name, err);
      }
    }

    for (const list of entries.filter((f) => /\.m3u8?$/i.test(f.name))) {
      try {
        const trackIds = await this._playlistIdsFromM3u(list, music);
        const cover = coversByName.get(stripExt(list.name).toLowerCase().trim()) || null;
        add({
          id: `dp_${list.id}`,
          name: stripExt(list.name),
          sourceId: list.id,
          kind: 'm3u',
          coverImageId: cover ? cover.id : null,
          trackIds,
        });
      } catch (err) {
        console.warn('[drive] playlist file failed', list.name, err);
      }
    }

    music.playlists = playlists;
  }

  /**
   * Resolve an .m3u file against the indexed library.
   * @param {any} file
   * @param {any} music
   */
  async _playlistIdsFromM3u(file, music) {
    const text = await this._readFileText(file.id);
    const entries = [];
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const name = line.split(/[\\/]/).pop() || line;
      if (name) entries.push({ name });
    }
    return this._matchPlaylistEntries(entries, music);
  }

  /**
   * Match playlist entries to library tracks by file name, then title + artist.
   * Entries that are not in the library are skipped.
   * @param {{ id?: string, name: string }[]} entries
   * @param {any} music
   */
  /**
   * Resolve the audio files of a playlist folder to library track ids.
   * Files already in the library are reused (by id, then by filename); the rest
   * are indexed into the library so a playlist can hold songs that are not in
   * the main music folder.
   * @param {any[]} files
   * @param {any} music
   * @param {string} containerId
   */
  _playlistTrackIds(files, music, containerId) {
    const byId = new Map();
    const byFile = new Map();
    for (const track of music.tracks) {
      byId.set(track.id, track);
      const key = playlistKey(track.fileName || `${track.name}.${track.ext || ''}`);
      if (key && !byFile.has(key)) byFile.set(key, track);
    }

    const container = music.sourceFolderId || containerId;
    const ids = [];
    for (const file of files) {
      let track = byId.get(file.id) || byFile.get(playlistKey(file.name));
      if (!track) track = this._ingestTrack(file, music, container);
      if (track && !ids.includes(track.id)) ids.push(track.id);
    }
    return ids;
  }

  /**
   * Index one audio file that only exists inside a playlist.
   * @param {any} file
   * @param {any} music
   * @param {string} containerId
   */
  _ingestTrack(file, music, containerId) {
    const parsed = parseFlatName(file.name);
    const artist = parsed.artist || 'Unknown artist';
    const albumId = virtualAlbumId(containerId, artist);

    let album = music.albums.find((entry) => entry.id === albumId);
    if (!album) {
      album = {
        id: albumId,
        name: artist,
        artistName: artist,
        artistId: '',
        virtual: true,
        trackIds: [],
        imageIds: [],
        folderPath: '',
      };
      music.albums.push(album);
    }

    const track = {
      id: file.id,
      fileName: file.name,
      name: parsed.title || stripExt(file.name),
      title: parsed.title || stripExt(file.name),
      artistName: artist,
      albumId,
      albumName: artist,
      artistId: '',
      mimeType: file.mimeType,
      size: file.size,
      createdTime: file.createdTime,
      trackNo: parsed.trackNo,
      ext: extOf(file.name),
      durationMs: 0,
      imageIds: [],
    };

    album.trackIds.push(track.id);
    music.tracks.push(track);
    return track;
  }

  _matchPlaylistEntries(entries, music) {
    const byId = new Map();
    const byFile = new Map();
    const byTitle = new Map();

    for (const track of music.tracks) {
      byId.set(track.id, track);
      const fileKey = playlistKey(track.fileName || `${track.name}.${track.ext || ''}`);
      if (fileKey && !byFile.has(fileKey)) byFile.set(fileKey, track);
      const titleKey = `${String(track.name).toLowerCase()}\u0000${String(
        track.artistName || ''
      ).toLowerCase()}`;
      if (!byTitle.has(titleKey)) byTitle.set(titleKey, track);
    }

    const ids = [];
    const seen = new Set();
    for (const entry of entries) {
      let track = entry.id ? byId.get(entry.id) : null;
      if (!track) track = byFile.get(playlistKey(entry.name));
      if (!track) {
        const parsed = parseFlatName(entry.name);
        track = byTitle.get(
          `${String(parsed.title).toLowerCase()}\u0000${String(parsed.artist || '').toLowerCase()}`
        );
      }
      if (track && !seen.has(track.id)) {
        seen.add(track.id);
        ids.push(track.id);
      }
    }
    return ids;
  }

  /** @param {string} fileId */
  async _readFileText(fileId) {
    const params = new URLSearchParams({ alt: 'media', key: this.apiKey });
    const url = `${this._apiBase}/${encodeURIComponent(fileId)}?${params.toString()}`;
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) {
      throw new DriveError(
        `Could not read a playlist file (HTTP ${response.status}).`,
        'playlist-file'
      );
    }
    return response.text();
  }

  async _crawlCategory(folder, onProgress) {
    const category = {
      id: folder.id,
      name: folder.name,
      groups: [],
      videos: [],
      videoObjects: [],
      coverImageId: null,
    };

    const walk = async (folderId, folderName, path, depth, groupRef) => {
      if (depth > MAX_VIDEO_DEPTH) return;
      const children = await this.listChildren(folderId);

      const images = children.filter(isImage);
      if (!category.coverImageId && images.length) category.coverImageId = images[0].id;

      for (const file of children.filter(isVideo)) {
        const video = {
          id: file.id,
          name: cleanVideoName(file.name),
          rawName: file.name,
          mimeType: file.mimeType,
          size: file.size,
          createdTime: file.createdTime,
          modifiedTime: file.modifiedTime,
          durationMs: file.durationMs || 0,
          ext: extOf(file.name),
          categoryId: category.id,
          categoryName: category.name,
          groupId: groupRef.id,
          groupName: groupRef.name,
          path,
        };
        category.videos.push(video.id);
        category.videoObjects.push(video);
        groupRef.videos.push(video.id);
      }

      const subfolders = children.filter(isRealFolder);
      for (const sub of subfolders) {
        const isSeasonish = /^(season|temporada|s\d{1,2}|cap|ep|part|parte|disc|cd)\b/i.test(sub.name);
        let group = groupRef;
        if (depth === 0 || isSeasonish) {
          group = category.groups.find((g) => g.id === sub.id) || null;
          if (!group) {
            group = { id: sub.id, name: sub.name, path: [...path, sub.name], videos: [] };
            category.groups.push(group);
          }
        }
        await walk(sub.id, sub.name, [...path, sub.name], depth + 1, group);
      }
    };

    const rootGroup = { id: folder.id, name: folder.name, path: [], videos: [] };
    category.groups.push(rootGroup);

    await walk(folder.id, folder.name, [], 0, rootGroup);

    // Drop empty groups. The root group is kept when it holds videos of its
    // own (e.g. "Illojuan" has 11 loose episodes plus a "GTA V" subfolder).
    category.groups = category.groups.filter((g) => g.videos.length > 0);

    onProgress({
      phase: 'videos',
      message: `${category.name}: ${category.videos.length} videos`,
    });

    return category.videos.length ? category : null;
  }

  /* ---------------------------------------------------------------------- */
  /* Index building                                                         */
  /* ---------------------------------------------------------------------- */

  /** @param {any} library */
  _finalize(library) {
    const index = {
      tracks: new Map(),
      albums: new Map(),
      artists: new Map(),
      videos: new Map(),
      categories: new Map(),
    };
    if (!library) {
      this._index = index;
      return;
    }

    const music = library.music || { artists: [], albums: [], tracks: [] };

    for (const track of music.tracks || []) index.tracks.set(track.id, track);

    for (const album of music.albums || []) {
      album.trackIds = (album.trackIds || []).filter((id) => index.tracks.has(id));
      index.albums.set(album.id, album);
    }

    // Derive artists from albums (the crawl does not need a separate pass).
    for (const album of music.albums || []) {
      const key = String(album.artistName || 'Unknown artist').toLowerCase();
      let artist = index.artists.get(key);
      if (!artist) {
        artist = { id: key, name: album.artistName || 'Unknown artist', albumIds: [], trackIds: [] };
        index.artists.set(key, artist);
      }
      artist.albumIds.push(album.id);
      album.artistId = key;
      for (const trackId of album.trackIds) {
        artist.trackIds.push(trackId);
        const track = index.tracks.get(trackId);
        if (track) track.artistId = key;
      }
    }

    music.playlists = (music.playlists || [])
      .map((playlist) => ({
        ...playlist,
        trackIds: (playlist.trackIds || []).filter((id) => index.tracks.has(id)),
      }))
      .filter((playlist) => playlist.trackIds.length > 0);

    for (const video of (library.streams && library.streams.videos) || []) {
      index.videos.set(video.id, video);
    }
    for (const category of (library.streams && library.streams.categories) || []) {
      index.categories.set(category.id, category);
    }

    this._index = index;
  }

  /* ---------------------------------------------------------------------- */
  /* Lookups                                                                */
  /* ---------------------------------------------------------------------- */
  getTrack(id) {
    return this._index.tracks.get(id) || null;
  }
  getAlbum(id) {
    return this._index.albums.get(id) || null;
  }
  getArtist(id) {
    return this._index.artists.get(id) || null;
  }
  getVideo(id) {
    return this._index.videos.get(id) || null;
  }
  getCategory(id) {
    return this._index.categories.get(id) || null;
  }
  get tracks() {
    return this._library && this._library.music ? this._library.music.tracks : [];
  }
  get albums() {
    return this._library && this._library.music ? this._library.music.albums : [];
  }
  get artists() {
    return Array.from(this._index.artists.values());
  }
  get videos() {
    return this._library && this._library.streams ? this._library.streams.videos : [];
  }
  get playlists() {
    return this._library && this._library.music && this._library.music.playlists
      ? this._library.music.playlists
      : [];
  }
  get categories() {
    return this._library && this._library.streams ? this._library.streams.categories : [];
  }
  get stats() {
    const lib = this._library;
    if (!lib) return { tracks: 0, albums: 0, artists: 0, videos: 0, categories: 0, bytes: 0 };
    return {
      tracks: (lib.music && lib.music.tracks.length) || 0,
      albums: (lib.music && lib.music.albums.length) || 0,
      artists: this._index.artists.size,
      videos: (lib.streams && lib.streams.videos.length) || 0,
      categories: (lib.streams && lib.streams.categories.length) || 0,
      playlists: (lib.music && lib.music.playlists && lib.music.playlists.length) || 0,
      bytes:
        ((lib.music && lib.music.tracks.reduce((sum, t) => sum + (t.size || 0), 0)) || 0) +
        ((lib.streams && lib.streams.videos.reduce((sum, v) => sum + (v.size || 0), 0)) || 0),
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Metadata (covers + lyrics)                                             */
  /* ---------------------------------------------------------------------- */

  /**
   * Load ./data/catalog_meta.json, tolerating a missing or malformed file.
   * @param {{ force?: boolean }} [options]
   */
  async loadMeta(options = {}) {
    if (this._meta && !options.force) return this._meta;
    const empty = { version: 1, albums: {}, lyrics: {}, last_sync: null };
    try {
      const response = await fetch('./data/catalog_meta.json', {
        cache: options.force ? 'reload' : 'no-cache',
      });
      if (!response.ok) {
        this._meta = empty;
        return empty;
      }
      const json = await response.json();
      this._meta = {
        version: json.version || 1,
        albums: json.albums && typeof json.albums === 'object' ? json.albums : {},
        lyrics: json.lyrics && typeof json.lyrics === 'object' ? json.lyrics : {},
        last_sync: json.last_sync || null,
      };
    } catch (err) {
      console.warn('[drive] catalog_meta.json unavailable', err);
      this._meta = empty;
    }
    return this._meta;
  }

  get meta() {
    return this._meta;
  }

  /**
   * @param {string} albumId
   */
  metaForAlbum(albumId) {
    return (this._meta && this._meta.albums && this._meta.albums[albumId]) || null;
  }

  /**
   * @param {string} trackId
   * @returns {{ syncedLyrics: string|null, plainLyrics: string|null, instrumental: boolean, source: string } | null}
   */
  lyricsFor(trackId) {
    const raw = this._meta && this._meta.lyrics ? this._meta.lyrics[trackId] : null;
    if (!raw) return null;
    if (typeof raw === 'string') {
      return { syncedLyrics: null, plainLyrics: raw, instrumental: false, source: 'local' };
    }
    return {
      syncedLyrics: raw.syncedLyrics || null,
      plainLyrics: raw.plainLyrics || null,
      instrumental: Boolean(raw.instrumental),
      source: raw.source || 'local',
    };
  }

  /* ---------------------------------------------------------------------- */
  /* URLs                                                                   */
  /* ---------------------------------------------------------------------- */

  /** Direct media URL for <audio src>. */
  mediaUrls(fileId) {
    const id = encodeURIComponent(fileId);
    return {
      api: `${this._apiBase}/${id}?alt=media&key=${encodeURIComponent(this.apiKey)}`,
      usercontent: `https://drive.usercontent.google.com/download?id=${id}&export=download`,
      uc: `https://drive.google.com/uc?export=download&id=${id}`,
    };
  }

  streamUrl(fileId) {
    return this.mediaUrls(fileId).api;
  }

  /** Blob across every source, preferring the key-less download endpoints. */
  async cachedAudio(fileId) {
    try {
      const db = await openMediaDb();
      const entry = await new Promise((resolve) => {
        const tx = db.transaction(MEDIA_CACHE_STORE, 'readwrite');
        const store = tx.objectStore(MEDIA_CACHE_STORE);
        const request = store.get(fileId);
        request.onsuccess = () => {
          const found = request.result;
          if (!found || !found.blob) {
            resolve(null);
            return;
          }
          found.usedAt = Date.now();
          store.put(found);
          resolve(found.blob);
        };
        request.onerror = () => resolve(null);
      });
      return entry;
    } catch {
      return null;
    }
  }

  async storeAudio(fileId, blob) {
    try {
      const db = await openMediaDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(MEDIA_CACHE_STORE, 'readwrite');
        tx.objectStore(MEDIA_CACHE_STORE).put({
          id: fileId,
          blob,
          size: blob.size || 0,
          type: blob.type || '',
          usedAt: Date.now(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      await this._pruneAudioCache();
      return true;
    } catch {
      return false;
    }
  }

  async _pruneAudioCache() {
    try {
      const db = await openMediaDb();
      const entries = await new Promise((resolve) => {
        const tx = db.transaction(MEDIA_CACHE_STORE, 'readonly');
        const request = tx.objectStore(MEDIA_CACHE_STORE).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => resolve([]);
      });
      let total = entries.reduce((sum, entry) => sum + (entry.size || 0), 0);
      if (total <= MEDIA_CACHE_BUDGET) return;
      entries.sort((a, b) => (a.usedAt || 0) - (b.usedAt || 0));
      const target = MEDIA_CACHE_BUDGET * 0.8;
      const remove = [];
      for (const entry of entries) {
        if (total <= target) break;
        remove.push(entry.id);
        total -= entry.size || 0;
      }
      if (!remove.length) return;
      await new Promise((resolve) => {
        const tx = db.transaction(MEDIA_CACHE_STORE, 'readwrite');
        const store = tx.objectStore(MEDIA_CACHE_STORE);
        for (const id of remove) store.delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      /* best effort */
    }
  }

  async audioCacheInfo() {
    try {
      const db = await openMediaDb();
      const entries = await new Promise((resolve) => {
        const tx = db.transaction(MEDIA_CACHE_STORE, 'readonly');
        const request = tx.objectStore(MEDIA_CACHE_STORE).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => resolve([]);
      });
      return {
        count: entries.length,
        bytes: entries.reduce((sum, entry) => sum + (entry.size || 0), 0),
      };
    } catch {
      return { count: 0, bytes: 0 };
    }
  }

  async clearAudioCache() {
    try {
      const db = await openMediaDb();
      await new Promise((resolve) => {
        const tx = db.transaction(MEDIA_CACHE_STORE, 'readwrite');
        tx.objectStore(MEDIA_CACHE_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Headers that unlock resource-keyed (shortcut/shared) files. */
  streamHeaders(fileId, resourceKey) {
    return resourceKey ? { 'X-Goog-Drive-Resource-Keys': `${fileId}/${resourceKey}` } : {};
  }

  /** Google's official, hardware-accelerated preview player. */
  previewUrl(fileId) {
    return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/preview`;
  }

  /** Human-facing file page. */
  openUrl(fileId) {
    return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
  }

  /**
   * Stable thumbnail URL. googleusercontent CDN is not on the allow-list at
   * work, so we always use drive.google.com, which is.
   */
  thumbUrl(fileId, width = 640) {
    const size = Math.max(120, Math.min(1600, Math.round(width)));
    return `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w${size}`;
  }

  /** Same as thumbUrl but with a cache-busting-ish larger size for covers. */
  coverUrl(fileId) {
    return this.thumbUrl(fileId, 500);
  }

  /**
   * Fetch a media file as a Blob. Used only as a fallback for small/medium
   * audio when direct <audio> playback trips over CORS or a redirect.
   * @param {string} fileId
   * @param {{ resourceKey?: string, signal?: AbortSignal, onProgress?: (p: {loaded:number,total:number}) => void }} [options]
   * @returns {Promise<{ url: string, revoke: () => void, size: number, type: string }>}
   */
  async fetchMediaBlob(fileId, options = {}) {
    const order = Array.isArray(options.order) ? options.order : ['api'];
    let lastError = null;

    for (let keyAttempt = 0; keyAttempt < DRIVE_API_KEYS.length; keyAttempt += 1) {
      const urls = this.mediaUrls(fileId);

      for (const source of order) {
        const url = urls[source];
        if (!url) continue;
        try {
          const response = await fetch(url, {
            headers: source === 'api' ? this.streamHeaders(fileId, options.resourceKey) : {},
            signal: options.signal,
            credentials: 'omit',
            mode: 'cors',
          });

          if (!response.ok) {
            lastError = new DriveError(
              `Drive returned ${response.status} from ${source}.`,
              'media-fetch',
              response.status
            );
            continue;
          }

          const headerType = String(response.headers.get('content-type') || '').split(';')[0];
          const type =
            !headerType || headerType === 'application/octet-stream'
              ? options.mimeType || 'audio/mpeg'
              : headerType;
          const total = Number(response.headers.get('content-length')) || 0;

          let blob;
          if (response.body && typeof response.body.getReader === 'function' && options.onProgress) {
            const reader = response.body.getReader();
            const chunks = [];
            let loaded = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              chunks.push(value);
              loaded += value.length;
              options.onProgress({ loaded, total });
            }
            blob = new Blob(chunks, { type });
          } else {
            const raw = await response.blob();
            blob = new Blob([raw], { type });
          }

          const objectUrl = URL.createObjectURL(blob);
          return {
            url: objectUrl,
            revoke: () => URL.revokeObjectURL(objectUrl),
            size: blob.size,
            type: blob.type,
            blob,
            source,
          };
        } catch (err) {
          lastError = err;
        }
      }

      if (!this.rotateKey('media-blob')) break;
    }

    // The proxy may not be configured; retry once against Google directly.
    if (this.usingProxy) {
      this.useDirectApi();
      return this.fetchMediaBlob(fileId, options);
    }

    throw lastError || new DriveError('No media source could be reached.', 'media-fetch');
  }

  /* ---------------------------------------------------------------------- */
  /* Cache                                                                  */
  /* ---------------------------------------------------------------------- */

  /**
   * @param {string[]} sources
   * @returns {any|null}
   */
  readCache(sources) {
    let raw;
    try {
      raw = localStorage.getItem(CACHE_KEY);
    } catch {
      return null;
    }
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.version !== CACHE_VERSION) return null;
      if (parsed.rootFolderId !== this.rootFolderId) return null;
      const cachedSources = Array.isArray(parsed.sources) ? parsed.sources : [];
      if (cachedSources.join('|') !== sources.join('|')) return null;
      if (!parsed.music || !parsed.streams) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /** @param {any} library */
  writeCache(library) {
    try {
      const payload = JSON.stringify(library);
      // localStorage is ~5 MB. Keep a margin for other keys.
      if (payload.length > 4_600_000) {
        console.warn('[drive] index too large to cache', payload.length);
        return { ok: false, reason: 'too-large', bytes: payload.length };
      }
      localStorage.setItem(CACHE_KEY, payload);
      return { ok: true, bytes: payload.length };
    } catch (err) {
      console.warn('[drive] cache write failed', err);
      return { ok: false, reason: 'quota', bytes: 0 };
    }
  }

  clearCache() {
    try {
      localStorage.removeItem(CACHE_KEY);
      this._folderCache.clear();
      this._library = null;
      this._index = {
        tracks: new Map(),
        albums: new Map(),
        artists: new Map(),
        videos: new Map(),
        categories: new Map(),
      };
      return true;
    } catch {
      return false;
    }
  }

  cacheMeta() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return { cached: false };
      const parsed = JSON.parse(raw);
      return {
        cached: true,
        fetchedAt: parsed.fetchedAt || 0,
        bytes: raw.length,
        tracks: (parsed.music && parsed.music.tracks.length) || 0,
        videos: (parsed.streams && parsed.streams.videos.length) || 0,
      };
    } catch {
      return { cached: false };
    }
  }
}

/* ===========================================================================
 * Name hygiene
 * =========================================================================== */

/** "Discovery (2001) [FLAC]" → "Discovery" */
export function cleanAlbumName(name) {
  let out = String(name || '').trim();
  out = out.replace(/\s*[\[(][^\])]{0,40}[\])]\s*/g, ' ');
  out = out.replace(/\b(19|20)\d{2}\b/g, ' ');
  out = out.replace(/\b(flac|mp3|320|192|128|kbps|web|cd|remaster(ed)?|deluxe|ep|single)\b/gi, ' ');
  out = out.replace(/[\s_-]{2,}/g, ' ').replace(/\s*[-–—]\s*$/g, '').trim();
  return out || String(name || 'Untitled').trim();
}

/** "S01E03 - The Thing.mp4" → "S01E03 - The Thing" */
export function cleanVideoName(name) {
  let out = stripExt(name).replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  out = out.replace(/\s*[\[(](?:1080p|720p|2160p|4k|web-?dl|webrip|bluray|hdtv|x265|x264|hevc)[^\])]*[\])]\s*$/gi, '');
  return out || stripExt(name) || 'Untitled';
}

/* ===========================================================================
 * Singleton
 * =========================================================================== */
export const drive = new DriveClient();

export default drive;

/* Re-exported for convenience in UI modules. */
export { chunk, mapLimit };
