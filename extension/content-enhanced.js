// Content script for SproutVideo downloader
console.log("SproutVideo downloader content script loaded");

const SITE_CONFIG = (typeof globalThis !== "undefined" && globalThis.SiteConfig) || {};
const COLORS = SITE_CONFIG.COLORS || {};
const FLAGS = SITE_CONFIG.FLAGS || {};
const OVERLAY_ENABLED = FLAGS.ENABLE_DOWNLOAD_OVERLAY !== false;
const DOWNLOAD_MANAGER_ENABLED = FLAGS.ENABLE_DOWNLOAD_MANAGER !== false;
const ACCENT_COLOR = COLORS.brandAccent || "#00ce7c";
const ACCENT_HOVER_COLOR = COLORS.brandAccentHover || "#00b36a";
const TEXT_COLOR = COLORS.textPrimary || "#ffffff";

const OVERLAY_BUTTON_ATTR = "data-sprout-download-button";
const PLAYER_SCAN_SELECTORS = [
  ".player-video-holder",
  ".sproutvideo-player",
  ".sproutvideo-video-wrapper",
  ".sprout-player",
  ".sprout-video",
  ".video-container",
  ".videoWrapper",
  "iframe[src*='videos.sproutvideo.com/embed']",
  "iframe[src*='vids.io']",
  "video"
];

let extensionActivated = false;
let overlayObserver = null;
let overlayScanScheduled = false;
const processedContainers = new WeakSet();
const overlayButtons = new Set();

// Function to extract SproutVideo information from the current page
function extractVideoInfo() {
  const url = window.location.href;
  console.log("🔍 Analyzing URL:", url);

  let videoInfo = {
    id: null,
    title: null,
    url: url,
    embedUrl: null,
    hasEmbedData: false,
    isSproutVideo: false,
    duration: null,
    thumbnail: null,
    description: null,
    owner: null,
    method: "page_extraction",
  };

  // Look for SproutVideo info in various places
  const sproutInfo = findSproutVideoInfo();
  
  if (!sproutInfo) {
    console.log("❌ No SproutVideo found on this page");
    return null;
  }

  videoInfo.id = sproutInfo.id;
  videoInfo.embedUrl = sproutInfo.embedUrl;
  videoInfo.directVideoUrl = sproutInfo.directVideoUrl;
  videoInfo.hasEmbedData = sproutInfo.hasEmbedData || false;
  videoInfo.isSproutVideo = true;
  console.log("✅ Found SproutVideo:", sproutInfo);

  // Try to extract information from SproutVideo embed data
  const embedData = findSproutVideoEmbedData(sproutInfo.id);
  if (embedData) {
    console.log("✅ Found SproutVideo embed data");
    videoInfo = extractFromEmbedData(embedData, videoInfo);
  }

  // Fallback to DOM extraction if embed data is not available
  if (!videoInfo.title) {
    videoInfo.title = extractTitleFromDOM() || `SproutVideo ${sproutInfo.id}`;
  }

  if (!videoInfo.description) {
    videoInfo.description = extractDescriptionFromDOM();
  }

  if (!videoInfo.thumbnail) {
    videoInfo.thumbnail = extractThumbnailFromDOM();
  }

  console.log("📝 Final video info:", videoInfo);
  return videoInfo;
}

// Function to find SproutVideo ID and embed URL from various sources
function findSproutVideoInfo() {
  const url = window.location.href;
  console.log("🔍 Searching for SproutVideo content on:", url);

  try {
    if (Array.isArray(window.videos) && window.videos.length) {
      const currentIndex = Number(window.PL?.currentVideo ?? 0);
      const currentVideo = window.videos[currentIndex] || window.videos[0];
      if (currentVideo?.id) {
        const qs = typeof window.qs === "string" ? window.qs : "";
        console.log("✅ Using playlist frame state for current video:", currentVideo.id);
        return {
          id: currentVideo.id,
          embedUrl: currentVideo.st
            ? `https://videos.sproutvideo.com/embed/${currentVideo.id}/${currentVideo.st}?${qs}`
            : url,
        };
      }
    }
  } catch (_) {}

  try {
    if (window.parent && window.parent !== window && Array.isArray(window.parent.videos)) {
      const currentIndex = Number(window.parent.PL?.currentVideo ?? 0);
      const currentVideo = window.parent.videos[currentIndex] || window.parent.videos[0];
      if (currentVideo?.id) {
        const qs = typeof window.parent.qs === "string" ? window.parent.qs : "";
        console.log("✅ Using playlist parent state for current video:", currentVideo.id);
        return {
          id: currentVideo.id,
          embedUrl: currentVideo.st
            ? `https://videos.sproutvideo.com/embed/${currentVideo.id}/${currentVideo.st}?${qs}`
            : url,
        };
      }
    }
  } catch (_) {}
  
  // Method 1: PRIORITY - Check if we're on a SproutVideo embed page first
  const embedMatch = url.match(/videos\.sproutvideo\.com\/embed\/([a-f0-9]{18})/);
  if (embedMatch) {
    console.log("✅ Found video ID in embed URL:", embedMatch[1]);
    return { id: embedMatch[1], embedUrl: url };
  }
  
  // Method 2: Look for direct video URLs (CloudFront, etc.) - but NOT blob URLs
  console.log("🎯 Checking for direct video URLs...");
  const videoElements = document.querySelectorAll('video[src], video[data-src], video source[src]');
  console.log("📹 Found", videoElements.length, "video elements");
  
  for (const video of videoElements) {
    const src = video.src || video.getAttribute('src') || video.getAttribute('data-src');
    console.log("🔍 Checking video src:", src);
    
    // Skip blob URLs - these are temporary client-side references
    if (src && !src.startsWith('blob:') && (src.includes('cloudfront.net') || src.includes('sproutvideo') || src.match(/\.mp4$/))) {
      // Generate a fake ID for direct URLs
      const fakeId = 'direct_' + btoa(src).slice(0, 16);
      console.log("✅ Found direct video URL:", src);
      return { 
        id: fakeId, 
        embedUrl: url, 
        directVideoUrl: src,
        isDirect: true 
      };
    }
  }
  
  // Method 3: Check for vids.io URLs
  const vidsMatch = url.match(/[\w-]+\.vids\.io\/videos\/([a-f0-9]{18})/);
  if (vidsMatch) {
    console.log("✅ Found video ID in vids.io URL:", vidsMatch[1]);
    return { id: vidsMatch[1], embedUrl: url };
  }
  
  // Method 4: Look for SproutVideo iframes (lower priority)
  console.log("🔍 Checking for SproutVideo iframes...");
  const iframes = document.querySelectorAll('iframe[src*="sproutvideo"], iframe[src*="vids.io"]');
  console.log("📱 Found", iframes.length, "SproutVideo iframes");
  
  for (const iframe of iframes) {
    const src = iframe.src;
    const match = src.match(/(?:embed\/|videos\/)([a-f0-9]{18})/);
    if (match) {
      console.log("✅ Found video ID in iframe:", match[1]);
      return { id: match[1], embedUrl: src };
    }

    const playlistMatch = src.match(/videos\.sproutvideo\.com\/playlist\/([a-f0-9]+)\/([a-f0-9]+)/i);
    if (playlistMatch) {
      console.log("✅ Found SproutVideo playlist iframe:", src);
      return {
        id: null,
        embedUrl: src,
        playlistUrl: src,
        isPlaylist: true,
      };
    }
  }
  
  // Method 5: Look for SproutVideo embed scripts (more comprehensive)
  const scripts = document.querySelectorAll('script');
  for (const script of scripts) {
    const content = script.textContent || script.innerHTML;
    
    // Look for SproutVideo embed URLs in script content
    const embedUrlMatch = content.match(/["'](https:\/\/videos\.sproutvideo\.com\/embed\/[a-f0-9]{18}[^"']*)["']/);
    if (embedUrlMatch) {
      const embedUrl = embedUrlMatch[1];
      const idMatch = embedUrl.match(/\/embed\/([a-f0-9]{18})/);
      if (idMatch) {
        console.log("✅ Found embed URL in script:", embedUrl);
        return { id: idMatch[1], embedUrl: embedUrl };
      }
    }

    const playlistUrlMatch = content.match(/["'](https:\/\/videos\.sproutvideo\.com\/playlist\/[a-f0-9]+\/[a-f0-9]+[^"']*)["']/i);
    if (playlistUrlMatch) {
      const playlistUrl = playlistUrlMatch[1];
      console.log("✅ Found playlist URL in script:", playlistUrl);
      return {
        id: null,
        embedUrl: playlistUrl,
        playlistUrl,
        isPlaylist: true,
      };
    }
    
    // Look for vids.io URLs in script content
    const vidsUrlMatch = content.match(/["'](https:\/\/[\w-]+\.vids\.io\/videos\/[a-f0-9]{18}[^"']*)["']/);
    if (vidsUrlMatch) {
      const embedUrl = vidsUrlMatch[1];
      const idMatch = embedUrl.match(/\/videos\/([a-f0-9]{18})/);
      if (idMatch) {
        console.log("✅ Found vids.io URL in script:", embedUrl);
        return { id: idMatch[1], embedUrl: embedUrl };
      }
    }
    
    // Look for base64 encoded data that might contain video ID
    const base64Match = content.match(/(?:var|const|let)\s+(?:dat|playerInfo|videoInfo)\s*=\s*["']([A-Za-z0-9+/_=-]+)["']/);
    if (base64Match) {
      try {
        const normalized = base64Match[1].replace(/-/g, '+').replace(/_/g, '/');
        const decoded = atob(normalized);
        const videoIdMatch = decoded.match(/"videoUid"\s*:\s*"([a-f0-9]{18})"/); 
        if (videoIdMatch) {
          console.log("✅ Found video ID in base64 data:", videoIdMatch[1]);
          // If we found base64 data, we're likely on the embed page already
          return { id: videoIdMatch[1], embedUrl: url, hasEmbedData: true };
        }
      } catch (e) {
        // Continue searching
      }
    }
  }
  
  console.log("❌ No SproutVideo found");
  return null;
}

// Function to find SproutVideo embed data
function findSproutVideoEmbedData(videoId) {
  // Look for base64 encoded player data
  const scripts = document.querySelectorAll('script');
  for (const script of scripts) {
    const content = script.textContent || script.innerHTML;
    const base64Match = content.match(/(?:var|const|let)\s+(?:dat|playerInfo|videoInfo)\s*=\s*["']([A-Za-z0-9+/_=-]+)["']/);
    if (base64Match) {
      try {
        const normalized = base64Match[1].replace(/-/g, '+').replace(/_/g, '/');
        const decoded = atob(normalized);
        const playerData = JSON.parse(decoded);
        if (playerData.videoUid === videoId) {
          console.log("✅ Found matching SproutVideo embed data");
          return playerData;
        }
      } catch (e) {
        // Continue searching
      }
    }
  }
  
  return null;
}

// Function to extract info from SproutVideo embed data
function extractFromEmbedData(playerData, videoInfo) {
  if (playerData.title) {
    videoInfo.title = playerData.title;
  }
  
  if (playerData.duration) {
    videoInfo.duration = Math.floor(playerData.duration);
  }

  if (playerData.posterframe_url) {
    videoInfo.thumbnail = playerData.posterframe_url;
  }

  videoInfo.method = "embed_data_extraction";
  return videoInfo;
}

// Function to extract title from DOM
function extractTitleFromDOM() {
  // Try various selectors for title
  const titleSelectors = [
    'meta[property="og:title"]',
    'meta[name="twitter:title"]',
    'h1',
    'title'
  ];

  for (const selector of titleSelectors) {
    const element = document.querySelector(selector);
    if (element) {
      const title = element.content || element.textContent;
      if (title && title.trim()) {
        return title.trim();
      }
    }
  }

  return null;
}

// Function to extract description from DOM
function extractDescriptionFromDOM() {
  const descriptionSelectors = [
    'meta[property="og:description"]',
    'meta[name="twitter:description"]',
    'meta[name="description"]'
  ];

  for (const selector of descriptionSelectors) {
    const element = document.querySelector(selector);
    if (element && element.content) {
      return element.content.trim();
    }
  }

  return null;
}

// Function to extract thumbnail from DOM
function extractThumbnailFromDOM() {
  const thumbnailSelectors = [
    'meta[property="og:image"]',
    'meta[name="twitter:image"]',
    'img[alt*="thumbnail"]',
    'img[alt*="video"]',
    '.sprout-video img',
    'video[poster]'
  ];

  for (const selector of thumbnailSelectors) {
    const element = document.querySelector(selector);
    if (element) {
      const thumbnailUrl = element.content || element.poster || element.src;
      if (thumbnailUrl) {
        return thumbnailUrl;
      }
    }
  }

  return null;
}

function applyActivationState(isActive, { triggerScan = false } = {}) {
  const normalized = !!isActive;
  const changed = extensionActivated !== normalized;
  extensionActivated = normalized;
  refreshOverlayButtons();
  if (extensionActivated && (triggerScan || changed)) {
    scheduleOverlayScan();
  }
}

function refreshActivationStatus(triggerScan = false) {
  try {
    chrome.storage.local.get(['isActivated'], (data) => {
      const active = !!(data && data.isActivated);
      applyActivationState(active, { triggerScan });
    });
  } catch (error) {
    console.warn('⚠️ Unable to read activation status:', error?.message || error);
    applyActivationState(false);
  }
}

function refreshOverlayButtons() {
  overlayButtons.forEach((button) => {
    if (!button || !button.isConnected) {
      overlayButtons.delete(button);
      return;
    }
    updateOverlayButtonState(button);
  });
}

function updateOverlayButtonState(button) {
  if (!button) return;
  const enabled = extensionActivated && DOWNLOAD_MANAGER_ENABLED && OVERLAY_ENABLED;
  button.disabled = !enabled;
  button.style.opacity = enabled ? '0.92' : '0.5';
  button.title = enabled
    ? 'Download this video'
    : 'Activate SproutVideo Downloader to enable downloads';
}

function getCurrentPlaylistPlaybackInfo() {
  try {
    const playlistWindow =
      (Array.isArray(window.videos) && window.videos.length ? window : null) ||
      ((() => {
        try {
          return window.parent && window.parent !== window && Array.isArray(window.parent.videos) && window.parent.videos.length
            ? window.parent
            : null;
        } catch (_) {
          return null;
        }
      })());

    if (!playlistWindow) return null;

    const currentIndex = Number(playlistWindow.PL?.currentVideo ?? 0);
    const currentVideo = playlistWindow.videos[currentIndex] || playlistWindow.videos[0];
    if (!currentVideo?.id) return null;

    const anchor = playlistWindow.document.getElementById(`pl-${currentIndex}-${currentVideo.id}`);
    const title =
      anchor?.querySelector('.title')?.textContent?.trim() ||
      anchor?.textContent?.trim() ||
      null;
    const thumbnail =
      anchor?.querySelector('img')?.getAttribute('src') ||
      anchor?.querySelector('img')?.src ||
      null;

    const playerWindow = playlistWindow.document.getElementById('player')?.contentWindow;
    const entries = playerWindow?.performance?.getEntriesByType
      ? playerWindow.performance.getEntriesByType('resource').map((entry) => entry.name)
      : [];

    let hlsManifestUrl =
      entries
        .slice()
        .reverse()
        .find((name) => /\/video\/index\.m3u8\?/i.test(name)) ||
      null;

    if (!hlsManifestUrl) {
      const qualityManifestUrl = entries
        .slice()
        .reverse()
        .find((name) => /\/video\/\d+\.m3u8\?/i.test(name));
      if (qualityManifestUrl) {
        hlsManifestUrl = qualityManifestUrl.replace(/\/video\/\d+\.m3u8\?/i, '/video/index.m3u8?');
      }
    }

    return {
      id: currentVideo.id,
      title,
      thumbnail,
      hlsManifestUrl,
    };
  } catch (error) {
    console.warn('⚠️ Failed to inspect playlist playback state:', error?.message || error);
    return null;
  }
}

function ensureContainerPositioning(container) {
  try {
    const style = window.getComputedStyle(container);
    if (!style || !style.position || style.position === 'static') {
      container.style.position = 'relative';
    }
  } catch (_) {}
}

function findPlayerContainers(root = document) {
  const results = new Set();
  for (const selector of PLAYER_SCAN_SELECTORS) {
    let nodes;
    try {
      nodes = root.querySelectorAll(selector);
    } catch (_) {
      continue;
    }
    nodes.forEach((node) => {
      let container = node;
      if (node.matches && node.matches('video, iframe')) {
        const wrapper = node.closest(
          '.sproutvideo-player, .sprout-video, .sproutvideo-video-wrapper, .sprout-player, .svp-player, .video-container, .videoWrapper, .embed-responsive, .videoWrapper-16x9'
        );
        container = wrapper || node.parentElement || node;
      }
      if (!container) return;
      if (container instanceof HTMLVideoElement || container instanceof HTMLIFrameElement) {
        container = container.parentElement || container;
      }
      if (!(container instanceof HTMLElement)) return;
      if (!container.isConnected) return;
      if (!container.querySelector) return;
      const containsMedia =
        container.matches('video') ||
        container.querySelector('video') ||
        container.querySelector("iframe[src*='videos.sproutvideo.com/embed']") ||
        container.querySelector("iframe[src*='vids.io']");
      if (!containsMedia) return;
      results.add(container);
    });
  }
  return Array.from(results);
}

function createOverlayButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute(OVERLAY_BUTTON_ATTR, 'true');
  button.textContent = 'Download';
  button.style.position = 'absolute';
  button.style.top = '12px';
  button.style.right = '12px';
  button.style.padding = '6px 10px';
  button.style.fontSize = '12px';
  button.style.fontWeight = '600';
  button.style.lineHeight = '1';
  button.style.border = 'none';
  button.style.borderRadius = '6px';
  button.style.background = ACCENT_COLOR;
  button.style.color = TEXT_COLOR;
  button.style.boxShadow = '0 2px 8px rgba(0,0,0,0.35)';
  button.style.cursor = 'pointer';
  button.style.opacity = extensionActivated ? '0.92' : '0.5';
  button.style.zIndex = '2147483646';
  button.style.pointerEvents = 'auto';
  button.style.transition = 'opacity .2s ease, transform .1s ease';
  button.dataset.busy = 'false';

  button.addEventListener('mouseenter', () => {
    if (!button.disabled) button.style.opacity = '1';
  });
  button.addEventListener('mouseleave', () => {
    if (!button.disabled) button.style.opacity = '0.92';
  });
  button.addEventListener('mousedown', () => {
    if (!button.disabled) button.style.transform = 'scale(0.98)';
  });
  button.addEventListener('mouseup', () => {
    button.style.transform = 'scale(1)';
  });
  // Must be non-passive since handler calls preventDefault/stopPropagation
  button.addEventListener('click', handleOverlayButtonClick, { passive: false });

  overlayButtons.add(button);
  updateOverlayButtonState(button);
  return button;
}

async function handleOverlayButtonClick(event) {
  try {
    event.preventDefault();
    event.stopPropagation();
  } catch (_) {}

  const button = event.currentTarget;
  if (!button) return;
  if (button.dataset.busy === 'true') return;
  if (!extensionActivated || !DOWNLOAD_MANAGER_ENABLED) {
    updateOverlayButtonState(button);
    return;
  }

  button.dataset.busy = 'true';
  const originalText = button.textContent;
  button.textContent = 'Starting...';
  button.disabled = true;
  let failure = null;

  try {
    if (globalThis.globalDownloadManager && typeof globalThis.globalDownloadManager.show === 'function') {
      try { globalThis.globalDownloadManager.show(); } catch (_) {}
    } else {
      chrome.runtime.sendMessage({ action: 'openDownloadManager' }).catch(() => {});
    }
  } catch (_) {}

  try {
    const localVideo = extractVideoInfo();
    const payload = { action: 'downloadVideo', source: 'overlay-button' };
    if (localVideo?.id) payload.videoId = localVideo.id;
    if (localVideo?.embedUrl) payload.embedUrl = localVideo.embedUrl;
    const playlistPlayback = getCurrentPlaylistPlaybackInfo();
    if (playlistPlayback?.id) payload.videoId = playlistPlayback.id;
    if (playlistPlayback?.title) payload.videoTitle = playlistPlayback.title;
    if (playlistPlayback?.thumbnail) payload.thumbnail = playlistPlayback.thumbnail;
    if (playlistPlayback?.hlsManifestUrl) payload.hlsManifestUrl = playlistPlayback.hlsManifestUrl;
    const response = await sendRuntimeMessage(payload);
    if (!response || response.success === false) {
      failure = (response && response.error) || 'Download failed';
      console.warn('⚠️ Overlay download request failed:', response?.error);
    }
  } catch (error) {
    failure = (error && error.message) || 'Download failed';
    console.error('❌ Overlay download error:', error?.message || error);
  } finally {
    // A refused start used to flip straight back to "Download" with no message, so it looked like nothing happened.
    if (failure) {
      button.textContent = 'Download failed';
      button.title = String(failure);
    }
    setTimeout(() => {
      button.dataset.busy = 'false';
      button.textContent = originalText;
      updateOverlayButtonState(button);
    }, failure ? 4000 : 1200);
  }
}

function sendRuntimeMessage(payload) {
  if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) {
    return Promise.reject(new Error('Runtime messaging unavailable'));
  }
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(response);
        }
      });
    } catch (error) {
      resolve({ success: false, error: error?.message || String(error) });
    }
  });
}

function attachOverlayButton(container) {
  if (!container || processedContainers.has(container)) return;
  if (container.querySelector(`[${OVERLAY_BUTTON_ATTR}]`)) {
    processedContainers.add(container);
    return;
  }
  ensureContainerPositioning(container);
  const button = createOverlayButton();
  try {
    container.appendChild(button);
    processedContainers.add(container);
  } catch (error) {
    overlayButtons.delete(button);
  }
}

function attachOverlayButtons(root = document) {
  const containers = findPlayerContainers(root);
  containers.forEach((container) => attachOverlayButton(container));
}

function scheduleOverlayScan(root = document) {
  if (!OVERLAY_ENABLED || !DOWNLOAD_MANAGER_ENABLED) return;
  if (!extensionActivated) return;
  if (overlayScanScheduled) return;
  overlayScanScheduled = true;
  requestAnimationFrame(() => {
    overlayScanScheduled = false;
    try {
      attachOverlayButtons(root);
    } catch (error) {
      console.warn('⚠️ Overlay scan failed:', error?.message || error);
    }
  });
}

function initializeOverlayFeature() {
  if (!OVERLAY_ENABLED || !DOWNLOAD_MANAGER_ENABLED) return;
  if (overlayObserver) return;
  try {
    overlayObserver = new MutationObserver((mutations) => {
      if (!extensionActivated) return;
      for (const mutation of mutations) {
        if ((mutation.addedNodes && mutation.addedNodes.length) || mutation.type === 'childList') {
          scheduleOverlayScan();
          return;
        }
        if (mutation.type === 'attributes' && mutation.target && mutation.target.matches && mutation.target.matches('video, iframe')) {
          scheduleOverlayScan();
          return;
        }
      }
    });
    overlayObserver.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'class']
    });
  } catch (error) {
    console.warn('⚠️ Failed to start overlay observer:', error?.message || error);
  }
  scheduleOverlayScan();
}

if (OVERLAY_ENABLED && DOWNLOAD_MANAGER_ENABLED) {
  refreshActivationStatus(false);
  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      if (Object.prototype.hasOwnProperty.call(changes, 'isActivated')) {
        applyActivationState(!!changes.isActivated.newValue, { triggerScan: true });
      }
    });
  } catch (error) {
    console.warn('⚠️ Unable to subscribe to activation changes:', error?.message || error);
  }
}

// Listen for messages from the background script
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "getVideoInfo") {
    try {
      console.log("Content script extracting SproutVideo info from page");
      const videoInfo = extractVideoInfo();
      sendResponse({
        success: true,
        data: videoInfo,
      });
    } catch (error) {
      console.error("Error in content script getVideoInfo:", error);
      sendResponse({
        success: false,
        error: {
          name: error.name || 'Error',
          message: error.message || 'Unknown error in content script',
          stack: error.stack
        }
      });
    }
    // We responded synchronously; no async response expected
    return false;
  }
  // For all other actions we don't respond; avoid returning true to prevent channel warnings
  return false;
});

// Auto-detect SproutVideo on page load
document.addEventListener('DOMContentLoaded', () => {
  if (OVERLAY_ENABLED && DOWNLOAD_MANAGER_ENABLED) {
    initializeOverlayFeature();
    refreshActivationStatus(true);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) scheduleOverlayScan();
    });
  }

  const sproutInfo = findSproutVideoInfo();
  if (sproutInfo) {
    console.log("🎥 SproutVideo detected on page:", sproutInfo);
    chrome.runtime.sendMessage({
      action: "sproutVideoDetected",
      videoId: sproutInfo.id,
      embedUrl: sproutInfo.embedUrl
    }).catch(err => {
      console.log("Background script not ready:", err);
    });
  }
});
