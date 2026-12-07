// FastStream-based offscreen script for HLS processing (Enhanced with fMP4 support)
import './site-config.js';
import './logger.js';
try {
  const map = { none: 'silent', error: 'error', warn: 'warn', log: 'info', info: 'info', debug: 'debug' };
  const sc = globalThis.SiteConfig || {};
  const lvl = map[String(sc.LOG_LEVEL || '').toLowerCase()] || undefined;
  if (globalThis.sLogger) {
    try { globalThis.__SPROUT_LOG_FILE__ = globalThis.__SPROUT_LOG_FILE__ || 'sprout-downloader/log.txt'; } catch (_) {}
    globalThis.sLogger.setPrefix('SPROUT-OFFSCREEN');
    if (lvl) globalThis.sLogger.setLevel(lvl);
    try { globalThis.sLogger.file.header('offscreen-faststream-legacy start'); } catch (_) {}
  }
} catch (_) {}
import {
  set as idbSet,
  get as idbGet,
  remove as idbRemove,
} from "./indexed-db.js";

console.log("🚀 FastStream Offscreen script starting...", {
  ua: (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : 'unknown',
});

function logMemory(tag = 'mem') {
  try {
    const m = (typeof performance !== 'undefined' && performance.memory) ? performance.memory : null;
    if (m) {
      console.log(`🧠 ${tag}: used=${m.usedJSHeapSize} total=${m.totalJSHeapSize} limit=${m.jsHeapSizeLimit}`);
    }
  } catch (_) {}
}

// Global variables to hold loaded modules
let SimpleHLS2MP4Converter = null;

// Utility functions
const getBatchSize = (totalSegments) => Math.min(10, totalSegments);

const debugLog = (message, level = "info") => {
  // Only log important messages to reduce spam
  const isImportant = message.includes('❌') || message.includes('✅') || 
                     message.includes('Starting') || message.includes('Failed') || 
                     message.includes('completed') || level === "error";
  
  if (isImportant) {
    console.log(message);
    try {
      chrome.runtime
        .sendMessage({
          type: "DEBUG_MESSAGE",
          message: `📱 FASTSTREAM OFFSCREEN: ${message}`,
          level: level,
        })
        .catch(() => {});
    } catch (error) {}
  }
};

function createMergeProgressReporter(requestId, downloadId) {
  let lastPercent = -1;
  let lastSentAt = 0;

  return (progressValue, status = "Processing and merging segments...") => {
    let percent = Number(progressValue);
    if (!Number.isFinite(percent)) return;
    if (percent <= 1) percent *= 100;
    percent = Math.max(0, Math.min(100, percent));

    const now = Date.now();
    const shouldEmit =
      percent >= lastPercent + 1 ||
      now - lastSentAt >= 400 ||
      percent === 100;
    if (!shouldEmit) return;

    lastPercent = Math.max(lastPercent, percent);
    lastSentAt = now;

    try {
      chrome.runtime
        .sendMessage({
          type: "MERGE_SEGMENTS_PROGRESS",
          requestId,
          downloadId: downloadId ? String(downloadId) : undefined,
          progress: lastPercent,
          status,
        })
        .catch(() => {});
    } catch (_) {}
  };
}

const toUint8Array = (data) => {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data);
};

// Debug helpers for inspecting container signatures
const bytesToHex = (bytes) => Array.from(bytes).map(b => b.toString(16).padStart(2,'0')).join(' ');
const bytesToAscii = (bytes) => Array.from(bytes).map(b => (b >= 32 && b <= 126) ? String.fromCharCode(b) : '.').join('');

async function peekBlobHeader(blob, length = 64) {
  try {
    const slice = blob.slice(0, length);
    const ab = await slice.arrayBuffer();
    return new Uint8Array(ab);
  } catch (_) {
    return new Uint8Array();
  }
}

const containsMP4Box = (data, boxType) => {
  const dataArray = toUint8Array(data);
  const boxBytes = new TextEncoder().encode(boxType);
  for (let i = 0; i <= dataArray.length - boxBytes.length; i++) {
    let match = true;
    for (let j = 0; j < boxBytes.length; j++) {
      if (dataArray[i + j] !== boxBytes[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
};

// Basic EBML/WebM detection: EBML header (0x1A45DFA3) or 'webm'/'matroska' docType string early in the file
const containsEBML = (data, scanBytes = 4096) => {
  try {
    const bytes = toUint8Array(data);
    const n = Math.min(bytes.length, scanBytes);
    if (n >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return true;
    }
    const ascii = new TextDecoder().decode(bytes.slice(0, n));
    if (ascii.includes('webm') || ascii.toLowerCase().includes('matroska')) return true;
  } catch (_) {}
  return false;
};

const detectContainerFromBytes = (bytes) => {
  if (bytes.length >= 8) {
    const t4 = String.fromCharCode(bytes[4] || 0, bytes[5] || 0, bytes[6] || 0, bytes[7] || 0);
    if (t4 === 'ftyp' || t4 === 'moof' || t4 === 'moov') return 'mp4';
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'webm';
  return 'unknown';
};

const isSegmentFMP4 = (segmentData) => {
  try {
    const data = toUint8Array(segmentData);
    if (data.length < 16) return false;

    const hasMP4Boxes = containsMP4Box(data, "ftyp") || 
                       containsMP4Box(data, "moof") || 
                       containsMP4Box(data, "moov");
    
    return hasMP4Boxes;
  } catch (error) {
    return false;
  }
};

const getMP4BoxType = (data) => {
  if (data.length < 8) return "unknown";
  const type = String.fromCharCode(data[4], data[5], data[6], data[7]);
  const knownTypes = [
    "ftyp", "moov", "moof", "mdat", "free", "skip", "wide", "pdin", "meco", "styp",
  ];
  return knownTypes.includes(type) ? type : "unknown";
};

const containsBox = (data, boxType) => containsMP4Box(data, boxType);

const parseMpdData = (mpdData) => {
  try {
    let mpdXml = "";
    if (typeof mpdData === "string") {
      mpdXml = mpdData;
    } else if (mpdData.mpdContent) {
      mpdXml = mpdData.mpdContent;
    } else if (mpdData.manifestContent) {
      mpdXml = mpdData.manifestContent;
    } else {
      debugLog("DASH MPD: Unknown data format, using defaults");
      mpdXml = "";
    }

    debugLog(`DASH MPD: Processing XML length: ${mpdXml.length} chars`);

    let totalDuration = 509.037;
    const durationMatch = mpdXml.match(/mediaPresentationDuration="PT([\d.]+)S"/);
    if (durationMatch) {
      totalDuration = parseFloat(durationMatch[1]);
      debugLog(`DASH MPD: Found duration: ${totalDuration}s`);
    }

    const timescale = 1000000;
    const segmentTimeline = { video: [], audio: [] };

    // Parse audio AdaptationSet
    const audioAdaptationMatch = mpdXml.match(
      /<AdaptationSet[^>]*contentType="audio"[^>]*>.*?<\/AdaptationSet>/s
    );
    if (audioAdaptationMatch) {
      const audioSection = audioAdaptationMatch[0];
      const audioTimelineMatches = [
        ...audioSection.matchAll(/<S t="(\d+)" d="(\d+)"/g),
      ];
      audioTimelineMatches.forEach((match) => {
        const t = parseInt(match[1]);
        const d = parseInt(match[2]);
        segmentTimeline.audio.push({ t, d });
      });
      debugLog(`DASH MPD: Found ${segmentTimeline.audio.length} audio timeline entries`);
    }

    // Parse video AdaptationSet
    const allAdaptationSets = [
      ...mpdXml.matchAll(/<AdaptationSet[^>]*>.*?<\/AdaptationSet>/gs),
    ];
    for (const adaptationSet of allAdaptationSets) {
      const section = adaptationSet[0];
      if (section.includes('contentType="audio"')) continue;

      const representations = [
        ...section.matchAll(/<Representation[^>]*bandwidth="(\d+)"[^>]*>/g),
      ];
      const hasHighBandwidth = representations.some(
        (rep) => parseInt(rep[1]) > 500000
      );

      if (hasHighBandwidth) {
        const videoTimelineMatches = [
          ...section.matchAll(/<S t="(\d+)" d="(\d+)"/g),
        ];
        videoTimelineMatches.forEach((match) => {
          const t = parseInt(match[1]);
          const d = parseInt(match[2]);
          segmentTimeline.video.push({ t, d });
        });
        debugLog(`DASH MPD: Found ${segmentTimeline.video.length} video timeline entries`);
        break;
      }
    }

    return { totalDuration, timescale, segmentTimeline };
  } catch (error) {
    debugLog(`DASH MPD: Parse failed, using defaults: ${error.message}`);
    return {
      totalDuration: 509.037,
      timescale: 1000000,
      segmentTimeline: { video: [], audio: [] },
    };
  }
};

const downloadBlob = (blob, fileName, notificationName = fileName) => {
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);

  try {
    chrome.runtime
      .sendMessage({
        type: "DOWNLOAD_COMPLETE_NOTIFICATION",
        fileName: notificationName,
      })
      .catch(() => {});
  } catch (error) {}
};

// Load modules dynamically
async function loadModules() {
  try {
    debugLog("🔄 Loading modules...");
    debugLog("✅ IndexedDB module imported");
    logMemory('loadModules:start');

    const { HLS2MP4 } = await import("./modules/hls2mp4/hls2mp4.mjs");

    SimpleHLS2MP4Converter = class FastStreamHLS2MP4Wrapper {
      constructor(options = {}) {
        this.cancelled = false;
        this.progressCallback = options.onProgress;
        this.hls2mp4 = null;
      }

      cancel() {
        this.cancelled = true;
        if (this.hls2mp4) {
          this.hls2mp4.cancel();
        }
      }

      async convertSegments(segments, options = {}) {
        debugLog(`🔧 FastStream converter processing ${segments.length} segments`);
        debugLog(`🔧 Stream format detected: ${options.streamFormat || "unknown"}`);

        try {
          if (await this.isFMP4Stream(segments, options)) {
            debugLog("🔧 Detected fMP4 HLS stream with init segments");
            return await this.convertFMP4Segments(segments, options);
          }

          if (options.isDASH || options.segmentType === "DASH") {
            debugLog("🔧 Detected DASH segments, processing...");
            return await this.convertDashSegments(segments, options);
          }

          debugLog("🔧 Processing traditional TS segments");
          return await this.convertTSSegments(segments, options);
        } catch (error) {
          debugLog(`🔧 FastStream conversion failed: ${error.message}`);
          throw error;
        }
      }

      // fMP4 vs TS comes from real evidence only: the caller's streamFormat, an #EXT-X-MAP tag in the playlist, or the
      // first segment's own bytes. #EXT-X-VERSION is not evidence: version 6+ playlists often carry plain TS segments.
      async isFMP4Stream(segments, options) {
        if (
          options.streamFormat === "fmp4" ||
          options.sourceUrl?.includes("sf=fmp4") ||
          options.sourceUrl?.includes("format=fmp4")
        ) {
          debugLog("🔧 fMP4 detected via URL parameters");
          return true;
        }

        if (options.manifestContent && options.manifestContent.includes("#EXT-X-MAP:")) {
          debugLog("🔧 fMP4 indicator: EXT-X-MAP");
          return true;
        }

        if (segments.length > 0) {
          const firstSegment = segments[0];
          const outer = firstSegment && typeof firstSegment === 'object' && 'data' in firstSegment ? firstSegment.data : firstSegment;
          const bytes = outer && typeof outer === 'object' && 'data' in outer ? outer.data : outer;

          const container = this.sniffHlsSegmentContainer(await this.readHlsSegmentHead(bytes));
          if (container !== "unknown") {
            debugLog(`🔧 First segment bytes look like ${container}`);
            return container === "fmp4";
          }

          if (
            this.containsMP4Box(bytes, "ftyp") ||
            this.containsMP4Box(bytes, "moof")
          ) {
            debugLog("🔧 Found MP4 box structure in segments");
            return true;
          }
        }

        return false;
      }

      // First bytes of a stored segment without consuming it (Blob.slice copies nothing). Other shapes read as empty.
      async readHlsSegmentHead(data, length = 512) {
        try {
          if (typeof Blob !== "undefined" && data instanceof Blob) {
            return new Uint8Array(await data.slice(0, length).arrayBuffer());
          }
          if (data instanceof ArrayBuffer) {
            return new Uint8Array(data, 0, Math.min(data.byteLength, length));
          }
          if (ArrayBuffer.isView(data)) {
            return new Uint8Array(data.buffer, data.byteOffset, Math.min(data.byteLength, length));
          }
        } catch (_) {}
        return new Uint8Array(0);
      }

      // "ts": MPEG-TS sync byte 0x47 at offset 0 and at the next 188-byte packet. "fmp4": an ISO-BMFF box header
      // that starts a fragmented-MP4 segment. Anything else is "unknown" and falls back to the box scan.
      sniffHlsSegmentContainer(head) {
        if (!head || head.length < 8) return "unknown";
        if (head[0] === 0x47 && (head.length <= 188 || head[188] === 0x47)) return "ts";
        const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
        return ["ftyp", "styp", "moof", "moov", "sidx", "emsg", "prft"].includes(type) ? "fmp4" : "unknown";
      }

      async convertFMP4Segments(segments, options = {}) {
        debugLog(`🔧 Processing ${segments.length} fMP4 HLS segments`);

        try {
          const { initSegments, mediaSegments } = this.separateFMP4Segments(segments);

          debugLog(`🔧 Found ${initSegments.length} init segments and ${mediaSegments.length} media segments`);

          if (initSegments.length === 0) {
            debugLog("🔧 No init segments found, trying fallback concatenation");
            return await this.fallbackConcatenateFMP4(segments, options);
          }

          const completeStream = await this.buildFMP4Stream(
            initSegments,
            mediaSegments,
            options
          );

          const result = await this.processWithMediaBunny(completeStream, options);
          return result;
        } catch (error) {
          debugLog(`🔧 fMP4 processing failed: ${error.message}`);
          debugLog("🔧 Trying fallback: concatenate all fMP4 segments");
          return await this.fallbackConcatenateFMP4(segments, options);
        }
      }

      separateFMP4Segments(segments) {
        const initSegments = [];
        const mediaSegments = [];

        for (let i = 0; i < segments.length; i++) {
          const segment = segments[i];
          const segmentData = segment.data || segment;
          const dataArray = this.toUint8Array(segmentData);

          const isMarkedInit = segment.isInit === true;
          const isContentInit = this.isInitializationSegment(dataArray);
          const isInitSegment = isMarkedInit || isContentInit;


          if (isInitSegment) {
            initSegments.push(dataArray);
          } else {
            mediaSegments.push(dataArray);
          }
        }

        return { initSegments, mediaSegments };
      }

      isInitializationSegment(data) {
        if (data.length < 16) return false;

        const hasFtyp = this.containsMP4Box(data, "ftyp");
        const hasMoov = this.containsMP4Box(data, "moov");
        const hasMoof = this.containsMP4Box(data, "moof");

        if ((hasFtyp || hasMoov) && !hasMoof) {
          return true;
        }

        if (data.length < 10000 && (hasFtyp || hasMoov)) {
          return true;
        }

        return false;
      }

      async buildFMP4Stream(initSegments, mediaSegments, options) {
        debugLog("🔧 Building complete fMP4 stream");

        const initSegment = initSegments.reduce((largest, current) =>
          current.length > largest.length ? current : largest
        );

        debugLog(`🔧 Using init segment: ${initSegment.length} bytes`);

        const totalSize =
          initSegment.length +
          mediaSegments.reduce((sum, seg) => sum + seg.length, 0);

        const completeStream = new Uint8Array(totalSize);
        let offset = 0;

        completeStream.set(initSegment, offset);
        offset += initSegment.length;

        for (const mediaSegment of mediaSegments) {
          completeStream.set(mediaSegment, offset);
          offset += mediaSegment.length;
        }

        debugLog(`🔧 Complete fMP4 stream built: ${completeStream.length} bytes`);
        return completeStream;
      }

      async processWithMediaBunny(streamData, options) {
        debugLog(`🔧 Processing fMP4 with MediaBunny: ${streamData.length} bytes`);

        try {
          const {
            Input,
            Output,
            Conversion,
            ALL_FORMATS,
            BufferSource,
            BufferTarget,
            Mp4OutputFormat,
          } = await import("./modules/mediabunny/dist/modules/src/index.js");

          const input = new Input({
            source: new BufferSource(streamData.buffer),
            formats: ALL_FORMATS,
          });

          const output = new Output({
            format: new Mp4OutputFormat({
              fastStart: "in-memory",
            }),
            target: new BufferTarget(),
          });

          debugLog("🔧 Starting MediaBunny conversion...");

          const conversion = await Conversion.init({
            input: input,
            output: output,
          });

          await conversion.execute();

          const outputBuffer = output.target.buffer;
          if (!outputBuffer || outputBuffer.byteLength === 0) {
            throw new Error(
              "MediaBunny conversion failed - output buffer is empty"
            );
          }

          const outputBlob = new Blob([outputBuffer], { type: "video/mp4" });

          debugLog(`🔧 MediaBunny conversion successful: ${(
              outputBlob.size /
              1024 /
              1024
            ).toFixed(2)} MB`);

          return outputBlob;
        } catch (error) {
          debugLog(`🔧 MediaBunny processing failed: ${error.message}`);
          throw error;
        }
      }

      async fallbackConcatenateFMP4(segments, options) {
        debugLog(`🔧 Fallback: concatenating ${segments.length} fMP4 segments`);

        try {
          const totalSize = segments.reduce((sum, segment) => {
            const segmentData = segment.data || segment;
            const dataArray = this.toUint8Array(segmentData);
            return sum + dataArray.length;
          }, 0);

          const concatenated = new Uint8Array(totalSize);
          let offset = 0;

          for (const segment of segments) {
            const segmentData = segment.data || segment;
            const dataArray = this.toUint8Array(segmentData);
            concatenated.set(dataArray, offset);
            offset += dataArray.length;
          }

          const resultBlob = new Blob([concatenated], { type: "video/mp4" });

          debugLog(`🔧 Fallback concatenation complete: ${(
              resultBlob.size /
              1024 /
              1024
            ).toFixed(2)} MB`);

          return resultBlob;
        } catch (error) {
          debugLog(`🔧 Fallback concatenation failed: ${error.message}`);
          throw error;
        }
      }

      async convertTSSegments(segments, options = {}) {
        debugLog("🔧 Processing traditional TS segments with FastStream HLS2MP4");

        this.hls2mp4 = new HLS2MP4();

        if (this.progressCallback) {
          this.hls2mp4.on("progress", this.progressCallback);
        }

        const finalDuration =
          options.totalDuration || options.duration || segments.length * 2;

        const level = {
          audioCodec: options.audioCodec || "mp4a.40.2",
          videoCodec: options.videoCodec || "avc1.42E01E",
          details: {
            totalduration: finalDuration,
          },
        };

        const zippedFragments = [];

        for (let i = 0; i < segments.length; i++) {
          if (this.cancelled) {
            throw new Error("Conversion cancelled");
          }

          // Unwrap potential wrappers: segment may be { data: { data: Uint8Array, ... } } or similar
          const seg = segments[i];
          const outer = seg && typeof seg === 'object' && 'data' in seg ? seg.data : seg;
          const inner = outer && typeof outer === 'object' && 'data' in outer ? outer.data : outer;

          let arrayBuffer;
          if (inner instanceof ArrayBuffer) {
            arrayBuffer = inner;
          } else if (inner instanceof Uint8Array) {
            // Slice to a tight buffer to avoid including the full underlying ArrayBuffer
            arrayBuffer = inner.byteOffset === 0 && inner.byteLength === inner.buffer.byteLength
              ? inner.buffer
              : inner.slice().buffer;
          } else if (inner instanceof Blob) {
            arrayBuffer = await inner.arrayBuffer();
          } else if (inner && inner.buffer && inner.byteLength !== undefined) {
            // Typed array-like
            try {
              arrayBuffer = new Uint8Array(inner.buffer, inner.byteOffset || 0, inner.byteLength).slice().buffer;
            } catch {
              const blob = new Blob([inner]);
              arrayBuffer = await blob.arrayBuffer();
            }
          } else {
            // Last resort: try to coerce into a Blob then ArrayBuffer
            const blob = new Blob([inner]);
            arrayBuffer = await blob.arrayBuffer();
          }

          const fragment = {
            track: 0,
            fragment: {
              sn: i,
              cc: 0,
            },
            async getEntry() {
              return {
                async getDataFromBlob() {
                  return arrayBuffer;
                },
              };
            },
          };

          zippedFragments.push(fragment);
        }

        debugLog(`🔧 Starting FastStream TS conversion with ${zippedFragments.length} fragments`);

        const resultBlob = await this.hls2mp4.convert(
          level,
          null,
          null,
          null,
          zippedFragments
        );

        debugLog(`🔧 FastStream TS conversion complete: ${(
            resultBlob.size /
            1024 /
            1024
          ).toFixed(2)} MB`);

        return resultBlob;
      }

      toUint8Array = toUint8Array;

      containsMP4Box = containsMP4Box;

      async convertDashSegments(segments, options = {}) {
        debugLog(`🔧 DASH: Processing ${segments.length} DASH segments with proper muxing`);
        console.log('📝 DASH.convert start', {
          segCount: segments?.length ?? 0,
          hasMpd: !!options?.mpdData,
        });
        logMemory('convertDashSegments:start');

        try {
          const result = await processDashSegments(
            segments,
            options.mpdData || {}
          );
          logMemory('convertDashSegments:after-process');

          if (result.videoBlob && result.audioBlob) {
            debugLog(`🔧 DASH: Successfully created separate files - Video: ${(
                result.videoBlob.size /
                1024 /
                1024
              ).toFixed(2)} MB, Audio: ${(
                result.audioBlob.size /
                1024 /
                1024
              ).toFixed(2)} MB`);
            return result;
          } else if (result.videoBlob) {
            debugLog(`🔧 DASH: Successfully created video file: ${(
                result.videoBlob.size /
                1024 /
                1024
              ).toFixed(2)} MB (no audio)`);
            return result;
          } else {
            debugLog(`🔧 DASH: Successfully created ${(
                result.size /
                1024 /
                1024
              ).toFixed(2)} MB file`);
            return result;
          }
        } catch (error) {
          debugLog(`🔧 DASH: Processing failed: ${error.message}`);
          try { console.error('❌ DASH.convert error stack:', error?.stack || error); } catch (_) {}
          throw error;
        }
      }

      destroy() {
        if (this.hls2mp4) {
          this.hls2mp4.destroy();
          this.hls2mp4 = null;
        }
      }
    };

    debugLog("✅ All modules loaded successfully");
    logMemory('loadModules:done');
    return true;
  } catch (error) {
    debugLog(`❌ Failed to load modules: ${error.message}`);
    console.error("Failed to load modules:", error);
    return false;
  }
}

// Load all segments at once
async function loadAllSegments(segmentsKey, totalSegments) {
  debugLog(`🔍 Loading all ${totalSegments} segments...`);

  const segments = [];
  const BATCH_SIZE = getBatchSize(totalSegments);

  for (let i = 0; i < totalSegments; i += BATCH_SIZE) {
    const batchEnd = Math.min(i + BATCH_SIZE, totalSegments);
    const batchPromises = [];

    for (let j = i; j < batchEnd; j++) {
      const segmentKey = `${segmentsKey}_${j}`;
      batchPromises.push(
        idbGet(segmentKey).then(async (segmentData) => {
          if (segmentData) {
            await idbRemove(segmentKey);
            return {
              index: j,
              data: segmentData,
            };
          }
          return null;
        })
      );
    }

    const batchResults = await Promise.all(batchPromises);
    logMemory(`loadAllSegments:batch-end:${Math.floor(i / BATCH_SIZE) + 1}`);

    for (const result of batchResults) {
      if (result && result.data) {
        segments.push(result);
      }
    }

    const loadedCount = batchResults.filter((r) => r && r.data).length;
    debugLog(`🔍 Batch ${
        Math.floor(i / BATCH_SIZE) + 1
      }: Loaded ${loadedCount} segments`);
  }

  segments.sort((a, b) => a.index - b.index);
  debugLog(`🔍 ✅ Successfully loaded ${segments.length} segments total`);

  return segments;
}

// Load separate A/V segments
async function loadSeparateAVSegments(
  segmentsKey,
  totalSegments,
  videoCount,
  audioCount
) {
  debugLog(`🔍 Loading ${videoCount} video and ${audioCount} audio segments...`);

  const videoSegments = [];
  const audioSegments = [];
  const BATCH_SIZE = getBatchSize(totalSegments);

  // Load video segments (indices 0 to videoCount-1)
  for (let i = 0; i < videoCount; i += BATCH_SIZE) {
    const batchEnd = Math.min(i + BATCH_SIZE, videoCount);
    const batchPromises = [];

    for (let j = i; j < batchEnd; j++) {
      const segmentKey = `${segmentsKey}_${j}`;
      batchPromises.push(
        idbGet(segmentKey).then(async (segmentData) => {
          if (segmentData) {
            await idbRemove(segmentKey);
            return {
              index: j,
              data: segmentData.data || segmentData,
              isInitSegment: segmentData.isInitSegment || false,
              segmentType: segmentData.segmentType || 'video',
              segmentIndex: segmentData.segmentIndex || j,
              mimeType: segmentData.mimeType || 'video/mp4'
            };
          }
          return null;
        })
      );
    }

    const batchResults = await Promise.all(batchPromises);
    logMemory(`loadSeparateAV:video-batch-end:${Math.floor(i / BATCH_SIZE) + 1}`);
    for (const result of batchResults) {
      if (result && result.data) {
        videoSegments.push(result);
      }
    }
  }

  // Load audio segments (indices videoCount to totalSegments-1)
  for (let i = videoCount; i < totalSegments; i += BATCH_SIZE) {
    const batchEnd = Math.min(i + BATCH_SIZE, totalSegments);
    const batchPromises = [];

    for (let j = i; j < batchEnd; j++) {
      const segmentKey = `${segmentsKey}_${j}`;
      batchPromises.push(
        idbGet(segmentKey).then(async (segmentData) => {
          if (segmentData) {
            await idbRemove(segmentKey);
            return {
              index: j - videoCount,
              data: segmentData.data || segmentData,
              isInitSegment: segmentData.isInitSegment || false,
              segmentType: segmentData.segmentType || 'audio',
              segmentIndex: segmentData.segmentIndex || (j - videoCount),
              mimeType: segmentData.mimeType || 'audio/mp4'
            };
          }
          return null;
        })
      );
    }

    const batchResults = await Promise.all(batchPromises);
    logMemory(`loadSeparateAV:audio-batch-end:${Math.floor((i - videoCount) / BATCH_SIZE) + 1}`);
    for (const result of batchResults) {
      if (result && result.data) {
        audioSegments.push(result);
      }
    }
  }

  videoSegments.sort((a, b) => a.index - b.index);
  audioSegments.sort((a, b) => a.index - b.index);

  debugLog(`🔍 ✅ Loaded ${videoSegments.length} video and ${audioSegments.length} audio segments`);

  return { videoSegments, audioSegments };
}

async function muxDashStreamsWithMediaBunny(videoBlob, audioBlob) {
  debugLog("🔧 MUXING: Using EncodedVideoPacketSource with proper metadata...");
  debugLog(`🔧 MUXING: Input - Video: ${videoBlob.type} (${videoBlob.size} bytes), Audio: ${audioBlob.type} (${audioBlob.size} bytes)`);

  try {
    // Inspect headers for better diagnostics
    try {
      const [vh, ah] = await Promise.all([peekBlobHeader(videoBlob, 64), peekBlobHeader(audioBlob, 64)]);
      debugLog(`🔧 MUXING: Video head hex: ${bytesToHex(vh.slice(0, 32))}`);
      debugLog(`🔧 MUXING: Video head asc: ${bytesToAscii(vh.slice(0, 32))}`);
      debugLog(`🔧 MUXING: Audio head hex: ${bytesToHex(ah.slice(0, 32))}`);
      debugLog(`🔧 MUXING: Audio head asc: ${bytesToAscii(ah.slice(0, 32))}`);
    } catch (_) {}
    const {
      Input,
      Output,
      ALL_FORMATS,
      BlobSource,
      Mp4OutputFormat,
      EncodedVideoPacketSource,
      EncodedAudioPacketSource,
      EncodedPacketSink,
      StreamTarget,
    } = await import("./modules/mediabunny/dist/modules/src/index.js");

    debugLog("🔧 MUXING: Creating video input...");
    const videoInput = new Input({
      source: new BlobSource(videoBlob),
      formats: ALL_FORMATS,
    });

    debugLog("🔧 MUXING: Creating audio input...");
    let audioInput = null;
    let audioInputError = null;
    try {
      audioInput = new Input({
        source: new BlobSource(audioBlob),
        formats: ALL_FORMATS,
      });
      // Force demuxer creation early to surface errors soon
      await audioInput.getFormat();
    } catch (e) {
      audioInputError = e;
      debugLog(`🔧 MUXING: Audio input failed to parse: ${e?.message || e}`);
    }

    debugLog("🔧 MUXING: Getting primary tracks...");
    const videoTrack = await videoInput.getPrimaryVideoTrack();
    let audioTrack = null;
    if (audioInput) {
      try { audioTrack = await audioInput.getPrimaryAudioTrack(); } catch (_) { audioTrack = null; }
    }

    if (!videoTrack) throw new Error("No video track found");

    debugLog(`🔧 MUXING: Video codec: ${videoTrack.codec}, Audio codec: ${audioTrack?.codec || 'none'}`);

    const videoWidth = videoTrack.codedWidth || videoTrack.displayWidth || 1920;
    const videoHeight =
      videoTrack.codedHeight || videoTrack.displayHeight || 1080;
    const audioChannels = audioTrack ? audioTrack.numberOfChannels || 2 : 2;
    const audioSampleRate = audioTrack ? audioTrack.sampleRate || 48000 : 48000;

    const videoDecoderConfig = await videoTrack.getDecoderConfig();
    const audioDecoderConfig = audioTrack
      ? await audioTrack.getDecoderConfig()
      : null;

    debugLog(`🔧 MUXING: Video: ${videoWidth}x${videoHeight}, Audio: ${audioChannels}ch @ ${audioSampleRate}Hz`);

    // StreamTarget to OPFS file to avoid in-memory accumulation
    const of = await opfsCreateWritableFile(`${Date.now().toString(36)}-mux.mp4`);
    debugLog(`🔧 MUXING: OPFS file opened: ${of.name}`);
    let muxBytes = 0;
    const bridge = new WritableStream({
      async write(chunk) {
        await of.writable.write({ type: 'write', position: chunk.position >>> 0, data: chunk.data });
        muxBytes += chunk.data.byteLength;
        if (((muxBytes >>> 20) % 256) === 0) {
          debugLog(`🔧 MUXING: OPFS wrote ~${(muxBytes/1024/1024).toFixed(2)} MB`);
          logMemory('muxDash:stream-chunk');
        }
      },
      async close() { try { await of.writable.close(); } catch (_) {} },
      async abort() { try { await of.writable.abort(); } catch (_) {} },
    });
    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: "fragmented", minimumFragmentDuration: 2 }),
      target: new StreamTarget(bridge, { chunked: true, chunkSize: 2 ** 24 }),
    });

    const videoSource = new EncodedVideoPacketSource(videoTrack.codec);

    let audioSource = null;
    if (audioTrack) {
      audioSource = new EncodedAudioPacketSource(audioTrack.codec);
    } else if (audioInputError || !audioInput) {
      // If we couldn't parse audio (likely WebM/Opus), transcode to AAC/MP4 then retry add
      try {
        const ah = await peekBlobHeader(audioBlob, 64);
        const kind = detectContainerFromBytes(ah);
        if (kind === 'webm' || /webm/i.test(audioBlob.type)) {
          debugLog('🔧 MUXING: Attempting audio transcode WebM/Opus → AAC/MP4');
          const transcoded = await transcodeAudioBlobToAac(audioBlob);
          if (transcoded && transcoded.size > 0) {
            debugLog(`🔧 MUXING: Transcoded audio size ${(transcoded.size/1024/1024).toFixed(2)} MB`);
            audioInput = new Input({ formats: ALL_FORMATS, source: new BlobSource(transcoded) });
            audioTrack = await audioInput.getPrimaryAudioTrack();
            if (audioTrack) {
              audioSource = new EncodedAudioPacketSource(audioTrack.codec);
            }
          }
        }
      } catch (te) {
        debugLog(`🔧 MUXING: Audio transcode fallback failed: ${te?.message || te}`);
      }
    }

    output.addVideoTrack(videoSource);
    if (audioSource) {
      output.addAudioTrack(audioSource);
    }

    await output.start();

    const videoSink = new EncodedPacketSink(videoTrack);
    let videoCount = 0;
    let isFirstVideoPacket = true;

    debugLog("🔧 MUXING: Processing video packets...");

    for await (const packet of videoSink.packets()) {
      videoCount++;

      try {
        if (isFirstVideoPacket) {
          await videoSource.add(packet, {
            decoderConfig: videoDecoderConfig,
          });
          isFirstVideoPacket = false;
          debugLog("🔧 MUXING: Added first video packet with decoder config");
        } else {
          await videoSource.add(packet);
        }
      } catch (methodError) {
        debugLog(`🔧 MUXING: Error with video packet ${videoCount}: ${methodError.message}`);
        if (videoCount === 1) {
          throw methodError;
        }
      }

      if (videoCount % 100 === 0) {
        debugLog(`🔧 MUXING: Processed ${videoCount} video packets...`);
      }
    }

    debugLog(`🔧 MUXING: Processed ${videoCount} video packets total`);

    if (audioTrack && audioSource) {
      debugLog("🔧 MUXING: Processing audio packets...");

      const audioSink = new EncodedPacketSink(audioTrack);
      let audioCount = 0;
      let isFirstAudioPacket = true;

      for await (const packet of audioSink.packets()) {
        audioCount++;

        try {
          if (isFirstAudioPacket) {
            await audioSource.add(packet, {
              decoderConfig: audioDecoderConfig,
            });
            isFirstAudioPacket = false;
            debugLog("🔧 MUXING: Added first audio packet with decoder config");
          } else {
            await audioSource.add(packet);
          }
        } catch (methodError) {
          debugLog(`🔧 MUXING: Error with audio packet ${audioCount}: ${methodError.message}`);
          if (audioCount === 1) {
            throw methodError;
          }
        }

        if (audioCount % 100 === 0) {
          debugLog(`🔧 MUXING: Processed ${audioCount} audio packets...`);
        }
      }

      debugLog(`🔧 MUXING: Processed ${audioCount} audio packets total`);
    }

    await output.finalize();

    const fileBlob = await of.handle.getFile();
    debugLog(`✅ MUXING: completed: created ${(fileBlob.size / 1024 / 1024).toFixed(2)} MB MP4`);
    return fileBlob;
  } catch (error) {
    debugLog(`❌ MUXING: failed: ${error.message}`);
    debugLog(`❌ MUXING: Error stack: ${error.stack}`);
    console.error('❌ MUXING full error:', error);
    throw error;
  }
}

// Mux VPx/Opus DASH streams into a single WebM file without transcoding
async function muxDashStreamsToWebM(videoBlob, audioBlob) {
  debugLog("🔧 MUXING (WebM): Using EncodedPacketSources for VPx/Opus → WebM");
  debugLog(`🔧 MUXING (WebM): Input - Video: ${videoBlob.type} (${videoBlob.size} bytes), Audio: ${audioBlob.type} (${audioBlob.size} bytes)`);
  try {
    try {
      const [vh, ah] = await Promise.all([peekBlobHeader(videoBlob, 64), peekBlobHeader(audioBlob, 64)]);
      debugLog(`🔧 MUXING (WebM): Video head hex: ${bytesToHex(vh.slice(0, 32))}`);
      debugLog(`🔧 MUXING (WebM): Audio head hex: ${bytesToHex(ah.slice(0, 32))}`);
    } catch (_) {}

    const {
      Input,
      Output,
      ALL_FORMATS,
      BlobSource,
      WebMOutputFormat,
      EncodedVideoPacketSource,
      EncodedAudioPacketSource,
      EncodedPacketSink,
      StreamTarget,
    } = await import("./modules/mediabunny/dist/modules/src/index.js");

    const videoInput = new Input({ formats: ALL_FORMATS, source: new BlobSource(videoBlob) });
    const audioInput = new Input({ formats: ALL_FORMATS, source: new BlobSource(audioBlob) });

    const videoTrack = await videoInput.getPrimaryVideoTrack();
    const audioTrack = await audioInput.getPrimaryAudioTrack();
    if (!videoTrack || !audioTrack) throw new Error('Missing tracks for WebM mux');

    const of = await opfsCreateWritableFile(`${Date.now().toString(36)}-mux.webm`);
    let muxBytes = 0;
    const bridge = new WritableStream({
      async write(chunk) {
        await of.writable.write({ type: 'write', position: chunk.position >>> 0, data: chunk.data });
        muxBytes += chunk.data.byteLength;
        if (((muxBytes >>> 20) % 256) === 0) logMemory('muxWebM:stream-chunk');
      },
      async close() { try { await of.writable.close(); } catch (_) {} },
      async abort() { try { await of.writable.abort(); } catch (_) {} },
    });

    const output = new Output({
      format: new WebMOutputFormat(),
      target: new StreamTarget(bridge, { chunked: true, chunkSize: 2 ** 24 }),
    });

    const videoSource = new EncodedVideoPacketSource(videoTrack.codec);
    const audioSource = new EncodedAudioPacketSource(audioTrack.codec);
    output.addVideoTrack(videoSource);
    output.addAudioTrack(audioSource);

    await output.start();

    const videoSink = new EncodedPacketSink(videoTrack);
    for await (const packet of videoSink.packets()) {
      await videoSource.add(packet);
    }

    const audioSink = new EncodedPacketSink(audioTrack);
    for await (const packet of audioSink.packets()) {
      await audioSource.add(packet);
    }

    await output.finalize();
    const fileBlob = await of.handle.getFile();
    debugLog(`✅ MUXING (WebM): completed ${(fileBlob.size/1024/1024).toFixed(2)} MB`);
    return fileBlob;
  } catch (error) {
    debugLog(`❌ MUXING (WebM): failed: ${error?.message || error}`);
    throw error;
  }
}

// Transcode WebM/Opus audio to AAC-in-MP4 to allow MP4 muxing
async function transcodeAudioBlobToAac(audioBlob) {
  try {
    const {
      Input,
      Output,
      Conversion,
      ALL_FORMATS,
      BlobSource,
      BufferTarget,
      Mp4OutputFormat,
    } = await import("./modules/mediabunny/dist/modules/src/index.js");

    const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(audioBlob) });
    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
      target: new BufferTarget(),
    });

    const conversion = await Conversion.init({
      input,
      output,
      audio: { sampleRate: 48000, bitrate: 128000, numberOfChannels: 2 },
    });
    await conversion.execute();
    const buf = output?.target?.buffer;
    if (!buf || buf.byteLength === 0) throw new Error('Empty transcoded audio buffer');
    return new Blob([buf], { type: 'audio/mp4' });
  } catch (e) {
    debugLog(`🔧 AUDIO TRANSCODE failed: ${e?.message || e}`);
    throw e;
  }
}

// Detect DASH format (WebM vs MP4) from MPD manifest
function detectDashFormat(mpdContent) {
  if (!mpdContent) return 'mp4';
  
  const content = String(mpdContent);
  
  // Check for WebM indicators in MPD
  const hasOpus = content.includes('codecs="opus"') || content.includes("codecs='opus'");
  const hasVp9 = content.includes('codecs="vp09') || content.includes('codecs="vp9"') || 
                 content.includes("codecs='vp09") || content.includes("codecs='vp9");
  const hasVp8 = content.includes('codecs="vp08') || content.includes('codecs="vp8"') ||
                 content.includes("codecs='vp08") || content.includes("codecs='vp8");
  const hasWebmMime = content.includes('mimeType="audio/webm"') || 
                      content.includes('mimeType="video/webm"') ||
                      content.includes("mimeType='audio/webm'") ||
                      content.includes("mimeType='video/webm'");
  
  if (hasOpus || hasVp9 || hasVp8 || hasWebmMime) {
    return 'webm';
  }
  
  return 'mp4';
}

// Detect track formats per AdaptationSet from MPD content
function detectDashTrackFormats(mpdData) {
  try {
    const content = String(mpdData?.mpdContent || mpdData?.manifestContent || mpdData || '');

    // Defaults
    let videoFormat = 'mp4';
    let audioFormat = 'mp4';

    const hasOpus = /codecs=("|')opus\b/i.test(content) || /mimeType=("|')audio\/webm/i.test(content);
    const hasVp = /codecs=("|')vp0?9|vp8(.*?)("|')/i.test(content) || /mimeType=("|')video\/webm/i.test(content);
    const hasAvc = /codecs=("|')avc1\./i.test(content) || /video\/mp4/i.test(content);
    const hasAac = /mp4a\.40\./i.test(content) || /audio\/mp4/i.test(content);

    if (hasVp) videoFormat = 'webm';
    if (hasAvc) videoFormat = 'mp4';
    if (hasOpus) audioFormat = 'webm';
    if (hasAac) audioFormat = 'mp4';

    return { videoFormat, audioFormat };
  } catch (_) {
    return { videoFormat: 'mp4', audioFormat: 'mp4' };
  }
}

async function processDashSegments(segments, mpdData) {
  debugLog(`🔧 MEDIABUNNY: Processing ${segments.length} DASH segments using Conversion API`);
  console.log('📝 processDashSegments:start', { segCount: segments?.length ?? 0 });
  logMemory('processDashSegments:start');

  let videoBlob = null;
  let audioBlob = null;

  try {
    const { totalDuration, timescale, segmentTimeline } = parseMpdData(mpdData);
    console.log('📝 MPD meta', { totalDuration, timescale, vTimeline: segmentTimeline?.video?.length ?? 0, aTimeline: segmentTimeline?.audio?.length ?? 0 });

    debugLog(`🔧 MEDIABUNNY: Total duration: ${totalDuration}s, Timescale: ${timescale}`);

    // Detect per-track formats from MPD manifest
    const { videoFormat, audioFormat } = detectDashTrackFormats(mpdData);
    debugLog(`🔧 MEDIABUNNY: Detected DASH formats → video: ${videoFormat}, audio: ${audioFormat}`);

    const {
      Input,
      Output,
      Conversion,
      ALL_FORMATS,
      BufferSource,
      WebMOutputFormat,
      BufferTarget,
      Mp4OutputFormat,
    } = await import("./modules/mediabunny/dist/modules/src/index.js");

    debugLog("🔧 MEDIABUNNY: Analyzing segment structure...");

    let videoInit = null;
    let audioInit = null;
    const videoMediaSegments = [];
    const audioMediaSegments = [];

    segments.forEach((segment, index) => {
      const segmentData = segment.data || segment;

      let dataArray;
      if (segmentData instanceof Uint8Array) {
        dataArray = segmentData;
      } else if (segmentData instanceof ArrayBuffer) {
        dataArray = new Uint8Array(segmentData);
      } else {
        dataArray = new Uint8Array(segmentData);
      }

      const boxType = getMP4BoxType(dataArray);
      const containsFtyp = boxType === "ftyp" || containsBox(dataArray, "ftyp");
      const containsMoov = containsBox(dataArray, "moov");
      const containsEbml = containsEBML(dataArray);

      const isVideoSegment =
        segment.segmentType === "video" || segment.mimeType?.includes("video");
      const isAudioSegment =
        segment.segmentType === "audio" || segment.mimeType?.includes("audio");

      // Strict init detection: require container signature, never size-only
      const isInitSegment = (
        (isVideoSegment && (containsFtyp || containsMoov)) ||
        (isAudioSegment && ((audioFormat === 'webm' && containsEbml) || (audioFormat === 'mp4' && (containsFtyp || containsMoov)))) ||
        segment.isInitSegment === true ||
        segment.url?.includes("init") === true ||
        (segment.range && /\b0-\d+/.test(String(segment.range)))
      );

      const likelyAudioBySize =
        dataArray.length < 100000 && dataArray.length > 1000;
      const likelyVideoBySize = dataArray.length > 200000;

      debugLog(`🔧 MEDIABUNNY: Segment ${index}: ${
          dataArray.length
        } bytes, box: ${boxType}, init: ${isInitSegment}, type: ${
          segment.segmentType || "unknown"
        }, audioSize: ${likelyAudioBySize}, videoSize: ${likelyVideoBySize}`);

      if (isInitSegment) {
        if (isVideoSegment) {
          videoInit = dataArray;
          debugLog(`🔧 MEDIABUNNY: Found VIDEO init segment at index ${index}: ${dataArray.length} bytes (by metadata)`);
        } else if (isAudioSegment) {
          if (!audioInit) {
            audioInit = dataArray;
            debugLog(`🔧 MEDIABUNNY: Found FIRST AUDIO init segment at index ${index}: ${dataArray.length} bytes (by metadata)`);
          } else {
            debugLog(`🔧 MEDIABUNNY: Skipping additional audio init segment at index ${index}: ${dataArray.length} bytes (already have audio init)`);
          }
        } else if (likelyVideoBySize && !videoInit) {
          videoInit = dataArray;
          debugLog(`🔧 MEDIABUNNY: Found VIDEO init segment (size fallback) at index ${index}: ${dataArray.length} bytes`);
        }
      } else {
        if (isVideoSegment) {
          videoMediaSegments.push(dataArray);
          debugLog(`🔧 MEDIABUNNY: Added video media segment ${index}: ${dataArray.length} bytes (by metadata)`);
        } else if (isAudioSegment) {
          audioMediaSegments.push(dataArray);
          debugLog(`🔧 MEDIABUNNY: Added audio media segment ${index}: ${dataArray.length} bytes (by metadata)`);
        } else if (likelyVideoBySize || dataArray.length > 100000) {
          videoMediaSegments.push(dataArray);
          debugLog(`🔧 MEDIABUNNY: Added video media segment ${index}: ${dataArray.length} bytes (by size fallback)`);
        } else if (likelyAudioBySize || dataArray.length < 100000) {
          audioMediaSegments.push(dataArray);
          debugLog(`🔧 MEDIABUNNY: Added audio media segment ${index}: ${dataArray.length} bytes (by size fallback)`);
        }
      }
    });

    debugLog(`🔧 MEDIABUNNY: Found ${videoMediaSegments.length} video segments and ${audioMediaSegments.length} audio segments`);

    if (!videoInit) {
      debugLog("❌ MEDIABUNNY: No video init with ftyp/moov found. Video assembly cannot proceed.");
    }

    if (!audioInit && audioMediaSegments.length > 0) {
      debugLog("❌ MEDIABUNNY: No audio init found (ftyp/moov for MP4 or EBML for WebM)");
    }

    if (!videoInit) {
      throw new Error("No video initialization segment found - unable to process DASH stream");
    }

    if (!audioInit && audioMediaSegments.length > 0) {
      throw new Error("No audio initialization segment found - cannot create playable audio MP4");
    }

    if (videoMediaSegments.length === 0) {
      throw new Error("No video media segments found");
    }

    debugLog("🔧 MEDIABUNNY: Building video/audio blobs (init-first)");

    const videoBlobParts = [videoInit, ...videoMediaSegments];
    const vbType = videoFormat === 'webm' ? 'video/webm' : 'video/mp4';
    videoBlob = new Blob(videoBlobParts, { type: vbType });
    debugLog(`🔧 MEDIABUNNY: Video blob: ${(videoBlob.size/1024/1024).toFixed(2)} MB (${vbType})`);

    if (audioInit && audioMediaSegments.length > 0) {
      const audioBlobParts = [audioInit, ...audioMediaSegments];
      const abType = audioFormat === 'webm' ? 'audio/webm' : 'audio/mp4';
      audioBlob = new Blob(audioBlobParts, { type: abType });
      debugLog(`🔧 MEDIABUNNY: Audio blob: ${(audioBlob.size/1024/1024).toFixed(2)} MB (${abType})`);
    }

    if (videoBlob && audioBlob) {
      // Prefer DASH2MP4 pipeline first for DASH to build a single MP4 (uses MP4Merger/Reencoder)
      try {
        debugLog('🔧 MEDIABUNNY: Trying DASH2MP4 pipeline for single-file MP4');
        const { DASH2MP4 } = await import('./modules/dash2mp4/dash2mp4.mjs');
        const dash2mp4 = new DASH2MP4();
        // Prepare init segments as ArrayBuffer
        const vInit = (videoInit instanceof Uint8Array) ? videoInit.buffer : (videoInit?.buffer ? videoInit.buffer : videoInit);
        const aInit = (audioInit instanceof Uint8Array) ? audioInit.buffer : (audioInit?.buffer ? audioInit.buffer : audioInit);
        // Prepare zipped fragments wrapper
        const fragments = [];
        for (const seg of videoMediaSegments) {
          const part = (seg instanceof Uint8Array) ? seg : new Uint8Array(seg);
          fragments.push({
            track: 0,
            async getEntry() {
              return { async getData() { return new Blob([part], { type: 'video/mp4' }); } };
            },
          });
        }
        for (const seg of audioMediaSegments) {
          const part = (seg instanceof Uint8Array) ? seg : new Uint8Array(seg);
          const aType = (audioFormat === 'webm') ? 'audio/webm' : 'audio/mp4';
          fragments.push({
            track: 1,
            async getEntry() {
              return { async getData() { return new Blob([part], { type: aType }); } };
            },
          });
        }
        const out = await dash2mp4.convert(
          vbType || 'video/mp4', totalDuration, vInit,
          (audioFormat === 'webm' ? 'audio/webm' : 'audio/mp4'), totalDuration, aInit,
          fragments
        );
        if (out && out.size > 0) {
          debugLog(`✅ MEDIABUNNY: DASH2MP4 produced single MP4 ${(out.size/1024/1024).toFixed(2)} MB`);
          return out;
        }
      } catch (d2e) {
        debugLog(`❌ MEDIABUNNY: DASH2MP4 pipeline failed: ${d2e?.message || d2e}`);
      }

      try {
        debugLog("🔧 MEDIABUNNY: Attempting to mux video and audio streams with MediaBunny...");
        debugLog(`🔧 MEDIABUNNY: Video blob: ${videoBlob.type}, ${(videoBlob.size/1024/1024).toFixed(2)} MB`);
        debugLog(`🔧 MEDIABUNNY: Audio blob: ${audioBlob.type}, ${(audioBlob.size/1024/1024).toFixed(2)} MB`);
        const muxedBlob = await muxDashStreamsWithMediaBunny(videoBlob, audioBlob);
        if (muxedBlob && muxedBlob.size > 0) {
          debugLog(`✅ MEDIABUNNY: mux completed: single MP4 ${(muxedBlob.size / 1024 / 1024).toFixed(2)} MB`);
          return muxedBlob;
        }
      } catch (muxError) {
        debugLog(`❌ MEDIABUNNY: mux to MP4 failed: ${muxError.message}`);
        console.error('🔧 MEDIABUNNY: Mux error details:', muxError);
        try {
          if (videoFormat === 'webm' && audioFormat === 'webm') {
            debugLog('🔧 MEDIABUNNY: Trying WebM mux fallback (single file)');
            const webmBlob = await muxDashStreamsToWebM(videoBlob, audioBlob);
            if (webmBlob && webmBlob.size > 0) {
              debugLog(`✅ MEDIABUNNY: WebM mux completed: ${(webmBlob.size/1024/1024).toFixed(2)} MB`);
              return webmBlob;
            }
          }
        } catch (webmErr) {
          debugLog(`❌ MEDIABUNNY: WebM mux fallback failed: ${webmErr?.message || webmErr}`);
        }
      }
    }

    logMemory('processDashSegments:done');
    return { videoBlob, audioBlob };
  } catch (error) {
    debugLog(`🔧 MEDIABUNNY: Conversion failed: ${error.message}`);
    debugLog(`🔧 MEDIABUNNY: Error stack: ${error.stack}`);
    try { console.error('❌ MEDIABUNNY.convert error stack:', error?.stack || error); } catch (_) {}
    throw error;
  }
}

// Enhanced segment processing function that detects stream format
async function processSegmentsWithFastStream(
  segments,
  fileName,
  totalDuration = null,
  options = {}
) {
  debugLog(`🔍 Processing ${segments.length} segments with Enhanced FastStream`);

  const baseFileName = fileName.replace(/\.(webm|mkv|avi|ts|mp4)$/i, "");
  const outputFileName = `${baseFileName}.mp4`;
  const reportProgress =
    options && typeof options.reportProgress === "function"
      ? options.reportProgress
      : null;

  try {
    if (reportProgress) reportProgress(20, "Preparing media conversion...");
    const converter = new SimpleHLS2MP4Converter({
      onProgress: (progress) => {
        const progressPercent = (progress * 100).toFixed(1);
        if (progressPercent % 10 === 0 || progressPercent == 100) {
          debugLog(`🔍 Conversion progress: ${progressPercent}%`);
        }
        if (reportProgress) {
          reportProgress(
            20 + Math.max(0, Math.min(75, Number(progress) * 75)),
            `Merging and converting (${Math.round(Number(progress || 0) * 100)}%)...`
          );
        }
      },
    });

    // Normalize to raw byte-like payloads if possible
    const segmentBuffers = segments.map((segment) => {
      const outer = segment && typeof segment === 'object' && 'data' in segment ? segment.data : segment;
      const inner = outer && typeof outer === 'object' && 'data' in outer ? outer.data : outer;
      return inner ?? outer ?? segment;
    });

    if (segmentBuffers.length > 0) {
      const firstSegment = segmentBuffers[0];
      debugLog("🔍 📊 SEGMENT FORMAT ANALYSIS:");
      debugLog(`🔍 📊 - Total segments: ${segmentBuffers.length}`);
      debugLog(`🔍 📊 - First segment type: ${firstSegment?.constructor?.name || typeof firstSegment}`);
      debugLog(`🔍 📊 - First segment size: ${firstSegment?.byteLength || firstSegment?.length || 'unknown'} bytes`);
      
      let headerBytes = null;
      if (firstSegment instanceof ArrayBuffer) {
        headerBytes = new Uint8Array(firstSegment.slice(0, 32));
      } else if (firstSegment instanceof Uint8Array) {
        headerBytes = firstSegment.slice(0, 32);
      } else if (firstSegment?.buffer) {
        headerBytes = new Uint8Array(firstSegment.buffer.slice(0, 32));
      }
      
      if (headerBytes) {
        const hexString = Array.from(headerBytes).map(b => b.toString(16).padStart(2, '0')).join(' ');
        const asciiString = Array.from(headerBytes).map(b => (b >= 32 && b <= 126) ? String.fromCharCode(b) : '.').join('');
        debugLog(`🔍 📊 - First 32 bytes (hex): ${hexString}`);
        debugLog(`🔍 📊 - First 32 bytes (ascii): ${asciiString}`);
        
        const header = headerBytes.slice(0, 16);
        if (header[0] === 0x47) {
          debugLog("🔍 📊 - Format detected: MPEG-TS (Transport Stream) - starts with sync byte 0x47");
        } else if (header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) {
          debugLog("🔍 📊 - Format detected: MP4/fMP4 - contains 'ftyp' box");
        } else if (header[4] === 0x6D && header[5] === 0x6F && header[6] === 0x6F && header[7] === 0x66) {
          debugLog("🔍 📊 - Format detected: fMP4 - contains 'moof' box");
        } else if (header[0] === 0x00 && header[1] === 0x00 && header[2] === 0x00) {
          debugLog("🔍 📊 - Format detected: Possible MP4 box structure");
        } else {
          debugLog("🔍 📊 - Format detected: UNKNOWN - header doesn't match common patterns");
        }
      }
    }

    const startTime = performance.now();

    const outputBlob = await converter.convertSegments(segmentBuffers, {
      videoCodec: "avc1.42E01E",
      audioCodec: "mp4a.40.2",
      totalDuration: totalDuration,
      duration: totalDuration || segmentBuffers.length * 2,
      isDASH: options.isDASH,
      segmentType: options.segmentType,
      streamFormat: options.streamFormat,
      sourceUrl: options.sourceUrl,
      manifestContent: options.manifestContent,
      videoMimeType: options.videoMimeType,
      audioMimeType: options.audioMimeType,
      videoInitSegment: options.videoInitSegment,
      audioInitSegment: options.audioInitSegment,
    });
    if (reportProgress) reportProgress(99, "Finalizing converted file...");

    const endTime = performance.now();
    debugLog(`🔍 ✅ Enhanced FastStream conversion completed in ${(
        endTime - startTime
      ).toFixed(2)}ms`);
    debugLog(`🔍 Output file size: ${(outputBlob.size / 1024 / 1024).toFixed(2)} MB`);

    // Handle different result types
    if (outputBlob.videoBlob || outputBlob.audioBlob) {
      const baseFileName = fileName.replace(/\.(webm|mkv|avi|ts|mp4)$/i, "");
      let totalSize = 0;

      if (outputBlob.videoBlob && outputBlob.videoBlob instanceof Blob) {
        const videoFileName = `${baseFileName}_video.mp4`;
        downloadBlob(outputBlob.videoBlob, videoFileName);
        totalSize += outputBlob.videoBlob.size;
        debugLog(`🔍 Downloaded video file: ${videoFileName}`);
      }

      if (outputBlob.audioBlob && outputBlob.audioBlob instanceof Blob) {
        const audioExtension = outputBlob.audioBlob.type.includes("webm")
          ? "webm"
          : "mp4";
        const audioFileName = `${baseFileName}_audio.${audioExtension}`;
        downloadBlob(outputBlob.audioBlob, audioFileName);
        totalSize += outputBlob.audioBlob.size;
        debugLog(`🔍 Downloaded audio file: ${audioFileName}`);
      }

      return {
        fileName: `${baseFileName}_video.mp4 + ${baseFileName}_audio.mp4`,
        size: totalSize,
        success: true,
      };
    } else {
      downloadBlob(outputBlob, outputFileName);
      debugLog(`🔍 ✅ Download initiated for ${outputFileName}`);

      converter.destroy();

      return {
        fileName: outputFileName,
        size: outputBlob.size,
        success: true,
      };
    }
  } catch (error) {
    debugLog(`🔍 ❌ Enhanced FastStream processing failed: ${error.message}`);
    throw error;
  }
}

// Process A/V segments with FastStream
async function processAVSegmentsWithFastStream(
  videoSegments,
  audioSegments,
  fileName,
  totalDuration = null,
  options = {}
) {
  debugLog(`🔍 Processing ${videoSegments.length} video and ${audioSegments.length} audio segments with FastStream`);

  const baseFileName = fileName.replace(/\.(webm|mkv|avi|ts|mp4)$/i, "");
  const outputFileName = `${baseFileName}.mp4`;
  const reportProgress =
    options && typeof options.reportProgress === "function"
      ? options.reportProgress
      : null;

  try {
    if (options.isDASH) {
      debugLog("🔍 Detected DASH A/V segments, using proper DASH processing");
      const analyzedSegments = [
        ...videoSegments.map((segment) => ({
          data: segment.data,
          segmentType: segment.segmentType || 'video',
          mimeType: segment.mimeType || 'video/mp4',
          isInitSegment: segment.isInitSegment || false,
          segmentIndex: segment.segmentIndex || 0
        })),
        ...audioSegments.map((segment) => ({
          data: segment.data,
          segmentType: segment.segmentType || 'audio',
          mimeType: segment.mimeType || 'audio/mp4',
          isInitSegment: segment.isInitSegment || false,
          segmentIndex: segment.segmentIndex || 0
        }))
      ];
      debugLog(`🔍 Analyzed ${analyzedSegments.length} segments with proper metadata`);
      const result = await processDashSegments(
        analyzedSegments,
        options.mpdData || {}
      );

      const baseFileName = fileName.replace(/\.(webm|mkv|avi|ts|mp4)$/i, "");
      let totalSize = 0;

      if (result.videoBlob || result.audioBlob) {
        debugLog("🔍 DASH A/V: Downloading separate video and audio files");

        if (result.videoBlob && result.videoBlob instanceof Blob) {
          const videoFileName = `${baseFileName}_video.mp4`;
          debugLog(`🔍 DASH A/V: Creating video download URL for ${result.videoBlob.size} bytes...`);
          downloadBlob(result.videoBlob, videoFileName);
          totalSize += result.videoBlob.size;
          debugLog(`🔍 DASH A/V: Downloaded video file: ${videoFileName}`);
        }

        if (result.audioBlob && result.audioBlob instanceof Blob) {
          const audioExtension = result.audioBlob.type.includes("webm") ? "webm" : "mp4";
          const audioFileName = `${baseFileName}_audio.${audioExtension}`;
          debugLog(`🔍 DASH A/V: Creating audio download URL for ${result.audioBlob.size} bytes (${result.audioBlob.type})...`);
          downloadBlob(result.audioBlob, audioFileName);
          totalSize += result.audioBlob.size;
          debugLog(`🔍 DASH A/V: Downloaded audio file: ${audioFileName}`);
        }

        return {
          fileName: `${baseFileName}_video.mp4 + ${baseFileName}_audio.mp4`,
          size: totalSize,
          success: true,
        };
      } else {
        const ext = result?.type?.includes('mp4') ? 'mp4' : (result?.type?.includes('webm') ? 'webm' : 'mp4');
        const outputFileName = `${baseFileName}.${ext}`;
        downloadBlob(result, outputFileName);

        return {
          fileName: outputFileName,
          size: result.size,
          success: true,
        };
      }
    }

    const isFMP4Stream = 
      options.streamFormat === "fmp4" ||
      options.sourceUrl?.includes("sf=fmp4") ||
      options.sourceUrl?.includes("format=fmp4") ||
      (videoSegments.length > 0 && isSegmentFMP4(videoSegments[0].data));

    if (isFMP4Stream) {
      debugLog("🔍 Detected FMP4 A/V segments, using MediaBunny proper conversion");

      // Assemble Blobs from parts to avoid monolithic ArrayBuffer allocations
      // Ensure init segment is first for each track
      function collectPartsWithInitFirst(segs) {
        const inits = [];
        const media = [];
        for (const s of segs) {
          const part = s?.data;
          const view = (part instanceof ArrayBuffer || part instanceof Uint8Array || part instanceof Blob)
            ? part
            : (part && part.buffer)
              ? new Uint8Array(part.buffer, part.byteOffset || 0, part.byteLength)
              : null;
          if (!view) continue;
          (s?.isInitSegment ? inits : media).push(view);
        }
        if (inits.length === 0) {
          debugLog('🔍 No explicit init segment detected; proceeding with media-only order');
        } else {
          debugLog(`🔍 Detected ${inits.length} init segment part(s); placing before ${media.length} media parts`);
        }
        return [...inits, ...media];
      }

      const videoParts = collectPartsWithInitFirst(videoSegments);
      const audioParts = collectPartsWithInitFirst(audioSegments);

      const videoBlob = new Blob(videoParts, { type: 'video/mp4' });
      const audioBlob = new Blob(audioParts, { type: 'audio/mp4' });

      debugLog(`🔍 Created video blob: ${(videoBlob.size / 1024 / 1024).toFixed(2)} MB`);
      debugLog(`🔍 Created audio blob: ${(audioBlob.size / 1024 / 1024).toFixed(2)} MB`);

      try {
        debugLog("🔍 FMP4 A/V: attempting single-file mux with MediaBunny helper");
        const muxedBlob = await muxDashStreamsWithMediaBunny(videoBlob, audioBlob);
        if (!muxedBlob || !(muxedBlob instanceof Blob) || muxedBlob.size <= 0) {
          throw new Error("MediaBunny mux returned empty output");
        }
        downloadBlob(muxedBlob, outputFileName);
        debugLog(`🔍 ✅ MediaBunny FMP4 Download initiated for ${outputFileName} (${(muxedBlob.size / 1024 / 1024).toFixed(2)} MB)`);
        return {
          fileName: outputFileName,
          size: muxedBlob.size,
          success: true,
        };
      } catch (error) {
        debugLog(`❌ FMP4 A/V primary mux failed: ${error.message}`);
        debugLog("🔍 Retrying: converting audio to MP4 and re-muxing");

        try {
          const { Input, Output, Conversion, ALL_FORMATS, BlobSource, Mp4OutputFormat, StreamTarget } = await import("./modules/mediabunny/dist/modules/src/index.js");

          const audioInput = new Input({ formats: ALL_FORMATS, source: new BlobSource(audioBlob) });
          const ofAudio = await opfsCreateWritableFile(`${baseFileName}-audio-rewrap.mp4`);
          const bridge = new WritableStream({
            async write(chunk) {
              await ofAudio.writable.write({ type: 'write', position: chunk.position >>> 0, data: chunk.data });
            },
            async close() { try { await ofAudio.writable.close(); } catch (_) {} },
            async abort() { try { await ofAudio.writable.abort(); } catch (_) {} },
          });
          const audioOutput = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new StreamTarget(bridge, { chunked: true, chunkSize: 2 ** 24 }) });

          const conv = await Conversion.init({ input: audioInput, output: audioOutput });
          await conv.execute();
          const convertedAudioBlob = await ofAudio.handle.getFile();
          debugLog(`🔍 Audio converted to MP4 (OPFS): ${(convertedAudioBlob.size/1024/1024).toFixed(2)} MB`);

          const muxed = await muxDashStreamsWithMediaBunny(videoBlob, convertedAudioBlob);
          if (muxed && muxed.size > 0) {
            debugLog(`✅ MEDIABUNNY: re-mux after audio convert: ${(muxed.size/1024/1024).toFixed(2)} MB`);
            downloadBlob(muxed, outputFileName);
            debugLog(`🔍 ✅ MediaBunny FMP4 Download initiated for ${outputFileName} (${(muxed.size / 1024 / 1024).toFixed(2)} MB)`);
            return {
              fileName: outputFileName,
              size: muxed.size,
              success: true,
            };
          }
          debugLog('❌ Re-mux after audio conversion did not produce output; falling back to separate A/V');
        } catch (retryErr) {
          debugLog(`❌ Audio convert + re-mux failed: ${retryErr.message}`);
        }

        // Final fallback: separate downloads
        const videoFileName = `${baseFileName}_video.mp4`;
        const audioFileName = `${baseFileName}_audio.mp4`;
        downloadBlob(videoBlob, videoFileName);
        downloadBlob(audioBlob, audioFileName);

        return {
          fileName: `${videoFileName} + ${audioFileName}`,
          size: videoBlob.size + audioBlob.size,
          success: true,
        };
      }
    }

    // Create converter with progress tracking
    const converter = new SimpleHLS2MP4Converter({
      onProgress: (progress) => {
        const progressPercent = (progress * 100).toFixed(1);
        if (progressPercent % 10 === 0 || progressPercent == 100) {
          debugLog(`🔍 A/V Conversion progress: ${progressPercent}%`);
        }
        if (reportProgress) {
          reportProgress(
            20 + Math.max(0, Math.min(75, Number(progress) * 75)),
            `Merging and converting (${Math.round(Number(progress || 0) * 100)}%)...`
          );
        }
      },
    });

    debugLog("🔍 Setting up separate A/V conversion");

    const { HLS2MP4 } = await import("./modules/hls2mp4/hls2mp4.mjs");
    const hls2mp4 = new HLS2MP4();

    hls2mp4.on("progress", (progress) => {
      const progressPercent = (progress * 100).toFixed(1);
      if (progressPercent % 10 === 0 || progressPercent == 100) {
        debugLog(`🔍 A/V FastStream progress: ${progressPercent}%`);
      }
      if (reportProgress) {
        reportProgress(
          20 + Math.max(0, Math.min(75, Number(progress) * 75)),
          `Merging and converting (${Math.round(Number(progress || 0) * 100)}%)...`
        );
      }
    });

    const calculatedDuration =
      totalDuration || Math.max(videoSegments.length, audioSegments.length) * 2;

    const videoLevel = {
      audioCodec: "mp4a.40.2",
      videoCodec: "avc1.42E01E",
      details: {
        totalduration: calculatedDuration,
      },
    };

    const audioLevel = {
      audioCodec: "mp4a.40.2",
      videoCodec: "",
      details: {
        totalduration: calculatedDuration,
      },
    };

    hls2mp4.setup(videoLevel, null, audioLevel, null);

    // Process video segments in batches of 20
    const BATCH_SIZE = 20;
    for (
      let batchStart = 0;
      batchStart < videoSegments.length;
      batchStart += BATCH_SIZE
    ) {
      const batchEnd = Math.min(batchStart + BATCH_SIZE, videoSegments.length);
      const batch = videoSegments.slice(batchStart, batchEnd);

      await Promise.all(
        batch.map(async (segment, batchIndex) => {
          const i = batchStart + batchIndex;
          const segmentData = segment.data;
          let arrayBuffer;

          if (segmentData instanceof ArrayBuffer) {
            arrayBuffer = segmentData;
          } else if (segmentData instanceof Uint8Array) {
            arrayBuffer = segmentData.buffer;
          } else if (segmentData instanceof Blob) {
            arrayBuffer = await segmentData.arrayBuffer();
          } else {
            const blob = new Blob([segmentData]);
            arrayBuffer = await blob.arrayBuffer();
          }

          const fragment = {
            fragment: {
              sn: i,
              cc: 0,
            },
            async getEntry() {
              return {
                async getDataFromBlob() {
                  return arrayBuffer;
                },
              };
            },
          };

          await hls2mp4.pushFragment(fragment);
        })
      );
    }

    // Process audio segments in batches of 20
    for (
      let batchStart = 0;
      batchStart < audioSegments.length;
      batchStart += BATCH_SIZE
    ) {
      const batchEnd = Math.min(batchStart + BATCH_SIZE, audioSegments.length);
      const batch = audioSegments.slice(batchStart, batchEnd);

      await Promise.all(
        batch.map(async (segment, batchIndex) => {
          const i = batchStart + batchIndex;
          const segmentData = segment.data;
          let arrayBuffer;

          if (segmentData instanceof ArrayBuffer) {
            arrayBuffer = segmentData;
          } else if (segmentData instanceof Uint8Array) {
            arrayBuffer = segmentData.buffer;
          } else if (segmentData instanceof Blob) {
            arrayBuffer = await segmentData.arrayBuffer();
          } else {
            const blob = new Blob([segmentData]);
            arrayBuffer = await blob.arrayBuffer();
          }

          const fragment = {
            fragment: {
              sn: i,
              cc: 0,
            },
            async getEntry() {
              return {
                async getDataFromBlob() {
                  return arrayBuffer;
                },
              };
            },
          };

          await hls2mp4.pushFragmentAudio(fragment);
        })
      );
    }

    const outputBlob = await hls2mp4.finalize();
    if (reportProgress) reportProgress(99, "Finalizing converted file...");

    debugLog("🔍 ✅ A/V FastStream conversion completed");
    debugLog(`🔍 Output file size: ${(outputBlob.size / 1024 / 1024).toFixed(2)} MB`);

    downloadBlob(outputBlob, outputFileName);
    debugLog(`🔍 ✅ Download initiated for ${outputFileName}`);

    hls2mp4.destroy();

    return {
      fileName: outputFileName,
      size: outputBlob.size,
      success: true,
    };
  } catch (error) {
    debugLog(`🔍 A/V Processing failed: ${error.message}`);
    throw error;
  }
}

// HLS segments merge using FastStream
async function mergeSegmentsWithFastStream(request) {
  debugLog("🔄 Starting FastStream segments merge...");

  const {
    requestId,
    downloadId,
    segmentsKey,
    fileName,
    totalSegments,
    totalDuration,
    isDashStream,
    streamFormat,
    sourceUrl,
    manifestContent,
  } = request;
  const reportMergeProgress = createMergeProgressReporter(requestId, downloadId);

  console.log("🕐 FastStream received totalDuration:", totalDuration);

  try {
    chrome.runtime
      .sendMessage({
        type: "DEBUG_MESSAGE",
        message: `🔄 FASTSTREAM OFFSCREEN: Starting HLS merge for ${totalSegments} segments`,
      })
      .catch(() => {});
  } catch (error) {}

  try {
    reportMergeProgress(5, "Loading segments for merge...");
    const segments = await loadAllSegments(segmentsKey, totalSegments);

    if (segments.length === 0) {
      throw new Error("No segments found");
    }

    reportMergeProgress(20, `Loaded ${segments.length} segments. Starting merge...`);

    const result = await processSegmentsWithFastStream(
      segments,
      fileName,
      totalDuration,
      {
        isDASH: isDashStream,
        streamFormat: streamFormat,
        sourceUrl: sourceUrl,
        manifestContent: manifestContent,
        reportProgress: reportMergeProgress,
      }
    );
    reportMergeProgress(100, "Merge complete. Saving file...");

    debugLog("🔍 ✅ FastStream merge completed successfully");

    try {
      chrome.runtime
        .sendMessage({
          type: "MERGE_SEGMENTS_RESPONSE",
          success: true,
          requestId: requestId,
          downloadId: downloadId ? String(downloadId) : undefined,
          downloadInitiated: true,
          splitIntoMultipleParts: false,
          totalParts: 1,
          successfulParts: 1,
          failedParts: 0,
          results: [result],
        })
        .catch(() => {});
    } catch (error) {}
  } catch (error) {
    debugLog(`🔍 ❌ FastStream merge failed: ${error.message}`);
    console.error("❌ FastStream segments merge failed:", error);

    try {
      chrome.runtime
        .sendMessage({
          type: "MERGE_SEGMENTS_RESPONSE",
          success: false,
          requestId: requestId,
          downloadId: downloadId ? String(downloadId) : undefined,
          error: {
            message: error.message,
            stack: error.stack,
            name: error.name,
          },
        })
        .catch(() => {});
    } catch (error) {}
  }
}

// A/V segments merge using FastStream
async function mergeSeparateAVSegmentsWithFastStream(request) {
  debugLog("🔄 Starting FastStream A/V segments merge...");

  const {
    requestId,
    downloadId,
    segmentsKey,
    fileName,
    totalSegments,
    videoCount,
    audioCount,
    totalDuration,
    isDashStream,
    mpdContent,
    streamFormat,
    sourceUrl,
    manifestContent,
  } = request;
  const reportMergeProgress = createMergeProgressReporter(requestId, downloadId);

  try {
    chrome.runtime
      .sendMessage({
        type: "DEBUG_MESSAGE",
        message: `🔄 FASTSTREAM OFFSCREEN: Starting A/V merge (${videoCount} video, ${audioCount} audio)`,
      })
      .catch(() => {});
  } catch (error) {}

  try {
    reportMergeProgress(5, "Loading audio/video segments for merge...");
    const { videoSegments, audioSegments } = await loadSeparateAVSegments(
      segmentsKey,
      totalSegments,
      videoCount,
      audioCount
    );

    if (videoSegments.length === 0) {
      throw new Error("No video segments found");
    }

    reportMergeProgress(
      20,
      `Loaded ${videoSegments.length} video and ${audioSegments.length} audio segments. Starting merge...`
    );

    const result = await processAVSegmentsWithFastStream(
      videoSegments,
      audioSegments,
      fileName,
      totalDuration,
      {
        isDASH: isDashStream,
        mpdData: mpdContent,
        streamFormat: streamFormat,
        sourceUrl: sourceUrl,
        manifestContent: manifestContent,
        reportProgress: reportMergeProgress,
      }
    );
    reportMergeProgress(100, "Merge complete. Saving file...");

    debugLog("🔍 ✅ FastStream A/V merge completed successfully");

    try {
      chrome.runtime
        .sendMessage({
          type: "MERGE_SEGMENTS_RESPONSE",
          success: true,
          requestId: requestId,
          downloadId: downloadId ? String(downloadId) : undefined,
          downloadInitiated: true,
          splitIntoMultipleParts: false,
          totalParts: 1,
          successfulParts: 1,
          failedParts: 0,
          results: [result],
        })
        .catch(() => {});
    } catch (error) {}
  } catch (error) {
    console.error("❌ FastStream A/V merge failed:", error);
    try {
      chrome.runtime
        .sendMessage({
          type: "MERGE_SEGMENTS_RESPONSE",
          success: false,
          requestId: requestId,
          downloadId: downloadId ? String(downloadId) : undefined,
          error: {
            message: error.message,
            stack: error.stack,
            name: error.name,
          },
        })
        .catch(() => {});
    } catch (error) {}
  }
}

let __modulesReady = null;
function ensureModulesLoaded() {
  if (!__modulesReady) {
    debugLog('🔄 Loading FastStream/MediaBunny modules (lazy)');
    __modulesReady = loadModules().catch((e) => {
      debugLog(`❌ Module loading failed: ${e?.message || e}`);
      throw e;
    });
  }
  return __modulesReady;
}

// Initialize the module
async function initialize() {
  debugLog("🔄 Initializing FastStream offscreen document...");

  // Start loading modules in background, but don't block readiness
  ensureModulesLoaded().then(() => {
    debugLog('✅ Modules loaded');
  }).catch(() => {});

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    console.log("🔔 FastStream Offscreen received message:", request);
    debugLog(`🔍 MESSAGE: Received ${request.type} message`);

    switch (request.type) {
      case "MERGE_SEGMENTS_FASTSTREAM":
        ensureModulesLoaded().then(() => mergeSegmentsWithFastStream(request)).catch((e) => {
          debugLog(`❌ MERGE_SEGMENTS_FASTSTREAM cannot proceed: ${e?.message || e}`);
        });
        break;
      case "MERGE_SEPARATE_AV_FASTSTREAM":
        ensureModulesLoaded().then(() => mergeSeparateAVSegmentsWithFastStream(request)).catch((e) => {
          debugLog(`❌ MERGE_SEPARATE_AV_FASTSTREAM cannot proceed: ${e?.message || e}`);
        });
        break;
      case "PING":
        console.log("Received PING, sending PONG");
        sendResponse({ type: "PONG", testId: request.testId });
        return true;
    }

    return false;
  });

  console.log("✅ FastStream Offscreen document ready");
  try {
    chrome.runtime
      .sendMessage({ type: "FASTSTREAM_OFFSCREEN_READY" })
      .catch(() => {});
  } catch (error) {}
}

initialize();
// OPFS helpers for large streaming outputs
async function opfsCreateWritableFile(suggestedName) {
  const root = await navigator.storage.getDirectory();
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  const safeName = suggestedName && suggestedName.trim() ? suggestedName : `output-${stamp}.mp4`;
  const unique = `${safeName.replace(/\s+/g, '_').replace(/[^\w\-.]/g, '')}-${stamp}-${rand}`;
  const handle = await root.getFileHandle(unique, { create: true });
  const writable = await handle.createWritable({ keepExistingData: false });
  return { root, handle, writable, name: unique };
}

async function opfsCloseToBlob(handle, writable) {
  try { await writable.close(); } catch (_) {}
  const file = await handle.getFile();
  return file; // File extends Blob; URL.createObjectURL will stream from OPFS
}
