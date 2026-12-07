# SproutVideo Downloader

A Manifest V3 Chromium extension for saving SproutVideo-hosted streams—including custom-domain course portals, client review galleries, and private member embeds—directly to local MP4 files.

## Technical Highlights

SproutVideo frequently delivers media behind short-lived signed HLS playlists embedded inside third-party websites (`*.sproutvideo.com`, `videos.sproutvideo.com`, and custom-CNAME video portals). This extension inspects the active browser tab, captures playable stream variants as the player initializes, and remuxes segments locally into standard `.mp4` files.

### Key Capabilities
- **Custom-domain & iframe detection:** Locates SproutVideo players embedded inside membership portals, agency client hubs, and LMS pages.
- **Selectable quality tiers:** Lists available adaptive bitrate renditions (720p, 1080p, source resolution when exposed by the manifest) prior to saving.
- **Local browser muxing:** Combines video and audio tracks client-side using `serp-stream-engine` without routing streams through remote servers.
- **Authenticated session support:** Works seamlessly with password-protected or login-gated SproutVideo pages you already have permission to view.

## Repository Layout

- `extension/manifest.json` — Manifest V3 service worker, offscreen muxer, and content script declarations
- `extension/modules/serp-stream-engine/` — Adaptive stream fetcher, segment reassembly, and MP4 output pipeline
- `scripts/package-extension.mjs` — Deterministic zip packager for local Chromium loading

## Installing Locally

1. Grab the latest release bundle from [GitHub Releases](https://github.com/GanjaFarmer/sprout-video-downloader/releases) or build it locally with `node scripts/package-extension.mjs`.
2. Unzip the folder somewhere permanent on disk.
3. Visit `chrome://extensions`, toggle **Developer mode** on, click **Load unpacked**, and point Chromium to the unzipped folder.
4. Open a page containing a SproutVideo player, start playback briefly so the manifest loads, and click the extension icon to choose a resolution and save.

## Links & Updates

- Official product overview & Chrome installation details: [SproutVideo Downloader](https://apps.serp.co/sprout-video-downloader?via=github)

## Usage Notice

Intended strictly for backing up videos you own or are authorized to archive for offline reference. Please honor content owners' licensing terms.

## License

MIT — see [LICENSE](./LICENSE).
