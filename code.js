// code.js - Optimized Version with Selection Feature and Fixes
let foundImages = [];
let currentOperation = null;

// Configuration Constants
const CONFIG = {
  BATCH_SIZE: 10,
  UPDATE_INTERVAL_MS: 100,
  PROGRESS_UPDATE_FREQUENCY: 10,
  MAX_FILENAME_LENGTH: 100,
  MIN_IMAGE_SIZE: 4,
  MAX_FILE_SIZE: 50 * 1024 * 1024, // 50MB
  MIN_ETA_SAMPLES: 5,
};

figma.showUI(__html__, {
  width: 480,
  height: 760,
  themeColors: true,
});

// Operation Manager
class OperationManager {
  constructor() {
    this.id = 0;
    this.cancelled = false;
  }

  start() {
    this.id = Date.now();
    this.cancelled = false;
    return this.id;
  }

  cancel() {
    this.cancelled = true;
  }

  isActive(operationId) {
    return !this.cancelled && this.id === operationId;
  }
}

currentOperation = new OperationManager();

figma.ui.onmessage = async (msg) => {
  try {
    if (msg.type === "get-selection-info") {
      sendSelectionInfo();
    }

    if (msg.type === "scan-images") {
      const opId = currentOperation.start();
      await scanImages(msg.scanMode, opId);
    }

    if (msg.type === "download-images") {
      const opId = currentOperation.start();
      await downloadWithFormats(msg.formats, msg.imageHashes, opId);
    }

    if (msg.type === "download-originals") {
      const opId = currentOperation.start();
      await downloadOriginalsOnly(msg.imageHashes, opId);
    }

    if (msg.type === "cancel-operation") {
      currentOperation.cancel();
      figma.ui.postMessage({ type: "operation-cancelled" });
    }
  } catch (error) {
    figma.ui.postMessage({
      type: "error",
      message: getUserFriendlyError(error),
    });
  }
};

// Selection tracking
figma.on("selectionchange", () => {
  sendSelectionInfo();
});

function sendSelectionInfo() {
  const selection = figma.currentPage.selection;
  const selectionInfo = {
    type: "selection-changed",
    count: selection.length,
    items: selection.slice(0, 5).map((node) => ({
      name: node.name,
      type: node.type,
    })),
  };
  figma.ui.postMessage(selectionInfo);
}

// Scan images with mode support
async function scanImages(scanMode, operationId) {
  if (!currentOperation.isActive(operationId)) return;

  let nodesToScan = [];

  if (scanMode === "selected") {
    const selection = figma.currentPage.selection;
    if (selection.length === 0) {
      figma.ui.postMessage({
        type: "error",
        message:
          "No frames selected. Please select frames first or switch to 'Scan Entire Page' mode.",
      });
      return;
    }
    // Get all children of selected nodes
    nodesToScan = selection.flatMap((node) => [node, ...node.findAll()]);
  } else {
    // Scan entire page
    nodesToScan = figma.currentPage.findAll();
  }

  const uniqueImages = new Map();
  const existingNames = new Set();
  let scannedNodes = 0;
  let lastUpdateTime = Date.now();
  const totalNodes = nodesToScan.length;

  figma.ui.postMessage({
    type: "scan-progress",
    phase:
      scanMode === "selected"
        ? "Scanning selected frames..."
        : "Scanning page...",
    progress: 0,
    current: 0,
    total: totalNodes,
  });

  for (const node of nodesToScan) {
    if (!currentOperation.isActive(operationId)) {
      figma.ui.postMessage({ type: "operation-cancelled" });
      return;
    }

    scannedNodes++;

    // Update UI efficiently
    if (scannedNodes % CONFIG.PROGRESS_UPDATE_FREQUENCY === 0) {
      const now = Date.now();
      if (now - lastUpdateTime > CONFIG.UPDATE_INTERVAL_MS) {
        const progress = (scannedNodes / totalNodes) * 100;
        const eta = calculateETA(
          scannedNodes,
          totalNodes,
          now - (lastUpdateTime - CONFIG.UPDATE_INTERVAL_MS)
        );

        figma.ui.postMessage({
          type: "scan-progress",
          phase:
            scanMode === "selected"
              ? "Scanning selection..."
              : "Scanning nodes...",
          progress: Math.min(95, progress),
          current: scannedNodes,
          total: totalNodes,
          found: uniqueImages.size,
          eta: eta,
        });
        lastUpdateTime = now;
      }
    }

    // Check for images in node
    await checkNodeForImages(node, uniqueImages, existingNames, operationId);
  }

  // Calculate total size by getting actual bytes
  let totalBytes = 0;
  const imagesWithSize = [];

  figma.ui.postMessage({
    type: "scan-progress",
    phase: "Calculating sizes...",
    progress: 95,
    current: scannedNodes,
    total: totalNodes,
    found: uniqueImages.size,
  });

  for (const [hash, imageInfo] of uniqueImages) {
    try {
      const image = figma.getImageByHash(hash);
      if (image) {
        const bytes = await image.getBytesAsync();
        if (bytes) {
          totalBytes += bytes.length;
          imageInfo.size = bytes.length;
          imageInfo.readableSize = formatFileSize(bytes.length);
        }
      }
    } catch (error) {
      console.error(`Error getting size for ${hash}:`, error);
    }
  }

  // Process results
  foundImages = Array.from(uniqueImages.values());

  if (currentOperation.isActive(operationId)) {
    figma.ui.postMessage({
      type: "scan-complete",
      images: foundImages,
      total: foundImages.length,
      totalBytes: totalBytes,
    });
  }
}

async function checkNodeForImages(
  node,
  uniqueImages,
  existingNames,
  operationId
) {
  if (!currentOperation.isActive(operationId)) return;

  const properties = ["fills", "strokes", "effects"];

  for (const prop of properties) {
    if (
      prop in node &&
      node[prop] &&
      node[prop] !== figma.mixed &&
      Array.isArray(node[prop])
    ) {
      const imageItems = node[prop].filter(
        (item) => item && item.type === "IMAGE" && item.imageHash
      );

      for (const item of imageItems) {
        await addUniqueImage(
          item.imageHash,
          node,
          uniqueImages,
          existingNames,
          operationId
        );
      }
    }
  }
}

async function addUniqueImage(
  imageHash,
  node,
  uniqueImages,
  existingNames,
  operationId
) {
  if (!currentOperation.isActive(operationId)) return;
  if (uniqueImages.has(imageHash)) return;

  try {
    const image = figma.getImageByHash(imageHash);
    if (!image) return;

    let width = 0;
    let height = 0;

    if ("width" in node && "height" in node) {
      width = Math.round(node.width);
      height = Math.round(node.height);
    }

    // Generate unique name with O(1) lookup
    const baseName = sanitizeFileName(node.name) || "image";
    let uniqueName = baseName;
    let counter = 1;

    while (existingNames.has(uniqueName)) {
      uniqueName = `${baseName}_${counter}`;
      counter++;
    }
    existingNames.add(uniqueName);

    // Store only metadata
    uniqueImages.set(imageHash, {
      hash: imageHash,
      nodeName: uniqueName,
      format: "Unknown",
      size: 0,
      width: width,
      height: height,
      readableSize: "Unknown",
    });
  } catch (error) {
    console.error("Error processing image:", error);
  }
}

// Download originals with batching
async function downloadOriginalsOnly(imageHashes, operationId) {
  if (!imageHashes || imageHashes.length === 0) {
    figma.ui.postMessage({ type: "error", message: "No images to download." });
    return;
  }

  if (!currentOperation.isActive(operationId)) {
    figma.ui.postMessage({ type: "operation-cancelled" });
    return;
  }

  const uniqueHashes = [...new Set(imageHashes)];
  const totalImages = uniqueHashes.length;
  const downloadedImages = [];
  const failedImages = [];
  const startTime = Date.now();

  figma.ui.postMessage({
    type: "download-progress",
    phase: "Preparing download...",
    progress: 0,
    current: 0,
    total: totalImages,
  });

  // Process in batches
  for (let i = 0; i < totalImages; i += CONFIG.BATCH_SIZE) {
    if (!currentOperation.isActive(operationId)) {
      figma.ui.postMessage({ type: "operation-cancelled" });
      return;
    }

    const batchEnd = Math.min(i + CONFIG.BATCH_SIZE, totalImages);
    const batch = uniqueHashes.slice(i, batchEnd);

    // Process batch in parallel
    const batchResults = await Promise.allSettled(
      batch.map((hash) => processOriginalImage(hash))
    );

    // Collect results
    batchResults.forEach((result, index) => {
      if (result.status === "fulfilled" && result.value) {
        downloadedImages.push(result.value);
      } else {
        const imageInfo = foundImages.find((img) => img.hash === batch[index]);
        failedImages.push({
          name: imageInfo ? imageInfo.nodeName : "Unknown",
          error: result.reason ? result.reason.message : "Unknown error",
        });
      }
    });

    // Update progress with batched DOM updates
    const processed = batchEnd;
    const progress = (processed / totalImages) * 100;
    const eta = calculateETA(processed, totalImages, Date.now() - startTime);

    figma.ui.postMessage({
      type: "download-progress",
      phase: `Downloading originals...`,
      progress: progress,
      current: processed,
      total: totalImages,
      eta: eta,
    });
  }

  if (downloadedImages.length === 0) {
    figma.ui.postMessage({
      type: "error",
      message: "Failed to download any images.",
      failed: failedImages,
    });
    return;
  }

  if (currentOperation.isActive(operationId)) {
    figma.ui.postMessage({
      type: "images-ready",
      images: downloadedImages,
      total: downloadedImages.length,
      failed: failedImages.length,
      failedDetails: failedImages,
      isOriginal: true, // Flag for originals
    });
  }
}

async function processOriginalImage(imageHash) {
  try {
    const image = figma.getImageByHash(imageHash);
    if (!image) throw new Error("Image not found");

    const bytes = await image.getBytesAsync();
    if (!bytes || bytes.length === 0) throw new Error("Empty image data");
    if (bytes.length > CONFIG.MAX_FILE_SIZE) {
      throw new Error(
        `Image too large: ${formatFileSize(
          bytes.length
        )} (max: ${formatFileSize(CONFIG.MAX_FILE_SIZE)})`
      );
    }

    const format = detectImageFormat(bytes);
    const imageInfo = foundImages.find((img) => img.hash === imageHash);

    if (!imageInfo) throw new Error("Image info not found");

    return {
      name: imageInfo.nodeName,
      format: format.toUpperCase(),
      originalFormat: format.toUpperCase(),
      bytes: bytes,
      size: bytes.length,
      isOriginal: true,
      needsConversion: false,
    };
  } catch (error) {
    console.error(`Failed to process ${imageHash}:`, error);
    throw error;
  }
}

// Download with format conversion - batched
async function downloadWithFormats(formats, imageHashes, operationId) {
  if (!imageHashes || imageHashes.length === 0) {
    figma.ui.postMessage({ type: "error", message: "No images to download." });
    return;
  }

  if (!formats || formats.length === 0) {
    figma.ui.postMessage({ type: "error", message: "No formats selected." });
    return;
  }

  if (!currentOperation.isActive(operationId)) {
    figma.ui.postMessage({ type: "operation-cancelled" });
    return;
  }

  const uniqueHashes = [...new Set(imageHashes)];
  const totalImages = uniqueHashes.length;
  const downloadedImagesByFormat = {}; // Group by format
  const failedImages = [];
  const startTime = Date.now();

  // Initialize format groups
  formats.forEach((format) => {
    downloadedImagesByFormat[format] = [];
  });

  figma.ui.postMessage({
    type: "download-progress",
    phase: "Preparing conversion...",
    progress: 0,
    current: 0,
    total: totalImages,
  });

  // Process in batches
  for (let i = 0; i < totalImages; i += CONFIG.BATCH_SIZE) {
    if (!currentOperation.isActive(operationId)) {
      figma.ui.postMessage({ type: "operation-cancelled" });
      return;
    }

    const batchEnd = Math.min(i + CONFIG.BATCH_SIZE, totalImages);
    const batch = uniqueHashes.slice(i, batchEnd);

    // Process batch in parallel
    const batchResults = await Promise.allSettled(
      batch.map((hash) => processImageWithFormats(hash, formats))
    );

    // Collect results grouped by format
    batchResults.forEach((result, index) => {
      if (result.status === "fulfilled" && result.value) {
        result.value.forEach((imageData) => {
          const format = imageData.format.toLowerCase();
          if (downloadedImagesByFormat[format]) {
            downloadedImagesByFormat[format].push(imageData);
          }
        });
      } else {
        const imageInfo = foundImages.find((img) => img.hash === batch[index]);
        failedImages.push({
          name: imageInfo ? imageInfo.nodeName : "Unknown",
          error: result.reason ? result.reason.message : "Unknown error",
        });
      }
    });

    // Update progress
    const processed = batchEnd;
    const progress = (processed / totalImages) * 100;
    const eta = calculateETA(processed, totalImages, Date.now() - startTime);

    figma.ui.postMessage({
      type: "download-progress",
      phase: `Converting images...`,
      progress: progress,
      current: processed,
      total: totalImages,
      eta: eta,
    });
  }

  // Flatten results with format info
  const allDownloadedImages = [];
  Object.entries(downloadedImagesByFormat).forEach(([format, images]) => {
    images.forEach((img) => {
      allDownloadedImages.push(
        Object.assign({}, img, {
          folderName: format, // Add folder name for UI to use
        })
      );
    });
  });

  if (allDownloadedImages.length === 0) {
    figma.ui.postMessage({
      type: "error",
      message: "Failed to process any images.",
      failed: failedImages,
    });
    return;
  }

  if (currentOperation.isActive(operationId)) {
    figma.ui.postMessage({
      type: "images-ready",
      images: allDownloadedImages,
      imagesByFormat: downloadedImagesByFormat, // Send grouped data
      total: allDownloadedImages.length,
      failed: failedImages.length,
      failedDetails: failedImages,
      isOriginal: false,
    });
  }
}

async function processImageWithFormats(imageHash, formats) {
  try {
    const image = figma.getImageByHash(imageHash);
    if (!image) throw new Error("Image not found");

    const bytes = await image.getBytesAsync();
    if (!bytes || bytes.length === 0) throw new Error("Empty image data");
    if (bytes.length > CONFIG.MAX_FILE_SIZE) {
      throw new Error(`Image too large: ${formatFileSize(bytes.length)}`);
    }

    const originalFormat = detectImageFormat(bytes);
    const imageInfo = foundImages.find((img) => img.hash === imageHash);

    if (!imageInfo) throw new Error("Image info not found");

    const results = [];

    for (const requestedFormat of formats) {
      if (requestedFormat.toLowerCase() === originalFormat.toLowerCase()) {
        results.push({
          name: imageInfo.nodeName,
          format: originalFormat.toUpperCase(),
          originalFormat: originalFormat.toUpperCase(),
          bytes: bytes,
          size: bytes.length,
          isOriginal: true,
          needsConversion: false,
        });
      } else if (canConvertFormat(originalFormat, requestedFormat)) {
        results.push({
          name: imageInfo.nodeName,
          format: requestedFormat.toUpperCase(),
          originalFormat: originalFormat.toUpperCase(),
          bytes: bytes,
          size: bytes.length,
          isOriginal: false,
          needsConversion: true,
        });
      }
    }

    return results;
  } catch (error) {
    console.error(`Failed to process ${imageHash}:`, error);
    throw error;
  }
}

// Helper functions
function canConvertFormat(fromFormat, toFormat) {
  const from = fromFormat.toLowerCase();
  const to = toFormat.toLowerCase();

  if (from === "svg" || to === "svg") return to === "svg";
  if (to === "tiff" || to === "tif") return false;

  const supportedFormats = ["png", "jpg", "jpeg", "webp", "bmp", "gif", "avif"];
  return supportedFormats.includes(from) && supportedFormats.includes(to);
}

function detectImageFormat(bytes) {
  if (!bytes || bytes.length < CONFIG.MIN_IMAGE_SIZE) return "PNG";
  const uint8Array =
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);

  // PNG
  if (
    uint8Array[0] === 0x89 &&
    uint8Array[1] === 0x50 &&
    uint8Array[2] === 0x4e &&
    uint8Array[3] === 0x47
  ) {
    return "PNG";
  }

  // JPG
  if (
    uint8Array[0] === 0xff &&
    uint8Array[1] === 0xd8 &&
    uint8Array[2] === 0xff
  ) {
    return "JPG";
  }

  // WebP
  if (
    uint8Array.length >= 12 &&
    uint8Array[0] === 0x52 &&
    uint8Array[1] === 0x49 &&
    uint8Array[2] === 0x46 &&
    uint8Array[3] === 0x46 &&
    uint8Array[8] === 0x57 &&
    uint8Array[9] === 0x45 &&
    uint8Array[10] === 0x42 &&
    uint8Array[11] === 0x50
  ) {
    return "WEBP";
  }

  // GIF
  if (
    uint8Array[0] === 0x47 &&
    uint8Array[1] === 0x49 &&
    uint8Array[2] === 0x46
  ) {
    return "GIF";
  }

  // BMP
  if (uint8Array[0] === 0x42 && uint8Array[1] === 0x4d) {
    return "BMP";
  }

  // SVG (check last - most expensive)
  if (uint8Array.length >= 100 && uint8Array[0] === 0x3c) {
    // '<' character
    try {
      const text = new TextDecoder()
        .decode(uint8Array.slice(0, 100))
        .toLowerCase();
      if (text.includes("<svg") || text.includes("<?xml")) return "SVG";
    } catch (e) {}
  }

  return "PNG";
}

function sanitizeFileName(name) {
  if (!name) return "image";

  const reserved = [
    "CON",
    "PRN",
    "AUX",
    "NUL",
    "COM1",
    "COM2",
    "COM3",
    "COM4",
    "COM5",
    "COM6",
    "COM7",
    "COM8",
    "COM9",
    "LPT1",
    "LPT2",
    "LPT3",
    "LPT4",
    "LPT5",
    "LPT6",
    "LPT7",
    "LPT8",
    "LPT9",
  ];

  let sanitized = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "")
    .trim()
    .substring(0, CONFIG.MAX_FILENAME_LENGTH);

  if (reserved.includes(sanitized.toUpperCase())) {
    sanitized = `file_${sanitized}`;
  }

  return sanitized || "image";
}

function formatFileSize(bytes) {
  if (bytes === 0) return "0 Bytes";
  const k = 1024;
  const sizes = ["Bytes", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + " " + sizes[i];
}

function calculateETA(current, total, elapsedMs) {
  if (current < CONFIG.MIN_ETA_SAMPLES) return "Calculating...";
  const rate = current / elapsedMs;
  const remaining = total - current;
  const etaMs = remaining / rate;
  const seconds = Math.round(etaMs / 1000);

  if (seconds < 60) return `~${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `~${minutes}m ${secs}s`;
}

function getUserFriendlyError(error) {
  const message = error.message || String(error);

  if (message.includes("timeout")) {
    return "Image download timed out. Try scanning fewer images or check your connection.";
  }
  if (message.includes("network") || message.includes("fetch")) {
    return "Network error. Please check your internet connection and try again.";
  }
  if (message.includes("memory") || message.includes("allocation")) {
    return "Out of memory. Try downloading fewer images at once.";
  }
  if (message.includes("too large")) {
    return message;
  }

  return `Plugin error: ${message}`;
}

// Send initial selection info when plugin loads
sendSelectionInfo();

figma.on("close", () => {
  currentOperation.cancel();
});
