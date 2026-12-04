#!/usr/bin/env python3
"""Synchronize ReaperHub cover art and synced lyrics from public services.

The script crawls a public Google Drive music library with an API key, enriches
albums with cover art from iTunes and MusicBrainz/Cover Art Archive, enriches
tracks with lyrics from LRCLIB, and writes the data consumed by the Reapify web
interface. It can optionally commit and push the resulting files.

Usage:
    python scripts/sync_metadata.py --dry-run --verbose
"""

from __future__ import annotations

import argparse
import io
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timezone
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Set, Tuple

import requests
from PIL import Image, ImageOps, UnidentifiedImageError
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

GOOGLE_API_KEY = "AIzaSyA-W4wsdQxmMqz7srWjdeRd2I2uVJd9NRc"
ROOT_FOLDER_ID = "1rRAIhZZiqPc_f1TcbIQ-R11tDl0RRV2L"
MUSIC_FOLDER_NAME = "music"
FLAT_UNKNOWN_ARTIST = "Unknown artist"

SCRIPT_PATH = Path(__file__).resolve()
REPO_ROOT = SCRIPT_PATH.parent.parent
CATALOG_REL_PATH = Path("data") / "catalog_meta.json"
COVERS_REL_DIR = Path("assets") / "covers"
CATALOG_PATH = REPO_ROOT / CATALOG_REL_PATH

DRIVE_API_URL = "https://www.googleapis.com/drive/v3/files"
ITUNES_SEARCH_URL = "https://itunes.apple.com/search"
MUSICBRAINZ_RELEASE_URL = "https://musicbrainz.org/ws/2/release/"
COVERART_RELEASE_URL = "https://coverartarchive.org/release"
LRCLIB_GET_URL = "https://lrclib.net/api/get"
LRCLIB_SEARCH_URL = "https://lrclib.net/api/search"

USER_AGENT = "ReaperHubMetadataSync/1.0 (https://kryreaper.github.io/)"
LRCLIB_USER_AGENT = USER_AGENT + " Lrclib-Client/1.0"
BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/124.0.0.0 Safari/537.36 ReaperHubMetadataSync/1.0"
)

REQUEST_TIMEOUT = 20.0
COVER_SIZE = 500
JPEG_QUALITY = 86
MAX_IMAGE_BYTES = 30 * 1024 * 1024
MAX_FOLDER_DEPTH = 8
MAX_DRIVE_PAGES = 1000
LRCLIB_MIN_INTERVAL = 0.35
MUSICBRAINZ_MIN_INTERVAL = 1.1
ITUNES_MIN_INTERVAL = 1.15
ITUNES_BACKOFF_SECONDS = 30.0
DEFAULT_JITTER = 0.12

GOOGLE_FOLDER_MIME = "application/vnd.google-apps.folder"
GOOGLE_NATIVE_PREFIX = "application/vnd.google-apps."
AUDIO_EXTENSIONS = {
    ".mp3",
    ".flac",
    ".m4a",
    ".aac",
    ".ogg",
    ".opus",
    ".wav",
    ".wma",
    ".aiff",
    ".alac",
    ".mp4",
}
FLAT_AUDIO_EXTENSIONS = {
    ".mp3",
    ".flac",
    ".m4a",
    ".aac",
    ".ogg",
    ".opus",
    ".wav",
    ".wma",
    ".aiff",
    ".aif",
    ".alac",
    ".m4b",
    ".ape",
    ".dsf",
}

LOG_DEBUG = 10
LOG_INFO = 20
LOG_WARNING = 30
LOG_ERROR = 40

_LOG_LEVEL = LOG_INFO
_COLOR_ENABLED = False
_PROGRESS_VISIBLE = 0


class _Ansi:
    """Small collection of ANSI escape sequences used by the logger."""

    RESET = "\x1b[0m"
    BOLD = "\x1b[1m"
    DIM = "\x1b[2m"
    RED = "\x1b[31m"
    YELLOW = "\x1b[33m"
    CYAN = "\x1b[36m"


class ReaperHubError(Exception):
    """Base error for expected, user-facing failures."""


class DriveError(ReaperHubError):
    """Raised when Google Drive cannot be queried."""


class CatalogError(ReaperHubError):
    """Raised when the catalog file is unreadable or malformed."""


class MetadataServiceError(ReaperHubError):
    """Raised when a third-party metadata service fails unexpectedly."""


class ImageProcessingError(ReaperHubError):
    """Raised when downloaded artwork cannot be normalized to JPEG."""


def _enable_windows_vt() -> bool:
    """Enable ANSI processing on a Windows console when the host supports it."""
    if os.name != "nt":
        return True
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        handle = kernel32.GetStdHandle(-11)
        mode = ctypes.c_uint32()
        if not kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            return False
        enabled_mode = mode.value | 0x0004
        return bool(kernel32.SetConsoleMode(handle, enabled_mode))
    except (AttributeError, OSError, ValueError):
        return False


def _stdout_supports_color() -> bool:
    """Return True only when stdout is an interactive color-capable terminal."""
    try:
        if not sys.stdout.isatty():
            return False
    except (AttributeError, ValueError):
        return False
    return _enable_windows_vt()


def configure_output(verbose: bool, quiet: bool) -> None:
    """Configure log level, progress output, safe color, and safe encoding."""
    global _LOG_LEVEL, _COLOR_ENABLED
    if quiet:
        _LOG_LEVEL = LOG_WARNING
    elif verbose:
        _LOG_LEVEL = LOG_DEBUG
    else:
        _LOG_LEVEL = LOG_INFO
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, OSError, ValueError):
            continue
    _COLOR_ENABLED = _stdout_supports_color()


def _paint(text: str, color: str) -> str:
    """Apply an ANSI color when the output terminal supports it."""
    if not _COLOR_ENABLED:
        return text
    return color + text + _Ansi.RESET


def _clear_progress() -> None:
    """Erase the current one-line progress display and return to column zero."""
    global _PROGRESS_VISIBLE
    if _PROGRESS_VISIBLE <= 0:
        return
    sys.stdout.write("\r" + (" " * _PROGRESS_VISIBLE) + "\r")
    sys.stdout.flush()
    _PROGRESS_VISIBLE = 0


def finish_progress() -> None:
    """Finish an active progress line with a newline."""
    global _PROGRESS_VISIBLE
    if _PROGRESS_VISIBLE <= 0:
        return
    sys.stdout.write("\n")
    sys.stdout.flush()
    _PROGRESS_VISIBLE = 0


def log(message: str, level: int = LOG_INFO) -> None:
    """Write a leveled log line while keeping progress output tidy."""
    if level < _LOG_LEVEL:
        return
    _clear_progress()
    if level >= LOG_ERROR:
        rendered = _paint("error: " + message, _Ansi.RED)
    elif level >= LOG_WARNING:
        rendered = _paint("warning: " + message, _Ansi.YELLOW)
    elif level <= LOG_DEBUG:
        rendered = _paint("debug: " + message, _Ansi.DIM)
    else:
        rendered = message
    stream = sys.stderr if level >= LOG_WARNING else sys.stdout
    stream.write(rendered + "\n")
    stream.flush()


def progress(current: int, total: int, label: str) -> None:
    """Render a single-line progress indicator on interactive terminals."""
    global _PROGRESS_VISIBLE
    if _LOG_LEVEL > LOG_INFO:
        return
    try:
        if not sys.stdout.isatty():
            return
    except (AttributeError, ValueError):
        return
    columns = max(20, shutil.get_terminal_size((100, 24)).columns)
    prefix = "[{0}/{1}] ".format(current, total)
    available = max(1, columns - len(prefix) - 1)
    clean_label = label.replace("\n", " ").replace("\r", " ").strip()
    if len(clean_label) > available:
        clean_label = clean_label[:available]
    line = prefix + clean_label
    padding = max(0, _PROGRESS_VISIBLE - len(line))
    sys.stdout.write("\r" + line + (" " * padding))
    sys.stdout.flush()
    _PROGRESS_VISIBLE = len(line)


def format_elapsed(seconds: float) -> str:
    """Format elapsed seconds for the final summary."""
    if seconds < 60:
        return "{0:.1f}s".format(seconds)
    minutes = int(seconds // 60)
    remainder = int(seconds % 60)
    return "{0}m {1:02d}s".format(minutes, remainder)


def positive_int(value: str) -> int:
    """Argparse converter that accepts only positive integers."""
    try:
        parsed = int(value)
    except (TypeError, ValueError) as exc:
        raise argparse.ArgumentTypeError("expected a positive integer") from exc
    if parsed <= 0:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return parsed


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    """Parse command-line options."""
    parser = argparse.ArgumentParser(
        description="Sync ReaperHub cover art and synced lyrics from a public Google Drive library.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--max-tracks", type=positive_int, metavar="N", help="process at most N tracks for lyrics")
    parser.add_argument("--album-limit", type=positive_int, metavar="N", help="process at most N albums")
    parser.add_argument("--dry-run", action="store_true", help="discover only; no downloads, writes, or git")
    parser.add_argument("--force", action="store_true", help="refresh covers and lyrics even when cached data exists")
    parser.add_argument("--no-git", action="store_true", help="write files but skip git add, commit, and push")
    parser.add_argument("--self-check", action="store_true", help="validate virtual ids and filename parsing, then exit")
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument("--only-covers", action="store_true", help="process only album cover art")
    mode_group.add_argument("--only-lyrics", action="store_true", help="process only track lyrics")
    verbosity_group = parser.add_mutually_exclusive_group()
    verbosity_group.add_argument("--verbose", action="store_true", help="show debug details")
    verbosity_group.add_argument("--quiet", action="store_true", help="show warnings and errors only")
    parser.add_argument("--root-folder-id", metavar="ID", help="override the Google Drive root folder id")
    parser.add_argument("--api-key", metavar="KEY", help="override the Google API key")
    parser.add_argument("--git-remote", metavar="REMOTE", help="optional git remote name for push")
    parser.add_argument("--git-branch", metavar="BRANCH", help="optional git branch name for push")
    return parser.parse_args(argv)


def utc_now_iso() -> str:
    """Return the current UTC time in the catalog's timestamp format."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def local_date_string() -> str:
    """Return today's local date for git commit messages."""
    return datetime.now().astimezone().strftime("%Y-%m-%d")


def build_session() -> requests.Session:
    """Create an HTTP session with retries for transient service failures."""
    retry = Retry(
        total=4,
        connect=4,
        read=4,
        status=4,
        backoff_factor=1.5,
        status_forcelist=[429, 500, 502, 503, 504],
        allowed_methods=frozenset(["GET", "POST"]),
        respect_retry_after_header=True,
        raise_on_status=False,
    )
    adapter = HTTPAdapter(max_retries=retry, pool_connections=10, pool_maxsize=10)
    session = requests.Session()
    session.mount("https://", adapter)
    session.mount("http://", adapter)
    session.headers.update(
        {
            "User-Agent": BROWSER_USER_AGENT,
            "Accept": "application/json, image/*, */*",
        }
    )
    return session


@dataclass(frozen=True)
class DriveItem:
    """A single file or folder returned by the Google Drive API."""

    file_id: str
    name: str
    mime_type: str
    size: Optional[int]
    created_time: Optional[str]
    modified_time: Optional[str]
    shortcut_details: Optional[Mapping[str, Any]]

    @classmethod
    def from_api(cls, payload: Mapping[str, Any]) -> Optional["DriveItem"]:
        """Build an item from a raw API object, returning None when unusable."""
        file_id = payload.get("id")
        if not isinstance(file_id, str) or not file_id:
            return None
        name = payload.get("name")
        mime_type = payload.get("mimeType")
        raw_size = payload.get("size")
        size: Optional[int]
        try:
            size = int(raw_size) if raw_size is not None else None
        except (TypeError, ValueError):
            size = None
        shortcut = payload.get("shortcutDetails")
        return cls(
            file_id=file_id,
            name=name if isinstance(name, str) else "",
            mime_type=mime_type if isinstance(mime_type, str) else "",
            size=size,
            created_time=payload.get("createdTime") if isinstance(payload.get("createdTime"), str) else None,
            modified_time=payload.get("modifiedTime") if isinstance(payload.get("modifiedTime"), str) else None,
            shortcut_details=shortcut if isinstance(shortcut, dict) else None,
        )


@dataclass(frozen=True)
class Track:
    """An audio track inside an album folder."""

    file_id: str
    name: str
    size: Optional[int]
    created_time: Optional[str]


@dataclass(frozen=True)
class Album:
    """An album folder or a virtual per-artist album and its tracks."""

    name: str
    folder_id: str
    artist: str
    tracks: Sequence[Track]
    virtual: bool = False


@dataclass(frozen=True)
class Artist:
    """An artist folder and its album folders."""

    name: str
    folder_id: str
    albums: Sequence[Album]


@dataclass
class SyncStats:
    """Mutable counters used to build the final summary."""

    albums_seen: int = 0
    virtual_albums: int = 0
    covers_downloaded: int = 0
    covers_cached: int = 0
    covers_missing: int = 0
    lyrics_seen: int = 0
    lyrics_synced: int = 0
    lyrics_plain: int = 0
    lyrics_instrumental: int = 0
    lyrics_missing: int = 0
    lyrics_cached: int = 0
    lyrics_errors: int = 0
    files_changed: int = 0
    planned_files_changed: int = 0
    pushed: bool = False


class DriveClient:
    """Minimal Google Drive v3 listing client using a plain API key."""

    def __init__(self, session: requests.Session, api_key: str) -> None:
        self._session = session
        self._api_key = api_key

    def list_children(self, folder_id: str) -> List[DriveItem]:
        """List all children of a folder, following pagination tokens."""
        items: List[DriveItem] = []
        page_token: Optional[str] = None
        for _page in range(MAX_DRIVE_PAGES):
            params: Dict[str, Any] = {
                "q": "'" + folder_id.replace("\\", "\\\\").replace("'", "\\'") + "' in parents and trashed=false",
                "key": self._api_key,
                "fields": "nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,shortcutDetails)",
                "pageSize": 1000,
                "supportsAllDrives": "true",
                "includeItemsFromAllDrives": "true",
                "orderBy": "name_natural",
            }
            if page_token:
                params["pageToken"] = page_token
            try:
                response = self._session.get(
                    DRIVE_API_URL,
                    params=params,
                    timeout=REQUEST_TIMEOUT,
                )
            except requests.RequestException as exc:
                detail = _redact_secret(str(exc), self._api_key)
                raise DriveError("Google Drive request failed: {0}".format(detail)) from exc
            if response.status_code >= 400:
                detail = _response_detail(response)
                raise DriveError(
                    "Google Drive returned HTTP {0} while listing folder {1}: {2}".format(
                        response.status_code,
                        folder_id,
                        detail,
                    )
                )
            try:
                payload = response.json()
            except ValueError as exc:
                raise DriveError("Google Drive returned invalid JSON for folder {0}".format(folder_id)) from exc
            if not isinstance(payload, dict):
                raise DriveError("Google Drive returned an unexpected response for folder {0}".format(folder_id))
            files = payload.get("files", [])
            if not isinstance(files, list):
                raise DriveError("Google Drive response has a malformed files field for folder {0}".format(folder_id))
            for raw_item in files:
                if not isinstance(raw_item, dict):
                    continue
                item = DriveItem.from_api(raw_item)
                if item is not None:
                    items.append(item)
            next_token = payload.get("nextPageToken")
            if not isinstance(next_token, str) or not next_token:
                return items
            if next_token == page_token:
                raise DriveError("Google Drive returned a repeated pagination token for folder {0}".format(folder_id))
            page_token = next_token
        raise DriveError("Google Drive pagination limit reached for folder {0}".format(folder_id))


def _redact_secret(text: str, secret: str) -> str:
    """Remove an API key from a diagnostic message before logging it."""
    if not secret:
        return text
    return text.replace(secret, "[redacted]")


def _response_detail(response: requests.Response) -> str:
    """Extract a compact, safe diagnostic message from an HTTP response."""
    try:
        payload = response.json()
    except ValueError:
        text = (response.text or "").strip().replace("\n", " ")
        return text[:240] if text else response.reason or "no response body"
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            message = error.get("message")
            if isinstance(message, str):
                return message[:240]
        if isinstance(error, str):
            return error[:240]
    return str(payload)[:240]


def is_folder(item: DriveItem) -> bool:
    """Return True when a Drive item is a folder."""
    return item.mime_type == GOOGLE_FOLDER_MIME


def is_google_native_document(item: DriveItem) -> bool:
    """Return True for Google Docs, Sheets, Slides, and similar native items."""
    return item.mime_type.startswith(GOOGLE_NATIVE_PREFIX)


def is_audio_file(item: DriveItem) -> bool:
    """Return True for audio MIME types and known music file extensions."""
    if is_google_native_document(item):
        return False
    if item.mime_type.lower().startswith("audio/"):
        return True
    extension = os.path.splitext(item.name)[1].lower()
    return extension in AUDIO_EXTENSIONS


def is_flat_audio_file(item: DriveItem) -> bool:
    """Return True for loose music files using the web app's audio rules."""
    if is_google_native_document(item):
        return False
    mime_type = item.mime_type.lower()
    if mime_type.startswith("audio/") or mime_type in ("application/ogg", "application/x-ogg"):
        return True
    extension = os.path.splitext(item.name)[1].lower()
    return extension in FLAT_AUDIO_EXTENSIONS


def _collect_tracks(
    drive: DriveClient,
    folder_id: str,
    ancestor_ids: Set[str],
    depth: int,
) -> List[Track]:
    """Recursively collect audio files below an album folder."""
    if depth > MAX_FOLDER_DEPTH:
        log("folder nesting is too deep below {0}; skipping deeper levels".format(folder_id), LOG_WARNING)
        return []
    if folder_id in ancestor_ids:
        log("folder cycle detected at {0}; skipping".format(folder_id), LOG_WARNING)
        return []
    next_ancestors = set(ancestor_ids)
    next_ancestors.add(folder_id)
    try:
        children = drive.list_children(folder_id)
    except DriveError as exc:
        log("could not list album contents in {0}: {1}".format(folder_id, exc), LOG_WARNING)
        return []
    tracks: List[Track] = []
    for child in children:
        if is_folder(child):
            tracks.extend(_collect_tracks(drive, child.file_id, next_ancestors, depth + 1))
        elif is_audio_file(child):
            tracks.append(
                Track(
                    file_id=child.file_id,
                    name=child.name,
                    size=child.size,
                    created_time=child.created_time,
                )
            )
    tracks.sort(key=lambda track: track.name.casefold())
    return tracks


def discover_library(drive: DriveClient, root_folder_id: str) -> List[Artist]:
    """Find the music folder and map artists, albums, and tracks."""
    try:
        root_children = drive.list_children(root_folder_id)
    except DriveError as exc:
        raise DriveError("could not list the configured Drive root: {0}".format(exc)) from exc
    music_folders = sorted(
        [
            item
            for item in root_children
            if is_folder(item) and item.name.strip().lower() == MUSIC_FOLDER_NAME.lower()
        ],
        key=lambda item: item.name.casefold(),
    )
    if not music_folders:
        raise DriveError(
            "no folder named '{0}' was found in Drive root {1}; the folder and its contents must be public".format(
                MUSIC_FOLDER_NAME,
                root_folder_id,
            )
        )
    if len(music_folders) > 1:
        log(
            "found {0} music folders; using {1}".format(len(music_folders), music_folders[0].name),
            LOG_WARNING,
        )
    music_folder = music_folders[0]
    try:
        music_items = drive.list_children(music_folder.file_id)
    except DriveError as exc:
        raise DriveError("could not list the music folder: {0}".format(exc)) from exc
    folder_items = [item for item in music_items if is_folder(item)]
    loose_items = [item for item in music_items if is_flat_audio_file(item)]
    virtual_albums = _build_virtual_albums(music_folder.file_id, loose_items)
    if loose_items and folder_items:
        log(
            "layout: folders + flat ({0} loose files, {1} artists)".format(
                len(loose_items),
                len(virtual_albums),
            )
        )
    elif loose_items:
        log(
            "layout: flat ({0} loose files, {1} artists)".format(
                len(loose_items),
                len(virtual_albums),
            )
        )
    else:
        log("layout: folders")
    artists: List[Artist] = []
    for artist_item in sorted(folder_items, key=lambda item: item.name.casefold()):
        try:
            album_items = drive.list_children(artist_item.file_id)
        except DriveError as exc:
            log("skipping artist folder {0}: {1}".format(artist_item.name, exc), LOG_WARNING)
            continue
        albums: List[Album] = []
        for album_item in sorted(album_items, key=lambda item: item.name.casefold()):
            if not is_folder(album_item):
                continue
            tracks = _collect_tracks(drive, album_item.file_id, set(), 0)
            if not tracks:
                log(
                    "album {0} by {1} has no recognized audio files".format(album_item.name, artist_item.name),
                    LOG_DEBUG,
                )
            albums.append(
                Album(
                    name=album_item.name or "Unknown Album",
                    folder_id=album_item.file_id,
                    artist=artist_item.name or "Unknown Artist",
                    tracks=tracks,
                )
            )
        if albums:
            artists.append(
                Artist(
                    name=artist_item.name or "Unknown Artist",
                    folder_id=artist_item.file_id,
                    albums=albums,
                )
            )
        else:
            log("artist folder {0} contains no album folders".format(artist_item.name), LOG_DEBUG)
    for album in virtual_albums:
        artists.append(
            Artist(
                name=album.artist,
                folder_id=album.folder_id,
                albums=(album,),
            )
        )
    artists.sort(key=lambda artist: artist.name.casefold())
    return artists


def select_albums(artists: Sequence[Artist], album_limit: Optional[int]) -> List[Album]:
    """Flatten the artist hierarchy into a stable album list."""
    albums = [album for artist in artists for album in artist.albums]
    albums.sort(key=lambda album: (album.artist.casefold(), album.name.casefold()))
    if album_limit is not None and len(albums) > album_limit:
        log("album limit is {0}; discovered {1} albums".format(album_limit, len(albums)))
        return albums[:album_limit]
    return albums


_BRACKET_GROUP_RE = re.compile(r"[\[\(\{][^\[\]\(\)\{\}]*[\]\)\}]")
_YEAR_TOKEN_RE = re.compile(r"(?<!\d)(?:19|20)\d{2}(?!\d)")
_OUTER_SEPARATOR_RE = re.compile(r"^[\s\-–—_:;,.\|/]+|[\s\-–—_:;,.\|/]+$")
_TRACK_PREFIX_RE = re.compile(
    r"^\s*(?:(?:cd|disc|disk)\s*\d+\s*[-._ ]+\s*)?"
    r"(?:track\s*)?(?:\d{1,3}\s*[-–—._]\s+|\d{1,3}\s+)",
    re.IGNORECASE,
)
_TRAILING_TAG_RE = re.compile(r"\s*(?:\[[^\]]*\]|\([^)]*\)|\{[^}]*\})\s*$")
_ARTIST_TITLE_SEPARATOR_RE = re.compile(r"\s+[-–—]\s+")
_TIMESTAMP_RE = re.compile(r"\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]")
_FLAT_TRACK_PREFIX_RE = re.compile(r"^(\d{1,3})\s*[-.)\]]\s+(.+)$")
_FLAT_SPLIT_RE = re.compile(r"^(.*?)\s+[-–—]\s+((?:(?!\s[-–—]\s).){2,90})$")
_FLAT_PAREN_RE = re.compile(r"\([^()]*\)")
_FLAT_TITLE_TAG_RE = re.compile(
    r"\s*[\[(](?=[^\])]*?(?:kbps|flac|mp3|wav|320|192|128|official|lyrics?|audio|video|hd|hq))[^\])]*[\])]\s*$",
    re.IGNORECASE,
)


def _collapse_whitespace(text: str) -> str:
    """Collapse all whitespace runs to single spaces."""
    return " ".join(text.split())


def _strip_outer_separators(text: str) -> str:
    """Remove leading and trailing punctuation commonly left after cleanup."""
    return _OUTER_SEPARATOR_RE.sub("", text).strip()


def _strip_bracket_groups(text: str, include_parentheses: bool = True) -> str:
    """Remove bracket, brace, and optionally parenthesis groups."""
    current = text
    for _attempt in range(8):
        if include_parentheses:
            updated = _BRACKET_GROUP_RE.sub(" ", current)
        else:
            updated = re.sub(r"[\[\{][^\[\]\{\}]*[\]\}]", " ", current)
        if updated == current:
            return current
        current = updated
    return current


def _remove_year_tokens(text: str) -> str:
    """Remove standalone 19xx and 20xx year tokens."""
    return _YEAR_TOKEN_RE.sub(" ", text)


def clean_display_name(value: str) -> str:
    """Clean a Drive folder name for display in the catalog."""
    text = unicodedata.normalize("NFKC", value).replace("\u00a0", " ").replace("_", " ")
    text = _strip_bracket_groups(text, include_parentheses=True)
    text = _collapse_whitespace(text)
    text = _strip_outer_separators(text)
    return text


def clean_artist_for_query(artist: str) -> str:
    """Clean an artist name for use in a metadata search query."""
    text = unicodedata.normalize("NFKC", artist).replace("\u00a0", " ").replace("_", " ")
    text = _strip_bracket_groups(text, include_parentheses=True)
    text = _remove_year_tokens(text)
    text = _collapse_whitespace(text)
    return _strip_outer_separators(text)


def clean_album_for_query(album: str, artist: str) -> str:
    """Build the primary, close-to-the-folder-name album search query."""
    text = unicodedata.normalize("NFKC", album).replace("\u00a0", " ").replace("_", " ")
    cleaned_artist = clean_artist_for_query(artist)
    if cleaned_artist:
        prefix_pattern = re.compile(
            r"^\s*" + re.escape(cleaned_artist) + r"\s*(?:[-–—:]\s*|\s+)",
            re.IGNORECASE,
        )
        text = prefix_pattern.sub(" ", text, count=1)
    text = _strip_bracket_groups(text, include_parentheses=True)
    text = _remove_year_tokens(text)
    text = _collapse_whitespace(text)
    return _strip_outer_separators(text)


def aggressive_album_query(album_query: str) -> str:
    """Remove release-format noise for a last-resort second search query."""
    if not album_query:
        return album_query
    text = album_query
    noise_patterns = [
        r"\b(?:cd|disc|disk)\s*\d+\b",
        r"\b(?:remaster(?:ed)?|deluxe|expanded|special|limited|anniversary|edition|bonus)\b",
        r"\b(?:ep|single)\b",
        r"\b(?:flac|mp3|m4a|aac|wav|320kbps|hires|hi-res|vinyl|web)\b",
    ]
    for pattern in noise_patterns:
        text = re.sub(pattern, " ", text, flags=re.IGNORECASE)
    text = _collapse_whitespace(text)
    text = _strip_outer_separators(text)
    if not text:
        return album_query
    return text


def _match_tokens(text: str) -> List[str]:
    """Normalize text into Unicode word tokens for fuzzy comparisons."""
    normalized = unicodedata.normalize("NFKD", text).casefold()
    normalized = "".join(character for character in normalized if not unicodedata.combining(character))
    normalized = normalized.replace("&", " and ")
    return re.findall(r"[^\W_]+", normalized, flags=re.UNICODE)


def text_similarity(left: str, right: str) -> float:
    """Compute a token-overlap and sequence similarity score from 0 to 1."""
    left_tokens = _match_tokens(left)
    right_tokens = _match_tokens(right)
    if not left_tokens or not right_tokens:
        return 1.0 if not left_tokens and not right_tokens else 0.0
    left_set = set(left_tokens)
    right_set = set(right_tokens)
    intersection = len(left_set & right_set)
    precision = intersection / float(len(left_set))
    recall = intersection / float(len(right_set))
    if precision + recall == 0.0:
        f1 = 0.0
    else:
        f1 = 2.0 * precision * recall / (precision + recall)
    sequence = SequenceMatcher(None, " ".join(left_tokens), " ".join(right_tokens)).ratio()
    return min(1.0, max(0.0, (0.8 * f1) + (0.2 * sequence)))


def parse_track_metadata(filename: str, album_artist: str, album_name: str) -> Tuple[str, str, str]:
    """Derive a track title and artist from an audio filename and album folder."""
    stem = os.path.splitext(filename)[0]
    stem = unicodedata.normalize("NFKC", stem).replace("_", " ")
    stem = _TRACK_PREFIX_RE.sub("", stem, count=1)
    for _attempt in range(8):
        updated = _TRAILING_TAG_RE.sub("", stem).strip()
        if updated == stem:
            break
        stem = updated
    title = _strip_outer_separators(_collapse_whitespace(stem))
    artist = clean_display_name(album_artist) or "Unknown Artist"
    segments = _ARTIST_TITLE_SEPARATOR_RE.split(title)
    if len(segments) >= 2:
        first_artist = _strip_outer_separators(_collapse_whitespace(segments[0]))
        first_title = _strip_outer_separators(_collapse_whitespace(" - ".join(segments[1:])))
        last_artist = _strip_outer_separators(_collapse_whitespace(segments[-1]))
        last_title = _strip_outer_separators(_collapse_whitespace(" - ".join(segments[:-1])))
        folder_artist = clean_display_name(album_artist)
        first_score = text_similarity(folder_artist, first_artist) if folder_artist else 0.0
        last_score = text_similarity(folder_artist, last_artist) if folder_artist else 0.0
        if last_score >= 0.72 and last_score > first_score + 0.15:
            if last_title and last_artist:
                artist = clean_display_name(last_artist)
                title = last_title
        elif first_artist and first_title:
            artist = clean_display_name(first_artist)
            title = first_title
    if not title:
        title = _strip_outer_separators(_collapse_whitespace(os.path.splitext(filename)[0]))
    if not title:
        title = "Unknown Track"
    album = clean_display_name(album_name) or "Unknown Album"
    return title, artist, album


def flat_artist_key(artist: str) -> str:
    """Normalize an artist name exactly as the flat-layout web app does."""
    normalized = unicodedata.normalize("NFC", artist)
    return _collapse_whitespace(normalized).lower()


def virtual_album_id(container_id: str, artist: str) -> str:
    """Build the FNV-1a virtual album id shared with the Reapify web app."""
    artist_key = flat_artist_key(artist)
    fingerprint = 0x811C9DC5
    for byte in "{0}|{1}".format(container_id, artist_key).encode("utf-8"):
        fingerprint ^= byte
        fingerprint = (fingerprint * 0x01000193) & 0xFFFFFFFF
    return "flat_{0:08x}".format(fingerprint)


def _clean_flat_artist(value: str) -> str:
    """Take the first credited artist and remove bracketed role notes."""
    artist = value.split(",", 1)[0]
    for _attempt in range(8):
        updated = _FLAT_PAREN_RE.sub(" ", artist)
        if updated == artist:
            break
        artist = updated
    return _collapse_whitespace(artist).strip()


def _clean_flat_title(value: str) -> str:
    """Remove trailing quality and source tags from a flat-layout title."""
    title = value.strip()
    for _attempt in range(8):
        updated = _FLAT_TITLE_TAG_RE.sub("", title).strip()
        if updated == title:
            break
        title = updated
    return _collapse_whitespace(title).strip()


def parse_flat_name(file_name: str) -> Tuple[str, str]:
    """Parse a loose music filename in the Title - Artist convention."""
    stem = os.path.splitext(file_name)[0].replace("_", " ")
    stem = _collapse_whitespace(stem).strip()
    track_match = _FLAT_TRACK_PREFIX_RE.match(stem)
    if track_match is not None:
        stem = track_match.group(2)
    split = _FLAT_SPLIT_RE.match(stem)
    if split is not None:
        title = split.group(1)
        artist = _clean_flat_artist(split.group(2))
    else:
        title = stem
        artist = ""
    return _clean_flat_title(title), artist


def _build_virtual_albums(container_id: str, loose_items: Sequence[DriveItem]) -> List[Album]:
    """Group loose tracks into deterministic virtual per-artist albums."""
    display_names: Dict[str, str] = {}
    tracks_by_key: Dict[str, List[Track]] = {}
    for item in loose_items:
        _title, parsed_artist = parse_flat_name(item.name)
        display_artist = parsed_artist or FLAT_UNKNOWN_ARTIST
        artist_key = flat_artist_key(display_artist)
        if not artist_key:
            display_artist = FLAT_UNKNOWN_ARTIST
            artist_key = flat_artist_key(display_artist)
        display_names.setdefault(artist_key, display_artist)
        tracks_by_key.setdefault(artist_key, []).append(
            Track(
                file_id=item.file_id,
                name=item.name,
                size=item.size,
                created_time=item.created_time,
            )
        )
    albums: List[Album] = []
    for artist_key in sorted(display_names, key=lambda key: (display_names[key].casefold(), key)):
        display_artist = display_names[artist_key]
        album_tracks = sorted(tracks_by_key.get(artist_key, []), key=lambda track: track.name.casefold())
        albums.append(
            Album(
                name=display_artist,
                folder_id=virtual_album_id(container_id, display_artist),
                artist=display_artist,
                tracks=tuple(album_tracks),
                virtual=True,
            )
        )
    return albums


def run_self_check() -> bool:
    """Validate the shared virtual-id and flat-filename algorithms."""
    container_id = "124AVavb2V8iovzPFq08wwk3nqRZcgbk5"
    id_vectors: Sequence[Tuple[str, str]] = [
        ("Joji", "flat_3491535a"),
        ("Malcolm Todd", "flat_da6b58b0"),
        ("2Pac", "flat_9d647c8a"),
        ("KANA-BOON", "flat_740d704e"),
        ("桜島麻衣", "flat_fe6af2ef"),
        (FLAT_UNKNOWN_ARTIST, "flat_6e99342d"),
    ]
    dot_token = "." * 3
    parser_vectors: Sequence[Tuple[str, Tuple[str, str]]] = [
        ("1AM FREESTYLE - Joji.flac", ("1AM FREESTYLE", "Joji")),
        (
            "California Love - Original Version - 2Pac, Roger, Dr. Dre.flac",
            ("California Love - Original Version", "2Pac"),
        ),
        ("Breathe - 88rising, Joji, Don Krez.flac", ("Breathe", "88rising")),
        (
            "Hotel California - 2013 Remaster - Eagles.flac",
            ("Hotel California - 2013 Remaster", "Eagles"),
        ),
        ("R U Mine_ - Arctic Monkeys.flac", ("R U Mine", "Arctic Monkeys")),
        (
            "不可思議のカルテ - 桜島麻衣(CV_瀬戸麻沙美), 古賀朋絵(CV_東山奈央).flac",
            ("不可思議のカルテ", "桜島麻衣"),
        ),
        ("01 - No Dash Artist - T-Pain.flac", ("No Dash Artist", "T-Pain")),
        ("NoSeparator.flac", ("NoSeparator", "")),
        (
            "What Goes Around"
            + dot_token
            + " "
            + dot_token
            + "Comes Around (Interlude) - Justin Timberlake.flac",
            (
                "What Goes Around"
                + dot_token
                + " "
                + dot_token
                + "Comes Around (Interlude)",
                "Justin Timberlake",
            ),
        ),
    ]
    failures = 0
    for artist, expected in id_vectors:
        actual = virtual_album_id(container_id, artist)
        if actual != expected:
            failures += 1
            log(
                "self-check id failed for {0!r}: got {1}, expected {2}".format(artist, actual, expected),
                LOG_ERROR,
            )
    for file_name, expected_pair in parser_vectors:
        actual_pair = parse_flat_name(file_name)
        if actual_pair != expected_pair:
            failures += 1
            log(
                "self-check parser failed for {0!r}: got {1!r}, expected {2!r}".format(
                    file_name,
                    actual_pair,
                    expected_pair,
                ),
                LOG_ERROR,
            )
    if failures:
        log("self-check failed with {0} mismatch(es)".format(failures), LOG_ERROR)
        return False
    log(
        "self-check: {0} id vectors and {1} parser vectors passed".format(
            len(id_vectors),
            len(parser_vectors),
        )
    )
    return True


def empty_catalog() -> Dict[str, Any]:
    """Return a fresh catalog object with the schema consumed by Reapify."""
    return {"version": 1, "albums": {}, "lyrics": {}, "last_sync": None}


def load_catalog(path: Path) -> Dict[str, Any]:
    """Load and minimally validate the existing catalog."""
    if not path.exists():
        return empty_catalog()
    try:
        with path.open("r", encoding="utf-8") as handle:
            payload = json.load(handle)
    except OSError as exc:
        raise CatalogError("could not read {0}: {1}".format(path, exc)) from exc
    except ValueError as exc:
        raise CatalogError("{0} is not valid JSON: {1}".format(path, exc)) from exc
    if not isinstance(payload, dict):
        raise CatalogError("{0} must contain a JSON object".format(path))
    albums = payload.get("albums", {})
    lyrics = payload.get("lyrics", {})
    if not isinstance(albums, dict) or not isinstance(lyrics, dict):
        raise CatalogError("{0} must have object-valued albums and lyrics fields".format(path))
    for key, value in albums.items():
        if not isinstance(key, str) or not isinstance(value, dict):
            raise CatalogError("{0} contains an invalid album entry".format(path))
    for key, value in lyrics.items():
        if not isinstance(key, str) or not isinstance(value, dict):
            raise CatalogError("{0} contains an invalid lyrics entry".format(path))
    last_sync = payload.get("last_sync")
    if last_sync is not None and not isinstance(last_sync, str):
        last_sync = None
    return {
        "version": 1,
        "albums": dict(albums),
        "lyrics": dict(lyrics),
        "last_sync": last_sync,
    }


def _atomic_write_text(path: Path, text: str) -> None:
    """Write UTF-8 text through a same-directory temporary file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=".{0}.".format(path.name),
        suffix=".tmp",
        dir=str(path.parent),
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_name, str(path))
    except BaseException:
        try:
            os.unlink(temporary_name)
        except OSError as exc:
            log("could not remove temporary file {0}: {1}".format(temporary_name, exc), LOG_DEBUG)
        raise


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    """Write binary data through a same-directory temporary file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=".{0}.".format(path.name),
        suffix=".tmp",
        dir=str(path.parent),
    )
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_name, str(path))
    except BaseException:
        try:
            os.unlink(temporary_name)
        except OSError as exc:
            log("could not remove temporary file {0}: {1}".format(temporary_name, exc), LOG_DEBUG)
        raise


def write_catalog(path: Path, catalog: Mapping[str, Any], last_sync: str) -> None:
    """Sort, serialize, and atomically replace the catalog JSON file."""
    albums = catalog.get("albums", {})
    lyrics = catalog.get("lyrics", {})
    if not isinstance(albums, dict) or not isinstance(lyrics, dict):
        raise CatalogError("catalog albums and lyrics must be objects")
    ordered_albums = {key: albums[key] for key in sorted(albums)}
    ordered_lyrics = {key: lyrics[key] for key in sorted(lyrics)}
    payload = {
        "version": 1,
        "last_sync": last_sync,
        "albums": ordered_albums,
        "lyrics": ordered_lyrics,
    }
    text = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=False) + "\n"
    _atomic_write_text(path, text)


class RateLimiter:
    """Simple monotonic-clock rate limiter with optional jitter."""

    def __init__(self, minimum_interval: float, jitter: float = DEFAULT_JITTER) -> None:
        self._minimum_interval = minimum_interval
        self._jitter = max(0.0, jitter)
        self._last_request = 0.0

    def wait(self) -> None:
        """Sleep until the configured minimum interval has elapsed."""
        now = time.monotonic()
        remaining = self._minimum_interval - (now - self._last_request)
        if remaining > 0.0:
            time.sleep(remaining)
        jitter_delay = random.uniform(0.0, self._jitter)
        if jitter_delay > 0.0:
            time.sleep(jitter_delay)
        self._last_request = time.monotonic()


@dataclass(frozen=True)
class LyricsLookup:
    """Normalized lyrics result returned by the LRCLIB client."""

    found: bool
    synced: Optional[str]
    plain: Optional[str]
    instrumental: bool
    source: str


@dataclass(frozen=True)
class FetchedCover:
    """A rendered 500 by 500 JPEG cover and the service that supplied it."""

    data: bytes
    source: str


def normalize_plain_lyrics(value: Any) -> Optional[str]:
    """Normalize plain lyrics line endings and surrounding blank lines."""
    if not isinstance(value, str):
        return None
    text = value.replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff")
    lines = [line.rstrip() for line in text.split("\n")]
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    if not lines:
        return None
    return "\n".join(lines)


def _format_lrc_timestamp(match: "re.Match[str]") -> str:
    """Normalize one LRC timestamp to centisecond or millisecond precision."""
    minutes = int(match.group(1))
    seconds = int(match.group(2))
    fraction = match.group(3) or "00"
    if len(fraction) == 1:
        fraction = fraction + "0"
    elif len(fraction) > 3:
        fraction = fraction[:3]
    return "[{0:02d}:{1:02d}.{2}]".format(minutes, seconds, fraction)


def normalize_lrc(value: Any) -> Optional[str]:
    """Normalize LRC line endings and timestamp formatting."""
    if not isinstance(value, str):
        return None
    text = value.replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff")
    text = _TIMESTAMP_RE.sub(_format_lrc_timestamp, text)
    lines = [line.rstrip() for line in text.split("\n")]
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    if not lines:
        return None
    text = "\n".join(lines)
    if not _TIMESTAMP_RE.search(text):
        return None
    return text


class LyricsClient:
    """LRCLIB client with throttling, retry handling, and fuzzy search fallback."""

    def __init__(self, session: requests.Session) -> None:
        self._session = session
        self._limiter = RateLimiter(LRCLIB_MIN_INTERVAL)

    @staticmethod
    def _headers() -> Dict[str, str]:
        """Return the descriptive headers requested by LRCLIB."""
        return {
            "User-Agent": LRCLIB_USER_AGENT,
            "Lrclib-Client": USER_AGENT,
            "Accept": "application/json",
        }

    def _get(self, url: str, params: Mapping[str, Any]) -> requests.Response:
        """Perform a throttled LRCLIB GET and retry a final 429 once."""
        self._limiter.wait()
        try:
            response = self._session.get(
                url,
                params=params,
                headers=self._headers(),
                timeout=REQUEST_TIMEOUT,
            )
        except requests.RequestException as exc:
            raise MetadataServiceError("LRCLIB request failed: {0}".format(exc)) from exc
        if response.status_code == 429:
            delay = random.uniform(5.0, 10.0)
            log("LRCLIB rate limit hit; sleeping {0:.1f}s".format(delay), LOG_WARNING)
            time.sleep(delay)
            self._limiter.wait()
            try:
                response = self._session.get(
                    url,
                    params=params,
                    headers=self._headers(),
                    timeout=REQUEST_TIMEOUT,
                )
            except requests.RequestException as exc:
                raise MetadataServiceError("LRCLIB retry failed: {0}".format(exc)) from exc
        if response.status_code == 429:
            raise MetadataServiceError("LRCLIB rate limit persisted after retry")
        return response

    def lookup(self, artist: str, title: str, album: str) -> LyricsLookup:
        """Look up lyrics by exact metadata first, then by fuzzy search."""
        get_params: Dict[str, Any] = {
            "artist_name": artist,
            "track_name": title,
        }
        if album:
            get_params["album_name"] = album
        response = self._get(LRCLIB_GET_URL, get_params)
        if response.status_code == 200:
            try:
                payload = response.json()
            except ValueError as exc:
                raise MetadataServiceError("LRCLIB returned invalid JSON") from exc
            if isinstance(payload, dict):
                exact = self._payload_to_lookup(payload)
                if exact is not None:
                    return exact
            log("LRCLIB exact lookup had no lyrics for {0} - {1}".format(artist, title), LOG_DEBUG)
        elif response.status_code == 404:
            log("LRCLIB exact lookup missed {0} - {1}; searching".format(artist, title), LOG_DEBUG)
        elif response.status_code >= 500:
            raise MetadataServiceError("LRCLIB returned HTTP {0}".format(response.status_code))
        else:
            log(
                "LRCLIB exact lookup returned HTTP {0}; searching".format(response.status_code),
                LOG_DEBUG,
            )
        search_attempts: List[Dict[str, Any]] = [
            {"q": "{0} {1}".format(artist, title)},
            {"artist_name": artist, "track_name": title},
        ]
        best_payload: Optional[Mapping[str, Any]] = None
        best_rank: Optional[Tuple[int, float, int]] = None
        for search_params in search_attempts:
            response = self._get(LRCLIB_SEARCH_URL, search_params)
            if response.status_code == 404:
                continue
            if response.status_code >= 500:
                raise MetadataServiceError(
                    "LRCLIB search returned HTTP {0}".format(response.status_code)
                )
            if response.status_code >= 400:
                log(
                    "LRCLIB search returned HTTP {0}".format(response.status_code),
                    LOG_DEBUG,
                )
                continue
            try:
                payload = response.json()
            except ValueError as exc:
                raise MetadataServiceError("LRCLIB search returned invalid JSON") from exc
            if not isinstance(payload, list):
                continue
            for candidate in payload:
                if not isinstance(candidate, dict):
                    continue
                rank = self._rank_candidate(candidate, artist, title, album)
                if rank is None:
                    continue
                if best_rank is None or rank > best_rank:
                    best_rank = rank
                    best_payload = candidate
            if best_payload is not None:
                break
        if best_payload is None:
            return LyricsLookup(found=False, synced=None, plain=None, instrumental=False, source="none")
        result = self._payload_to_lookup(best_payload)
        if result is None:
            return LyricsLookup(found=False, synced=None, plain=None, instrumental=False, source="none")
        return result

    @staticmethod
    def _rank_candidate(
        candidate: Mapping[str, Any],
        artist: str,
        title: str,
        album: str,
    ) -> Optional[Tuple[int, float, int]]:
        """Score one LRCLIB search result and reject weak matches."""
        candidate_title = candidate.get("trackName")
        candidate_artist = candidate.get("artistName")
        candidate_album = candidate.get("albumName")
        if not isinstance(candidate_title, str) or not candidate_title:
            return None
        title_score = text_similarity(title, candidate_title)
        artist_score = text_similarity(artist, candidate_artist) if isinstance(candidate_artist, str) else 0.0
        album_score = text_similarity(album, candidate_album) if isinstance(candidate_album, str) else 0.0
        if title_score < 0.55:
            return None
        if artist and artist_score < 0.25:
            return None
        combined = (0.72 * title_score) + (0.20 * artist_score) + (0.08 * album_score)
        if combined < 0.55:
            return None
        synced_value = candidate.get("syncedLyrics")
        plain_value = candidate.get("plainLyrics")
        has_synced = 1 if isinstance(synced_value, str) and synced_value.strip() else 0
        has_plain = 1 if isinstance(plain_value, str) and plain_value.strip() else 0
        instrumental = 1 if candidate.get("instrumental") is True else 0
        return (has_synced, combined, max(has_plain, instrumental))

    @staticmethod
    def _payload_to_lookup(payload: Mapping[str, Any]) -> Optional[LyricsLookup]:
        """Convert an LRCLIB payload into normalized lyric fields."""
        instrumental = payload.get("instrumental") is True
        if instrumental:
            return LyricsLookup(found=True, synced=None, plain=None, instrumental=True, source="lrclib")
        synced = normalize_lrc(payload.get("syncedLyrics"))
        plain = normalize_plain_lyrics(payload.get("plainLyrics"))
        if synced is None and plain is None:
            return None
        return LyricsLookup(found=True, synced=synced, plain=plain, instrumental=False, source="lrclib")


class CoverClient:
    """Fetch, score, download, and render album covers from free services."""

    def __init__(self, session: requests.Session) -> None:
        self._session = session
        self._musicbrainz_limiter = RateLimiter(MUSICBRAINZ_MIN_INTERVAL, jitter=0.18)
        # iTunes throttles aggressively: pace requests and back off on 403 so a
        # long run never stalls on 20s timeouts.
        self._itunes_limiter = RateLimiter(ITUNES_MIN_INTERVAL, jitter=0.25)
        self._itunes_blocked_until = 0.0

    def fetch(self, artist: str, album: str) -> Optional[FetchedCover]:
        """Find the best artwork for an album, trying iTunes before MusicBrainz."""
        artist_query = clean_artist_for_query(artist)
        primary_album = clean_album_for_query(album, artist)
        if not primary_album:
            primary_album = clean_display_name(album)
        fallback_album = aggressive_album_query(primary_album)
        album_queries: List[str] = []
        for candidate in (primary_album, fallback_album):
            if candidate and candidate not in album_queries:
                album_queries.append(candidate)
        for query_album in album_queries:
            artwork_url = self._itunes_artwork_url(artist_query, query_album, primary_album)
            if artwork_url:
                raw = self._download_image(artwork_url)
                if raw is not None:
                    try:
                        rendered = render_cover(raw)
                    except ImageProcessingError as exc:
                        log("iTunes artwork could not be processed: {0}".format(exc), LOG_WARNING)
                    else:
                        return FetchedCover(data=rendered, source="itunes")
        for query_album in album_queries:
            cover_data = self._musicbrainz_cover(artist_query, query_album, primary_album)
            if cover_data is not None:
                return FetchedCover(data=cover_data, source="musicbrainz")
        return None

    def fetch_artist(self, artist: str) -> Optional[FetchedCover]:
        """Find artwork for a virtual album using only its artist name."""
        artist_query = clean_artist_for_query(artist) or artist.strip()
        if not artist_query:
            return None
        artwork_url = self._itunes_artist_artwork_url(artist_query)
        if artwork_url:
            raw = self._download_image(artwork_url)
            if raw is not None:
                try:
                    rendered = render_cover(raw)
                except ImageProcessingError as exc:
                    log("iTunes artist artwork could not be processed: {0}".format(exc), LOG_WARNING)
                else:
                    return FetchedCover(data=rendered, source="itunes")
        cover_data = self._musicbrainz_artist_cover(artist_query)
        if cover_data is not None:
            return FetchedCover(data=cover_data, source="musicbrainz")
        return None

    def _itunes_search(self, term: str) -> List[Mapping[str, Any]]:
        """Run a throttled iTunes album search and return its object results."""
        if not term:
            return []
        if time.monotonic() < self._itunes_blocked_until:
            return []
        params = {
            "term": term,
            "entity": "album",
            "media": "music",
            "limit": 25,
            "country": "US",
        }
        self._itunes_limiter.wait()
        try:
            response = self._session.get(
                ITUNES_SEARCH_URL,
                params=params,
                headers={"User-Agent": BROWSER_USER_AGENT, "Accept": "application/json"},
                timeout=10,
            )
        except requests.RequestException as exc:
            log("iTunes search failed: {0}".format(exc), LOG_WARNING)
            return []
        if response.status_code == 403:
            self._itunes_blocked_until = time.monotonic() + ITUNES_BACKOFF_SECONDS
            log(
                "iTunes rate limit hit; pausing iTunes lookups for {0:.0f}s".format(ITUNES_BACKOFF_SECONDS),
                LOG_WARNING,
            )
            return []
        if response.status_code != 200:
            log("iTunes search returned HTTP {0}".format(response.status_code), LOG_WARNING)
            return []
        try:
            payload = response.json()
        except ValueError:
            log("iTunes search returned invalid JSON", LOG_WARNING)
            return []
        if not isinstance(payload, dict):
            return []
        results = payload.get("results")
        if not isinstance(results, list):
            return []
        return [result for result in results if isinstance(result, dict)]

    def _itunes_artist_artwork_url(self, artist: str) -> Optional[str]:
        """Pick the best artwork from an artist-only iTunes album search."""
        results = self._itunes_search(artist)
        best_url: Optional[str] = None
        best_score = -1.0
        for result in results:
            result_artist = result.get("artistName")
            artwork = result.get("artworkUrl100") or result.get("artworkUrl60")
            if not isinstance(artwork, str) or not artwork:
                continue
            artist_score = text_similarity(artist, result_artist) if isinstance(result_artist, str) else 0.0
            if artist_score > best_score:
                best_score = artist_score
                best_url = artwork
                log(
                    "iTunes artist candidate for {0}: {1} (score {2:.2f})".format(
                        artist,
                        result.get("collectionName", ""),
                        artist_score,
                    ),
                    LOG_DEBUG,
                )
        if best_url is None:
            return None
        best_url = re.sub(r"\d+x\d+bb", "1200x1200bb", best_url, flags=re.IGNORECASE)
        if best_url.startswith("http://"):
            best_url = "https://" + best_url[len("http://") :]
        return best_url

    def _musicbrainz_artist_cover(self, artist: str) -> Optional[bytes]:
        """Search MusicBrainz by artist only and try Cover Art Archive."""
        if not artist:
            return None
        params = {
            "query": 'artist:"{0}"'.format(_lucene_escape(artist)),
            "fmt": "json",
            "limit": 10,
        }
        self._musicbrainz_limiter.wait()
        try:
            response = self._session.get(
                MUSICBRAINZ_RELEASE_URL,
                params=params,
                headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
                timeout=REQUEST_TIMEOUT,
            )
        except requests.RequestException as exc:
            log("MusicBrainz artist search failed: {0}".format(exc), LOG_WARNING)
            return None
        if response.status_code != 200:
            log("MusicBrainz artist search returned HTTP {0}".format(response.status_code), LOG_WARNING)
            return None
        try:
            payload = response.json()
        except ValueError:
            log("MusicBrainz artist search returned invalid JSON", LOG_WARNING)
            return None
        if not isinstance(payload, dict):
            return None
        releases = payload.get("releases")
        if not isinstance(releases, list):
            return None
        candidates: List[Tuple[float, str]] = []
        for release in releases:
            if not isinstance(release, dict):
                continue
            release_id = release.get("id")
            if not isinstance(release_id, str):
                continue
            release_artist = _musicbrainz_artist(release)
            artist_score = text_similarity(artist, release_artist)
            if release_artist and artist_score < 0.20:
                continue
            raw_mb_score = release.get("score", 0)
            try:
                mb_score = float(raw_mb_score)
            except (TypeError, ValueError):
                mb_score = 0.0
            combined = (0.30 * artist_score) + (0.70 * (mb_score / 100.0))
            candidates.append((combined, release_id))
        candidates.sort(key=lambda candidate: candidate[0], reverse=True)
        for _score, release_id in candidates[:5]:
            cover_data = self._coverart_archive_cover(release_id)
            if cover_data is not None:
                return cover_data
        return None

    def _itunes_artwork_url(self, artist: str, query_album: str, primary_album: str) -> Optional[str]:
        """Search iTunes and return the best matching high-resolution artwork URL."""
        term = " ".join(part for part in (artist, query_album) if part)
        results = self._itunes_search(term)
        best_url: Optional[str] = None
        best_score = 0.0
        for result in results:
            if not isinstance(result, dict):
                continue
            collection_name = result.get("collectionName")
            result_artist = result.get("artistName")
            if not isinstance(collection_name, str) or not collection_name:
                continue
            clean_collection = re.sub(r"\s+-\s+(?:EP|Single)$", "", collection_name, flags=re.IGNORECASE)
            album_score = max(
                text_similarity(primary_album, collection_name),
                text_similarity(query_album, collection_name),
                text_similarity(primary_album, clean_collection),
                text_similarity(query_album, clean_collection),
            )
            artist_score = text_similarity(artist, result_artist) if isinstance(result_artist, str) else 0.0
            if album_score < 0.50:
                continue
            if artist and artist_score < 0.20 and album_score < 0.82:
                continue
            combined = (0.78 * album_score) + (0.22 * artist_score) if artist else album_score
            if combined < 0.55:
                continue
            artwork = result.get("artworkUrl100") or result.get("artworkUrl60")
            if not isinstance(artwork, str) or not artwork:
                continue
            if combined > best_score:
                best_score = combined
                best_url = artwork
                log(
                    "iTunes candidate for {0} - {1}: {2} (score {3:.2f})".format(
                        artist,
                        query_album,
                        collection_name,
                        combined,
                    ),
                    LOG_DEBUG,
                )
        if best_url is None:
            return None
        best_url = re.sub(r"\d+x\d+bb", "1200x1200bb", best_url, flags=re.IGNORECASE)
        if best_url.startswith("http://"):
            best_url = "https://" + best_url[len("http://") :]
        return best_url

    def _musicbrainz_cover(self, artist: str, query_album: str, primary_album: str) -> Optional[bytes]:
        """Query MusicBrainz, then try Cover Art Archive for the best release."""
        query_parts = ['release:"{0}"'.format(_lucene_escape(query_album))]
        if artist:
            query_parts.append('artist:"{0}"'.format(_lucene_escape(artist)))
        params = {
            "query": " AND ".join(query_parts),
            "fmt": "json",
            "limit": 10,
        }
        self._musicbrainz_limiter.wait()
        try:
            response = self._session.get(
                MUSICBRAINZ_RELEASE_URL,
                params=params,
                headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
                timeout=REQUEST_TIMEOUT,
            )
        except requests.RequestException as exc:
            log("MusicBrainz search failed: {0}".format(exc), LOG_WARNING)
            return None
        if response.status_code != 200:
            log("MusicBrainz search returned HTTP {0}".format(response.status_code), LOG_WARNING)
            return None
        try:
            payload = response.json()
        except ValueError:
            log("MusicBrainz returned invalid JSON", LOG_WARNING)
            return None
        if not isinstance(payload, dict):
            return None
        releases = payload.get("releases")
        if not isinstance(releases, list):
            return None
        best_release: Optional[Mapping[str, Any]] = None
        best_score = 0.0
        for release in releases:
            if not isinstance(release, dict):
                continue
            release_id = release.get("id")
            release_title = release.get("title")
            if not isinstance(release_id, str) or not isinstance(release_title, str):
                continue
            album_score = max(
                text_similarity(primary_album, release_title),
                text_similarity(query_album, release_title),
            )
            release_artist = _musicbrainz_artist(release)
            artist_score = text_similarity(artist, release_artist) if artist else 0.0
            raw_mb_score = release.get("score", 0)
            try:
                mb_score = float(raw_mb_score)
            except (TypeError, ValueError):
                mb_score = 0.0
            combined = (0.55 * (mb_score / 100.0)) + (0.30 * album_score) + (0.15 * artist_score)
            if album_score < 0.45:
                continue
            if artist and artist_score < 0.15 and album_score < 0.75:
                continue
            if combined < 0.50:
                continue
            if combined > best_score:
                best_score = combined
                best_release = release
        if best_release is None:
            return None
        release_id = best_release.get("id")
        if not isinstance(release_id, str):
            return None
        log(
            "MusicBrainz candidate for {0} - {1}: {2} (score {3:.2f})".format(
                artist,
                query_album,
                best_release.get("title", ""),
                best_score,
            ),
            LOG_DEBUG,
        )
        return self._coverart_archive_cover(release_id)

    def _coverart_archive_cover(self, release_id: str) -> Optional[bytes]:
        """Download front cover art directly or from the release JSON metadata."""
        front_url = "{0}/{1}/front-1200".format(COVERART_RELEASE_URL, release_id)
        raw = self._download_image(front_url)
        if raw is not None:
            try:
                return render_cover(raw)
            except ImageProcessingError as exc:
                log("Cover Art Archive front image could not be processed: {0}".format(exc), LOG_WARNING)
        metadata_url = "{0}/{1}".format(COVERART_RELEASE_URL, release_id)
        try:
            response = self._session.get(
                metadata_url,
                headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
                timeout=REQUEST_TIMEOUT,
            )
        except requests.RequestException as exc:
            log("Cover Art Archive metadata request failed: {0}".format(exc), LOG_WARNING)
            return None
        if response.status_code != 200:
            return None
        try:
            payload = response.json()
        except ValueError:
            return None
        if not isinstance(payload, dict):
            return None
        images = payload.get("images")
        if not isinstance(images, list):
            return None
        ordered_images: List[Mapping[str, Any]] = []
        for image in images:
            if isinstance(image, dict):
                ordered_images.append(image)
        ordered_images.sort(key=lambda image: 0 if image.get("front") is True else 1)
        for image in ordered_images:
            image_url = image.get("image")
            if not isinstance(image_url, str) or not image_url:
                continue
            raw = self._download_image(image_url)
            if raw is None:
                continue
            try:
                return render_cover(raw)
            except ImageProcessingError as exc:
                log("Cover Art Archive image could not be processed: {0}".format(exc), LOG_WARNING)
        return None

    def _download_image(self, url: str) -> Optional[bytes]:
        """Download an image with the shared session and a strict size cap."""
        if not url.lower().startswith(("http://", "https://")):
            return None
        try:
            response = self._session.get(
                url,
                headers={"User-Agent": BROWSER_USER_AGENT, "Accept": "image/*, */*"},
                timeout=REQUEST_TIMEOUT,
                allow_redirects=True,
            )
        except requests.RequestException as exc:
            log("image download failed: {0}".format(exc), LOG_DEBUG)
            return None
        if response.status_code != 200:
            log("image download returned HTTP {0}: {1}".format(response.status_code, url), LOG_DEBUG)
            return None
        content = response.content
        if not content:
            return None
        if len(content) > MAX_IMAGE_BYTES:
            log("image is larger than the {0} byte limit".format(MAX_IMAGE_BYTES), LOG_WARNING)
            return None
        return content


def _lucene_escape(value: str) -> str:
    """Escape quotes and backslashes in a MusicBrainz Lucene term."""
    return value.replace("\\", "\\\\").replace('"', '\\"')


def _musicbrainz_artist(release: Mapping[str, Any]) -> str:
    """Join the names in a MusicBrainz artist-credit list."""
    credits = release.get("artist-credit")
    if not isinstance(credits, list):
        return ""
    names: List[str] = []
    for credit in credits:
        if not isinstance(credit, dict):
            continue
        name = credit.get("name")
        if isinstance(name, str) and name:
            names.append(name)
            continue
        artist = credit.get("artist")
        if isinstance(artist, dict):
            nested_name = artist.get("name")
            if isinstance(nested_name, str) and nested_name:
                names.append(nested_name)
    return " ".join(names)


def render_cover(raw: bytes) -> bytes:
    """Validate, crop, resize, and encode downloaded artwork as a 500px JPEG."""
    try:
        with Image.open(io.BytesIO(raw)) as source:
            source.load()
            if source.width < 32 or source.height < 32:
                raise ImageProcessingError("image is too small ({0}x{1})".format(source.width, source.height))
            image = ImageOps.exif_transpose(source)
            has_alpha = image.mode in ("RGBA", "LA") or (
                image.mode == "P" and "transparency" in image.info
            )
            if has_alpha:
                rgba = image.convert("RGBA")
                background = Image.new("RGB", rgba.size, (255, 255, 255))
                background.paste(rgba, mask=rgba.getchannel("A"))
                image = background
            else:
                image = image.convert("RGB")
            fitted = ImageOps.fit(
                image,
                (COVER_SIZE, COVER_SIZE),
                method=Image.Resampling.LANCZOS,
                centering=(0.5, 0.5),
            )
            output = io.BytesIO()
            fitted.save(
                output,
                format="JPEG",
                quality=JPEG_QUALITY,
                optimize=True,
                progressive=True,
            )
            encoded = output.getvalue()
            if not encoded:
                raise ImageProcessingError("JPEG encoder returned no data")
            return encoded
    except ImageProcessingError:
        raise
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError) as exc:
        raise ImageProcessingError("invalid or unreadable image: {0}".format(exc)) from exc


def _count_lyrics_status(stats: SyncStats, status: str) -> None:
    """Increment the counter matching a stored lyrics status."""
    if status == "synced":
        stats.lyrics_synced += 1
    elif status == "plain":
        stats.lyrics_plain += 1
    elif status == "instrumental":
        stats.lyrics_instrumental += 1
    else:
        stats.lyrics_missing += 1


def _lyrics_status(entry: Mapping[str, Any]) -> str:
    """Classify an existing lyrics entry for summary accounting."""
    if entry.get("instrumental") is True:
        return "instrumental"
    synced = entry.get("syncedLyrics")
    if isinstance(synced, str) and synced.strip():
        return "synced"
    plain = entry.get("plainLyrics")
    if isinstance(plain, str) and plain.strip():
        return "plain"
    return "missing"


def process_album_cover(
    album: Album,
    catalog: Dict[str, Any],
    cover_client: CoverClient,
    args: argparse.Namespace,
    stats: SyncStats,
    timestamp: str,
) -> bool:
    """Ensure one album has cover art and an up-to-date catalog entry."""
    albums = catalog.get("albums")
    if not isinstance(albums, dict):
        raise CatalogError("catalog albums field is not an object")
    raw_existing = albums.get(album.folder_id)
    existing = raw_existing if isinstance(raw_existing, dict) else None
    display_artist = clean_display_name(album.artist) or "Unknown Artist"
    if album.virtual:
        display_album = display_artist
    else:
        display_album = clean_display_name(album.name) or "Unknown Album"
    cover_rel = "assets/covers/{0}.jpg".format(album.folder_id)
    cover_path = REPO_ROOT / COVERS_REL_DIR / "{0}.jpg".format(album.folder_id)
    cover_exists = cover_path.is_file()
    source = ""
    if existing is not None:
        raw_source = existing.get("source")
        if isinstance(raw_source, str):
            source = raw_source
    existing_updated = existing.get("updated_at") if existing is not None else None
    updated_at = existing_updated if isinstance(existing_updated, str) else ""
    downloaded = False
    planned_write = False

    can_reuse = cover_exists and not args.force
    if can_reuse:
        stats.covers_cached += 1
        if not source:
            source = "cache"
        log(
            "[cover] {0} - {1} -> cached ({2})".format(display_artist, display_album, _display_size(cover_path)),
            LOG_DEBUG,
        )
    else:
        fetched: Optional[FetchedCover] = None
        try:
            if album.virtual:
                fetched = cover_client.fetch_artist(display_artist)
            else:
                fetched = cover_client.fetch(display_artist, display_album)
        except (MetadataServiceError, ReaperHubError, requests.RequestException) as exc:
            log("cover lookup failed for {0} - {1}: {2}".format(display_artist, display_album, exc), LOG_WARNING)
        except Exception as exc:
            log(
                "unexpected cover lookup failure for {0} - {1}: {2}".format(
                    display_artist,
                    display_album,
                    exc,
                ),
                LOG_WARNING,
            )
            if args.verbose:
                traceback.print_exc()
        if fetched is not None:
            write_ok = True
            if not args.dry_run:
                try:
                    _atomic_write_bytes(cover_path, fetched.data)
                    stats.files_changed += 1
                except OSError as exc:
                    write_ok = False
                    log("could not write cover {0}: {1}".format(cover_path, exc), LOG_WARNING)
            else:
                stats.planned_files_changed += 1
                planned_write = True
            if write_ok:
                downloaded = True
                source = fetched.source
                updated_at = timestamp
                stats.covers_downloaded += 1
                log(
                    "[cover] {0} - {1} -> {2} (500x500, {3:.1f} KB){4}".format(
                        display_artist,
                        display_album,
                        source,
                        len(fetched.data) / 1024.0,
                        " [dry-run]" if args.dry_run else "",
                    )
                )
            elif cover_exists:
                stats.covers_cached += 1
                if not source:
                    source = "cache"
            else:
                stats.covers_missing += 1
                if not source:
                    source = "none"
                if album.virtual:
                    return False
        elif cover_exists:
            stats.covers_cached += 1
            if not source:
                source = "cache"
            log(
                "[cover] {0} - {1} -> kept existing cover after lookup miss".format(
                    display_artist,
                    display_album,
                ),
                LOG_WARNING,
            )
        else:
            stats.covers_missing += 1
            if not source:
                source = "none"
            log(
                "[cover] {0} - {1} -> not found (generative fallback in web app)".format(
                    display_artist,
                    display_album,
                )
            )
            if album.virtual:
                return False

    if not source:
        source = "none"
    existing_virtual = existing is not None and existing.get("virtual") is True
    metadata_changed = (
        existing is None
        or existing.get("artist") != display_artist
        or existing.get("album") != display_album
        or existing.get("cover") != cover_rel
        or existing.get("tracks") != len(album.tracks)
        or existing.get("source") != source
        or existing_virtual != album.virtual
    )
    if downloaded or metadata_changed or not updated_at:
        updated_at = timestamp
    desired: Dict[str, Any] = {
        "artist": display_artist,
        "album": display_album,
        "cover": cover_rel,
        "tracks": len(album.tracks),
    }
    if album.virtual:
        desired["virtual"] = True
    desired["source"] = source
    desired["updated_at"] = updated_at
    entry_changed = existing != desired
    if entry_changed:
        albums[album.folder_id] = desired
    return downloaded or planned_write or entry_changed


def _display_size(path: Path) -> str:
    """Return a compact human-readable file size."""
    try:
        size = path.stat().st_size
    except OSError:
        return "size unknown"
    if size < 1024:
        return "{0} B".format(size)
    if size < 1024 * 1024:
        return "{0:.1f} KB".format(size / 1024.0)
    return "{0:.1f} MB".format(size / (1024.0 * 1024.0))


def process_track_lyrics(
    track: Track,
    album: Album,
    catalog: Dict[str, Any],
    lyrics_client: LyricsClient,
    args: argparse.Namespace,
    stats: SyncStats,
    timestamp: str,
) -> bool:
    """Ensure one track has a lyrics entry, skipping cached entries when allowed."""
    lyrics = catalog.get("lyrics")
    if not isinstance(lyrics, dict):
        raise CatalogError("catalog lyrics field is not an object")
    raw_existing = lyrics.get(track.file_id)
    existing = raw_existing if isinstance(raw_existing, dict) else None
    stats.lyrics_seen += 1
    if existing is not None and not args.force:
        stats.lyrics_cached += 1
        _count_lyrics_status(stats, _lyrics_status(existing))
        log(
            "lyrics cached for {0}".format(track.name),
            LOG_DEBUG,
        )
        return False
    if album.virtual:
        title, parsed_artist = parse_flat_name(track.name)
        artist = parsed_artist or album.artist
        album_title = album.name
    else:
        title, artist, album_title = parse_track_metadata(track.name, album.artist, album.name)
    try:
        lookup = lyrics_client.lookup(artist, title, album_title)
    except (MetadataServiceError, requests.RequestException) as exc:
        stats.lyrics_errors += 1
        log(
            "lyrics lookup failed for {0} - {1}: {2}".format(artist, title, exc),
            LOG_WARNING,
        )
        return False
    except Exception as exc:
        stats.lyrics_errors += 1
        log(
            "unexpected lyrics lookup failure for {0} - {1}: {2}".format(artist, title, exc),
            LOG_WARNING,
        )
        if args.verbose:
            traceback.print_exc()
        return False
    if lookup.instrumental:
        status = "instrumental"
    elif lookup.synced:
        status = "synced"
    elif lookup.plain:
        status = "plain"
    else:
        status = "missing"
    _count_lyrics_status(stats, status)
    if status == "missing":
        log("[lyrics] {0} - {1} -> not found (recorded)".format(artist, title))
    else:
        log("[lyrics] {0} - {1} -> {2}".format(artist, title, status), LOG_DEBUG)
    desired = {
        "track": title,
        "artist": artist,
        "album": album_title,
        "syncedLyrics": lookup.synced,
        "plainLyrics": lookup.plain,
        "instrumental": lookup.instrumental,
        "source": lookup.source,
        "updated_at": timestamp,
    }
    if existing != desired:
        lyrics[track.file_id] = desired
        return True
    return False


def sync_metadata(
    albums: Sequence[Album],
    catalog: Dict[str, Any],
    session: requests.Session,
    args: argparse.Namespace,
    stats: SyncStats,
    timestamp: str,
) -> bool:
    """Run cover and lyrics enrichment, returning whether anything changed."""
    changes = False
    stats.albums_seen = len(albums)
    stats.virtual_albums = sum(1 for album in albums if album.virtual)
    if args.dry_run:
        log("dry-run: skipping cover and lyrics downloads")
        return False
    covers_enabled = not args.only_lyrics
    lyrics_enabled = not args.only_covers
    cover_client = CoverClient(session) if covers_enabled else None
    lyrics_client = LyricsClient(session) if lyrics_enabled else None

    # Checkpoint progress to disk so an interrupted long run still leaves a
    # usable catalog (the app reads this file directly).
    checkpoint_every = 5
    pending_checkpoint = 0

    def checkpoint() -> None:
        nonlocal pending_checkpoint
        if args.dry_run:
            pending_checkpoint = 0
            return
        try:
            write_catalog(CATALOG_PATH, catalog, utc_now_iso())
        except Exception as exc:  # pragma: no cover - best effort
            log("checkpoint failed: {0}".format(exc), LOG_WARNING)
        pending_checkpoint = 0

    if covers_enabled and cover_client is not None:
        total = len(albums)
        for index, album in enumerate(albums, start=1):
            progress(
                index,
                total,
                "{0} - {1}".format(clean_display_name(album.artist), clean_display_name(album.name)),
            )
            try:
                if process_album_cover(album, catalog, cover_client, args, stats, timestamp):
                    changes = True
            except Exception as exc:
                log(
                    "album {0} - {1} failed: {2}".format(album.artist, album.name, exc),
                    LOG_WARNING,
                )
                if args.verbose:
                    traceback.print_exc()
            pending_checkpoint += 1
            if pending_checkpoint >= checkpoint_every:
                checkpoint()
        checkpoint()
        finish_progress()

    if lyrics_enabled and lyrics_client is not None:
        total_tracks = sum(len(album.tracks) for album in albums)
        process_total = total_tracks
        if args.max_tracks is not None:
            process_total = min(total_tracks, args.max_tracks)
        processed = 0
        limit_reached = False
        for album in albums:
            if limit_reached:
                break
            for track in album.tracks:
                if args.max_tracks is not None and processed >= args.max_tracks:
                    limit_reached = True
                    break
                processed += 1
                progress(
                    processed,
                    max(1, process_total),
                    "lyrics {0} - {1}".format(
                        clean_display_name(album.artist),
                        os.path.splitext(track.name)[0],
                    ),
                )
                try:
                    if process_track_lyrics(
                        track,
                        album,
                        catalog,
                        lyrics_client,
                        args,
                        stats,
                        timestamp,
                    ):
                        changes = True
                except Exception as exc:
                    log(
                        "track {0} failed: {1}".format(track.name, exc),
                        LOG_WARNING,
                    )
                    if args.verbose:
                        traceback.print_exc()
                pending_checkpoint += 1
                if pending_checkpoint >= 50:
                    checkpoint()
        checkpoint()
        finish_progress()
        if limit_reached:
            log("track limit reached; remaining lyrics were not processed")
    return changes


@dataclass
class GitOutcome:
    """Result of the optional git workflow."""

    attempted: bool = False
    committed: bool = False
    pushed: bool = False
    error: Optional[str] = None


def _run_git(repo_root: Path, arguments: Sequence[str]) -> subprocess.CompletedProcess:
    """Run git in the repository without a shell."""
    return subprocess.run(
        ["git", "-C", str(repo_root)] + list(arguments),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )


def _git_output(completed: subprocess.CompletedProcess) -> str:
    """Combine git stdout and stderr into one trimmed diagnostic string."""
    pieces = []
    if completed.stdout:
        pieces.append(completed.stdout.strip())
    if completed.stderr:
        pieces.append(completed.stderr.strip())
    return "\n".join(piece for piece in pieces if piece)


def _manual_push_command(repo_root: Path, args: argparse.Namespace) -> str:
    """Build a copy-pasteable manual push command for the warning."""
    pieces = ['git -C "{0}" push'.format(repo_root)]
    if args.git_remote and args.git_branch:
        pieces.extend([args.git_remote, args.git_branch])
    elif args.git_remote:
        pieces.append(args.git_remote)
    elif args.git_branch:
        pieces.extend(["origin", args.git_branch])
    return " ".join(pieces)


def run_git_automation(repo_root: Path, args: argparse.Namespace) -> GitOutcome:
    """Stage only generated ReaperHub files, commit, and push."""
    outcome = GitOutcome(attempted=True)
    covers_dir = repo_root / COVERS_REL_DIR
    staging_paths = ["--", "assets/covers", "data/catalog_meta.json"]
    try:
        add_result = _run_git(repo_root, ["add"] + staging_paths)
        if add_result.returncode != 0 and not covers_dir.exists():
            log("assets/covers does not exist; staging the catalog only", LOG_DEBUG)
            add_result = _run_git(repo_root, ["add", "--", "data/catalog_meta.json"])
        if add_result.returncode != 0:
            outcome.error = "git add failed: {0}".format(_git_output(add_result))
            log(outcome.error, LOG_WARNING)
            return outcome
        status_result = _run_git(
            repo_root,
            ["status", "--porcelain", "--", "assets/covers", "data/catalog_meta.json"],
        )
        if status_result.returncode != 0:
            outcome.error = "git status failed: {0}".format(_git_output(status_result))
            log(outcome.error, LOG_WARNING)
            return outcome
        if not status_result.stdout.strip():
            log("git reports no changes to commit", LOG_DEBUG)
            return outcome
        commit_message = "chore(reapify): sync covers and lyrics {0}".format(local_date_string())
        commit_result = _run_git(repo_root, ["commit", "-m", commit_message])
        if commit_result.returncode != 0:
            outcome.error = "git commit failed: {0}".format(_git_output(commit_result))
            log(outcome.error, LOG_WARNING)
            log("the files are written; commit manually after fixing the git issue", LOG_WARNING)
            return outcome
        outcome.committed = True
        push_arguments = ["push"]
        if args.git_remote and args.git_branch:
            push_arguments.extend([args.git_remote, args.git_branch])
        elif args.git_remote:
            push_arguments.append(args.git_remote)
        elif args.git_branch:
            push_arguments.extend(["origin", args.git_branch])
        push_result = _run_git(repo_root, push_arguments)
        if push_result.returncode != 0:
            outcome.error = "git push failed: {0}".format(_git_output(push_result))
            log(outcome.error, LOG_WARNING)
            log("the commit was created locally but was not pushed", LOG_WARNING)
            log("run this manually from the repository:", LOG_WARNING)
            log('  {0}'.format(_manual_push_command(repo_root, args)), LOG_WARNING)
            return outcome
        outcome.pushed = True
        return outcome
    except FileNotFoundError:
        outcome.error = "git is not installed or is not available on PATH"
        log(outcome.error, LOG_WARNING)
        log("the generated files are written and ready to commit manually", LOG_WARNING)
        return outcome
    except OSError as exc:
        outcome.error = "could not run git: {0}".format(exc)
        log(outcome.error, LOG_WARNING)
        return outcome


def print_summary(stats: SyncStats, elapsed: float, dry_run: bool) -> None:
    """Print a plain-text summary table."""
    finish_progress()
    log("")
    log(_paint("ReaperHub sync summary", _Ansi.BOLD + _Ansi.CYAN))
    log("-" * 46)
    rows: List[Tuple[str, str]] = [
        ("Albums seen", str(stats.albums_seen)),
        ("Virtual albums", str(stats.virtual_albums)),
        ("Covers downloaded", str(stats.covers_downloaded)),
        ("Covers cached", str(stats.covers_cached)),
        ("Covers missing", str(stats.covers_missing)),
        ("Lyrics checked", str(stats.lyrics_seen)),
        (
            "Lyrics found",
            "{0} (synced {1}, plain {2})".format(
                stats.lyrics_synced + stats.lyrics_plain,
                stats.lyrics_synced,
                stats.lyrics_plain,
            ),
        ),
        ("Lyrics instrumental", str(stats.lyrics_instrumental)),
        ("Lyrics missing", str(stats.lyrics_missing)),
        ("Lyrics cached", str(stats.lyrics_cached)),
        ("Lyrics errors", str(stats.lyrics_errors)),
        (
            "Files changed",
            (
                "0 (dry-run, {0} planned)".format(stats.planned_files_changed)
                if dry_run
                else str(stats.files_changed)
            ),
        ),
        ("Pushed", "yes" if stats.pushed else "no"),
        ("Elapsed", format_elapsed(elapsed)),
    ]
    for label, value in rows:
        log("{0:<22}{1}".format(label, value))


def main() -> int:
    """Program entry point."""
    started = time.monotonic()
    args = parse_args()
    configure_output(args.verbose, args.quiet)
    if args.self_check:
        return 0 if run_self_check() else 1
    stats = SyncStats()
    session: Optional[requests.Session] = None
    exit_code = 0
    try:
        api_key = args.api_key or os.environ.get("REAPERHUB_API_KEY") or GOOGLE_API_KEY
        root_folder_id = (
            args.root_folder_id
            or os.environ.get("REAPERHUB_ROOT_FOLDER_ID")
            or ROOT_FOLDER_ID
        )
        if not api_key or not api_key.strip():
            raise ReaperHubError("a Google API key is required")
        if not root_folder_id or not root_folder_id.strip():
            raise ReaperHubError("a Google Drive root folder id is required")
        api_key = api_key.strip()
        root_folder_id = root_folder_id.strip()
        log(
            "repository root: {0}".format(REPO_ROOT),
            LOG_DEBUG,
        )
        if args.dry_run:
            log("dry-run mode: discovery only; no downloads, writes, or git")
        if args.only_covers:
            log("mode: covers only")
        elif args.only_lyrics:
            log("mode: lyrics only")
        catalog = load_catalog(CATALOG_PATH)
        session = build_session()
        drive = DriveClient(session, api_key)
        artists = discover_library(drive, root_folder_id)
        albums = select_albums(artists, args.album_limit)
        virtual_count = sum(1 for album in albums if album.virtual)
        log(
            "discovered {0} artists, {1} albums{2}, and {3} tracks".format(
                len(artists),
                len(albums),
                " ({0} virtual)".format(virtual_count) if virtual_count else "",
                sum(len(album.tracks) for album in albums),
            )
        )
        timestamp = utc_now_iso()
        changed = sync_metadata(albums, catalog, session, args, stats, timestamp)
        catalog_written = False
        if changed or args.force:
            if args.dry_run:
                stats.planned_files_changed += 1
                log("dry-run: catalog would be updated")
            else:
                write_catalog(CATALOG_PATH, catalog, timestamp)
                catalog_written = True
                stats.files_changed += 1
        else:
            log("no changes")
        if (catalog_written or stats.files_changed > 0) and not args.dry_run:
            if args.no_git:
                log("git automation disabled by --no-git", LOG_DEBUG)
            else:
                git_outcome = run_git_automation(REPO_ROOT, args)
                stats.pushed = git_outcome.pushed
                if git_outcome.error:
                    exit_code = 1
        elapsed = time.monotonic() - started
        print_summary(stats, elapsed, args.dry_run)
        return exit_code
    except KeyboardInterrupt:
        log("interrupted by user", LOG_WARNING)
        # sync_metadata() mutates the catalog in place, so whatever finished is
        # still in memory. Persist it rather than throwing the work away.
        if "catalog" in locals() and not args.dry_run:
            try:
                write_catalog(CATALOG_PATH, catalog, utc_now_iso())
                album_count = len(catalog.get("albums", {}))
                lyric_count = len(catalog.get("lyrics", {}))
                log(
                    "partial catalog saved: {0} albums, {1} lyric entries".format(
                        album_count, lyric_count
                    ),
                    LOG_WARNING,
                )
                log("re-run to resume where this stopped", LOG_WARNING)
            except Exception as exc:  # pragma: no cover - best effort only
                log("could not save partial catalog: {0}".format(exc), LOG_ERROR)
        return 130
    except (ReaperHubError, requests.RequestException) as exc:
        log(str(exc), LOG_ERROR)
        return 1
    except OSError as exc:
        log("file or operating-system error: {0}".format(exc), LOG_ERROR)
        if args.verbose:
            traceback.print_exc()
        return 1
    except Exception as exc:
        log("unexpected failure: {0}".format(exc), LOG_ERROR)
        if args.verbose:
            traceback.print_exc()
        return 1
    finally:
        finish_progress()
        if session is not None:
            session.close()


if __name__ == "__main__":
    sys.exit(main())
