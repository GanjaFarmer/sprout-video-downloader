import "./logger.js";

function stableTrialIntentValue(value) {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  return '';
}

function hashTrialIntentKey(input) {
  const text = String(input || 'download');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function collectTrialIntentParts(value, parts = []) {
  if (!value || parts.length >= 8) return parts;
  if (typeof value === 'string') {
    parts.push(value);
    return parts;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 4)) collectTrialIntentParts(item, parts);
    return parts;
  }
  if (typeof value !== 'object') return parts;
  const keys = [
    'assetKey', 'downloadIntentId', 'videoId', 'id', 'postId', 'mediaId', 'itemId',
    'url', 'downloadUrl', 'videoUrl', 'src', 'permalink', 'pageUrl', 'title', 'filename', 'fileName',
  ];
  for (const key of keys) {
    const part = stableTrialIntentValue(value[key]);
    if (part) parts.push(part);
    if (parts.length >= 8) return parts;
  }
  for (const key of ['asset', 'videoInfo', 'embedInfo', 'selectedFormat', 'format', 'playlistVideo']) {
    if (value[key]) collectTrialIntentParts(value[key], parts);
    if (parts.length >= 8) return parts;
  }
  return parts;
}

// Authorization is never cached or shared between executions: every execution builds a fresh
// context (with its own downloadIntentId) and calls the auth boundary. assetKey only describes
// the asset; it must never be used as a client-side authorization grant.
function buildTrialDownloadAccessContext(...sources) {
  const parts = [];
  for (const source of sources) collectTrialIntentParts(source, parts);
  const rawKey = parts.filter(Boolean).join('|').slice(0, 1000) || ('download|' + Date.now());
  const assetKey = 'asset:' + hashTrialIntentKey(rawKey);
  return {
    downloadIntentId: 'intent:' + assetKey + ':' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2, 8),
    assetKey,
    operationType: 'download',
    metadata: { source: 'extension-background' },
    // The detector's provider name (videoInfo / embedInfo .platform) for the download funnel's source
    // field; Auth maps it to a slug and the site's own player to "native". Never sent to /trial/*.
    downloadSource:
      sources
        .map((s) => (s && typeof s === 'object' ? s.platform || s.videoInfo?.platform || s.video?.platform || s.embedInfo?.platform : null))
        .find((value) => typeof value === 'string' && value.trim()) || null,
  };
}

async function ensureTrialDownloadAccess(...sources) {
  const context = buildTrialDownloadAccessContext(...sources);
  if (globalThis.Auth?.ensureDownloadAccess) {
    return trialReservationTracker.holdAccess(await globalThis.Auth.ensureDownloadAccess(withTrialReservation(context)));
  }
  if (globalThis.Auth?.checkActivationStatus) {
    const status = await globalThis.Auth.checkActivationStatus();
    if (!status?.isActivated) throw new Error('Please sign in to continue.');
    return { ok: true, mode: status?.mode || null, remaining: status?.remaining ?? null, ...context };
  }
  throw new Error('Auth is not available.');
}
import "./auth.js";
import { createTrialReservationTracker, withTrialReservation } from './trial-reservation.js';
// Settles serp-auth trial reservations on Chrome's own download outcome (trial-reservation.js).
const trialReservationTracker = createTrialReservationTracker();
// trial:early-release:start
// Early-failure release (owner decision 2026-10-27). ensureTrialDownloadAccess() opens an
// access-scoped trial hold that the next Chrome file this extension creates settles. A download that
// failed or was cancelled before Chrome created any file used to keep that hold until the 3 h sweep.
// The access is remembered per queue id; when the registry marks the download failed or cancelled,
// the hold is linked to that id and settled through settleApp(), which releases at once only while
// the hold has no Chrome file. A hold that has a file is still decided by Chrome (success-only
// charging, one charge per file). The link is made only at that moment, so the worker-restart
// recovery of open holds is unchanged.
const TRIAL_EARLY_RELEASE_MAX = 200;
const trialAccessByDownloadId = new Map();
function rememberTrialAccess(downloadId, access) {
  if (downloadId == null || downloadId === '' || !access || typeof access !== 'object') return;
  const key = String(downloadId);
  trialAccessByDownloadId.delete(key);
  trialAccessByDownloadId.set(key, access);
  while (trialAccessByDownloadId.size > TRIAL_EARLY_RELEASE_MAX) trialAccessByDownloadId.delete(trialAccessByDownloadId.keys().next().value);
}
function releaseTrialAccessWithoutFile(access, appId, outcome) {
  try {
    if (access && typeof access === 'object' && trialReservationTracker.linkAccess(access, appId)) {
      void trialReservationTracker.settleApp(appId, outcome === 'cancelled' ? 'cancelled' : 'failed');
    }
  } catch (_) {}
}
function releaseTrialHoldWithoutFile(downloadId, outcome) {
  if (downloadId == null || downloadId === '') return;
  const key = String(downloadId);
  const access = trialAccessByDownloadId.get(key);
  if (!access) return;
  trialAccessByDownloadId.delete(key);
  releaseTrialAccessWithoutFile(access, 'trial-release:' + key, outcome);
}
// An access that never reached the queue (registration or routing failed after Auth answered).
function releaseUnqueuedTrialAccess(access) {
  if (!access || typeof access !== 'object') return;
  releaseTrialAccessWithoutFile(access, 'trial-release:unqueued:' + (access.downloadIntentId || access.reservationId || Date.now().toString(36)), 'failed');
}
function observeTrialEarlyRelease(registry) {
  if (!registry || registry.__trialEarlyReleaseObserved) return registry;
  for (const [method, outcome] of [['markFailed', 'failed'], ['markCancelled', 'cancelled']]) {
    const original = registry[method];
    if (typeof original !== 'function') continue;
    registry[method] = function markWithTrialEarlyRelease(downloadId, ...rest) {
      const result = original.call(this, downloadId, ...rest);
      releaseTrialHoldWithoutFile(downloadId, outcome);
      return result;
    };
  }
  registry.__trialEarlyReleaseObserved = true;
  return registry;
}
// trial:early-release:end
import "./site-config.js";
import { DownloadTaskRegistry, ActiveDownloadError, ACTIVE_DOWNLOAD_ERROR, MISSING_ASSET_KEY_ERROR } from "./download-manager/download-task-registry.js";

// Ensure auth messages (auth/check, etc) are handled even if popup opens before any download starts.
try {
  if (!globalThis.__serpAuthListenerInstalled) {
    globalThis.__serpAuthListenerInstalled = true;
    globalThis.Auth?.registerAuthMessageListener?.();
  }
} catch (_) {}

// Browser-compatible SproutVideo downloader
console.log(" SproutVideo downloader background script starting...");

// Import IndexedDB helper functions
import { set, get, remove } from "./indexed-db.js";

// Download management
let activeDownloads = 0;
let downloadCancelled = false;
let activeDownloadIds = new Set(); // Track actual Chrome download IDs
let maxConcurrentDownloads = 3; // default; can be overridden via storage or settings
const downloadTaskRegistry = new DownloadTaskRegistry({ maxConcurrent: maxConcurrentDownloads });
observeTrialEarlyRelease(downloadTaskRegistry);

// Offscreen document management
let offscreenCreated = false;

// Global download progress tracking
let currentDownloadProgress = {
  percentage: 0,
  status: "",
  speed: "",
};

const chromeDownloadContexts = new Map();
const activeDownloadContextsById = new Map();

// Download Manager global state (storage-backed)
const DM_STORAGE_KEY = 'downloadManagerGlobalState';
const DM_STORAGE_THROTTLE_MS = 400;
const __dmLastStorageSync = new Map();

function canSyncDownloadState() {
  try { return typeof chrome !== 'undefined' && chrome?.storage?.local; } catch (_) { return false; }
}

function deepClone(value) {
  if (value === null || value === undefined) return value;
  try { if (typeof structuredClone === 'function') return structuredClone(value); } catch (_) {}
  try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
}

// Attempt to read SproutVideo player data directly from any frame in the tab
async function tryExtractSproutPlayerDataFromFrames(tabId, expectedVideoId = null) {
  const extractionFunc = (expectedId) => {
    const base64Patterns = [
      /(?:(?:var|const|let)\s+|(?:window\.)?)(?:dat|playerInfo|videoInfo)\s*=\s*["']([A-Za-z0-9+/_=-]+)["']/,
      /"(?:dat|playerInfo|videoInfo)"\s*:\s*"([A-Za-z0-9+/_=-]+)"/,
      /'(?:dat|playerInfo|videoInfo)'\s*:\s*'([A-Za-z0-9+/_=-]+)'/,
    ];

    const decodePlayerData = (value) => {
      if (!value) return null;
      if (typeof value === "object") return value;
      if (typeof value !== "string") return null;
      try {
        const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
        return JSON.parse(atob(normalized));
      } catch (_) {
        return null;
      }
    };

    const matchesExpected = (obj) =>
      !!obj && typeof obj === "object" && (!expectedId || obj.videoUid === expectedId);

    try {
      const scripts = Array.from(document.querySelectorAll("script"));
      for (const script of scripts) {
        const content = (script && (script.textContent || script.innerHTML)) || "";
        for (const pattern of base64Patterns) {
          const match = content.match(pattern);
          if (!match) continue;
          const decoded = decodePlayerData(match[1]);
          if (matchesExpected(decoded)) {
            return { ok: true, playerData: decoded };
          }
        }
      }

      for (const key of ["dat", "playerInfo", "videoInfo"]) {
        const decoded = decodePlayerData((window && window[key]) || null);
        if (matchesExpected(decoded)) {
          return { ok: true, playerData: decoded };
        }
      }
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }

    return { ok: false };
  };

  const runExtraction = async (world) => {
    const target = { tabId, allFrames: true };
    const details = {
      target,
      func: extractionFunc,
      args: [expectedVideoId],
    };
    if (world) details.world = world;
    return chrome.scripting.executeScript(details);
  };

  try {
    let results = null;
    try {
      results = await runExtraction("MAIN");
    } catch (_) {
      results = await runExtraction();
    }

    const entries = Array.isArray(results) ? results : [];
    for (const entry of entries) {
      const val = entry && entry.result;
      if (val && val.ok && val.playerData) {
        return val.playerData;
      }
    }
  } catch (e) {
    console.debug(' Frame player data extraction unavailable:', e?.message || e);
  }
  return null;
}

async function tryExtractAllSproutPlayerDataFromFrames(tabId, expectedVideoId = null) {
  const extractionFunc = (expectedId) => {
    const base64Patterns = [
      /(?:(?:var|const|let)\s+|(?:window\.)?)(?:dat|playerInfo|videoInfo)\s*=\s*["']([A-Za-z0-9+/_=-]+)["']/,
      /"(?:dat|playerInfo|videoInfo)"\s*:\s*"([A-Za-z0-9+/_=-]+)"/,
      /'(?:dat|playerInfo|videoInfo)'\s*:\s*'([A-Za-z0-9+/_=-]+)'/,
    ];

    const decodePlayerData = (value) => {
      if (!value) return null;
      if (typeof value === "object") return value;
      if (typeof value !== "string") return null;
      try {
        const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
        return JSON.parse(atob(normalized));
      } catch (_) {
        return null;
      }
    };

    const matchesExpected = (obj) =>
      !!obj && typeof obj === "object" && (!expectedId || obj.videoUid === expectedId);

    const candidates = [];
    const seen = new Set();
    const pushCandidate = (obj) => {
      if (!matchesExpected(obj)) return;
      const videoUid = String(obj.videoUid || "");
      const dedupeKey = videoUid || JSON.stringify(obj);
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      candidates.push(obj);
    };

    try {
      const scripts = Array.from(document.querySelectorAll("script"));
      for (const script of scripts) {
        const content = (script && (script.textContent || script.innerHTML)) || "";
        for (const pattern of base64Patterns) {
          const match = content.match(pattern);
          if (!match) continue;
          pushCandidate(decodePlayerData(match[1]));
        }
      }

      for (const key of ["dat", "playerInfo", "videoInfo"]) {
        pushCandidate(decodePlayerData((window && window[key]) || null));
      }
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }

    if (!candidates.length) return { ok: false };

    const videoEl = document.querySelector("video[aria-label], video");
    return {
      ok: true,
      players: candidates,
      frameUrl: location.href,
      frameTitle: document.title || "",
      ariaLabel: videoEl?.getAttribute?.("aria-label") || null,
    };
  };

  const runExtraction = async (world) => {
    const target = { tabId, allFrames: true };
    const details = {
      target,
      func: extractionFunc,
      args: [expectedVideoId],
    };
    if (world) details.world = world;
    return chrome.scripting.executeScript(details);
  };

  try {
    let results = null;
    try {
      results = await runExtraction("MAIN");
    } catch (_) {
      results = await runExtraction();
    }

    const deduped = new Map();
    for (const entry of Array.isArray(results) ? results : []) {
      const val = entry?.result;
      if (!val?.ok || !Array.isArray(val.players)) continue;
      for (const playerData of val.players) {
        if (!playerData || typeof playerData !== "object") continue;
        const videoUid = String(playerData.videoUid || "");
        const dedupeKey = videoUid || `${val.frameUrl || ""}:${val.frameTitle || ""}`;
        if (deduped.has(dedupeKey)) continue;
        deduped.set(dedupeKey, {
          playerData,
          frameUrl: val.frameUrl || null,
          frameTitle: val.frameTitle || null,
          ariaLabel: val.ariaLabel || null,
        });
      }
    }

    return Array.from(deduped.values());
  } catch (e) {
    console.debug(" Frame player data extraction unavailable:", e?.message || e);
    return [];
  }
}

async function tryExtractSproutPlaylistSelectionsFromFrames(tabId) {
  const extractionFunc = () => {
    try {
      if (!Array.isArray(window.videos) || !window.videos.length) {
        return { ok: false };
      }

      const qs = typeof window.qs === "string" ? window.qs : "";
      const currentIndex = Number(window.PL?.currentVideo ?? 0);
      const anchors = Array.from(document.querySelectorAll('a[id^="pl-"]'));
      const items = anchors
        .map((anchor) => {
          const match = String(anchor.id || "").match(/^pl-(\d+)-([a-f0-9]+)/i);
          if (!match) return null;
          const index = Number(match[1]);
          const id = String(match[2] || "");
          const source = window.videos[index] || {};
          const title =
            anchor.querySelector(".title")?.textContent?.trim() ||
            anchor.textContent?.trim() ||
            `Video ${index + 1}`;
          const thumbnail =
            anchor.querySelector("img")?.getAttribute("src") ||
            anchor.querySelector("img")?.src ||
            null;
          const st = source?.st || null;
          return {
            index,
            id,
            title,
            thumbnail,
            st,
            embedUrl: st ? `https://videos.sproutvideo.com/embed/${id}/${st}?${qs}` : null,
          };
        })
        .filter(Boolean);

      if (!items.length) {
        return { ok: false };
      }

      const currentItem =
        items.find((item) => item.index === currentIndex) ||
        items[0] ||
        null;
      const playerWindow = document.getElementById("player")?.contentWindow || null;
      const entries = playerWindow?.performance?.getEntriesByType
        ? playerWindow.performance.getEntriesByType("resource").map((entry) => entry.name)
        : [];
      const lastVideoRequestIndex =
        currentItem?.id
          ? entries.reduce(
              (foundIndex, name, index) =>
                name.includes(`/vi/${currentItem.id}/`) ? index : foundIndex,
              -1
            )
          : -1;
      const scopedEntries = lastVideoRequestIndex >= 0 ? entries.slice(lastVideoRequestIndex) : entries;
      const currentVideoRequestUrl =
        currentItem?.id
          ? entries
              .slice()
              .reverse()
              .find((name) => name.includes(`/vi/${currentItem.id}/`)) || null
          : null;
      const currentKeyUrls = scopedEntries.filter((name) => /\.key(\?|$)/i.test(name));
      const currentSegmentUrls = scopedEntries.filter((name) => /_\d+\.(ts|m4s|mp4)(\?|$)/i.test(name));
      let currentManifestUrl =
        scopedEntries
          .slice()
          .reverse()
          .find((name) => /\/video\/index\.m3u8\?/i.test(name)) || null;
      if (!currentManifestUrl) {
        const qualityManifestUrl =
          scopedEntries
            .slice()
            .reverse()
            .find((name) => /\/video\/\d+\.m3u8\?/i.test(name)) || null;
        if (qualityManifestUrl) {
          currentManifestUrl = qualityManifestUrl.replace(
            /\/video\/\d+\.m3u8\?/i,
            "/video/index.m3u8?"
          );
        }
      }

      return {
        ok: true,
        playlistUid: typeof window.playlistUid === "string" ? window.playlistUid : null,
        currentIndex: Number.isFinite(currentIndex) ? currentIndex : 0,
        frameUrl: location.href,
        currentManifestUrl,
        currentVideoRequestUrl,
        currentKeyUrls,
        currentSegmentUrls,
        items,
      };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  };

  const runExtraction = async (world) => {
    const target = { tabId, allFrames: true };
    const details = { target, func: extractionFunc };
    if (world) details.world = world;
    return chrome.scripting.executeScript(details);
  };

  try {
    let results = null;
    try {
      results = await runExtraction("MAIN");
    } catch (_) {
      results = await runExtraction();
    }

    const playlists = [];
    for (const entry of Array.isArray(results) ? results : []) {
      const val = entry?.result;
      if (!val?.ok || !Array.isArray(val.items) || !val.items.length) continue;
      playlists.push({
        playlistUid: val.playlistUid || null,
        currentIndex: val.currentIndex || 0,
        frameUrl: val.frameUrl || null,
        currentManifestUrl: val.currentManifestUrl || null,
        currentVideoRequestUrl: val.currentVideoRequestUrl || null,
        currentKeyUrls: Array.isArray(val.currentKeyUrls) ? val.currentKeyUrls : [],
        currentSegmentUrls: Array.isArray(val.currentSegmentUrls) ? val.currentSegmentUrls : [],
        items: val.items,
      });
    }
    return playlists;
  } catch (error) {
    console.debug(" Playlist extraction unavailable:", error?.message || error);
    return [];
  }
}

function resolvePlaylistSelectionForRequest(playlists, request = {}, sender = {}) {
  const list = Array.isArray(playlists) ? playlists : [];
  if (!list.length) return null;

  const senderUrl = String(sender?.url || "");
  const requestVideoId = String(request?.videoId || "");

  const scopedPlaylist =
    list.find((playlist) =>
      playlist?.items?.some((item) => senderUrl && item?.id && senderUrl.includes(item.id))
    ) ||
    list.find((playlist) =>
      playlist?.items?.some((item) => requestVideoId && item?.id === requestVideoId)
    ) ||
    null;

  const pickCurrentItem = (playlist) =>
    playlist?.items?.find((item) => item.index === playlist.currentIndex) ||
    playlist?.items?.[0] ||
    null;

  if (scopedPlaylist) {
    return {
      playlist: scopedPlaylist,
      currentItem: pickCurrentItem(scopedPlaylist),
    };
  }

  const firstPlaylist = list[0] || null;
  return firstPlaylist
    ? {
        playlist: firstPlaylist,
        currentItem: pickCurrentItem(firstPlaylist),
      }
    : null;
}

function buildVideoInfoFromPlayerData(playerData, videoId) {
  if (!playerData || typeof playerData !== 'object') throw new Error('Invalid player data');
  if (videoId && playerData.videoUid && playerData.videoUid !== videoId) {
    throw new Error(`Video ID mismatch: expected ${videoId}, got ${playerData.videoUid}`);
  }
  const resolvedId = videoId || playerData.videoUid || '';
  const videoInfo = {
    id: resolvedId,
    title: playerData.title || `SproutVideo ${resolvedId}`,
    description: null,
    duration: playerData.duration || null,
    thumbnail: playerData.posterframe_url || null,
    formats: [],
  };
  // HLS
  if (playerData.hls && playerData.signatures) {
    const manifestQuery = buildPolicyQuery(playerData, 'm');
    const fragmentQuery = buildPolicyQuery(playerData, 't');
    const keyQuery = buildPolicyQuery(playerData, 'k');
    const hlsUrl = `https://${playerData.base}.videos.sproutvideo.com/${playerData.s3_user_hash}/${playerData.s3_video_hash}/video/index.m3u8`;
    const authenticatedUrl = `${hlsUrl}?${manifestQuery}`;
    videoInfo.formats.push({
      format_id: 'hls',
      url: authenticatedUrl,
      ext: 'mp4',
      protocol: 'm3u8_native',
      format_note: 'HLS (Authenticated)',
      quality: 1,
      _fragmentQuery: fragmentQuery,
      _keyQuery: keyQuery,
    });
  }
  // Direct downloads
  if (playerData.downloads) {
    for (const [formatId, formatUrl] of Object.entries(playerData.downloads)) {
      if (!formatUrl) continue;
      videoInfo.formats.push({
        format_id: String(formatId),
        url: formatUrl,
        ext: 'mp4',
        quality: formatId === 'source' ? 2 : formatId === 'uhd' ? 1 : 0,
        format_note: String(formatId).toUpperCase(),
      });
    }
  }
  // Sort formats preferring direct over HLS
  videoInfo.formats.sort((a, b) => {
    if (a.protocol === 'm3u8_native' && b.protocol !== 'm3u8_native') return 1;
    if (b.protocol === 'm3u8_native' && a.protocol !== 'm3u8_native') return -1;
    if ((a.quality || 0) !== (b.quality || 0)) return (b.quality || 0) - (a.quality || 0);
    if (a.height && b.height) return b.height - a.height;
    if (a.tbr && b.tbr) return b.tbr - a.tbr;
    return 0;
  });
  return videoInfo;
}

function annotateVideoInfo(videoInfo, frameMeta = {}) {
  if (!videoInfo || typeof videoInfo !== "object") return videoInfo;
  if (frameMeta.frameUrl) videoInfo.embedUrl = frameMeta.frameUrl;
  if (frameMeta.frameUrl) videoInfo.frameUrl = frameMeta.frameUrl;
  if (frameMeta.frameTitle && !videoInfo.title) videoInfo.title = frameMeta.frameTitle;
  if (frameMeta.ariaLabel && !videoInfo.title) videoInfo.title = frameMeta.ariaLabel;
  return videoInfo;
}

function createManifestVideoInfo(videoId, manifestUrl, metadata = {}) {
  if (!videoId || !manifestUrl) {
    throw new Error("Missing manifest video info");
  }

  return {
    id: videoId,
    title: metadata.title || `SproutVideo ${videoId}`,
    description: null,
    duration: metadata.duration || null,
    thumbnail: metadata.thumbnail || null,
    formats: [
      {
        format_id: "hls",
        url: manifestUrl,
        ext: "mp4",
        protocol: "m3u8_native",
        format_note: "HLS (Playlist)",
        quality: 1,
        _keyUrls: Array.isArray(metadata.keyUrls) ? metadata.keyUrls.filter(Boolean) : [],
        _segmentUrls: Array.isArray(metadata.segmentUrls) ? metadata.segmentUrls.filter(Boolean) : [],
      },
    ],
  };
}

function sanitizeDownloadState(raw) {
  const fallback = { downloads: {}, isCollapsed: false, lastUpdate: Date.now() };
  if (!raw || typeof raw !== 'object') return fallback;
  const out = { downloads: {}, isCollapsed: !!raw.isCollapsed, lastUpdate: raw.lastUpdate || Date.now() };
  try {
    const src = raw.downloads && typeof raw.downloads === 'object' ? raw.downloads : {};
    for (const [idRaw, info] of Object.entries(src)) {
      if (!info || typeof info !== 'object') continue;
      const id = String(idRaw);
      const statusText = typeof info.status === 'string' ? info.status : 'Downloading...';
      out.downloads[id] = {
        id,
        filename: info.filename || 'Video',
        progress: Number.isFinite(info.progress) ? Math.max(0, Math.min(100, info.progress)) : 0,
        status: statusText,
        downloaded: Number.isFinite(info.downloaded) ? Math.max(0, info.downloaded) : 0,
        total: Number.isFinite(info.total) ? Math.max(0, info.total) : 0,
        speed: typeof info.speed === 'string' ? info.speed : '',
        isCompleted: !!info.isCompleted,
        isCancelled: !!info.isCancelled,
        awaitingUserInteraction: !!info.awaitingUserInteraction,
        ...(typeof info.unit === 'string' && info.unit ? { unit: info.unit } : {}),
        completedAt: info.completedAt || null,
        lastUpdate: info.lastUpdate || raw.lastUpdate || Date.now(),
        startTime: info.startTime || Date.now(),
      };
      if (out.downloads[id].isCompleted || out.downloads[id].isCancelled) out.downloads[id].awaitingUserInteraction = false;
    }
  } catch (_) {}
  return out;
}

let __downloadStateCache = null;
let __downloadStateCachePromise = null;
async function getPersistedDownloadState(force = false) {
  if (!canSyncDownloadState()) { __downloadStateCache = __downloadStateCache || sanitizeDownloadState(null); return deepClone(__downloadStateCache); }
  if (!force && __downloadStateCache) return deepClone(__downloadStateCache);
  if (!force && __downloadStateCachePromise) return __downloadStateCachePromise;
  __downloadStateCachePromise = (async () => {
    try {
      const result = await chrome.storage.local.get([DM_STORAGE_KEY]);
      const sanitized = sanitizeDownloadState(result?.[DM_STORAGE_KEY]);
      __downloadStateCache = sanitized;
      return deepClone(sanitized);
    } catch (error) {
      const msg = (error && (error.message || String(error))) || '';
      const benign = /no sw|extension context invalid/i.test(msg);
      (benign ? console.debug : console.warn)(benign ? ' Download state read deferred...' : ' Failed to read download state:', error);
      const fallback = sanitizeDownloadState(null);
      __downloadStateCache = fallback;
      return deepClone(fallback);
    } finally {
      __downloadStateCachePromise = null;
    }
  })();
  return __downloadStateCachePromise;
}

async function persistDownloadState(next) {
  const sanitized = sanitizeDownloadState(next);
  __downloadStateCache = sanitized;
  if (!canSyncDownloadState()) return deepClone(sanitized);
  try { await chrome.storage.local.set({ [DM_STORAGE_KEY]: sanitized }); } catch (error) { console.warn(' Failed to persist download state:', error); }
  return deepClone(sanitized);
}

function pruneDownloadEntries(downloads, now = Date.now()) {
  if (!downloads || typeof downloads !== 'object') return {};
  const pruned = {};
  for (const [id, info] of Object.entries(downloads)) {
    if (!info || typeof info !== 'object') continue;
    const status = (info.status || '').toLowerCase();
    const isTerminal = info.isCompleted || info.isCancelled || status.includes('failed') || status.includes('error') || status.includes('interrupted');
    const last = info.completedAt || info.lastUpdate || now;
    const age = now - last;
    const grace = 5*60*1000; // 5 minutes
    if (isTerminal && age > grace && !info.awaitingUserInteraction) { __dmLastStorageSync.delete(String(id)); continue; }
    pruned[id] = info;
  }
  return pruned;
}

async function updateGlobalDownloadState(downloadId, payload = {}) {
  if (!downloadId || !canSyncDownloadState()) return;
  const id = String(downloadId);
  try {
    const now = Date.now();
    const state = await getPersistedDownloadState();
    let downloads = { ...state.downloads };
    const prev = downloads[id] || {};

    const awaiting = payload.awaitingUserInteraction !== undefined ? !!payload.awaitingUserInteraction : !!prev.awaitingUserInteraction;
    const nextProgress = typeof payload.progress === 'number' && Number.isFinite(payload.progress) ? Math.max(prev.progress || 0, payload.progress) : (prev.progress || 0);
    const statusText = payload.status || prev.status || 'Downloading...';
    const statusLower = statusText.toLowerCase();
    const downloaded = Number.isFinite(payload.downloaded) ? payload.downloaded : (prev.downloaded || 0);
    const total = Number.isFinite(payload.total) ? payload.total : (prev.total || 0);
    const speed = typeof payload.speed === 'string' ? payload.speed : (prev.speed || '');
    const isCancelled = payload.isCancelled !== undefined ? !!payload.isCancelled : (!!prev.isCancelled || statusLower.includes('cancelled') || statusLower.includes('canceled'));
    const requestedCompleted = payload.isCompleted !== undefined ? !!payload.isCompleted : null;
    const derivedCompleted = (!awaiting) && (requestedCompleted !== null ? requestedCompleted : (nextProgress >= 100 || statusLower.includes('completed')));
    const isCompleted = derivedCompleted && !isCancelled;
    const completedAt = isCompleted ? (payload.completedAt || prev.completedAt || now) : (prev.completedAt || null);
    const unit = typeof payload.unit === 'string' && payload.unit.trim().length > 0 ? payload.unit.trim() : (prev.unit || undefined);

    downloads[id] = {
      ...prev,
      id,
      filename: payload.filename || prev.filename || 'Video',
      progress: nextProgress,
      status: statusText,
      downloaded,
      total,
      speed,
      ...(unit ? { unit } : {}),
      isCompleted,
      isCancelled,
      awaitingUserInteraction: awaiting && !isCompleted && !isCancelled,
      completedAt: completedAt || undefined,
      lastUpdate: now,
      startTime: prev.startTime || payload.startTime || now,
    };

    if (isCompleted || isCancelled) downloads[id].awaitingUserInteraction = false;
    downloads = pruneDownloadEntries(downloads, now);
    await persistDownloadState({ ...state, downloads, lastUpdate: now });
  } catch (error) {
    console.warn(' Failed to update download state:', error?.message || error);
  }
}

async function removeGlobalDownloadStateEntry(downloadId) {
  if (!downloadId || !canSyncDownloadState()) return;
  const id = String(downloadId);
  try {
    const state = await getPersistedDownloadState();
    if (!state.downloads[id]) return;
    const downloads = { ...state.downloads };
    delete downloads[id];
    __dmLastStorageSync.delete(id);
    await persistDownloadState({ ...state, downloads, lastUpdate: Date.now() });
  } catch (error) {
    console.warn(' Failed to remove download state entry:', error?.message || error);
  }
}

function broadcastDownloadManagerMessage(message = {}) {
  try {
    chrome.tabs.query({}, (tabs) => {
      // If query itself errors, bail silently
      if (chrome.runtime.lastError) return;
      tabs.forEach((tab) => {
        if (!tab || typeof tab.id !== "number") return;
        try {
          chrome.tabs.sendMessage(tab.id, message, () => {
            // Access lastError to suppress "Receiving end does not exist" warnings
            void chrome.runtime.lastError;
          });
        } catch (_) {
          // Ignore send errors
        }
      });
    });
  } catch (_) {
    // Ignore broadcast errors
  }
}

// Initialize concurrency from storage (optional setting)
try {
  chrome.storage?.local?.get?.(['sproutMaxConcurrentDownloads'], (result) => {
    const v = Number(result?.sproutMaxConcurrentDownloads);
    if (Number.isFinite(v) && v > 0) {
      maxConcurrentDownloads = v;
      downloadTaskRegistry.maxConcurrent = v;
    }
  });
} catch (_) {}

function showDownloadManagerProgress({
  downloadId,
  filename,
  downloaded = 0,
  total = 0,
  progress = 0,
  status = "Downloading...",
  awaitingUserInteraction = false,
  unit,
}) {
  if (!downloadId) return;
  broadcastDownloadManagerMessage({
    action: "showDownloadProgress",
    downloadId: String(downloadId),
    filename: filename || "Video",
    downloaded: Number.isFinite(downloaded) ? downloaded : 0,
    total: Number.isFinite(total) ? total : 0,
    progress: Number.isFinite(progress) ? progress : 0,
    status,
    awaitingUserInteraction: !!awaitingUserInteraction,
    unit,
  });
}

function hideDownloadManagerProgress(downloadId) {
  if (!downloadId) return;
  const id = String(downloadId);
  broadcastDownloadManagerMessage({
    action: "hideDownloadProgress",
    downloadId: id,
  });
  try { removeGlobalDownloadStateEntry(id); } catch {}
}

function findActiveContextByFilename(fileName) {
  if (!fileName) return null;
  for (const ctx of activeDownloadContextsById.values()) {
    if (ctx && ctx.filename === fileName) return ctx;
  }
  return null;
}

// Send progress update to popup + download manager
function sendProgressUpdate(percentage, status, speed = "", extra = {}) {
  // Update global progress tracking
  currentDownloadProgress = {
    percentage: percentage,
    status: status,
    speed: speed,
  };

  const message = {
    type: "DOWNLOAD_PROGRESS",
    percentage: percentage,
    status: status,
    speed: speed,
  };

  chrome.runtime.sendMessage(message).catch(() => {});

  if (extra && extra.downloadId) {
    const id = String(extra.downloadId);
    activeDownloadContextsById.set(id, { ...extra });
    try { downloadTaskRegistry.updateProgress(id, { percentage, status, speed }); } catch (_) {}

    // Throttle storage syncs to reduce chatter
    try {
      const now = Date.now();
      const last = __dmLastStorageSync.get(id);
      const shouldSync = !last ||
        (now - last.time) >= DM_STORAGE_THROTTLE_MS ||
        Math.abs((percentage ?? 0) - (last.progress ?? 0)) >= 1 ||
        (Number(extra.downloaded||0) !== (last.downloaded ?? -1)) ||
        (Number(extra.total||0) !== (last.total ?? -1)) ||
        (String(status||'') !== (last.status || ''));
      if (shouldSync) {
        __dmLastStorageSync.set(id, {
          time: now,
          progress: Number(percentage)||0,
          downloaded: Number(extra.downloaded||0),
          total: Number(extra.total||0),
          status: String(status||''),
        });
        updateGlobalDownloadState(id, {
          filename: extra.filename,
          downloaded: Number(extra.downloaded||0),
          total: Number(extra.total||0),
          progress: Number(percentage)||0,
          status: status,
          awaitingUserInteraction: !!extra.awaitingUserInteraction,
          ...(typeof extra.unit === 'string' && extra.unit ? { unit: extra.unit } : {}),
        });
      }
    } catch (_) {}

    showDownloadManagerProgress({
      downloadId: id,
      filename: extra.filename,
      downloaded: extra.downloaded,
      total: extra.total,
      progress: percentage,
      status,
      awaitingUserInteraction: extra.awaitingUserInteraction,
      unit: extra.unit,
    });
  }
}

// Send download completion message to popup + manager
function sendDownloadComplete(status = "Download completed!", extra = {}) {
  currentDownloadProgress = {
    percentage: 100,
    status: status,
    speed: "",
  };
  chrome.runtime
    .sendMessage({
      type: "DOWNLOAD_COMPLETE",
      status: status,
    })
    .catch(() => {});

  if (extra && extra.downloadId) {
    const id = String(extra.downloadId);
    showDownloadManagerProgress({
      downloadId: id,
      filename: extra.filename,
      downloaded: extra.downloaded,
      total: extra.total,
      progress: 100,
      status,
    });
    try { downloadTaskRegistry.markCompleted(id); } catch {}
    try { __dmLastStorageSync.delete(id); } catch {}
    try { updateGlobalDownloadState(id, { filename: extra.filename, downloaded: extra.downloaded, total: extra.total, progress: 100, status, isCompleted: true, awaitingUserInteraction: false, ...(typeof extra.unit==='string'&&extra.unit?{unit:extra.unit}:{}) }); } catch {}
    activeDownloadContextsById.delete(extra.downloadId);
    setTimeout(() => {
      try { hideDownloadManagerProgress(id); } catch {}
      try { processDownloadQueue(); } catch {}
    }, 3500);
  }
}

// Send download error message to popup + manager
function sendDownloadError(error = "Download failed", extra = {}) {
  currentDownloadProgress = {
    percentage: extra?.progress ?? currentDownloadProgress?.percentage ?? 0,
    status: error,
    speed: "",
  };
  chrome.runtime
    .sendMessage({
      type: "DOWNLOAD_ERROR",
      error: error,
    })
    .catch(() => {});

  if (extra && extra.downloadId) {
    const id = String(extra.downloadId);
    const p = extra.progress ?? currentDownloadProgress.percentage ?? 0;
    showDownloadManagerProgress({
      downloadId: id,
      filename: extra.filename,
      downloaded: extra.downloaded,
      total: extra.total,
      progress: p,
      status: error,
    });
    try { __dmLastStorageSync.delete(id); } catch {}
    try { updateGlobalDownloadState(id, { filename: extra.filename, downloaded: extra.downloaded, total: extra.total, progress: p, status: String(error), isCompleted: false, isCancelled: false, awaitingUserInteraction: false, ...(typeof extra.unit==='string'&&extra.unit?{unit:extra.unit}:{}) }); } catch {}
    activeDownloadContextsById.delete(extra.downloadId);
    setTimeout(() => { try { hideDownloadManagerProgress(id); } catch {} try { processDownloadQueue(); } catch {} }, 3500);
  }
}

// Send download cancelled message to popup + manager
function sendDownloadCancelled(extra = {}) {
  currentDownloadProgress = {
    percentage: extra?.progress ?? currentDownloadProgress?.percentage ?? 0,
    status: extra?.status || "Cancelled",
    speed: "",
  };
  chrome.runtime
    .sendMessage({
      type: "DOWNLOAD_CANCELLED",
    })
    .catch(() => {});

  if (extra && extra.downloadId) {
    const id = String(extra.downloadId);
    const p = extra.progress ?? currentDownloadProgress.percentage ?? 0;
    showDownloadManagerProgress({
      downloadId: id,
      filename: extra.filename,
      downloaded: extra.downloaded,
      total: extra.total,
      progress: p,
      status: extra.status || "Cancelled",
    });
    try { __dmLastStorageSync.delete(id); } catch {}
    try { updateGlobalDownloadState(id, { filename: extra.filename, downloaded: extra.downloaded, total: extra.total, progress: p, status: extra.status || 'Cancelled', isCancelled: true, awaitingUserInteraction: false, ...(typeof extra.unit==='string'&&extra.unit?{unit:extra.unit}:{}) }); } catch {}
    activeDownloadContextsById.delete(extra.downloadId);
    setTimeout(() => { try { hideDownloadManagerProgress(id); } catch {} try { processDownloadQueue(); } catch {} }, 2000);
  }
}

// Create offscreen document for FastStream processing
async function createOffscreenDocument() {
  console.log("Checking for existing offscreen document...");
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });

  if (existingContexts.length > 0) {
    console.log("Offscreen document already exists.");
    offscreenCreated = true;
    return;
  }

  console.log("Creating new offscreen document...");
  await new Promise(async (resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.runtime.onMessage.removeListener(listener);
      reject(
        new Error("Offscreen document creation timed out after 30 seconds.")
      );
    }, 30000);

    const listener = (message) => {
      if (message.type === "FASTSTREAM_OFFSCREEN_READY") {
        clearTimeout(timeout);
        chrome.runtime.onMessage.removeListener(listener);
        offscreenCreated = true;
        console.log(" Offscreen document is ready.");
        resolve();
      } else if (message.type === "OFFSCREEN_ERROR") {
        clearTimeout(timeout);
        chrome.runtime.onMessage.removeListener(listener);
        console.error(" Offscreen document failed to load:", message.error);
        reject(new Error(`Offscreen document error: ${message.error.message}`));
      }
    };
    chrome.runtime.onMessage.addListener(listener);

    try {
      await chrome.offscreen.createDocument({
        url: "offscreen-faststream.html",
        reasons: ["WORKERS"],
        justification: "FastStream HLS2MP4 converter needs to run in a separate worker process.",
      });
      console.log("Offscreen document created, waiting for ready signal...");
    } catch (error) {
      if (error.message && error.message.includes("Only a single offscreen")) {
        clearTimeout(timeout);
        chrome.runtime.onMessage.removeListener(listener);
        offscreenCreated = true;
        console.log(" Offscreen document already exists - reusing existing instance");
        resolve();
        return;
      }
      clearTimeout(timeout);
      chrome.runtime.onMessage.removeListener(listener);
      console.error(" Failed to create offscreen document:", error);
      reject(error);
    }
  });
}

// Browser-compatible UUID generator
function generateUUID() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    var r = (Math.random() * 16) | 0,
      v = c == "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function generateDownloadManagerId() {
  return `sprout_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function deriveSproutInfoFromTabUrl(tabUrl) {
  const url = String(tabUrl || "");
  if (!url) return null;

  const playlistMatch = url.match(/videos\.sproutvideo\.com\/playlist\/([a-f0-9]+)\/([a-f0-9]+)/i);
  if (playlistMatch) {
    return {
      id: null,
      embedUrl: url,
      playlistUrl: url,
      url,
      isPlaylist: true,
      isSproutVideo: true,
    };
  }

  const embedMatch = url.match(/videos\.sproutvideo\.com\/embed\/([a-f0-9]{18})/i);
  if (embedMatch) {
    return {
      id: embedMatch[1].toLowerCase(),
      embedUrl: url,
      url,
      isSproutVideo: true,
    };
  }

  const vidsMatch = url.match(/[\w-]+\.vids\.io\/videos\/([a-f0-9]{18})/i);
  if (vidsMatch) {
    return {
      id: vidsMatch[1].toLowerCase(),
      embedUrl: url,
      url,
      isSproutVideo: true,
    };
  }

  return null;
}

// Every frame of the page runs content-enhanced.js, and a bare chrome.tabs.sendMessage resolves with whichever
// frame answers first. On a page that embeds Sprout next to any other iframe (analytics, consent, chat,
// partytown...), that frame's { data: null } could win the race, so detection failed at random with
// "No SproutVideo found on this page". Ask the preferred frame, then every frame, and keep the first Sprout
// answer (top frame first, then document order).
async function requestSproutInfoFromFrames(tabId, preferredFrameId = null) {
  const ask = async (frameId) => {
    try {
      const response = typeof frameId === "number"
        ? await chrome.tabs.sendMessage(tabId, { action: "getVideoInfo" }, { frameId })
        : await chrome.tabs.sendMessage(tabId, { action: "getVideoInfo" });
      const data = response && response.success ? response.data : null;
      return data && data.isSproutVideo ? data : null;
    } catch (_) {
      return null;
    }
  };

  if (typeof preferredFrameId === "number") {
    const preferred = await ask(preferredFrameId);
    if (preferred) return preferred;
  }

  let frameIds = [];
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => true,
    });
    frameIds = (Array.isArray(results) ? results : [])
      .map((entry) => entry && entry.frameId)
      .filter((id) => typeof id === "number" && id !== preferredFrameId);
  } catch (_) {}
  frameIds.sort((a, b) => (a === 0 ? -1 : b === 0 ? 1 : 0));

  if (!frameIds.length) return ask(null);
  const answers = await Promise.all(frameIds.map((id) => ask(id)));
  return answers.find(Boolean) || null;
}

// Store data in IndexedDB using the imported helper
async function storeInIndexedDB(key, data) {
  await set(key, data);
}

// Download queue processing (Vimeo-style, simplified)
async function startQueuedDownload(entry) {
  if (!entry) return;
  try {
    const videoInfo = entry.videoInfo?.sproutVideoInfo || null;
    const selectedFormatIndex = entry.videoInfo?.selectedFormatIndex ?? 0;
    if (!videoInfo) throw new Error('Missing video info for queued download');
    await downloadSproutVideo(videoInfo, selectedFormatIndex, { downloadId: entry.id });
  } catch (error) {
    try { downloadTaskRegistry.markFailed(entry.id, error?.message || String(error)); } catch {}
  }
}

async function processDownloadQueue() {
  try {
    const activeCount = downloadTaskRegistry.getActiveCount();
    const concurrency = Number.isFinite(downloadTaskRegistry.maxConcurrent) && downloadTaskRegistry.maxConcurrent > 0
      ? downloadTaskRegistry.maxConcurrent
      : maxConcurrentDownloads;
    if (activeCount >= concurrency) return;
    const slots = Math.max(0, concurrency - activeCount);
    const queued = downloadTaskRegistry.getQueuedEntries();
    const toStart = queued.slice(0, slots);
    for (const entry of toStart) {
      await startQueuedDownload(entry);
    }
  } catch (error) {
    console.warn(' Failed to process download queue:', error?.message || error);
  }
}

// Extract SproutVideo video information
// Accepts optional pageUrl to set request referrer for embed fetches (avoids 403 on referrer-locked embeds)
async function extractSproutVideoInfo(videoId, embedUrl = null, directVideoUrl = null, pageUrl = null) {
  console.log(" Extracting SproutVideo info for ID:", videoId);

  // Handle direct video URLs
  if (directVideoUrl) {
    console.log(" Using direct video URL:", directVideoUrl);
    return createDirectVideoInfo(videoId, directVideoUrl, embedUrl);
  }

  if (!videoId || (!/^[a-f0-9]{18}$/.test(videoId) && !videoId.startsWith('direct_'))) {
    throw new Error("Invalid SproutVideo ID format");
  }

  try {
    // Use provided embed URL or construct one
    const targetUrl = embedUrl || `https://videos.sproutvideo.com/embed/${videoId}`;
    console.log(" Fetching embed page from:", targetUrl);

    const response = await fetch(targetUrl, {
      method: 'GET',
      // Send cookies if any (some SproutVideo setups use session/cookie-based gating)
      credentials: 'include',
      // Use the actual page URL as referrer so domain-locked embeds don't 403
      // Browsers may reduce to origin based on policy, which is fine.
      ...(pageUrl ? { referrer: pageUrl, referrerPolicy: 'strict-origin-when-cross-origin' } : {}),
      mode: 'cors',
      redirect: 'follow',
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36",
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const htmlContent = await response.text();
    console.log(" Got embed page content");

    return parseSproutVideoEmbedPage(htmlContent, videoId);
  } catch (error) {
    console.error(" Failed to extract SproutVideo info:", error);
    throw error;
  }
}

// Create video info for direct video URLs
function createDirectVideoInfo(videoId, directVideoUrl, pageUrl) {
  console.log(" Creating direct video info");
  
  // Reject blob URLs - they can't be downloaded
  if (directVideoUrl.startsWith('blob:')) {
    throw new Error('Cannot download blob URLs - these are temporary client-side references');
  }
  
  // Extract filename from URL for title
  const urlParts = directVideoUrl.split('/');
  const filename = urlParts[urlParts.length - 1];
  const title = filename.replace(/\.[^/.]+$/, "").replace(/[-_]/g, " ") || `Direct Video ${videoId}`;
  
  const videoInfo = {
    id: videoId,
    title: title,
    description: null,
    duration: null,
    thumbnail: null,
    formats: [{
      format_id: 'direct',
      url: directVideoUrl,
      ext: 'mp4',
      quality: 1,
      format_note: 'Direct Download'
    }],
  };

  console.log(" Created direct video info:", videoInfo);
  return videoInfo;
}

// Build policy query parameters for authentication (based on yt-dlp)
function buildPolicyQuery(playerData, signatureKey) {
  if (!playerData.signatures || !playerData.signatures[signatureKey]) {
    return '';
  }
  
  const params = new URLSearchParams();
  const signature = playerData.signatures[signatureKey];
  
  // Add CloudFront signature parameters
  for (const [key, value] of Object.entries(signature)) {
    // Remove 'CloudFront-' prefix if present
    const cleanKey = key.replace(/^CloudFront-/, '');
    params.append(cleanKey, value);
  }
  
  // Add session ID
  if (playerData.sessionID) {
    params.append('sessionID', playerData.sessionID);
  }
  
  return params.toString();
}

// Parse SproutVideo embed page to extract video information
function parseSproutVideoEmbedPage(htmlContent, videoId) {
  console.log(" Parsing SproutVideo embed page for video data");
  
  // Try multiple patterns to find base64 encoded player data
  const patterns = [
    /(?:(?:var|const|let)\s+|(?:window\.)?)(?:dat|playerInfo|videoInfo)\s*=\s*["']([A-Za-z0-9+/_=-]+)["']/,
    /(?:(?:var|const|let)\s+|(?:window\.)?)(?:dat|playerInfo|videoInfo)\s*=\s*"([A-Za-z0-9+/_=-]+)"/,
    /(?:(?:var|const|let)\s+|(?:window\.)?)(?:dat|playerInfo|videoInfo)\s*=\s*'([A-Za-z0-9+/_=-]+)'/,
    /"(?:dat|playerInfo|videoInfo)"\s*:\s*"([A-Za-z0-9+/_=-]+)"/,
    /'(?:dat|playerInfo|videoInfo)'\s*:\s*'([A-Za-z0-9+/_=-]+)'/
  ];
  
  let playerDataMatch = null;
  let patternUsed = null;
  
  for (let i = 0; i < patterns.length; i++) {
    playerDataMatch = htmlContent.match(patterns[i]);
    if (playerDataMatch) {
      patternUsed = i + 1;
      console.log(` Found player data using pattern ${patternUsed}`);
      break;
    }
  }
  
  if (!playerDataMatch) {
    console.log(" Available variable names in page:", htmlContent.match(/(?:var|const|let)\s+(\w+)\s*=/g));
    throw new Error("Could not find player data in embed page");
  }
  
  let playerData;
  try {
    const base64Data = playerDataMatch[1];
    const normalizedBase64 = base64Data.replace(/-/g, "+").replace(/_/g, "/");
    const jsonString = atob(normalizedBase64);
    playerData = JSON.parse(jsonString);
    console.log(" Decoded player data:", playerData);
    console.log(" Player data downloads:", playerData.downloads);
    console.log(" Player data HLS:", playerData.hls);
    console.log(" Player data signatures:", playerData.signatures);
  } catch (error) {
    throw new Error("Failed to decode player data: " + error.message);
  }
  
  if (playerData.videoUid !== videoId) {
    throw new Error(`Video ID mismatch: expected ${videoId}, got ${playerData.videoUid}`);
  }

  const videoInfo = {
    id: videoId,
    title: playerData.title || `SproutVideo ${videoId}`,
    description: null,
    duration: playerData.duration || null,
    thumbnail: playerData.posterframe_url || null,
    formats: [],
  };

  // Extract HLS formats if available (with authentication)
  if (playerData.hls && playerData.signatures) {
    // Build authentication query parameters like the original yt-dlp code
    const manifestQuery = buildPolicyQuery(playerData, 'm');
    const fragmentQuery = buildPolicyQuery(playerData, 't'); // For segments
    const keyQuery = buildPolicyQuery(playerData, 'k'); // For encryption keys
    
    const hlsUrl = `https://${playerData.base}.videos.sproutvideo.com/${playerData.s3_user_hash}/${playerData.s3_video_hash}/video/index.m3u8`;
    const authenticatedUrl = `${hlsUrl}?${manifestQuery}`;
    
    const hlsFormat = {
      format_id: 'hls',
      url: authenticatedUrl,
      ext: 'mp4',
      protocol: 'm3u8_native',
      format_note: 'HLS (Authenticated)',
      quality: 1,
      // Store authentication queries for segment processing
      _fragmentQuery: fragmentQuery,
      _keyQuery: keyQuery
    };
    videoInfo.formats.push(hlsFormat);
  }

  // Extract direct download formats
  if (playerData.downloads) {
    for (const [formatId, formatUrl] of Object.entries(playerData.downloads)) {
      if (!formatUrl) continue;
      
      const format = {
        format_id: formatId,
        url: formatUrl,
        ext: 'mp4',
        quality: formatId === 'source' ? 2 : formatId === 'uhd' ? 1 : 0,
        format_note: formatId.toUpperCase()
      };
      
      videoInfo.formats.push(format);
    }
  }

  // Sort formats by quality (highest first), prioritizing direct downloads over HLS
  videoInfo.formats.sort((a, b) => {
    // Prioritize direct downloads over HLS streams
    if (a.protocol === 'm3u8_native' && b.protocol !== 'm3u8_native') {
      return 1; // b comes first (non-HLS preferred)
    }
    if (b.protocol === 'm3u8_native' && a.protocol !== 'm3u8_native') {
      return -1; // a comes first (non-HLS preferred)
    }
    
    // Then prioritize by quality flag
    if (a.quality !== b.quality) {
      return (b.quality || 0) - (a.quality || 0);
    }
    // Then by resolution
    if (a.height && b.height) {
      return b.height - a.height;
    }
    // Then by bitrate
    if (a.tbr && b.tbr) {
      return b.tbr - a.tbr;
    }
    return 0;
  });

  // If only HLS formats are available, show a warning
  if (videoInfo.formats.length > 0 && videoInfo.formats.every(f => f.protocol === 'm3u8_native')) {
    console.warn(" Only HLS streams available - direct download may not work properly");
  }

  console.log(" Parsed video info:", videoInfo);
  return videoInfo;
}

// Get file extension from URL
function getFileExtension(url) {
  if (!url) return null;

  const match = url.match(/\.([a-zA-Z0-9]+)(?:\?|$)/);
  if (match) {
    const ext = match[1].toLowerCase();
    return ext === "mov" ? "mp4" : ext;
  }
  return null;
}

// Check if URL is an HLS stream
function isHLSStream(url) {
  return url.includes('.m3u8') || url.includes('index.m3u8');
}

function hexToUint8Array(hex) {
  const clean = String(hex || "").replace(/^0x/i, "").replace(/[^a-fA-F0-9]/g, "");
  if (!clean) return new Uint8Array(0);
  const normalized = clean.length % 2 === 0 ? clean : `0${clean}`;
  const out = new Uint8Array(normalized.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(normalized.substring(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function deriveAes128Iv(sequenceNumber, explicitIvHex) {
  const explicit = hexToUint8Array(explicitIvHex);
  if (explicit.length === 16) return explicit;

  const iv = new Uint8Array(16);
  let seq = BigInt(Number.isFinite(sequenceNumber) ? sequenceNumber : 0);
  if (seq < 0) seq = 0n;
  for (let i = 15; i >= 0; i -= 1) {
    iv[i] = Number(seq & 0xffn);
    seq >>= 8n;
  }
  return iv;
}

async function fetchAes128KeyBytes(keyUrl) {
  const response = await fetch(keyUrl, { credentials: "include" });
  if (!response.ok) {
    throw new Error(`Failed to fetch AES key: HTTP ${response.status}`);
  }
  const keyBytes = new Uint8Array(await response.arrayBuffer());
  if (keyBytes.length !== 16) {
    throw new Error(`Invalid AES-128 key length: ${keyBytes.length}`);
  }
  return keyBytes;
}

async function decryptAes128Segment(segmentBuffer, keyBytes, ivBytes) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-CBC" },
    false,
    ["decrypt"]
  );
  return crypto.subtle.decrypt(
    { name: "AES-CBC", iv: ivBytes },
    cryptoKey,
    segmentBuffer
  );
}

// Process HLS stream by finding the best quality MP4 segment
async function processHLSStream(hlsUrl, fileName, format = null, context = {}) {
  console.log(` Processing HLS stream: ${hlsUrl}`);
  context = { ...context };
  if (!context.downloadId) {
    context.downloadId = generateDownloadManagerId();
  }
  if (!context.filename) {
    context.filename = fileName;
  }
  sendProgressUpdate(0, "Processing video stream...", "", context);

  try {
    // Fetch the master playlist
    const response = await fetch(hlsUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch HLS playlist: ${response.status}`);
    }

    const playlistContent = await response.text();
    console.log(" HLS Playlist content:", playlistContent);

    // Look for alternative formats or direct video URLs in the playlist
    const lines = playlistContent.split('\n');
    let bestVideoUrl = null;
    
    // Look for MP4 URLs or highest quality stream
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      
      // Look for direct MP4 references
      if (line.includes('.mp4')) {
        bestVideoUrl = line.startsWith('http') ? line : new URL(line, hlsUrl).href;
        console.log(` Found direct MP4 URL: ${bestVideoUrl}`);
        break;
      }
      
      // Look for highest quality stream reference
      if (line.includes('RESOLUTION=') && i + 1 < lines.length) {
        const nextLine = lines[i + 1].trim();
        if (nextLine && !nextLine.startsWith('#')) {
          bestVideoUrl = nextLine.startsWith('http') ? nextLine : new URL(nextLine, hlsUrl).href;
        console.log(` Found quality stream: ${bestVideoUrl}`);
        }
      }
    }

    // Parse the playlist to find the best quality stream
    const streams = [];
    
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      
      // Look for stream info lines
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const resolutionMatch = line.match(/RESOLUTION=(\d+)x(\d+)/);
        const bandwidthMatch = line.match(/BANDWIDTH=(\d+)/);
        
        if (resolutionMatch && bandwidthMatch && i + 1 < lines.length) {
          const nextLine = lines[i + 1].trim();
          if (nextLine && !nextLine.startsWith('#')) {
            const streamUrl = nextLine.startsWith('http') ? nextLine : new URL(nextLine, hlsUrl).href;
            streams.push({
              url: streamUrl,
              width: parseInt(resolutionMatch[1]),
              height: parseInt(resolutionMatch[2]),
              bandwidth: parseInt(bandwidthMatch[1]),
              resolution: `${resolutionMatch[1]}x${resolutionMatch[2]}`
            });
          }
        }
      }
    }

    if (streams.length === 0) {
      throw new Error("No video streams found in HLS playlist");
    }

    // Sort by resolution (highest first)
    streams.sort((a, b) => (b.width * b.height) - (a.width * a.height));
    const bestStream = streams[0];
    
    console.log(` Selected best quality: ${bestStream.resolution} (${bestStream.bandwidth} bps)`);
    console.log(` Available qualities: ${streams.map(s => s.resolution).join(', ')}`);
    
    // Add authentication to the stream URL if needed
    const streamUrl = bestStream.url.includes('?') 
      ? bestStream.url 
      : bestStream.url + (hlsUrl.includes('?') ? hlsUrl.substring(hlsUrl.indexOf('?')) : '');
    
    console.log(` Processing best quality stream: ${streamUrl}`);
    
    // Now fetch the individual stream playlist to get video segments
    return await processVideoSegments(streamUrl, fileName, format, context);
  } catch (error) {
    console.error(" HLS processing failed:", error);
    throw error;
  }
}

// Process video segments from individual stream playlist using offscreen document
async function processVideoSegments(streamUrl, fileName, format = null, context = {}) {
  console.log(` Processing video segments from: ${streamUrl}`);
  context = { ...context };
  if (!context.downloadId) {
    context.downloadId = generateDownloadManagerId();
  }
  if (!context.filename) {
    context.filename = fileName;
  }
  sendProgressUpdate(0, "Fetching video segments...", "", context);

  try {
    // Fetch the individual stream playlist
    const response = await fetch(streamUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch stream playlist: ${response.status}`);
    }

    const playlistContent = await response.text();
    console.log(" Stream Playlist content:", playlistContent);

    // Parse segments from the playlist and check for encryption
    const lines = playlistContent.split('\n');
    const segments = [];
    let encryptionInfo = null;
    let mediaSequence = 0;
    let nextSequence = 0;
    let totalDuration = 0;
    
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        const parsedSequence = parseInt(line.split(":")[1], 10);
        if (Number.isFinite(parsedSequence) && parsedSequence >= 0) {
          mediaSequence = parsedSequence;
          nextSequence = parsedSequence;
        }
      }

      if (line.startsWith("#EXTINF:")) {
        const durationMatch = line.match(/#EXTINF:([0-9.]+)/);
        if (durationMatch) {
          totalDuration += Number(durationMatch[1]) || 0;
        }
      }

      // Check for encryption key
      if (line.startsWith('#EXT-X-KEY:')) {
        const methodMatch = line.match(/METHOD=([^,]+)/);
        const uriMatch = line.match(/URI="([^"]+)"/);
        const ivMatch = line.match(/IV=0x([a-fA-F0-9]+)/);
        
        if (methodMatch && uriMatch) {
          const keyUrl = uriMatch[1].startsWith('http') ? uriMatch[1] : new URL(uriMatch[1], streamUrl).href;
          
          // Add authentication to key URL if needed
          let authenticatedKeyUrl = keyUrl;
          if (format && Array.isArray(format._keyUrls) && format._keyUrls.length) {
            const requestedKeyName = (() => {
              try {
                return new URL(keyUrl).pathname.split('/').pop() || null;
              } catch (_) {
                return null;
              }
            })();
            const matchingObservedKeyUrl =
              format._keyUrls.find((candidate) => {
                try {
                  const candidateKeyName = new URL(candidate).pathname.split('/').pop() || null;
                  return requestedKeyName && candidateKeyName === requestedKeyName;
                } catch (_) {
                  return false;
                }
              }) ||
              format._keyUrls[format._keyUrls.length - 1];
            if (matchingObservedKeyUrl) {
              console.log(` Using live player key URL authentication`);
              authenticatedKeyUrl = matchingObservedKeyUrl;
            }
          } else if (format && format._keyQuery && !authenticatedKeyUrl.includes('?')) {
            console.log(` Adding key query to encryption key URL`);
            authenticatedKeyUrl += `?${format._keyQuery}`;
          } else if (!authenticatedKeyUrl.includes('?')) {
            const urlObj = new URL(streamUrl);
            const manifestParams = urlObj.searchParams.toString();
            if (manifestParams) {
              console.log(` Using manifest params for key URL authentication`);
              authenticatedKeyUrl += `?${manifestParams}`;
            }
          }
          
          encryptionInfo = {
            method: methodMatch[1],
            keyUrl: authenticatedKeyUrl,
            iv: ivMatch ? ivMatch[1] : null
          };
          console.log(` Found AES encryption: ${encryptionInfo.method}, Key URL: ${encryptionInfo.keyUrl}`);
        }
      }
      
      // Look for segment files (.ts files typically)
      if (line && !line.startsWith('#') && (line.includes('.ts') || line.includes('.m4s') || line.includes('.mp4'))) {
        let segmentUrl = line.startsWith('http') ? line : new URL(line, streamUrl).href;
        
        // Add authentication parameters using 't' signature key for segments
        if (format && Array.isArray(format._segmentUrls) && format._segmentUrls.length && !segmentUrl.includes('?')) {
          const requestedSegmentName = (() => {
            try {
              return new URL(segmentUrl).pathname.split('/').pop() || null;
            } catch (_) {
              return null;
            }
          })();
          const matchingObservedSegmentUrl =
            format._segmentUrls.find((candidate) => {
              try {
                const candidateSegmentName = new URL(candidate).pathname.split('/').pop() || null;
                return requestedSegmentName && candidateSegmentName === requestedSegmentName;
              } catch (_) {
                return false;
              }
            }) || null;
          if (matchingObservedSegmentUrl) {
            console.log(` Using live player segment URL authentication`);
            segmentUrl = matchingObservedSegmentUrl;
          } else {
            const referenceObservedSegmentUrl =
              format._segmentUrls.find((candidate) => {
                try {
                  const candidateSegmentName = new URL(candidate).pathname.split('/').pop() || '';
                  const requestedPrefix = requestedSegmentName ? requestedSegmentName.split('_')[0] : '';
                  return requestedPrefix && candidateSegmentName.startsWith(`${requestedPrefix}_`);
                } catch (_) {
                  return false;
                }
              }) ||
              format._segmentUrls[format._segmentUrls.length - 1];
            if (referenceObservedSegmentUrl) {
              try {
                const referenceUrl = new URL(referenceObservedSegmentUrl);
                if (referenceUrl.search) {
                  console.log(` Using live player segment query authentication`);
                  segmentUrl += referenceUrl.search;
                }
              } catch (_) {}
            }
          }
        } else if (format && format._fragmentQuery && !segmentUrl.includes('?')) {
          console.log(` Adding fragment query to segment: ${format._fragmentQuery.substring(0, 100)}...`);
          segmentUrl += `?${format._fragmentQuery}`;
        } else if (!segmentUrl.includes('?')) {
          // Fallback to manifest params if no fragment query available
          const urlObj = new URL(streamUrl);
          const manifestParams = urlObj.searchParams.toString();
          if (manifestParams) {
            console.log(` Using manifest params as fallback for segment authentication`);
            segmentUrl += `?${manifestParams}`;
          }
        }
        
        segments.push({ uri: segmentUrl, sequence: nextSequence });
        nextSequence += 1;
      }
    }

    // If no explicit media sequence was present, numbering starts at 0.
    if (segments.length > 0 && mediaSequence === 0) {
      for (let i = 0; i < segments.length; i += 1) {
        if (!Number.isFinite(segments[i].sequence)) {
          segments[i].sequence = i;
        }
      }
    }

    // Log encryption info and decrypt per-segment before FastStream merge.
    if (encryptionInfo && encryptionInfo.method === 'AES-128') {
      console.log(" Encrypted HLS stream detected - will decrypt segments in background before merge");
    }

    if (segments.length === 0) {
      throw new Error("No video segments found in stream playlist");
    }

    console.log(` Found ${segments.length} video segments`);
    
    // For browser extensions, downloading and combining hundreds of segments is complex
    // Instead, let's try to find if there's a single large segment or provide guidance
    if (segments.length === 1) {
      // Single segment - try to download it directly
      console.log(` Single segment found, downloading directly: ${segments[0].uri}`);
      sendProgressUpdate(0, "Found single video segment...", "", context);
      return await downloadFile(
        segments[0].uri,
        fileName.replace('.mp4', '_segment.mp4'),
        format,
        context
      );
    } else {
      // Multiple segments - use offscreen document to process them
      console.log(` Video has ${segments.length} segments - processing with offscreen document`);

      // Ensure offscreen document is created
      await createOffscreenDocument();

      let aesKeyBytes = null;
      if (encryptionInfo && encryptionInfo.method === "AES-128") {
        sendProgressUpdate(
          Math.max(currentDownloadProgress.percentage || 0, 5),
          "Fetching HLS encryption key...",
          "",
          context
        );
        aesKeyBytes = await fetchAes128KeyBytes(encryptionInfo.keyUrl);
      }

      // Download and store segments in IndexedDB with continuous progress updates.
      sendProgressUpdate(
        Math.max(currentDownloadProgress.percentage || 0, 5),
        `Downloading ${segments.length} video segments...`,
        "",
        { ...context, downloaded: 0, total: segments.length, unit: "segments" }
      );

      const SEGMENT_FETCH_CONCURRENCY = 8;
      const requestId = generateUUID();
      const segmentsKey = `segments_${requestId}`;

      let completedSegments = 0;
      let nextSegmentIndex = 0;
      let lastProgressEmitted = currentDownloadProgress.percentage || 0;
      let lastProgressEmitTime = 0;

      const emitSegmentProgress = (force = false) => {
        const now = Date.now();
        const ratio = segments.length > 0 ? completedSegments / segments.length : 0;
        const target = Math.max(6, Math.min(84, Math.round(ratio * 84)));
        const shouldEmit =
          force ||
          target >= lastProgressEmitted + 1 ||
          (now - lastProgressEmitTime) >= 500;
        if (!shouldEmit) return;

        lastProgressEmitted = Math.max(lastProgressEmitted, target);
        lastProgressEmitTime = now;
        sendProgressUpdate(
          lastProgressEmitted,
          `Downloading segments (${completedSegments}/${segments.length})...`,
          "",
          {
            ...context,
            downloaded: completedSegments,
            total: segments.length,
            unit: "segments",
          }
        );
      };

      emitSegmentProgress(true);

      const workers = Array.from(
        { length: Math.min(SEGMENT_FETCH_CONCURRENCY, segments.length) },
        () =>
          (async () => {
            while (true) {
              if (downloadCancelled) throw new Error("Download cancelled");

              const segmentNumber = nextSegmentIndex;
              nextSegmentIndex += 1;
              if (segmentNumber >= segments.length) break;

              const segment = segments[segmentNumber];
              console.log(
                ` Downloading segment ${segmentNumber + 1}/${segments.length}: ${segment.uri}`
              );

              const response = await fetch(segment.uri);
              if (!response.ok) {
                throw new Error(
                  `Segment ${segmentNumber + 1} download failed: ${response.status}`
                );
              }

              let segmentData = await response.arrayBuffer();
              if (aesKeyBytes) {
                const iv = deriveAes128Iv(segment.sequence, encryptionInfo.iv);
                segmentData = await decryptAes128Segment(segmentData, aesKeyBytes, iv);
              }

              await storeInIndexedDB(`${segmentsKey}_${segmentNumber}`, segmentData);
              completedSegments += 1;
              emitSegmentProgress();
            }
          })()
      );

      await Promise.all(workers);
      emitSegmentProgress(true);

      console.log(` All ${segments.length} segments downloaded and stored in IndexedDB`);
      sendProgressUpdate(
        Math.max(currentDownloadProgress.percentage || 0, 85),
        "Processing and merging segments...",
        "",
        {
          ...context,
          downloaded: segments.length,
          total: segments.length,
          unit: "segments",
        }
      );
      
      // Send to offscreen document for processing (with encryption info)
      const response = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          chrome.runtime.onMessage.removeListener(responseListener);
          reject(new Error("Offscreen processing timeout"));
        }, 300000); // 5 minutes
        
        const responseListener = (message) => {
          if (
            message.type === "MERGE_SEGMENTS_PROGRESS" &&
            message.requestId === requestId
          ) {
            let mergeProgress = Number(message.progress);
            if (!Number.isFinite(mergeProgress)) mergeProgress = 0;
            if (mergeProgress <= 1) mergeProgress *= 100;
            mergeProgress = Math.max(0, Math.min(100, mergeProgress));

            const mappedMergeProgress =
              85 + Math.round((mergeProgress / 100) * 14); // 85..99

            sendProgressUpdate(
              Math.max(
                currentDownloadProgress.percentage || 85,
                Math.min(99, mappedMergeProgress)
              ),
              message.status || "Processing and merging segments...",
              "",
              {
                ...context,
                downloaded: segments.length,
                total: segments.length,
                unit: "segments",
              }
            );
            return;
          }

          if (
            message.type === "MERGE_SEGMENTS_RESPONSE" &&
            message.requestId === requestId
          ) {
            clearTimeout(timeout);
            chrome.runtime.onMessage.removeListener(responseListener);
            if (message.success) {
              resolve(message);
            } else {
              reject(
                new Error(message.error?.message || "Offscreen processing failed")
              );
            }
          }
        };
        
        chrome.runtime.onMessage.addListener(responseListener);
        
        // Send message to offscreen document with encryption info
        chrome.runtime.sendMessage({
          type: "MERGE_SEGMENTS_FASTSTREAM",
          requestId,
          segmentsKey,
          fileName,
          totalSegments: segments.length,
          totalDuration: Number.isFinite(totalDuration) && totalDuration > 0 ? totalDuration : undefined,
          encryptionInfo: encryptionInfo, // Pass encryption info to offscreen
          downloadId: context && context.downloadId ? String(context.downloadId) : undefined,
        });
      });
      
      if (response && response.success) {
        console.log(" Offscreen processing completed");
        sendDownloadComplete("Download completed!", {
          ...context,
        });
        return response;
      } else {
        throw new Error("Offscreen processing failed");
      }
    }
    
  } catch (error) {
    console.error(" Video segment processing failed:", error);
    sendDownloadError(
      `Segment processing failed: ${error.message}`,
      { ...context, progress: currentDownloadProgress.percentage }
    );
    const enrichedError = new Error(
      `Segment processing failed: ${error.message}. This video requires specialized HLS download software.`
    );
    enrichedError.downloadContext = context;
    enrichedError.reported = true;
    throw enrichedError;
  }
}

// Direct download function without HLS processing
async function downloadFileDirectly(url, fileName, context = {}) {
  console.log(` Starting direct download from: ${url}`);
  
  activeDownloads++;
  console.log(` Active downloads: ${activeDownloads}`);

  context = { ...context };
  if (!context.downloadId) {
    context.downloadId = generateDownloadManagerId();
  }
  if (!context.filename) {
    context.filename = fileName;
  }

  let chromeDownloadId = null;

  try {
    sendProgressUpdate(0, "Waiting for Save As...", "", { ...context, awaitingUserInteraction: true });

    const downloadId = await new Promise((resolve, reject) => {
      chrome.downloads.download(
        {
          url: url,
          filename: fileName,
          saveAs: true,
        },
        (downloadId) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve(downloadId);
          }
        }
      );
    });

    console.log(
      ` Direct download initiated for: ${fileName} (ID: ${downloadId})`
    );
    try { updateGlobalDownloadState(context.downloadId, { awaitingUserInteraction: false, status: 'Downloading...' }); } catch {}
    try { downloadTaskRegistry.attachChromeDownload(context.downloadId, downloadId); } catch {}
    try { downloadTaskRegistry.attachChromeDownload(context.downloadId, downloadId); } catch {}

    // Map Chrome ID to context for easy lookup
    activeDownloadIds.add(downloadId);
    chromeDownloadContexts.set(downloadId, { ...context });
    chromeDownloadId = downloadId;

    const progressInterval = setInterval(() => {
      // Check for cancellation
      if (downloadCancelled) {
        clearInterval(progressInterval);
        return;
      }

      chrome.downloads.search({ id: downloadId }, (items) => {
        if (items && items.length > 0) {
          const item = items[0];

          if (item.state === "complete") {
            clearInterval(progressInterval);
            activeDownloads--;
            activeDownloadIds.delete(downloadId);
            chromeDownloadContexts.delete(downloadId);
            sendDownloadComplete("Download completed!", {
              ...context,
              downloaded: item.totalBytes || 0,
              total: item.totalBytes || 0,
            });
            console.log(` Download completed: ${fileName}`);
          } else if (item.state === "interrupted") {
            clearInterval(progressInterval);
            activeDownloads--;
            activeDownloadIds.delete(downloadId);
            chromeDownloadContexts.delete(downloadId);
            sendDownloadError(`Download failed: ${item.error}`, {
              ...context,
              downloaded: item.bytesReceived || 0,
              total: item.totalBytes || 0,
              progress: item.totalBytes > 0
                ? Math.round((item.bytesReceived / item.totalBytes) * 100)
                : currentDownloadProgress.percentage,
            });
            console.error(` Download failed: ${fileName} - ${item.error}`);
            try { downloadTaskRegistry.markFailed(context.downloadId, item.error || 'interrupted'); } catch {}
          } else if (item.state === "in_progress") {
            if (item.totalBytes > 0) {
              const percentage = Math.round(
                (item.bytesReceived / item.totalBytes) * 100
              );
              const speedMBps = item.estimatedEndTime
                ? (item.totalBytes - item.bytesReceived) /
                  ((new Date(item.estimatedEndTime) - new Date()) / 1000) /
                  (1024 * 1024)
                : 0;

              sendProgressUpdate(
                percentage,
                "Downloading...",
                speedMBps > 0 ? `${speedMBps.toFixed(1)} MB/s` : "",
                {
                  ...context,
                  downloaded: item.bytesReceived,
                  total: item.totalBytes,
                }
              );
            }
          }
        }
      });
    }, 1000);
  } catch (error) {
    activeDownloads--;
    console.error(" Download failed:", error);
    sendDownloadError(`Download failed: ${error.message}`, context);
    if (chromeDownloadId !== null) {
      chromeDownloadContexts.delete(chromeDownloadId);
    }
    error.downloadContext = context;
    error.reported = true;
    throw error;
  }
}

// Browser-compatible download function
async function downloadFile(url, fileName, format = null, context = {}) {
  console.log(` Starting direct download from: ${url}`);
  
  // Check if this is an HLS stream that needs processing
  if (isHLSStream(url)) {
    return await processHLSStream(url, fileName, format, context);
  }
  
  activeDownloads++;
  console.log(` Active downloads: ${activeDownloads}`);

  context = { ...context };
  if (!context.downloadId) {
    context.downloadId = generateDownloadManagerId();
  }
  if (!context.filename) {
    context.filename = fileName;
  }

  let chromeDownloadId = null;

  try {
    sendProgressUpdate(0, "Waiting for Save As...", "", { ...context, awaitingUserInteraction: true });

    const downloadId = await new Promise((resolve, reject) => {
      chrome.downloads.download(
        {
          url: url,
          filename: fileName,
          saveAs: true,
        },
        (downloadId) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve(downloadId);
          }
        }
      );
    });

    console.log(
      ` Direct download initiated for: ${fileName} (ID: ${downloadId})`
    );
    try { updateGlobalDownloadState(context.downloadId, { awaitingUserInteraction: false, status: 'Downloading...' }); } catch {}

    // Add to active downloads set
    activeDownloadIds.add(downloadId);
    chromeDownloadContexts.set(downloadId, { ...context });
    chromeDownloadId = downloadId;

    // Track download progress using Chrome downloads API
    const progressInterval = setInterval(() => {
      // Check for cancellation
      if (downloadCancelled) {
        clearInterval(progressInterval);
        return;
      }

      chrome.downloads.search({ id: downloadId }, (items) => {
        if (items && items.length > 0) {
          const item = items[0];

          if (item.state === "complete") {
            clearInterval(progressInterval);
            activeDownloads--;
            activeDownloadIds.delete(downloadId);
            chromeDownloadContexts.delete(downloadId);
            sendDownloadComplete("Download completed!", {
              ...context,
              downloaded: item.totalBytes || 0,
              total: item.totalBytes || 0,
            });
            console.log(` Download completed: ${fileName}`);
            try { downloadTaskRegistry.markCompleted(context.downloadId); } catch {}
          } else if (item.state === "interrupted") {
            clearInterval(progressInterval);
            activeDownloads--;
            activeDownloadIds.delete(downloadId);
            chromeDownloadContexts.delete(downloadId);
            sendDownloadError(`Download failed: ${item.error}`, {
              ...context,
              downloaded: item.bytesReceived || 0,
              total: item.totalBytes || 0,
              progress: item.totalBytes > 0
                ? Math.round((item.bytesReceived / item.totalBytes) * 100)
                : currentDownloadProgress.percentage,
            });
            console.error(` Download failed: ${fileName} - ${item.error}`);
            try { downloadTaskRegistry.markFailed(context.downloadId, item.error || 'interrupted'); } catch {}
          } else if (item.state === "in_progress") {
            if (item.totalBytes > 0) {
              const percentage = Math.round(
                (item.bytesReceived / item.totalBytes) * 100
              );
              const speedMBps = item.estimatedEndTime
                ? (item.totalBytes - item.bytesReceived) /
                  ((new Date(item.estimatedEndTime) - new Date()) / 1000) /
                  (1024 * 1024)
                : 0;

              sendProgressUpdate(
                percentage,
                "Downloading...",
                speedMBps > 0 ? `${speedMBps.toFixed(1)} MB/s` : "",
                {
                  ...context,
                  downloaded: item.bytesReceived,
                  total: item.totalBytes,
                }
              );
            }
          }
        }
      });
    }, 1000);
  } catch (error) {
    activeDownloads--;
    console.error(" Download failed:", error);
    sendDownloadError(`Download failed: ${error.message}`, context);
    if (chromeDownloadId !== null) {
      chromeDownloadContexts.delete(chromeDownloadId);
    }
    error.downloadContext = context;
    error.reported = true;
    throw error;
  }
}

// Download SproutVideo video
async function downloadSproutVideo(videoInfo, selectedFormatIndex = 0, options = {}) {
  console.log(` Starting SproutVideo download for video ID: ${videoInfo.id}`);

  // Reset cancellation flag at the start of a new download
  downloadCancelled = false;
  console.log(" Reset downloadCancelled flag for new download");

  try {
    if (!videoInfo.formats || videoInfo.formats.length === 0) {
      throw new Error("No downloadable formats found for this video");
    }

    // Select format
    const selectedFormat =
      videoInfo.formats[selectedFormatIndex] || videoInfo.formats[0];
    console.log(" Selected format:", selectedFormat);

    // Generate filename
    const sanitizedTitle = videoInfo.title
      .replace(/[<>:"/\\|?*]/g, "_")
      .replace(/\s+/g, "_")
      .substring(0, 100);

    const fileName = `${sanitizedTitle}_${videoInfo.id}.${selectedFormat.ext}`;

    const downloadContext = {
      downloadId: options?.downloadId || generateDownloadManagerId(),
      filename: fileName,
    };

    activeDownloadContextsById.set(downloadContext.downloadId, { ...downloadContext });

    try {
      downloadTaskRegistry.registerDownload({ id: downloadContext.downloadId, videoInfo: { title: videoInfo.title, id: videoInfo.id, url: selectedFormat?.url || '', ext: selectedFormat?.ext || '' } });
      downloadTaskRegistry.markActive(downloadContext.downloadId);
    } catch (error) {
      // Same-asset admission: a held key is an explicit refusal, never an untracked download.
      if (error instanceof ActiveDownloadError) throw error;
    }

    // Politely open the Download Manager panel before starting
    try { broadcastDownloadManagerMessage({ action: 'openDownloadManager' }); } catch (_) {}

    sendProgressUpdate(0, "Preparing download...", "", downloadContext);

    // Download the file
    await downloadFile(selectedFormat.url, fileName, selectedFormat, downloadContext);

    console.log(" Download completed successfully");
  } catch (error) {
    console.error(" Error in downloadSproutVideo:", error);
    if (error && error.downloadContext && !error.reported) {
      sendDownloadError(error.message || "Download failed", error.downloadContext);
      error.reported = true;
    }
    throw error;
  }
}

// Unified message listener
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  console.log(" Received message:", request.action || request.type);

  // Handle offscreen document messages first (fire-and-forget)
  const offscreenMessageTypes = [
    "MERGE_SEGMENTS_RESPONSE",
    "MERGE_SEPARATE_AV_RESPONSE",
    "MERGE_SEGMENTS_PROGRESS",
    "FASTSTREAM_OFFSCREEN_READY",
    "OFFSCREEN_ERROR",
    "DEBUG_MESSAGE",
    "DOWNLOAD_PROCESSED_FILE"
  ];

  if (offscreenMessageTypes.includes(request.type)) {
    if (request.type === "DEBUG_MESSAGE") {
      console.log(" OFFSCREEN DEBUG:", request.message);
    } else {
      console.log(" Received offscreen message:", request.type);
    }
    // Fallback UI updates for merge completion/errors if local waiter missed it
    if (request.type === "MERGE_SEGMENTS_RESPONSE" || request.type === "MERGE_SEPARATE_AV_RESPONSE") {
      try {
        const id = request && request.downloadId ? String(request.downloadId) : null;
        if (id) {
          if (request.success) {
            const ctx = activeDownloadContextsById.get(id) || { downloadId: id };
            sendDownloadComplete("Download completed!", ctx);
          } else if (request.error) {
            const ctx = activeDownloadContextsById.get(id) || { downloadId: id };
            sendDownloadError(request.error?.message || "Merge failed", ctx);
          }
        }
      } catch (_) {}
    }

    if (request.type === "MERGE_SEGMENTS_PROGRESS") {
      try {
        const id = request && request.downloadId ? String(request.downloadId) : null;
        if (id) {
          const ctx = activeDownloadContextsById.get(id) || { downloadId: id };
          let mergeProgress = Number(request.progress);
          if (!Number.isFinite(mergeProgress)) mergeProgress = 0;
          if (mergeProgress <= 1) mergeProgress *= 100;
          mergeProgress = Math.max(0, Math.min(100, mergeProgress));
          const mappedMergeProgress = 85 + Math.round((mergeProgress / 100) * 14); // 85..99

          sendProgressUpdate(
            Math.max(
              currentDownloadProgress.percentage || 85,
              Math.min(99, mappedMergeProgress)
            ),
            request.status || "Processing and merging segments...",
            "",
            { ...ctx, unit: "segments" }
          );
        }
      } catch (_) {}
    }
    
    if (request.type === "DOWNLOAD_PROCESSED_FILE") {
      // Handle processed file download from offscreen
      console.log(" Downloading processed file:", request.fileName);
      let ctx = null;
      try {
        if (request.downloadId) {
          ctx = activeDownloadContextsById.get(String(request.downloadId)) || null;
        }
      } catch (_) {}
      if (!ctx) ctx = findActiveContextByFilename(request.fileName) || null;
      if (!ctx) {
        const rejectedDownload = {
          downloadId: request.downloadId ? String(request.downloadId) : null,
          filename: request.fileName || "Video",
        };
        console.warn(" Rejected processed file without active download context:", rejectedDownload);
        try {
          if (request.blobUrl) URL.revokeObjectURL(request.blobUrl);
        } catch (_) {}
        try {
          sendDownloadError("Processed file did not match an active download.", rejectedDownload);
        } catch (_) {}
        return false;
      }
      if (ctx) {
        showDownloadManagerProgress({
          downloadId: ctx.downloadId,
          filename: ctx.filename || request.fileName,
          progress: currentDownloadProgress.percentage || 90,
          status: "Saving video...",
          awaitingUserInteraction: true,
        });
      }
      chrome.downloads.download({
        url: request.blobUrl,
        filename: request.fileName,
        saveAs: true,
      }, (downloadId) => {
        if (chrome.runtime.lastError) {
          console.error(" Download failed:", chrome.runtime.lastError.message);
          if (ctx) {
            sendDownloadError(chrome.runtime.lastError.message, ctx);
          }
        } else {
          console.log(" Download initiated:", downloadId);
          if (ctx) {
            chromeDownloadContexts.set(downloadId, { ...ctx });
            sendDownloadComplete("Download completed!", ctx);
            setTimeout(() => {
              chromeDownloadContexts.delete(downloadId);
            }, 3500);
          }
        }
      });
    }
    
    // Don't send response for fire-and-forget messages
    return false;
  }

  // Handle action-based messages (require response)
  if (!request.action) {
    console.warn(" Message without action:", request);
    return false;
  }

  // Rate limiting protection
  const actionsToProtect = ["getVideoInfo", "downloadVideo"];

  if (actionsToProtect.includes(request.action)) {
    const now = Date.now();
    const key = `lastRequest_${request.action}`;
    const lastRequest = globalThis[key] || 0;

    if (now - lastRequest < 1000) {
      // 1 second cooldown
      console.warn(" Rate limiting request:", request.action);
      sendResponse({
        success: false,
        error: "Please wait a moment before making another request.",
      });
      return true;
    }

    globalThis[key] = now;
  }

  switch (request.action) {
    case "submitVideoPassword": {
      (async () => {
        try {
          const pwd = (request && request.password) ? String(request.password) : '';
          if (!pwd) { sendResponse({ success: false, error: 'Password is required' }); return; }
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab || !tab.url) { sendResponse({ success: false, error: 'No active tab' }); return; }
          const targetUrl = String(tab.url);
          // Only handle vids.io password forms for now
          if (!/\.vids\.io\//i.test(targetUrl)) {
            sendResponse({ success: false, error: 'Password unlock is only supported on vids.io pages' });
            return;
          }
          // 1) GET page to extract hidden form inputs
          const res = await fetch(targetUrl, { credentials: 'include' });
          const html = await res.text();
          const hiddenInputs = {};
          try {
            const re = /<input[^>]+type=["']hidden["'][^>]*>/gi;
            const nameRe = /name=["']([^"']+)["']/i;
            const valueRe = /value=["']([^"']*)["']/i;
            const matches = html.match(re) || [];
            for (const tag of matches) {
              const n = (tag.match(nameRe) || [])[1];
              const v = (tag.match(valueRe) || [])[1] || '';
              if (n) hiddenInputs[n] = v;
            }
          } catch (_) {}

          const body = new URLSearchParams();
          body.set('password', pwd);
          for (const [k, v] of Object.entries(hiddenInputs)) body.set(k, v);

          const post = await fetch(targetUrl, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
              'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Referer': targetUrl,
            },
            body: body.toString(),
            redirect: 'follow',
          });

          if (post.status === 403) {
            sendResponse({ success: false, error: 'Incorrect password or access still forbidden (403)' });
            return;
          }
          // Treat 2xx/3xx as success; session cookie should be set
          sendResponse({ success: true });
        } catch (e) {
          sendResponse({ success: false, error: e?.message || String(e) });
        }
      })();
      return true;
    }
    case "getQueueStatus": {
      try {
        const downloads = {};
        activeDownloadContextsById.forEach((ctx, id) => {
          const entry = {
            filename: ctx.filename || 'Video',
            progress: currentDownloadProgress.percentage || 0,
            status: currentDownloadProgress.status || 'Downloading...',
            downloaded: ctx.downloaded || 0,
            total: ctx.total || 0,
            awaitingUserInteraction: !!ctx.awaitingUserInteraction,
            unit: ctx.unit,
          };
        
          downloads[String(id)] = entry;
        });
        sendResponse({ success: true, downloads, queueItems: [], queue: { total: Object.keys(downloads).length } });
      } catch (error) {
        sendResponse({ success: false, error: error?.message || String(error) });
      }
      return true;
    }
    case "getVideoInfo":
      console.log(" Processing getVideoInfo request");
      (async () => {
        try {
          // Get video ID from content script first
          const tabs = await chrome.tabs.query({
            active: true,
            currentWindow: true,
          });
          if (!tabs[0]) {
            throw new Error("No active tab found");
          }

          let response;
          try {
            response = await chrome.tabs.sendMessage(tabs[0].id, {
              action: "getVideoInfo",
            });
          } catch (error) {
            // Content script might not be injected yet, try to inject it
            console.log(" Content script not responding, trying to inject...");
            try {
              await chrome.scripting.executeScript({
                target: { tabId: tabs[0].id },
                files: ["content-enhanced.js"]
              });
              
              // Wait a moment then try again
              await new Promise(resolve => setTimeout(resolve, 500));
              response = await chrome.tabs.sendMessage(tabs[0].id, {
                action: "getVideoInfo",
              });
            } catch (injectError) {
              throw new Error("Failed to communicate with page. Please refresh the page and try again.");
            }
          }

          let resolvedSproutData = response && response.success ? response.data : null;
          if (!resolvedSproutData || !resolvedSproutData.isSproutVideo) {
            // The first frame to answer may not be the one holding the player; ask each frame.
            resolvedSproutData = await requestSproutInfoFromFrames(tabs[0].id);
          }
          if (!resolvedSproutData || !resolvedSproutData.isSproutVideo) {
            resolvedSproutData = deriveSproutInfoFromTabUrl(tabs[0].url);
            if (resolvedSproutData) {
              console.log(" Using tab URL fallback for Sprout detection:", resolvedSproutData);
            }
          }
          if (!resolvedSproutData || !resolvedSproutData.isSproutVideo) {
            throw new Error("No SproutVideo found on this page");
          }

          const playlistSelections = await tryExtractSproutPlaylistSelectionsFromFrames(tabs[0].id);
          const currentPlaylistItems = playlistSelections
            .map((playlist) => {
              const currentItem =
                playlist.items.find((item) => item.index === playlist.currentIndex) ||
                playlist.items[0];
              return currentItem
                ? {
                    ...currentItem,
                    frameUrl: playlist.frameUrl,
                    playlistUid: playlist.playlistUid,
                    hlsManifestUrl: playlist.currentManifestUrl || null,
                    videoRequestUrl: playlist.currentVideoRequestUrl || null,
                    keyUrls: playlist.currentKeyUrls || [],
                    segmentUrls: playlist.currentSegmentUrls || [],
                  }
                : null;
            })
            .filter(Boolean);
          const resolvedPlaylistSelection = resolvePlaylistSelectionForRequest(
            playlistSelections,
            request,
            sender
          );
          const matchedPlaylistItem = resolvedPlaylistSelection?.currentItem
            ? {
                ...resolvedPlaylistSelection.currentItem,
                frameUrl: resolvedPlaylistSelection.playlist?.frameUrl || null,
                playlistUid: resolvedPlaylistSelection.playlist?.playlistUid || null,
                hlsManifestUrl: resolvedPlaylistSelection.playlist?.currentManifestUrl || null,
                videoRequestUrl: resolvedPlaylistSelection.playlist?.currentVideoRequestUrl || null,
                keyUrls: resolvedPlaylistSelection.playlist?.currentKeyUrls || [],
                segmentUrls: resolvedPlaylistSelection.playlist?.currentSegmentUrls || [],
              }
            : currentPlaylistItems.find((item) => item.id === request?.videoId) ||
              currentPlaylistItems[0] ||
              null;
          const preferPlaylistSelection = request?.source === "overlay-button";
          const requestedVideoId =
            (preferPlaylistSelection ? matchedPlaylistItem?.id : null) ||
            request?.videoId ||
            matchedPlaylistItem?.id ||
            resolvedSproutData.id ||
            null;
          const requestedEmbedUrl =
            (preferPlaylistSelection ? matchedPlaylistItem?.embedUrl : null) ||
            request?.embedUrl ||
            matchedPlaylistItem?.embedUrl ||
            resolvedSproutData.embedUrl ||
            null;

          console.log(" Received video data from content script:", resolvedSproutData);
          // First try extracting player data directly from any Sprout iframe to avoid 403s
          let videoInfo = null;
          let videoInfos = [];
          const liveManifestUrl =
            request?.hlsManifestUrl ||
            matchedPlaylistItem?.hlsManifestUrl ||
            null;
          if (liveManifestUrl && requestedVideoId) {
            videoInfo = createManifestVideoInfo(requestedVideoId, liveManifestUrl, {
              title: matchedPlaylistItem?.title || null,
              thumbnail: matchedPlaylistItem?.thumbnail || null,
              keyUrls: matchedPlaylistItem?.keyUrls || [],
              segmentUrls: matchedPlaylistItem?.segmentUrls || [],
            });
            videoInfos = currentPlaylistItems.length
              ? currentPlaylistItems.map((item) =>
                  item.id === requestedVideoId
                    ? {
                        ...videoInfo,
                        title: item.title || videoInfo.title,
                        thumbnail: item.thumbnail || videoInfo.thumbnail,
                        embedUrl: item.embedUrl || videoInfo.embedUrl,
                      }
                    : {
                        id: item.id,
                        title: item.title,
                        thumbnail: item.thumbnail || null,
                        embedUrl: item.embedUrl,
                        frameUrl: item.frameUrl || null,
                        isLite: true,
                      }
                )
              : [videoInfo];
            console.log(" Using live playlist manifest for current selection");
          }
          try {
            if (!videoInfo) {
              const extractedPlayers = await tryExtractAllSproutPlayerDataFromFrames(
                tabs[0].id,
                requestedVideoId
              );
              if (extractedPlayers.length) {
                videoInfos = extractedPlayers.map(({ playerData, frameUrl, frameTitle, ariaLabel }) =>
                  annotateVideoInfo(
                    buildVideoInfoFromPlayerData(
                      playerData,
                      requestedVideoId || playerData.videoUid || null
                    ),
                    { frameUrl, frameTitle, ariaLabel }
                  )
                );
                videoInfo =
                  videoInfos.find((item) => item.id === requestedVideoId) ||
                  videoInfos[0];
                console.log(" Extracted player data from iframe context:", videoInfos.length);
              }
            }
          } catch (_) {}
          // Fallback to fetching the embed page with proper referrer
          if (!videoInfo) {
            if (!requestedVideoId && !resolvedSproutData.directVideoUrl) {
              throw new Error("SproutVideo playlist detected, but no playable embed was resolved from the page");
            }
            videoInfo = await extractSproutVideoInfo(
              requestedVideoId,
              requestedEmbedUrl,
              resolvedSproutData.directVideoUrl,
              resolvedSproutData.url // pass page URL for referrer
            );
            videoInfos = currentPlaylistItems.length
              ? currentPlaylistItems.map((item) =>
                  item.id === videoInfo.id
                    ? { ...videoInfo, title: item.title || videoInfo.title, embedUrl: item.embedUrl || videoInfo.embedUrl }
                    : {
                        id: item.id,
                        title: item.title,
                        embedUrl: item.embedUrl,
                        frameUrl: item.frameUrl || null,
                        isLite: true,
                      }
                )
              : [videoInfo];
          } else if (currentPlaylistItems.length) {
            videoInfos = currentPlaylistItems.map((item) =>
              item.id === videoInfo.id
                ? { ...videoInfo, title: item.title || videoInfo.title, embedUrl: item.embedUrl || videoInfo.embedUrl }
                : {
                    id: item.id,
                    title: item.title,
                    embedUrl: item.embedUrl,
                    frameUrl: item.frameUrl || null,
                    isLite: true,
                  }
            );
          }

          sendResponse({
            success: true,
            videoInfo: videoInfo,
            videoInfos,
          });
        } catch (error) {
          console.error(" Error in getVideoInfo:", error);
          sendResponse({
            success: false,
            error: error.message || "Failed to extract video information",
          });
        }
      })();
      break;

    case "downloadVideo":
      console.log(" Processing downloadVideo request");
      (async () => {
        try {
          // Get video info first. An on-page button names its own tab and frame; the popup uses the active tab.
          const senderTab = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab : null;
          const senderFrameId = senderTab && typeof sender.frameId === "number" ? sender.frameId : null;
          const tabs = senderTab ? [senderTab] : await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tabs[0]) throw new Error("No active tab found");

          // Not a bare tabs.sendMessage: the first frame to answer may be an unrelated iframe with no player.
          let resolvedSproutData = await requestSproutInfoFromFrames(tabs[0].id, senderFrameId);
          if (!resolvedSproutData || !resolvedSproutData.isSproutVideo) {
            resolvedSproutData = deriveSproutInfoFromTabUrl(tabs[0].url);
            if (resolvedSproutData) {
              console.log(" Using tab URL fallback for download:", resolvedSproutData);
            }
          }
          if (!resolvedSproutData || !resolvedSproutData.isSproutVideo) {
            throw new Error("No SproutVideo found on this page");
          }

          const playlistSelections = await tryExtractSproutPlaylistSelectionsFromFrames(tabs[0].id);
          const currentPlaylistItems = playlistSelections
            .map((playlist) => {
              const currentItem =
                playlist.items.find((item) => item.index === playlist.currentIndex) ||
                playlist.items[0];
              return currentItem
                ? {
                    ...currentItem,
                    frameUrl: playlist.frameUrl,
                    playlistUid: playlist.playlistUid,
                    hlsManifestUrl: playlist.currentManifestUrl || null,
                    videoRequestUrl: playlist.currentVideoRequestUrl || null,
                    keyUrls: playlist.currentKeyUrls || [],
                    segmentUrls: playlist.currentSegmentUrls || [],
                  }
                : null;
            })
            .filter(Boolean);
          const resolvedPlaylistSelection = resolvePlaylistSelectionForRequest(
            playlistSelections,
            request,
            sender
          );
          const matchedPlaylistItem = resolvedPlaylistSelection?.currentItem
            ? {
                ...resolvedPlaylistSelection.currentItem,
                frameUrl: resolvedPlaylistSelection.playlist?.frameUrl || null,
                playlistUid: resolvedPlaylistSelection.playlist?.playlistUid || null,
                hlsManifestUrl: resolvedPlaylistSelection.playlist?.currentManifestUrl || null,
                videoRequestUrl: resolvedPlaylistSelection.playlist?.currentVideoRequestUrl || null,
                keyUrls: resolvedPlaylistSelection.playlist?.currentKeyUrls || [],
                segmentUrls: resolvedPlaylistSelection.playlist?.currentSegmentUrls || [],
              }
            : currentPlaylistItems.find((item) => item.id === request?.videoId) ||
              currentPlaylistItems[0] ||
              null;
          const preferPlaylistSelection = request?.source === "overlay-button";
          const requestedVideoId =
            (preferPlaylistSelection ? matchedPlaylistItem?.id : null) ||
            request?.videoId ||
            matchedPlaylistItem?.id ||
            resolvedSproutData.id ||
            null;
          const requestedEmbedUrl =
            (preferPlaylistSelection ? matchedPlaylistItem?.embedUrl : null) ||
            request?.embedUrl ||
            matchedPlaylistItem?.embedUrl ||
            resolvedSproutData.embedUrl ||
            null;

          console.log(" Getting video info for download:", resolvedSproutData);
          let videoInfo = null;
          const liveManifestUrl =
            request?.hlsManifestUrl ||
            matchedPlaylistItem?.hlsManifestUrl ||
            null;
          if (liveManifestUrl && requestedVideoId) {
            videoInfo = createManifestVideoInfo(requestedVideoId, liveManifestUrl, {
              title: request?.videoTitle || matchedPlaylistItem?.title || null,
              thumbnail: request?.thumbnail || matchedPlaylistItem?.thumbnail || null,
              keyUrls: matchedPlaylistItem?.keyUrls || [],
              segmentUrls: matchedPlaylistItem?.segmentUrls || [],
            });
            console.log(" Using live playlist manifest for download");
          }
          try {
            if (!videoInfo) {
              const extractedPlayers = await tryExtractAllSproutPlayerDataFromFrames(
                tabs[0].id,
                requestedVideoId
              );
              if (extractedPlayers.length) {
                const matched =
                  extractedPlayers.find(({ playerData }) => playerData?.videoUid === requestedVideoId) ||
                  extractedPlayers[0];
                if (matched?.playerData) {
                  console.log(" Extracted player data from iframe context (download)");
                  videoInfo = annotateVideoInfo(
                    buildVideoInfoFromPlayerData(
                      matched.playerData,
                      requestedVideoId || matched.playerData.videoUid || null
                    ),
                    matched
                  );
                }
              }
            }
          } catch (_) {}
          if (!videoInfo) {
            if (!requestedVideoId && !resolvedSproutData.directVideoUrl) {
              throw new Error("SproutVideo playlist detected, but no playable embed was resolved from the page");
            }
            videoInfo = await extractSproutVideoInfo(
              requestedVideoId,
              requestedEmbedUrl,
              resolvedSproutData.directVideoUrl,
              resolvedSproutData.url // pass page URL for referrer
            );
          }

          // Decide whether to queue or start now
          const activeCount = downloadTaskRegistry.getActiveCount();
          const concurrency = Number.isFinite(downloadTaskRegistry.maxConcurrent) && downloadTaskRegistry.maxConcurrent > 0
            ? downloadTaskRegistry.maxConcurrent
            : maxConcurrentDownloads;
          const shouldQueue = activeCount >= concurrency;

          // Build registry entry payload
          const selectedFormatIndex = (request && typeof request.selectedFormatIndex === 'number') ? request.selectedFormatIndex : 0;
          const selectedFormat = videoInfo.formats && videoInfo.formats[selectedFormatIndex] ? videoInfo.formats[selectedFormatIndex] : (videoInfo.formats ? videoInfo.formats[0] : null);
          const filenameBase = (videoInfo.title || 'Video').replace(/[<>:"/\\|?*]/g, "_").replace(/\s+/g, "_").substring(0, 100);
          const filename = `${filenameBase}_${videoInfo.id}.${selectedFormat?.ext || 'mp4'}`;
          const id = downloadTaskRegistry.generateId();
          const isHls = selectedFormat && (String(selectedFormat.protocol||'').includes('m3u8') || /\.m3u8/.test(selectedFormat.url||''));

          // Same-asset admission: reserve synchronously right before the Auth call, keyed by the same sources; a held
          // key is refused with no Auth call, no downloadId and no work. A start whose key cannot be derived is refused.
          // (The 1 s request cooldown above still applies first, unchanged.)
          const reservation = downloadTaskRegistry.reserveAssetKey(buildTrialDownloadAccessContext(videoInfo, selectedFormat, request).assetKey);
          if (!reservation.ok) {
            sendResponse({ success: false, error: reservation.reason === 'active' ? ACTIVE_DOWNLOAD_ERROR : MISSING_ASSET_KEY_ERROR });
            return;
          }
          // Every exit before registerDownload returns (Auth refusal, registration failure) releases the key. Once
          // registered, the key is bound to that execution (the payload itself is keyless) and only its own terminal
          // mark releases it.
          const admission = { queued: false, trialAccess: null };
          try {
            // Sprout: consume trial / verify entitlement once the playable target is resolved.
            if (globalThis.Auth?.ensureDownloadAccess) {
              admission.trialAccess = await ensureTrialDownloadAccess(videoInfo, selectedFormat, request);
            } else if (globalThis.Auth?.checkActivationStatus) {
              const s = await globalThis.Auth.checkActivationStatus();
              if (!s?.isActivated) throw new Error("Please sign in to continue.");
            }

            downloadTaskRegistry.registerDownload({ id, videoInfo: { sproutVideoInfo: videoInfo, selectedFormatIndex }, reservation });
            admission.queued = true;
            rememberTrialAccess(id, admission.trialAccess);
          } finally {
            if (!admission.queued) {
              downloadTaskRegistry.releaseReservation(reservation);
              releaseUnqueuedTrialAccess(admission.trialAccess);
            }
          }

          // Ensure DM panel opens
          try { broadcastDownloadManagerMessage({ action: 'openDownloadManager' }); } catch (_) {}

          if (shouldQueue) {
            // Persist queued state and return immediately
            try { await updateGlobalDownloadState(id, { filename, downloaded: 0, total: 0, progress: 0, status: 'Queued', awaitingUserInteraction: false, ...(isHls ? { unit: 'segments' } : {}) }); } catch {}
            sendResponse({ success: true, queued: true, message: 'Added to queue', downloadId: id });
            processDownloadQueue();
            return;
          }

          // Start immediately using the queued entry context
          await startQueuedDownload(downloadTaskRegistry.get(id));
          sendResponse({ success: true, queued: false, message: 'Download started', downloadId: id });
        } catch (error) {
          console.error(" Error in downloadVideo:", error);
          sendResponse({ success: false, error: error.message || "Download failed" });
        }
      })();
      return true;
      

    case "openDownloadManager":
      try {
        broadcastDownloadManagerMessage({ action: 'openDownloadManager' });
        sendResponse({ success: true });
      } catch (error) {
        sendResponse({ success: false, error: error?.message || String(error) });
      }
      break;
    case "setMaxConcurrentDownloads": {
      try {
        const raw = request?.value;
        const v = Number(raw);
        if (!Number.isFinite(v) || v < 1 || v > 10) {
          sendResponse({ success: false, error: 'Invalid value (1-10)' });
          break;
        }
        maxConcurrentDownloads = v;
        downloadTaskRegistry.maxConcurrent = v;
        try { chrome.storage?.local?.set?.({ sproutMaxConcurrentDownloads: v }); } catch {}
        sendResponse({ success: true, value: v });
        try { processDownloadQueue(); } catch {}
      } catch (error) {
        sendResponse({ success: false, error: error?.message || String(error) });
      }
      break;
    }

    case "cancelDownload": {
      console.log(" Processing cancelDownload request");
      try {
        const targetId = request && request.downloadId ? String(request.downloadId) : null;
        if (targetId && downloadTaskRegistry.has(targetId)) {
          const entry = downloadTaskRegistry.get(targetId);
          if (entry && entry.chromeDownloadIds && entry.chromeDownloadIds.size > 0) {
            for (const chromeId of entry.chromeDownloadIds) {
              try {
                chrome.downloads.cancel(chromeId, () => {
                  if (chrome.runtime.lastError) {
                    console.log(` Could not cancel download ${chromeId}: ${chrome.runtime.lastError.message}`);
                  } else {
                    console.log(` Cancelled download: ${chromeId}`);
                  }
                });
              } catch {}
            }
          }
          try { downloadTaskRegistry.markCancelled(targetId, 'Cancelled by user'); } catch {}
          const ctx = activeDownloadContextsById.get(targetId);
          if (ctx) sendDownloadCancelled({ ...ctx, status: 'Cancelled by user' });
          sendResponse({ success: true, message: 'Download cancelled' });
          break;
        }

        if (activeDownloads > 0 || activeDownloadIds.size > 0) {
          downloadCancelled = true;
          console.log(" Download cancellation set for active downloads");

          // Cancel all active downloads
          for (const chromeId of activeDownloadIds) {
            chrome.downloads.cancel(chromeId, () => {
              if (chrome.runtime.lastError) {
                console.log(` Could not cancel download ${chromeId}: ${chrome.runtime.lastError.message}`);
              } else {
                console.log(` Cancelled download: ${chromeId}`);
              }
            });
          }

          const notifiedIds = new Set();
          activeDownloadContextsById.forEach((ctx, id) => {
            if (!id || notifiedIds.has(id)) return;
            notifiedIds.add(id);
            sendDownloadCancelled({ ...ctx, status: "Cancelled by user" });
            try { downloadTaskRegistry.markCancelled(String(id), 'Cancelled by user'); } catch {}
          });

          activeDownloads = 0;
          activeDownloadIds.clear();
          chromeDownloadContexts.clear();
          activeDownloadContextsById.clear();
        }

        sendResponse({ success: true, message: "Download cancelled" });
      } catch (error) {
        console.error(" Error cancelling download:", error);
        sendResponse({ success: false, error: error.message });
      }
      break;
    }

    case "cancelAllDownloads":
      console.log(" Processing cancelAllDownloads request");
      try {
        if (activeDownloads > 0 || activeDownloadIds.size > 0) {
          downloadCancelled = true;
          console.log(" Download cancellation set for active downloads");

          // Cancel all active Chrome downloads
          for (const downloadId of activeDownloadIds) {
            chrome.downloads.cancel(downloadId, () => {
              if (chrome.runtime.lastError) {
                console.log(
                  ` Could not cancel download ${downloadId}: ${chrome.runtime.lastError.message}`
                );
              } else {
                console.log(` Cancelled download: ${downloadId}`);
              }
            });
          }

          const notifiedIds = new Set();
          activeDownloadContextsById.forEach((ctx, id) => {
            if (!id || notifiedIds.has(id)) return;
            notifiedIds.add(id);
            sendDownloadCancelled({ ...ctx, status: "Cancelled by user" });
          });

          activeDownloads = 0;
          activeDownloadIds.clear();
          chromeDownloadContexts.clear();
          activeDownloadContextsById.clear();
        }

        // Also cancel queued entries
        try {
          const queued = downloadTaskRegistry.getQueuedEntries();
          for (const entry of queued) {
            try { downloadTaskRegistry.markCancelled(entry.id, 'Cancelled by user'); } catch {}
            try { const ctx = activeDownloadContextsById.get(entry.id) || { downloadId: entry.id, filename: entry.videoInfo?.title || 'Video' }; sendDownloadCancelled({ ...ctx, status: 'Cancelled by user' }); } catch {}
          }
        } catch {}

        sendResponse({ success: true, message: "All downloads cancelled" });
      } catch (error) {
        console.error(" Error cancelling all downloads:", error);
        sendResponse({ success: false, error: error.message });
      }
      break;

    case "downloadManagerRemoveEntries": {
      try {
        const ids = Array.isArray(request.downloadIds)
          ? request.downloadIds
          : (request.downloadId ? [request.downloadId] : []);

        if (ids.length > 0) {
          const unique = new Set(ids.map(String));
          for (const id of unique) {
            try { activeDownloadContextsById.delete(id); } catch {}
            try { __dmLastStorageSync.delete(id); } catch {}
            try { removeGlobalDownloadStateEntry(id); } catch {}
            try { hideDownloadManagerProgress(id); } catch {}
          }
        }
        sendResponse({ success: true });
      } catch (error) {
        sendResponse({ success: false, error: error?.message || String(error) });
      }
      break;
    }

    case "checkDownloadStatus": {
      const activeQueueIds = downloadTaskRegistry.getActiveDownloadIds().map(String);
      const trackedChromeIds = downloadTaskRegistry.getTrackedChromeDownloadIds().map(String);
      const combinedActiveIds = Array.from(new Set([...activeQueueIds, ...trackedChromeIds]));
      const isDownloadActive = combinedActiveIds.length > 0 || activeDownloads > 0;
      sendResponse({
        success: true,
        // Backwards compatible fields used by popup
        downloadInProgress: isDownloadActive,
        progress: isDownloadActive ? currentDownloadProgress : null,
        // Additional details (optional consumers)
        inProgress: isDownloadActive,
        activeCount: activeQueueIds.length,
        activeIds: combinedActiveIds,
        chromeIds: trackedChromeIds,
        currentProgress: isDownloadActive ? currentDownloadProgress : null,
      });
      break;
    }
    case "getQueueStatus": {
      (async () => {
        try {
          const snapshot = await (async function buildSnapshot() {
            const state = await getPersistedDownloadState(true);
            const normalized = new Map();
            Object.entries(state.downloads || {}).forEach(([id, info]) => {
              normalized.set(String(id), {
                id: String(id),
                filename: info.filename || 'Video',
                downloaded: info.downloaded || 0,
                total: info.total || 0,
                progress: info.progress || 0,
                status: info.status || 'Downloading...',
                awaitingUserInteraction: !!info.awaitingUserInteraction,
                isCompleted: !!info.isCompleted,
                isCancelled: !!info.isCancelled,
                lastUpdate: info.lastUpdate || state.lastUpdate || Date.now(),
              });
            });
            const activeEntries = downloadTaskRegistry.getActiveEntries();
            activeEntries.forEach((entry) => {
              if (!entry) return; const id = String(entry.id);
              const stored = normalized.get(id) || {};
              const p = entry.progress || {};
              normalized.set(id, {
                id,
                filename: stored.filename || entry.videoInfo?.title || entry.videoInfo?.filename || 'Video',
                downloaded: stored.downloaded || p.downloaded || 0,
                total: stored.total || p.total || 0,
                progress: Math.max(stored.progress || 0, p.percentage || 0),
                status: p.status || stored.status || entry.status || 'Downloading...',
                awaitingUserInteraction: stored.awaitingUserInteraction || false,
                isCompleted: stored.isCompleted || entry.status === 'completed',
                isCancelled: stored.isCancelled || entry.status === 'cancelled',
                lastUpdate: entry.lastUpdate || stored.lastUpdate || Date.now(),
              });
            });
            const queuedEntries = downloadTaskRegistry.getQueuedEntries();
            queuedEntries.forEach((entry) => {
              if (!entry) return; const id = String(entry.id); if (normalized.has(id)) return;
              normalized.set(id, { id, filename: entry.videoInfo?.title || entry.videoInfo?.filename || 'Video', downloaded: 0, total: 0, progress: 0, status: 'Queued', awaitingUserInteraction: false, isCompleted: false, isCancelled: false, lastUpdate: entry.queueTimestamp || entry.lastUpdate || Date.now() });
            });
            const activeDownloads = Array.from(normalized.values());
            const queueSnapshot = {
              ...downloadTaskRegistry.getQueueSnapshot(),
              maxConcurrent: Number.isFinite(downloadTaskRegistry.maxConcurrent) && downloadTaskRegistry.maxConcurrent > 0
                ? downloadTaskRegistry.maxConcurrent
                : maxConcurrentDownloads,
            };
            const queueItems = queuedEntries.map((entry) => ({ id: String(entry.id), filename: entry.videoInfo?.title || entry.videoInfo?.filename || 'Video', status: entry.status || 'Queued', queuedAt: entry.queueTimestamp || entry.lastUpdate || Date.now() }));
            return { activeDownloads, queueItems, queue: queueSnapshot, downloads: activeDownloads };
          })();
          sendResponse?.({ success: true, ...snapshot });
        } catch (error) {
          sendResponse?.({ success: false, error: error?.message || 'Unable to read download status' });
        }
      })();
      return true;
    }

    case "getProgress":
      sendResponse({
        success: true,
        progress: currentDownloadProgress,
      });
      break;

    case "sproutVideoDetected":
      // Handle video detection from content script
      console.log(" SproutVideo detected:", request.videoId);
      // Could update icon or show notification here
      break;

    default:
      console.warn(" Unknown action:", request.action);
      sendResponse({ success: false, error: "Unknown action" });
  }

  return true; // Indicates that the response is sent asynchronously
});
