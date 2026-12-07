# SproutVideo Downloader - Permissions Justification

This document provides a detailed justification for each permission requested in the SproutVideo Downloader extension manifest.

## Used Permissions

### 1. downloads
**Justification**: Required for downloading SproutVideo content to the user's computer.
**Usage**:
- `background-enhanced.js:753, 845, 981` - Chrome downloads API calls to initiate file downloads
- `background-enhanced.js:784, 876` - Search for downloads by ID to track progress
- `background-enhanced.js:1142` - Cancel active downloads when requested by user

### 2. activeTab
**Justification**: Required to interact with the currently active tab for video detection and URL extraction.
**Usage**:
- `popup.js:33` - Gets current active tab to check if it's a SproutVideo page
- `popup-enhanced.js:511` - Auto-detects SproutVideo content from current tab
- `background-enhanced.js:1032-1034, 1094-1096` - Gets active tab for video extraction and download operations
- Used implicitly through `chrome.tabs.query({active: true, currentWindow: true})` calls

### 3. storage
**Justification**: Required to store user activation status, license information, and settings.
**Usage**:
- `auth.js:99, 117, 137` - Stores/retrieves license activation data and manages user authentication
- `popup.js:73, 239` - Checks and sets activation status for extension functionality

### 4. tabs
**Justification**: Required for tab communication, management, and opening help documentation.
**Usage**:
- `popup.js:45, 99, 260` - Tab communication with content scripts and opening new tabs
- `background-enhanced.js:1042, 1056, 1102` - Sending messages to content scripts for video extraction

### 5. scripting
**Justification**: Required to dynamically inject content scripts when not already loaded on SproutVideo pages.
**Usage**:
- `background-enhanced.js:1049-1052` - Executes content script injection as fallback mechanism
- `popup.js:92-95` - Injects content script for video detection when needed

### 6. offscreen
**Justification**: Required to create offscreen documents for FastStream media processing.
**Usage**:
- `background-enhanced.js:82-84` - Checks for existing offscreen contexts using chrome.runtime.getContexts()
- `background-enhanced.js` - Creates the `offscreen-faststream.html` document for merge/conversion
- `offscreen-faststream-legacy.js` - Processes HLS segments and outputs MP4 in offscreen context

## Host Permissions

### Used Host Permissions
- `https://*.sproutvideo.com/*` - Primary SproutVideo domain and subdomains
- `https://videos.sproutvideo.com/*` - SproutVideo video hosting subdomain
- `https://images.sproutvideo.com/*` - SproutVideo image/thumbnail hosting
- `https://*.vids.io/*` - SproutVideo's shortened URL service
- `https://*.cloudfront.net/*` - AWS CloudFront CDN used by SproutVideo for content delivery

## Recommended to Delete (Unused Permissions)

### None
**Status**: All permissions are used
**Reason**: All six declared permissions (downloads, activeTab, storage, tabs, scripting, offscreen) are actively used throughout the codebase for legitimate SproutVideo downloading functionality. No unused permissions were found.

## Summary

This is a well-designed video downloader extension that properly utilizes all declared permissions for its core functionality:
- **downloads**: For downloading SproutVideo content
- **activeTab**: For accessing the current tab's video content
- **storage**: For managing user authentication and settings
- **tabs**: For tab communication and management
- **scripting**: For dynamic content script injection
- **offscreen**: For background video processing with FastStream

All permissions follow the principle of least privilege and are necessary for the extension's video downloading capabilities.
