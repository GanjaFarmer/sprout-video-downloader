// site-config.js
// Centralized configuration for SproutVideo extension: brand colors and service endpoints

(function () {
  const SiteConfig = {
    SITE_NAME: "SproutVideo",
    POPUP_TITLE: "SproutVideo Downloader",
    activationHeading: "Get started in seconds",
    activationTitle: "Activate SproutVideo Downloader",
    // Auth (SERP OTP + entitlements via https://auth.serp.co)
    AUTH: {
      baseUrl: "https://auth.serp.co",
      entitlement: "sprout-downloader",
      storagePrefix: "sprout-downloader",
      requiresCode: true
    },
    // Service/config values
    WORKER_URL: "https://ghl-check-license-worker-v2.farleythecoder.workers.dev",
    GUMROAD_PRODUCT_ID: "4mxgY8SYSG1LeWAGjt0OuA==",
    GH_LICENSE_ID: "4w1yiRAd3xeBdrKVXToA",
    // Public product page for "Buy Product Key" link
    PRODUCT_URL: "https://serp.ly/sprout-video-downloader?utm_source=extension&utm_medium=in_app&utm_campaign=sprout-downloader",
    // Popup update notifier (GitHub releases)
    UPDATE_CHECK: {
      enabled: true,
      provider: "github-releases",
      repoOwner: "serpapps",
      repoName: "sprout-video-downloader",
      checkIntervalMs: 6 * 60 * 60 * 1000,
      requestTimeoutMs: 8000,
      releaseApiUrl: "https://api.github.com/repos/serpapps/sprout-video-downloader/releases/latest",
      releasePageUrl: "https://github.com/serpapps/sprout-video-downloader/releases/latest"
    },
    // Logging level: 'none' | 'error' | 'warn' | 'log' | 'debug'
    LOG_LEVEL: "debug",
    // Mirror content/popup logs into background console
    LOG_MIRROR_TO_BG: true,
    FLAGS: {
      ENABLE_DOWNLOAD_MANAGER: true,
      ENABLE_DOWNLOAD_OVERLAY: true,
      PREFER_FASTSTREAM: true
    },
    // Entitlement aliases accepted for activation
    AUTH_ENTITLEMENT_ALIASES: [],
    // Brand colors used across popup and in-page UI
    COLORS: {
      brandAccent: "#00ce7c",
      brandAccentHover: "#00b36a",
      bgDark: "#172126",
      bgDarker: "#111a1e",
      borderDark: "#1f2d33",
      inputBorder: "#28414a",
      textPrimary: "#ffffff",
      textMuted: "#98afb7",
      textSubtle: "#c4d6dd",
      success: "#31d158",
      error: "#ff5c5c",
      info: "#23a6f0",
      lightBg: "#ffffff",
      lightBorder: "#e6edf0",
      lightMutedText: "#617380",
      lightPanelBg: "#f4f8f9",
      lightMutedText2: "#8da1ac",
      darkTextStrong: "#102229"
    },
  };

  function toCssVarName(colorKey = "") {
    return String(colorKey)
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .replace(/_/g, "-")
      .toLowerCase();
  }

  function applyThemeVariables(doc = typeof document !== "undefined" ? document : null, colors = SiteConfig.COLORS, styleId = "site-theme-vars") {
    if (!doc) return;
    try {
      if (doc.getElementById(styleId)) return;
      const styleElement = doc.createElement("style");
      styleElement.id = styleId;
      const cssVars = Object.entries(colors || {})
        .filter(([, value]) => value !== undefined && value !== null && String(value) !== "")
        .map(([key, value]) => `--${toCssVarName(key)}:${String(value)};`)
        .join("\n        ");
      styleElement.textContent = `:root{\n        ${cssVars}\n      }`;
      (doc.head || doc.documentElement).appendChild(styleElement);
    } catch {}
  }

  try { globalThis.SiteConfig = SiteConfig; } catch {}

  // Compatibility for auth/* scripts (used by auth.js + auth-ui.js)
  try {
    SiteConfig.AUTH_BASE_URL = SiteConfig.AUTH && SiteConfig.AUTH.baseUrl;
    SiteConfig.AUTH_ENTITLEMENT = SiteConfig.AUTH && SiteConfig.AUTH.entitlement;
    SiteConfig.AUTH_STORAGE_PREFIX = SiteConfig.AUTH && SiteConfig.AUTH.storagePrefix;
    SiteConfig.AUTH_ENTITLEMENT_ALIASES = Array.isArray(SiteConfig.AUTH_ENTITLEMENT_ALIASES)
      ? [...new Set(SiteConfig.AUTH_ENTITLEMENT_ALIASES.map((item) => String(item).trim()).filter(Boolean))]
      : [];
  } catch {}

  try { if (typeof document !== "undefined") applyThemeVariables(document, SiteConfig.COLORS, "serp-auth-theme-vars"); } catch {}
  try { globalThis.applySiteThemeVariables = applyThemeVariables; } catch {}
  try { globalThis.applySproutThemeVariables = applyThemeVariables; } catch {}
  try { applyThemeVariables(); } catch {}

  try {
    const levelMap = { none: "silent", error: "error", warn: "warn", log: "info", info: "info", debug: "debug" };
    const mappedLevel = levelMap[String(SiteConfig.LOG_LEVEL || "").toLowerCase()];
    if (mappedLevel) {
      globalThis.SPROUT_LOG_LEVEL = mappedLevel;
    }
  } catch {}
})();
