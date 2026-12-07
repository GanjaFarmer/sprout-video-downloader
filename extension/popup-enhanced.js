// popup-enhanced.js

document.addEventListener("DOMContentLoaded", () => {
  console.log("Popup script loaded and DOM ready");

  const statusDiv = document.getElementById("status");
  const videoInfoDiv = document.getElementById("videoInfo");
  const downloadBtn = document.getElementById("downloadBtn");
  // Removed URL input and process button elements
  const passwordSection = document.getElementById("passwordSection");
  const passwordInput = document.getElementById("passwordInput");
  const passwordSubmitBtn = document.getElementById("passwordSubmitBtn");
  const helpBtn = document.getElementById("helpBtn");
  const helpTextDisplay = document.getElementById("helpTextDisplay");
  const bootSplash = document.getElementById("bootSplash");
  const activationSection = document.getElementById("activationSection");
  const mainContent = document.getElementById("mainContent");
  const licenseKeyInput = document.getElementById("licenseKeyInput");
  const emailInput = document.getElementById("emailInput");
  const activateBtn = document.getElementById("activateBtn");
  const activationStatus = document.getElementById("activationStatus");
  const embedDetected = document.getElementById("embedDetected");
  const videoSelectionSection = document.getElementById("videoSelectionSection");
  const videoList = document.getElementById("videoList");
  const selectedVideoHeader = document.getElementById("selectedVideoHeader");
  const qualitySection = document.getElementById("qualitySection");
  const qualitySelect = document.getElementById("qualitySelect");
  const progressContainer = document.getElementById("progress");
  const progressFill = document.getElementById("progressFill");
  const progressText = document.getElementById("progressText");
  const progressSpeed = document.getElementById("progressSpeed");
  const cancelBtn = document.getElementById("cancelBtn");
  const downloadBtnText = downloadBtn?.querySelector(".btn-text");
  const defaultDownloadBtnText = downloadBtnText?.textContent || "Download Video";
  const inProgressStatusMessage =
    "Download in progress. Check the side panel on supported pages for progress.";
  const hasInlineProgressUI = Boolean(
    progressContainer &&
      progressFill &&
      progressText &&
      progressSpeed &&
      cancelBtn
  );
  // Queue status element removed for parity with Vimeo implementation
  console.log("Inline progress UI available:", hasInlineProgressUI);

  let currentVideoInfo = null;
  let availableVideoInfos = [];
  let downloadInProgress = false;
  let mainContentInitialized = false;

  function getAuth() {
    return globalThis.Auth || null;
  }

  async function waitForAuth(timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const auth = getAuth();
      if (auth && typeof auth.checkActivationStatus === "function") {
        return auth;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return getAuth();
  }

  function setDownloadButtonLabel(text) {
    if (downloadBtnText) {
      downloadBtnText.textContent = text;
    }
  }

  function resetDownloadButtonLabel() {
    setDownloadButtonLabel(defaultDownloadBtnText);
  }

  function setCancelButtonEnabled(enabled) {
    if (cancelBtn) {
      cancelBtn.disabled = !enabled;
    }
  }

  function showStatus(message, type = "info") {
    // Clear any previous content
    statusDiv.innerHTML = '';
    statusDiv.className = `status ${type}`;
    
    // Check if this is the "Navigate to a page with a SproutVideo to begin." message
    if (message === "Navigate to a page with a SproutVideo to begin.") {
      // Create text span
      const textSpan = document.createElement('span');
      textSpan.textContent = message;
      statusDiv.appendChild(textSpan);
      
      // Create refresh button
      const refreshBtn = document.createElement('button');
      refreshBtn.textContent = 'Refresh';
      refreshBtn.className = 'refresh-btn';
      refreshBtn.title = 'Try to detect SproutVideo again';
      
      // Add click handler to refresh detection
      refreshBtn.addEventListener('click', () => {
        console.log('🔄 Refresh button clicked - retrying video detection');
        showStatus("Checking current page for SproutVideo...", "loading");
        checkCurrentTabForVideo();
      });
      
      statusDiv.appendChild(refreshBtn);
    } else {
      // For other messages, just set text content as before
      statusDiv.textContent = message;
    }
    
    console.log(`Status [${type}]: ${message}`);
  }

  function clearStatus() {
    statusDiv.innerHTML = "";
    statusDiv.textContent = "";
    statusDiv.className = "status hidden";
  }

  function showProgress(percentage, status, speed = "") {
    console.log(`Progress: ${percentage}% - ${status}`);

    downloadInProgress = true;
    const safePercentage = Math.max(0, Math.min(100, Number(percentage) || 0));
    const isComplete = safePercentage >= 100;

    if (!isComplete) {
      downloadBtn.disabled = true;
    }

    if (hasInlineProgressUI) {
      progressContainer.classList.remove("hidden");
      progressFill.style.width = `${safePercentage}%`;
      progressText.textContent = `${Math.round(safePercentage)}%`;
      progressSpeed.textContent = speed;
      setCancelButtonEnabled(true);
    } else if (isComplete) {
      setDownloadButtonLabel("Download Complete");
    } else {
      setDownloadButtonLabel("Downloading...");
    }

    if (isComplete) {
      showStatus(status || "Download completed!", "success");
    } else {
      showStatus(inProgressStatusMessage, "loading");
    }
  }
  function hideProgress() {
    console.log("🔲 Hiding progress");
    downloadInProgress = false;

    setCancelButtonEnabled(false);

    if (hasInlineProgressUI) {
      progressContainer.classList.add("hidden");
      progressFill.style.width = "0%";
      progressText.textContent = "0%";
      progressSpeed.textContent = "";
    }

    resetDownloadButtonLabel();
  }

  function populateQualityDropdown(videoInfo) {
    console.log("🔍 populateQualityDropdown called with videoInfo:", videoInfo);
    console.log("🔍 qualitySection element:", qualitySection);
    console.log("🔍 qualitySelect element:", qualitySelect);
    
    // Clear existing options
    qualitySelect.innerHTML = "";

    // Get available qualities from SproutVideo formats array
    const availableQualities = [];

    if (videoInfo.formats && Array.isArray(videoInfo.formats)) {
      videoInfo.formats.forEach((format, index) => {
        // Determine quality label
        let qualityLabel = "Unknown";
        
        if (format.height && format.width) {
          qualityLabel = `${format.height}p (${format.width}x${format.height})`;
        } else if (format.format_id) {
          qualityLabel = format.format_id;
        }
        
        // Add file size if available
        if (format.filesize) {
          const sizeMB = (format.filesize / (1024 * 1024)).toFixed(1);
          qualityLabel += ` - ${sizeMB}MB`;
        }
        
        // Add extension
        if (format.ext) {
          qualityLabel += ` (.${format.ext})`;
        }
        
        availableQualities.push({
          index: index,
          rendition: qualityLabel,
          quality: format.format_id || qualityLabel,
          width: format.width || 0,
          height: format.height || 0,
          size_short: format.filesize ? `${(format.filesize / (1024 * 1024)).toFixed(1)}MB` : "Unknown size",
          tbr: format.tbr,
          ext: format.ext,
          url: format.url
        });
      });
    }

    // Sort by resolution (height) in descending order, then by quality flag
    availableQualities.sort((a, b) => {
      if (b.height !== a.height) {
        return (b.height || 0) - (a.height || 0);
      }
      return (b.tbr || 0) - (a.tbr || 0);
    });

    // Debug logging
    console.log("🔍 Video formats found:", videoInfo.formats);
    console.log("✅ Available qualities after processing:", availableQualities);

    if (availableQualities.length === 0) {
      // Hide the quality section when no options are available
      qualitySection.classList.add("hidden");
      console.log("🔍 No quality options available - hiding quality selection");
      return;
    }

    if (availableQualities.length === 1) {
      // Never leave the select empty: the one format gets one honest option (no invented
      // height). Its value stays "" so downloadVideo sends exactly what it sent before.
      const only = availableQualities[0];
      const isHls = videoInfo.formats[only.index]?.protocol === "m3u8_native";
      const option = document.createElement("option");
      option.value = "";
      option.textContent = isHls ? "Unknown - HLS" : "Unknown - MP4";
      qualitySelect.appendChild(option);
      qualitySelect.value = "";
      // Hide the quality section when only one option is available (no choice)
      qualitySection.classList.add("hidden");
      console.log("🔍 Only one quality option available - hiding quality selection");
      return;
    }

    // Add options to dropdown
    availableQualities.forEach((quality) => {
      const option = document.createElement("option");
      option.value = quality.index;
      option.textContent = `${quality.quality} - ${quality.size_short}`;
      qualitySelect.appendChild(option);
    });

    // Select the highest quality by default
    if (availableQualities.length > 0) {
      qualitySelect.value = availableQualities[0].index;
    }

    qualitySection.classList.remove("hidden");
  }

  function hideVideoSelection() {
    availableVideoInfos = [];
    if (videoList) {
      videoList.innerHTML = "";
    }
    if (videoSelectionSection) {
      videoSelectionSection.classList.add("hidden");
    }
    if (selectedVideoHeader) {
      selectedVideoHeader.classList.add("hidden");
    }
  }

  function getVideoListLabel(videoInfo, index) {
    const title =
      (videoInfo?.title && String(videoInfo.title).trim()) ||
      (videoInfo?.ariaLabel && String(videoInfo.ariaLabel).trim()) ||
      `Video ${index + 1}`;
    return title;
  }

  function renderVideoSelection(videoInfos) {
    if (!videoSelectionSection || !videoList) return;

    if (!Array.isArray(videoInfos) || videoInfos.length <= 1) {
      hideVideoSelection();
      return;
    }

    availableVideoInfos = videoInfos.slice();
    videoList.innerHTML = "";

    availableVideoInfos.forEach((videoInfo, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "video-list-item";
      if (currentVideoInfo?.id && videoInfo.id === currentVideoInfo.id) {
        button.classList.add("is-selected");
      }

      const thumb = document.createElement("div");
      thumb.className = "video-list-thumb";
      if (videoInfo?.thumbnail) {
        const img = document.createElement("img");
        img.src = videoInfo.thumbnail;
        img.alt = getVideoListLabel(videoInfo, index);
        thumb.appendChild(img);
      } else {
        const fallback = document.createElement("div");
        fallback.className = "video-list-thumb-fallback";
        fallback.textContent = "🎬";
        thumb.appendChild(fallback);
      }

      const copy = document.createElement("div");
      copy.className = "video-list-copy";

      const title = document.createElement("div");
      title.className = "video-list-title";
      title.textContent = getVideoListLabel(videoInfo, index);
      copy.appendChild(title);

      const meta = document.createElement("div");
      meta.className = "video-list-meta";
      if (videoInfo?.duration) {
        const minutes = Math.floor(videoInfo.duration / 60);
        const seconds = Math.floor(videoInfo.duration % 60);
        meta.textContent = `${minutes}:${seconds.toString().padStart(2, "0")}`;
      } else {
        meta.textContent = "";
      }
      copy.appendChild(meta);

      button.appendChild(thumb);
      button.appendChild(copy);
      button.addEventListener("click", async () => {
        await loadSelectedVideoInfo(videoInfo);
      });
      videoList.appendChild(button);
    });

    videoSelectionSection.classList.remove("hidden");
    if (selectedVideoHeader) {
      selectedVideoHeader.classList.remove("hidden");
    }
  }

  async function loadSelectedVideoInfo(videoInfo) {
    if (!videoInfo?.id) return;

    currentVideoInfo = videoInfo;
    renderVideoSelection(availableVideoInfos);

    if (Array.isArray(videoInfo.formats) && videoInfo.formats.length) {
      displayVideoInfo(videoInfo);
      clearStatus();
      return;
    }

    showStatus("Loading selected video...", "loading");

    try {
      const response = await chrome.runtime.sendMessage({
        action: "getVideoInfo",
        videoId: videoInfo.id,
        embedUrl: videoInfo.embedUrl || null,
      });

      if (!response?.success || !response.videoInfo) {
        throw new Error(response?.error || "Failed to load selected video");
      }

      const resolvedVideoInfo = response.videoInfo;
      availableVideoInfos = availableVideoInfos.map((item) =>
        item.id === resolvedVideoInfo.id ? { ...item, ...resolvedVideoInfo, isLite: false } : item
      );
      currentVideoInfo =
        availableVideoInfos.find((item) => item.id === resolvedVideoInfo.id) || resolvedVideoInfo;
      renderVideoSelection(availableVideoInfos);
      displayVideoInfo(currentVideoInfo);
      clearStatus();
    } catch (error) {
      console.error("❌ Failed to load selected video:", error);
      showStatus(error?.message || "Failed to load selected video.", "error");
    }
  }

  function applyDetectedVideoResponse(response, successStatusMessage = "Video info extracted. Ready to download.") {
    const videoInfos = Array.isArray(response?.videoInfos) && response.videoInfos.length
      ? response.videoInfos
      : response?.videoInfo
        ? [response.videoInfo]
        : [];

    if (!videoInfos.length) {
      throw new Error("No video information returned");
    }

    currentVideoInfo = videoInfos[0];
    renderVideoSelection(videoInfos);
    displayVideoInfo(currentVideoInfo);

    if (videoInfos.length > 1) {
      clearStatus();
    } else {
      showStatus(successStatusMessage, "success");
    }
  }

  function displayVideoInfo(videoInfo) {
    console.log("🎬 displayVideoInfo called with:", videoInfo);
    console.log("🎬 videoInfoDiv element:", videoInfoDiv);
    console.log("🎬 Current videoInfo structure:", {
      title: videoInfo.title,
      thumbnail: videoInfo.thumbnail,
      duration: videoInfo.duration,
      owner: videoInfo.owner,
      width: videoInfo.width,
      height: videoInfo.height,
      description: videoInfo.description
    });
    
    currentVideoInfo = videoInfo;

    // Update thumbnail
    const thumbnailImg = document.getElementById("videoThumbnail");
    const thumbnailPlaceholder = document.getElementById("thumbnailPlaceholder");
    
    console.log("🎬 Thumbnail elements:", { thumbnailImg, thumbnailPlaceholder });
    
    if (videoInfo.thumbnail) {
      thumbnailImg.src = videoInfo.thumbnail;
      thumbnailImg.onload = () => {
        thumbnailImg.classList.remove("hidden");
        thumbnailPlaceholder.style.display = "none";
      };
      thumbnailImg.onerror = () => {
        thumbnailImg.classList.add("hidden");
        thumbnailPlaceholder.style.display = "flex";
      };
    } else {
      thumbnailImg.classList.add("hidden");
      thumbnailPlaceholder.style.display = "flex";
    }

    // Update duration badge on thumbnail
    const durationBadge = document.getElementById("durationBadge");
    if (durationBadge) {
      if (videoInfo.duration) {
        const minutes = Math.floor(videoInfo.duration / 60);
        const seconds = Math.floor(videoInfo.duration % 60);
        durationBadge.textContent = `${minutes}:${seconds.toString().padStart(2, '0')}`;
      } else {
        durationBadge.textContent = "";
      }
    }

    // Update video details
    const videoTitle = document.getElementById("videoTitle");
  // Owner & resolution metadata rows removed from UI; keep optional refs for backward compatibility
  const videoOwner = document.getElementById("videoOwner");
  const videoResolution = document.getElementById("videoResolution");
  const videoDescription = document.getElementById("videoDescription"); // may be absent (user removed from HTML)
    
    console.log("🎬 Video detail elements:", { 
      videoTitle, videoOwner, videoResolution, videoDescription 
    });

    videoTitle.textContent = videoInfo.title || "Untitled Video";

    // Display owner in metadata
    if (videoOwner) {
      if (videoInfo.owner) {
        videoOwner.textContent = videoInfo.owner;
      } else {
        videoOwner.textContent = "";
      }
    }

    // Display resolution in metadata
    if (videoResolution) {
      if (videoInfo.width && videoInfo.height) {
        videoResolution.textContent = `${videoInfo.width}x${videoInfo.height}`;
      } else {
        videoResolution.textContent = "";
      }
    }

    // Display description
    if (videoDescription) {
      if (videoInfo.description) {
        videoDescription.textContent = videoInfo.description;
        videoDescription.title = videoInfo.description; // Full text on hover
      } else {
        videoDescription.textContent = "";
      }
    }

    console.log("🎬 Making videoInfoDiv visible...");
    videoInfoDiv.classList.remove("hidden");
    videoInfoDiv.style.display = "block";

    // Populate quality dropdown
    console.log("🎯 About to populate quality dropdown...");
    populateQualityDropdown(videoInfo);

    downloadBtn.disabled = false;
    resetDownloadButtonLabel();
    setCancelButtonEnabled(false);
  }

  // Removed manual URL processing function - now handles auto-detection only

  async function handleDownload() {
    console.log("⬇️ handleDownload called");

    if (!currentVideoInfo) {
      console.error("❌ No video info available for download");
      showStatus(
        "No video information available. Please process a URL first.",
        "error"
      );
      return;
    }

    const videoId = currentVideoInfo?.id;
    const selectedQualityIndex = qualitySelect.value;

    console.log("📤 Starting download with:", {
      videoId,
      selectedQualityIndex,
    });

    if (!videoId) {
      showStatus("No SproutVideo ID found", "error");
      return;
    }

    showStatus(inProgressStatusMessage, "loading");
    downloadBtn.disabled = true;
    setDownloadButtonLabel("Downloading...");
    if (hasInlineProgressUI) {
      setCancelButtonEnabled(true);
    }

    try {
      console.log("📤 Sending downloadVideo message to background");
      const response = await chrome.runtime.sendMessage({
        action: "downloadVideo",
        videoId: videoId,
        selectedFormatIndex: selectedQualityIndex,
      });

      console.log("📥 Received download response from background:", response);

      if (response && response.success) {
        console.log("✅ Download started successfully");
        try { chrome.runtime.sendMessage({ action: 'openDownloadManager' }); } catch (_) {}
        showStatus(inProgressStatusMessage, "loading");
      } else {
        console.error("❌ Download failed:", response?.error);
        resetDownloadButtonLabel();
        downloadBtn.disabled = false;
        setCancelButtonEnabled(false);
        showStatus(
          response?.error || "An unknown error occurred during download.",
          "error"
        );
      }
    } catch (error) {
      console.error("❌ Error in handleDownload:", error);
      resetDownloadButtonLabel();
      downloadBtn.disabled = false;
      setCancelButtonEnabled(false);
      showStatus(`Download Error: ${error.message}`, "error");
    } finally {
      // Don't automatically re-enable the button - let the progress tracking handle it
      console.log("🔄 Download request completed, waiting for progress updates");
    }
  }

  async function handleCancelDownload() {
    console.log("❌ User requested download cancellation");
    
    try {
      // Use a promise wrapper for better error handling
      const response = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ action: "cancelDownload" }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve(response);
          }
        });
      });
      
      if (response && response.success) {
        console.log("✅ Cancel request sent to background");
        showStatus("Cancelling download...", "warning");
        // Don't hide progress here - let the background script send DOWNLOAD_CANCELLED message
      } else {
        console.error("❌ Failed to cancel download:", response?.message || "No response");
        showStatus(response?.message || "No active download to cancel", "warning");
        // If there's nothing to cancel, disable the cancel button
        setCancelButtonEnabled(false);
      }
    } catch (error) {
      console.error("❌ Error cancelling download:", error);
      showStatus("Error communicating with background script", "error");
      // If we can't communicate with background, assume no download and disable cancel button
      setCancelButtonEnabled(false);
    }
  }

  // Event Listeners
  downloadBtn.addEventListener("click", handleDownload);
  cancelBtn?.addEventListener("click", () => {
    console.log("🖱️ Cancel button clicked!");
    console.log("🖱️ Cancel button disabled state:", cancelBtn.disabled);
    console.log("🖱️ Download in progress:", downloadInProgress);
    if (!cancelBtn.disabled) {
      handleCancelDownload();
    } else {
      console.log("⚠️ Cancel button is disabled, ignoring click");
    }
  });
  let helpTimeout;
  helpBtn.addEventListener("click", () => {
    // Clear any existing timeout
    if (helpTimeout) {
      clearTimeout(helpTimeout);
    }

    // Show help text
    helpTextDisplay.classList.remove("hidden");
    
    // Hide help text after 5 seconds
    helpTimeout = setTimeout(() => {
      helpTextDisplay.classList.add("hidden");
    }, 5000);
  });
  if (activateBtn) {
    activateBtn.addEventListener("click", handleActivation);
  }

  // Initialize button states on popup load
  async function initializeButtonStates() {
    try {
      // Check if there's a download in progress using promise wrapper
      const response = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ action: "checkDownloadStatus" }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve(response);
          }
        });
      });
      
      if (response && response.success && response.inProgress) {
        // Download is active, enable cancel button and show current progress
        setCancelButtonEnabled(true);
        downloadBtn.disabled = true;
        
        // If current progress is available, show it immediately
        const currentProgress = response.currentProgress;
        if (currentProgress && (currentProgress.percentage > 0 || currentProgress.status)) {
          showProgress(
            currentProgress.percentage,
            currentProgress.status,
            currentProgress.speed || ""
          );
        } else {
          showStatus("Download in progress...", "loading");
        }
      } else {
        // No download active, disable cancel button
        setCancelButtonEnabled(false);
      }
    } catch (error) {
      console.log("Could not check download status:", error);
      setCancelButtonEnabled(false);
    }
  }

  // Initialize on DOM load
  initializeButtonStates();

  // Removed URL input event listener

  async function handleActivation() {
    const licenseKey = licenseKeyInput.value.trim();
    const email = emailInput.value.trim();

    if (!email) {
      activationStatus.textContent = "Please enter your email.";
      activationStatus.className = "status error";
      return;
    }

    if (!licenseKey) {
      activationStatus.textContent = "Please enter a license key.";
      activationStatus.className = "status error";
      return;
    }

    activationStatus.textContent = "Verifying license key...";
    activationStatus.className = "status loading";
    activateBtn.disabled = true;

    try {
      const result = await Auth.activateLicense(licenseKey, email);
      
      if (result.success) {
        showActivationSuccess();
      } else {
        activationStatus.textContent = result.error || "License verification failed.";
        activationStatus.className = "status error";
      }
    } catch (error) {
      console.error("Error during activation:", error);
      activationStatus.textContent = "An error occurred during verification. Please try again.";
      activationStatus.className = "status error";
    } finally {
      activateBtn.disabled = false;
    }
  }

  async function checkCurrentTabForVideo() {
    // Don't run video detection if download is in progress
    if (downloadInProgress) {
      console.log("⚠️ Download in progress, skipping video detection");
      return;
    }
    
    // Auto-fill URL from current tab
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      console.log("📋 Current tab:", tabs[0]?.url);
      hideVideoSelection();
      if (
        tabs[0] &&
        tabs[0].url &&
        /(sproutvideo\.com|vids\.io)/.test(
          tabs[0].url
        )
      ) {
        console.log("✅ SproutVideo URL detected, auto-processing:", tabs[0].url);
        showStatus(
          "SproutVideo detected. Automatically extracting info...",
          "loading"
        );
        
        // Automatically process the detected video
        try {
          console.log("📤 Sending getVideoInfo message to background with URL:", tabs[0].url);
          const response = await chrome.runtime.sendMessage({
            action: "getVideoInfo",
            url: tabs[0].url,
            password: null,
          });

          console.log("📥 Received response from background:", response);

          if (response && response.success && response.videoInfo) {
            console.log("✅ Video info extracted successfully:", response.videoInfo);
            applyDetectedVideoResponse(response);
            passwordSection.classList.add("hidden");
          } else {
            console.error("❌ Failed to extract video info:", response?.error);
            const errorMessage = response?.error || "Failed to extract video info.";
            hideVideoSelection();
            showStatus(errorMessage, "error");
            // Heuristic: show password prompt on vids.io pages when extraction fails
            if (/\.vids\.io\//.test(tabs[0].url)) {
              passwordSection.classList.remove("hidden");
              passwordInput.focus();
              showStatus(
                "This video may be password-protected. Please provide the password.",
                "error"
              );
            } else if (errorMessage.includes("password-protected")) {
              passwordSection.classList.remove("hidden");
              passwordInput.focus();
              showStatus(
                "This video is password-protected. Please provide the password.",
                "error"
              );
            }
          }
        } catch (error) {
          console.error("❌ Error in auto-processing:", error);
          hideVideoSelection();
          showStatus(`Error: ${error.message}`, "error");
        }
      } else {
        // Check for SproutVideo embed on third-party sites
        showStatus("Checking for SproutVideo embeds...", "loading");
        try {
          const response = await chrome.runtime.sendMessage({
            action: "getVideoInfo",
          });

          if (response && response.success && response.videoInfo) {
            // Found a SproutVideo embed
            embedDetected.classList.remove("hidden");
            applyDetectedVideoResponse(response, "Ready to download embedded video");
          } else {
            console.log("ℹ️ No SproutVideo detected on current page");
            hideVideoSelection();
            showStatus("Navigate to a page with a SproutVideo to begin.", "info");
          }
        } catch (error) {
          console.error("❌ Error checking for embeds:", error);
          hideVideoSelection();
          showStatus("Navigate to a page with a SproutVideo to begin.", "info");
        }
      }
    });
  }

  function showActivationSuccess() {
    activationSection.classList.add("hidden");
    mainContent.classList.remove("hidden");
    showStatus("SproutVideo Downloader activated!", "success");
    
    // Check download state first, then video detection if needed
    setTimeout(() => {
      checkDownloadState();
    }, 1000); // Small delay to let the success message show briefly
  }

  function checkDownloadState() {
    console.log("🔍 Checking download state with background script");
    try {
      chrome.runtime.sendMessage({ action: "checkDownloadStatus" }, (response) => {
        if (chrome.runtime.lastError) {
          console.log("🧹 Cannot check download status:", chrome.runtime.lastError);
          checkCurrentTabForVideo();
          return;
        }
        
        if (response && response.downloadInProgress) {
          console.log("📥 Download in progress, showing progress");
          // Use current progress from background script
          const progress = response.progress || {};
          showProgress(
            progress.percentage || 0,
            progress.status || "Downloading...",
            progress.speed || ""
          );
        } else {
          console.log("🧹 No active download, checking for video");
          if (downloadInProgress) {
            hideProgress();
          }
          showStatus("Checking current page for SproutVideo...", "loading");
          checkCurrentTabForVideo();
        }
      });
    } catch (error) {
      console.log("🧹 Error checking download status:", error);
      checkCurrentTabForVideo();
    }
  }

  function showMainContent() {
    if (mainContentInitialized) {
      return;
    }
    mainContentInitialized = true;
    activationSection.classList.add("hidden");
    mainContent.classList.remove("hidden");
    try {
      if (bootSplash) bootSplash.classList.add("hidden");
    } catch {}
    checkDownloadState();
    // Queue refresh removed
  }

  // Check activation status on load
  // If we were previously activated, avoid a blank popup while a fresh entitlement
  // check runs (network).
  try {
    chrome.storage.local.get(["isActivated"], (data) => {
      if (data && data.isActivated) {
        showMainContent();
      }
    });
  } catch {}

  waitForAuth()
    .then((auth) => {
      if (!auth || typeof auth.checkActivationStatus !== "function") {
        throw new Error("Authentication module failed to load.");
      }
      return auth.checkActivationStatus();
    })
    .then((status) => {
      try {
        if (bootSplash) bootSplash.classList.add("hidden");
      } catch {}
      console.log("🔍 Checking activation status:", status);
      if (status.isActivated) {
        showMainContent();
      } else {
        activationSection.classList.remove("hidden");
        mainContent.classList.add("hidden");
      }
    })
    .catch((error) => {
      console.warn("Error checking activation status:", error);
      try {
        if (bootSplash) bootSplash.classList.add("hidden");
      } catch {}
      activationSection.classList.remove("hidden");
      mainContent.classList.add("hidden");
    });

  // Listen for progress updates from background script
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    console.log("📩 Popup received message:", message);
    
    switch (message.type) {
      case "DOWNLOAD_PROGRESS":
        showProgress(
          message.percentage,
          inProgressStatusMessage,
          message.speed || ""
        );
        break;
      case "DOWNLOAD_COMPLETE":
        downloadInProgress = false;
        showProgress(100, message.status || "Download completed!");
        downloadBtn.disabled = false;
        setCancelButtonEnabled(false);
        setTimeout(() => {
          hideProgress();
          // Reset to initial state by checking for video again
          setTimeout(() => {
            checkCurrentTabForVideo();
          }, 500); // Small delay to ensure progress is hidden first
        }, 3000); // Hide after 3 seconds
        break;
      case "DOWNLOAD_ERROR":
        hideProgress();
        downloadBtn.disabled = false;
        setCancelButtonEnabled(false);
        showStatus(message.error || "Download failed", "error");
        // Reset to initial state after showing error briefly
        setTimeout(() => {
          checkCurrentTabForVideo();
        }, 3000);
        break;
      case "DOWNLOAD_CANCELLED":
        console.log("✅ Download cancelled, resetting UI");
        downloadInProgress = false;
        hideProgress();
        showStatus("Download cancelled", "warning");
        downloadBtn.disabled = false;
        setCancelButtonEnabled(false);
        // Reset to initial state after showing cancellation message briefly
        setTimeout(() => {
          checkCurrentTabForVideo();
        }, 2000);
        break;
    }
  });
  // Queue status logic removed

  // Handle password submission
  passwordSubmitBtn?.addEventListener('click', async () => {
    const pwd = (passwordInput?.value || '').trim();
    if (!pwd) {
      showStatus('Please enter the password.', 'error');
      passwordInput?.focus();
      return;
    }
    try {
      showStatus('Submitting password...', 'loading');
      const resp = await chrome.runtime.sendMessage({ action: 'submitVideoPassword', password: pwd });
      if (resp && resp.success) {
        showStatus('Password accepted. Refreshing video info...', 'success');
        passwordSection?.classList.add('hidden');
        // Retry detection now that session is unlocked
        setTimeout(() => { checkCurrentTabForVideo(); }, 400);
      } else {
        showStatus(resp?.error || 'Incorrect password or unable to unlock.', 'error');
        passwordInput?.focus();
      }
    } catch (e) {
      showStatus(e?.message || 'Password submission failed.', 'error');
      passwordInput?.focus();
    }
  });
});
