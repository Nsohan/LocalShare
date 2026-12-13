/**
 * Main Electron application entry point
 */
const {
  app,
  BrowserWindow,
  Notification,
  nativeImage,
  ipcMain,
  shell,
  dialog,
  clipboard,
  powerMonitor,
} = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const cp = require("child_process");
const logger = require("../config/logger");

// Import local modules
const {
  createTray,
  updateTrayMenu,
  pollAdbDevices,
  updateTrayAdbDevices,
  syncTrayPairedDevices,
  destroyTrayMenuWindows,
} = require("./tray");
const {
  filterValidFiles,
  getLocalIP,
  getLocalNetworkInfo,
  getAppIconPath,
  getAppNativeImage,
  getAppIcon,
} = require("./utils");
const { getConfig, setConfig, updateConfig } = require("../config/config");
const {
  showDashboardWindow,
  getDashboardWindow,
} = require("./windows/dashboard");
const { closeWriteTextModalWindow } = require("./windows/writeTextModal");
const {
  showSendFilesModalWindow,
  getSendFilesModalWindow,
  closeSendFilesModalWindow,
} = require("./windows/sendFilesModal");
const scrcpyManager = require("./scrcpy");
const lanScanner = require("./lanScanner");
const {
  ensureDeviceIdsInList,
  findMatchingDevice,
  upsertDeviceInList,
  fetchPairOnce,
  createPairingManager,
  normalizeBatteryLevel,
} = require("./devicePairing");
const { DeviceWatcher } = require("./deviceWatcher");

// Make sure app is ready before requiring config
let configReady = false;

// Set application name and ID
app.name = "LocalShare";
app.setAppUserModelId("com.nhs.LocalShare");

// Ensure only one instance
const gotTheLock = app.requestSingleInstanceLock();

// Global variables
let serverProcess = null;
let sharedFiles = [];
let sharedTexts = [];
let tray = null;
const deviceRuntimeMap = new Map();
let deviceWatcher = null;

/**
 * Show notification if user enabled notifications in settings
 */
function showAppNotification(options) {
  if (getConfig("notifications") === false) {
    logger.debug("Notifications suppressed by user config:", options.title);
    return;
  }
  try {
    new Notification({
      ...options,
      icon: options.icon || getAppIcon(),
    }).show();
  } catch (err) {
    logger.error("Error showing notification:", err);
  }
}

const phoneNotificationHistory = [];
const MAX_PHONE_NOTIFICATIONS = 50;

/**
 * Decode a base64 / data-URI icon string and cache as a PNG file path for Windows toast notifications.
 */
function decodeNotificationIcon(rawIcon) {
  if (!rawIcon || typeof rawIcon !== "string") return null;
  try {
    const trimmed = rawIcon.trim();
    const base64Match = trimmed.match(/^data:image\/[a-zA-Z0-9+.-]+;base64,([\s\S]+)$/i);
    const rawBase64 = base64Match ? base64Match[1] : trimmed;
    const cleanBase64 = rawBase64.replace(/\s+/g, "");
    if (!cleanBase64 || cleanBase64.length < 16) return null;

    const buf = Buffer.from(cleanBase64, "base64");
    const img = nativeImage.createFromBuffer(buf);
    if (!img || img.isEmpty()) return null;

    const pngBuf = img.toPNG();
    if (!pngBuf || pngBuf.length === 0) return img;

    const crypto = require("crypto");
    const iconDir = path.join(os.tmpdir(), "localshare-notif-icons");
    if (!fs.existsSync(iconDir)) {
      fs.mkdirSync(iconDir, { recursive: true });
    }
    const hash = crypto.createHash("md5").update(pngBuf).digest("hex");
    const iconPath = path.join(iconDir, `${hash}.png`);
    if (!fs.existsSync(iconPath)) {
      fs.writeFileSync(iconPath, pngBuf);
    }
    return iconPath;
  } catch (err) {
    logger.debug("Could not decode notification icon:", err.message);
  }
  return null;
}

/**
 * Store, display, and broadcast an incoming phone notification.
 */
function handleIncomingPhoneNotification(rawNotification = {}) {
  const item = {
    id: rawNotification.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    title: String(rawNotification.title || "Notification"),
    subtitle: String(rawNotification.subtitle || ""),
    text: String(rawNotification.text || ""),
    deviceName: String(rawNotification.deviceName || "Phone"),
    packageName: String(rawNotification.packageName || ""),
    icon: typeof rawNotification.icon === "string" ? rawNotification.icon : "",
    receivedAt: String(rawNotification.receivedAt || new Date().toISOString()),
  };

  phoneNotificationHistory.unshift(item);
  if (phoneNotificationHistory.length > MAX_PHONE_NOTIFICATIONS) {
    phoneNotificationHistory.length = MAX_PHONE_NOTIFICATIONS;
  }

  const decodedIcon = decodeNotificationIcon(item.icon);
  const toastTitle = item.deviceName ? `${item.title} • ${item.deviceName}` : item.title;
  const toastBody =
    item.subtitle && item.text
      ? `${item.subtitle}\n${item.text}`
      : item.text || item.subtitle || "New notification";

  showAppNotification({
    title: toastTitle,
    subtitle: item.subtitle || undefined,
    body: toastBody,
    icon: decodedIcon || getAppIcon(),
  });

  const win = getDashboardWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send("dashboard:phone-notification", item);
  }
  return item;
}

/**
 * Locate paste.vbs helper script for direct paste simulation
 */
function getPasteScriptPath() {
  const candidates = [
    path.join(process.resourcesPath || "", "bin", "paste.vbs"),
    path.join(__dirname, "../../bin", "paste.vbs"),
    path.join(process.cwd(), "bin", "paste.vbs"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * Simulate Ctrl+V keypress in active Windows application
 */
function triggerDirectPaste() {
  if (process.platform === "win32") {
    const scriptPath = getPasteScriptPath();
    if (scriptPath) {
      try {
        const child = cp.spawn("wscript.exe", ["//nologo", scriptPath], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.unref();
        return;
      } catch (spawnErr) {
        logger.warn("wscript paste failed, falling back to powershell:", spawnErr.message);
      }
    }

    try {
      const child = cp.spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-Command",
          "$ws = New-Object -ComObject WScript.Shell; Start-Sleep -Milliseconds 50; $ws.SendKeys('^v')",
        ],
        {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        }
      );
      child.unref();
    } catch (psErr) {
      logger.error("PowerShell direct paste failed:", psErr.message);
    }
  }
}

/**
 * Focus dashboard and switch to a specific tab
 */
function navigateDashboard(tab = "files") {
  const win = showDashboardWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send("dashboard:switch-tab", tab);
  }
  return win;
}

/**
 * Format bytes to readable size
 */
function formatFileSize(bytes) {
  if (!bytes || bytes === 0) return "0 Bytes";
  const k = 1024;
  const sizes = ["Bytes", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

/**
 * Format shared files array with rich metadata
 */
function getFormattedFiles(filePaths = sharedFiles) {
  return filePaths
    .filter(
      (filePath) => typeof filePath === "string" && fs.existsSync(filePath),
    )
    .map((filePath, index) => {
      try {
        const stats = fs.statSync(filePath);
        const ext = path.extname(filePath).toLowerCase().replace(".", "");
        return {
          id: index,
          path: filePath,
          name: path.basename(filePath),
          size: formatFileSize(stats.size),
          sizeBytes: stats.size,
          extension: ext || "file",
          dateAdded: stats.mtime
            ? stats.mtime.toISOString()
            : new Date().toISOString(),
        };
      } catch (err) {
        return {
          id: index,
          path: filePath,
          name: path.basename(filePath),
          size: "Unknown",
          sizeBytes: 0,
          extension: "file",
          dateAdded: new Date().toISOString(),
        };
      }
    });
}

/**
 * Ensure saved device records have stable IDs, `model` field, and no persisted runtime status.
 */
function ensureDeviceIds() {
  try {
    const probePath = getConfig("deviceProbePath") || "/alive";
    const { devices, changed } = ensureDeviceIdsInList(
      getConfig("devices") || [],
      probePath,
    );
    if (changed) {
      logger.info("Migrated legacy device records in config.json");
      setConfig("devices", devices);
    }
  } catch (err) {
    logger.error("Error migrating devices:", err);
  }
}

/**
 * Return saved devices merged with in-memory runtime status.
 */
function getDevicesWithRuntime() {
  const saved = getConfig("devices") || [];
  const runtimeSource = deviceWatcher
    ? deviceWatcher.getRuntime()
    : deviceRuntimeMap;
  return saved.map((device) => {
    const rt =
      runtimeSource instanceof Map
        ? runtimeSource.get(device.id)
        : runtimeSource?.[device.id];
    return rt ? { ...device, ...rt } : { ...device };
  });
}

/**
 * Upsert a paired device into config.json (deduping by id / deviceId / model / url)
 * and seed in-memory runtime status without writing runtime fields to disk.
 */
function upsertPairedDevice(incomingDevice) {
  const probePath = getConfig("deviceProbePath") || "/alive";
  const current = getConfig("devices") || [];
  const { devices: updated, savedDevice } = upsertDeviceInList(
    current,
    incomingDevice,
    probePath,
  );
  setConfig("devices", updated);

  const runtime =
    incomingDevice && incomingDevice.runtime
      ? incomingDevice.runtime
      : incomingDevice &&
          (incomingDevice.status ||
            incomingDevice.battery !== undefined ||
            incomingDevice.mode !== undefined)
        ? {
            status: incomingDevice.status || "online",
            latencyMs: incomingDevice.latencyMs ?? null,
            battery: incomingDevice.battery ?? null,
            mode: incomingDevice.mode ?? null,
            lastSeenAt:
              incomingDevice.lastSeenAt ||
              incomingDevice.lastSeen ||
              new Date().toISOString(),
          }
        : null;

  if (runtime) {
    const rtEntry = {
      status: runtime.status || "online",
      latencyMs: runtime.latencyMs ?? null,
      battery: runtime.battery ?? null,
      mode: runtime.mode ?? null,
      lastSeenAt: runtime.lastSeenAt || new Date().toISOString(),
      unreachableReason: null,
    };
    deviceRuntimeMap.set(savedDevice.id, rtEntry);
    deviceWatcher?.setDeviceRuntime(savedDevice.id, rtEntry);
  }

  deviceWatcher?.recordKnownNetworksFromInterfaces(
    lanScanner.getLanInterfaces(),
  );
  broadcastDashboardState();
  deviceWatcher?.handleDevicesChanged();

  showAppNotification({
    title: "LocalShare - Device Connected",
    body: `"${savedDevice.name}" was successfully paired!`,
  });

  return {
    success: true,
    devices: getDevicesWithRuntime(),
    savedDevice,
  };
}

/**
 * Emit lightweight live device runtime status updates without forcing full QR re-render.
 */
function emitDeviceStatusUpdate() {
  syncTrayPairedDevices();
  const netInfo = getLocalNetworkInfo();
  const payload = {
    devices: getDevicesWithRuntime(),
    serverInfo: {
      ip: netInfo?.address || getLocalIP(),
      netmask: netInfo?.netmask || null,
      cidr: netInfo?.cidr || null,
    },
  };
  const win = getDashboardWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send("devices:status-updated", payload);
  }
  const sendWin = getSendFilesModalWindow();
  if (sendWin && !sendWin.isDestroyed()) {
    sendWin.webContents.send("devices:status-updated", payload);
  }
}

/**
 * Create (once) and return the background DeviceWatcher instance.
 */
function initDeviceWatcher() {
  if (!deviceWatcher) {
    deviceWatcher = new DeviceWatcher({
      getDevices: () => getConfig("devices") || [],
      saveDevices: (updatedDevices) => setConfig("devices", updatedDevices),
      getConfig: (key) => getConfig(key),
      saveKnownNetworks: (signatures) =>
        setConfig("knownNetworkSignatures", signatures),
      emitStatus: emitDeviceStatusUpdate,
      emitStateChanged: broadcastDashboardState,
      notify: ({ title, body }) => showAppNotification({ title, body }),
      scanner: lanScanner,
      runtimeMap: deviceRuntimeMap,
      logger,
    });
  }
  return deviceWatcher;
}

/**
 * Get the full dashboard state object
 */
function getDashboardState() {
  const port = getConfig("port") || 5199;
  const netInfo = getLocalNetworkInfo();
  const ip = netInfo?.address || getLocalIP();
  return {
    sentFiles: getFormattedFiles(),
    sharedTexts,
    receivedFiles: getConfig("receivedFiles") || [],
    devices: getDevicesWithRuntime(),
    serverInfo: {
      ip,
      port,
      url: `http://${ip}:${port}`,
      netmask: netInfo?.netmask || null,
      cidr: netInfo?.cidr || null,
      isRunning: serverProcess !== null,
    },
    config: getConfig(),
  };
}

/**
 * Broadcast updated state to the dashboard window
 */
function broadcastDashboardState() {
  syncTrayPairedDevices();
  const win = getDashboardWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send("dashboard:state-updated", getDashboardState());
    win.webContents.send("file-lists", {
      sentFiles: getFormattedFiles(),
      receivedFiles: getConfig("receivedFiles") || [],
    });
  }
}

/**
 * Sync in-memory sharedTexts to the running Express child server process
 */
function syncTextsToServer(targetProcess = serverProcess) {
  if (targetProcess && targetProcess.connected) {
    try {
      targetProcess.send({
        type: "sync-shared-texts",
        sharedTexts,
      });
    } catch (err) {
      logger.error("Error syncing shared texts to server:", err);
    }
  }
}

/**
 * Clear all shared files
 */
function clearAllSharedFiles() {
  logger.info("Clearing all shared files");
  sharedFiles.length = 0; // Clear the array
  broadcastDashboardState();
  return sharedFiles;
}

/**
 * Start the server with specified file paths
 * @param {string[]} filePaths - Array of file paths to share
 * @param {number} [port] - Optional port number to use
 * @returns {Promise<boolean>} Success status
 */
async function startServer(filePaths = [], port = null) {
  // Get port from config if not specified
  const serverPort = port || getConfig("port") || 5199;

  logger.info(`Starting server on port ${serverPort} with files:`, filePaths);
  try {
    if (serverProcess) {
      logger.info("Killing existing server process...");
      await new Promise((resolve, reject) => {
        serverProcess.on("exit", () => {
          logger.info("Previous server process terminated.");
          resolve();
        });
        serverProcess.on("error", (err) => {
          logger.error("Error killing server process:", err);
          reject(err);
        });

        // Try to kill gracefully
        try {
          serverProcess.kill("SIGTERM");
        } catch (err) {
          logger.error("Error during kill:", err);
          // Force resolve anyway to continue
          resolve();
        }
      });
      serverProcess = null;
    }

    // Make sure server file exists
    const serverPath = path.join(__dirname, "../server/server.js");
    if (!fs.existsSync(serverPath)) {
      throw new Error(`Server file not found at ${serverPath}`);
    }

    logger.info(
      `Forking new server process on port ${serverPort}:`,
      serverPath,
    );

    // Make sure file paths are strings
    const sanitizedPaths = filePaths.filter(
      (p) => typeof p === "string" && fs.existsSync(p),
    );
    logger.debug("Sanitized file paths:", sanitizedPaths);

    serverProcess = cp.fork(serverPath, sanitizedPaths, {
      stdio: ["pipe", "pipe", "pipe", "ipc"],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        LOG_PATH: logger.getLogPath(), // Pass log path to child process
        PORT: serverPort, // Pass the port to use
        NOTIFICATIONS: getConfig("notifications") === false ? "false" : "true",
      },
    });

    serverProcess.on("error", (err) => {
      logger.error("Server process error:", err);
      new Notification({
        title: "LocalShare Error",
        body: "Failed to start server. Please try again.",
        icon: getAppIcon(),
      }).show();
    });

    serverProcess.on("exit", (code) => {
      logger.info(`Server process exited with code ${code}`);
      if (code !== 0 && code !== null) {
        new Notification({
          title: "LocalShare Error",
          body: "Server stopped unexpectedly.",
          icon: getAppIcon(),
        }).show();
      }
    });

    serverProcess.stdout.on("data", (data) => {
      logger.info(`Server stdout: ${data.toString().trim()}`);
    });

    serverProcess.stderr.on("data", (data) => {
      logger.error(`Server stderr: ${data.toString().trim()}`);
    });

    // Handle IPC messages from child server process
    const activeServer = serverProcess;
    serverProcess.on("message", (msg) => {
      if (msg && msg.type === "server-ready") {
        syncTextsToServer(activeServer);
        return;
      }

      if (msg && msg.type === "server-listening" && typeof msg.port === "number") {
        if (getConfig("port") !== msg.port) {
          logger.info(`Server bound to fallback port ${msg.port}; updating active port config.`);
          setConfig("port", msg.port);
          broadcastDashboardState();
          if (typeof updateTrayMenu === "function") updateTrayMenu();
        }
        return;
      }

      if (msg && msg.type === "files-received" && Array.isArray(msg.files)) {
        logger.info("Server process reported received files:", msg.files);
        const currentReceived = getConfig("receivedFiles") || [];
        const updated = [...msg.files, ...currentReceived];
        setConfig("receivedFiles", updated);
        broadcastDashboardState();

        const fileCount = msg.files.length;
        if (fileCount > 0) {
          showAppNotification({
            title: "LocalShare - File Received",
            body:
              fileCount === 1
                ? `Received "${msg.files[0].name}" (${msg.files[0].size})`
                : `Received ${fileCount} files in Downloads/LocalShare`,
          });
        }
      } else if (
        msg &&
        msg.type === "clipboard-copy" &&
        typeof msg.text === "string"
      ) {
        logger.info(
          "Received remote clipboard text (length:",
          msg.text.length,
          ")",
        );
        clipboard.writeText(msg.text);

        const isDirectPaste = getConfig("directPaste") === true;
        if (isDirectPaste) {
          triggerDirectPaste();
        }

        const preview =
          msg.text.length > 60 ? msg.text.slice(0, 60) + "..." : msg.text;
        showAppNotification({
          title: isDirectPaste
            ? "LocalShare - Pasted to Active Window"
            : "LocalShare - Copied to Clipboard",
          body: isDirectPaste
            ? `"${preview}" (Pasted directly)`
            : `"${preview}" (Ready to Ctrl+V)`,
        });

        const win = getDashboardWindow();
        if (win && !win.isDestroyed()) {
          win.webContents.send("dashboard:clipboard-received", {
            text: msg.text,
            preview,
            length: msg.text.length,
            directPaste: isDirectPaste,
          });
        }
      } else if (msg && msg.type === "custom-notification") {
        showAppNotification({
          title: msg.title || "LocalShare",
          body: msg.message || "",
        });
      } else if (msg && msg.type === "phone-notification" && msg.notification) {
        handleIncomingPhoneNotification(msg.notification);
      }
    });

    // Save last files to config
    if (configReady) {
      setConfig("lastFiles", sanitizedPaths);
    }

    return true;
  } catch (err) {
    logger.error("Error in startServer:", err);
    new Notification({
      title: "LocalShare Error",
      body: "Failed to start server. Check logs for details.",
      icon: getAppIcon(),
    }).show();
    return false;
  }
}

/**
 * Create or show the main dashboard window
 */
function createMainWindow() {
  return showDashboardWindow();
}

/**
 * Add files to share (via file picker dialog or passed file paths)
 * @param {string[]|null} customPaths
 * @returns {Promise<string[]>} updated sharedFiles
 */
async function addFilesToShare(customPaths = null) {
  try {
    let pathsToAdd = [];
    if (Array.isArray(customPaths) && customPaths.length > 0) {
      pathsToAdd = filterValidFiles(customPaths);
    } else {
      const win = getDashboardWindow();
      const result = await dialog.showOpenDialog(win || undefined, {
        title: "Select Files to Share",
        buttonLabel: "Share",
        properties: ["openFile", "multiSelections"],
      });
      if (!result.canceled && result.filePaths && result.filePaths.length > 0) {
        pathsToAdd = filterValidFiles(result.filePaths);
      }
    }

    if (pathsToAdd.length > 0) {
      sharedFiles = [...new Set([...sharedFiles, ...pathsToAdd])];
      await startServer(sharedFiles);
      updateTrayMenu(sharedFiles);
      broadcastDashboardState();

      showAppNotification({
        title: "LocalShare",
        body: `${pathsToAdd.length} file${pathsToAdd.length > 1 ? "s" : ""} added to share`,
      });
    }
  } catch (err) {
    logger.error("Error adding files to share:", err);
  }
  return sharedFiles;
}

/**
 * Remove a shared file by file path or index
 * @param {string|null} filePath
 * @param {number|null} id
 * @returns {Promise<string[]>} updated sharedFiles
 */
async function removeSharedFile(filePath = null, id = null) {
  try {
    if (filePath) {
      sharedFiles = sharedFiles.filter((p) => p !== filePath);
    } else if (typeof id === "number" && sharedFiles[id] !== undefined) {
      sharedFiles.splice(id, 1);
    }
    await startServer(sharedFiles);
    updateTrayMenu(sharedFiles);
    broadcastDashboardState();
  } catch (err) {
    logger.error("Error removing shared file:", err);
  }
  return sharedFiles;
}

/**
 * Normalize and validate an HTTP/HTTPS device origin URL
 * @param {string} rawUrl
 * @returns {string|null}
 */
function normalizePhoneOrigin(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let candidate = rawUrl.trim();
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Dispatch a PhoneServer `/command?<param>=<text>` GET request
 * @param {string} deviceUrl
 * @param {"clip"|"write"} paramName
 * @param {string} text
 * @returns {Promise<{success: boolean, status?: number, error?: string}>}
 */
async function sendPhoneCommand(deviceUrl, paramName, text) {
  const origin = normalizePhoneOrigin(deviceUrl);
  if (!origin) {
    return { success: false, error: "Invalid device URL" };
  }
  if (typeof text !== "string" || text.length === 0) {
    return { success: false, error: "Text cannot be empty" };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  const targetUrl = `${origin}/command?${paramName}=${encodeURIComponent(text)}`;

  try {
    const res = await fetch(targetUrl, {
      method: "GET",
      signal: controller.signal,
    });
    await res.body?.cancel?.().catch(() => {});
    if (res.status >= 200 && res.status < 300) {
      return { success: true, status: res.status };
    }
    return {
      success: false,
      status: res.status,
      error: `Device returned HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      success: false,
      error: err.name === "AbortError" ? "Request timed out" : err.message,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Stream a single file as multipart/form-data (field "file") to PhoneServer `/files`
 * @param {string} origin
 * @param {string} filePath
 * @param {number} totalSize
 */
async function uploadMultipartFileToPhone(origin, filePath, totalSize) {
  const stat = await fs.promises.stat(filePath);
  const rawName = path.basename(filePath);
  const safeDispositionName = rawName.replace(/["\r\n]/g, "_");
  const safeHeaderName = rawName
    .replace(/[\r\n]/g, "_")
    .replace(/[^\x20-\x7e\xa0-\xff]/g, "_");
  const boundary = `----LocalShareBoundary${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  const preamble = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeDispositionName}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
    "utf8",
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  const contentLength = preamble.length + stat.size + epilogue.length;

  const target = new URL("/files", origin);
  const transport = target.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    let stream = null;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      if (stream && !stream.destroyed) {
        stream.destroy();
      }
      if (err) reject(err);
      else resolve(result);
    };

    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: target.pathname,
        method: "POST",
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(contentLength),
          "X-Total-Size": String(totalSize),
          "X-File-Name": safeHeaderName,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            finish(null, { status: res.statusCode, fileName: rawName });
          } else {
            finish(
              new Error(`Device returned HTTP ${res.statusCode} for ${rawName}`),
            );
          }
        });
      },
    );

    req.setTimeout(60000, () => {
      req.destroy(new Error(`Upload timed out for ${rawName}`));
    });

    req.on("error", (err) => finish(err));

    req.write(preamble);
    stream = fs.createReadStream(filePath);
    stream.on("error", (err) => {
      req.destroy(err);
      finish(err);
    });
    stream.on("end", () => {
      req.end(epilogue);
    });
    stream.pipe(req, { end: false });
  });
}

/**
 * Send PC clipboard (or provided text) to phone clipboard via GET /command?clip=
 */
async function sendClipboardToPhone({ deviceUrl, text } = {}) {
  try {
    const clipText =
      typeof text === "string" ? text : clipboard.readText() || "";
    if (!clipText) {
      return {
        success: false,
        empty: true,
        error: "PC clipboard has no text",
      };
    }
    const res = await sendPhoneCommand(deviceUrl, "clip", clipText);
    if (!res.success) return res;
    const preview =
      clipText.length > 40 ? `${clipText.slice(0, 40)}...` : clipText;
    return { ...res, preview };
  } catch (err) {
    logger.error("sendClipboardToPhone error:", err);
    return { success: false, error: err.message };
  }
}

/**
 * Write text onto phone via GET /command?write=
 */
async function writeTextToPhone({ deviceUrl, text } = {}) {
  try {
    return await sendPhoneCommand(deviceUrl, "write", text);
  } catch (err) {
    logger.error("writeTextToPhone error:", err);
    return { success: false, error: err.message };
  }
}

/**
 * Pick file(s) and upload sequentially to PhoneServer POST /files
 */
async function sendFilesToPhone({ deviceUrl, filePaths } = {}) {
  try {
    const origin = normalizePhoneOrigin(deviceUrl);
    if (!origin) {
      return { success: false, error: "Invalid device URL" };
    }

    let selectedPaths = [];
    if (Array.isArray(filePaths) && filePaths.length > 0) {
      selectedPaths = filterValidFiles(filePaths);
    } else {
      const win = getDashboardWindow();
      const parentWin = win && win.isVisible() ? win : undefined;
      const result = await dialog.showOpenDialog(parentWin, {
        title: "Select Files to Send to Device",
        buttonLabel: "Send",
        properties: ["openFile", "multiSelections"],
      });
      if (result.canceled || !result.filePaths?.length) {
        return { success: false, canceled: true };
      }
      selectedPaths = filterValidFiles(result.filePaths);
    }

    if (selectedPaths.length === 0) {
      return { success: false, error: "No valid files selected" };
    }

    const stats = await Promise.all(
      selectedPaths.map((p) => fs.promises.stat(p)),
    );
    const totalSize = stats.reduce((sum, s) => sum + s.size, 0);

    let sentCount = 0;
    const failed = [];
    for (const filePath of selectedPaths) {
      try {
        await uploadMultipartFileToPhone(origin, filePath, totalSize);
        sentCount++;
      } catch (err) {
        logger.error("sendFilesToPhone upload error:", err);
        failed.push({
          fileName: path.basename(filePath),
          error: err.message,
        });
      }
    }

    if (sentCount === 0) {
      return {
        success: false,
        error: failed[0]?.error || "Failed to send file(s)",
        sentCount: 0,
        totalCount: selectedPaths.length,
        failed,
      };
    }

    return {
      success: true,
      sentCount,
      totalCount: selectedPaths.length,
      failed,
    };
  } catch (err) {
    logger.error("sendFilesToPhone error:", err);
    return { success: false, error: err.message };
  }
}

// Handle second instance (when app is already running)
if (!gotTheLock) {
  logger.info("Another instance is already running, quitting...");
  app.quit();
} else {
  /**
   * Collect current web server info, paired Wi-Fi devices, and connected ADB devices
   */
  async function getSendFilesTargetsSnapshot() {
    const port = getConfig("port") || 5199;
    const netInfo = getLocalNetworkInfo();
    const ip = netInfo?.address || getLocalIP();
    const serverInfo = {
      ip,
      port,
      url: `http://${ip}:${port}`,
      isRunning: serverProcess !== null,
    };
    const devices = getDevicesWithRuntime();
    let adbDevices = [];
    try {
      const adbRes = await scrcpyManager.listAdbDevices();
      if (adbRes && Array.isArray(adbRes.devices)) {
        adbDevices = adbRes.devices;
      }
    } catch (err) {
      logger.warn("Could not list ADB devices for Send popup:", err.message);
    }
    return { serverInfo, devices, adbDevices };
  }

  /**
   * Open the floating Send with LocalShare popup for incoming CLI/SendTo file paths
   */
  async function openSendFilesPopup(filePaths = []) {
    const validFiles = filterValidFiles(filePaths);
    if (validFiles.length === 0) return null;
    const formattedFiles = getFormattedFiles(validFiles);
    const { serverInfo, devices, adbDevices } = await getSendFilesTargetsSnapshot();
    return showSendFilesModalWindow({
      files: formattedFiles,
      serverInfo,
      devices,
      adbDevices,
      theme: getConfig("theme") || "dark",
    });
  }

  app.on("second-instance", async (event, commandLine) => {
    logger.info("Second instance detected with args:", commandLine);

    try {
      const rawArgs = Array.isArray(commandLine) ? commandLine.slice(1) : [];
      const newFiles = filterValidFiles(rawArgs);

      if (newFiles.length > 0) {
        logger.info("New files received via CLI/SendTo:", newFiles);
        await openSendFilesPopup(newFiles);
      } else {
        logger.info("No valid files found in second instance args; showing dashboard.");
        const win = showDashboardWindow();
        if (win && !win.isDestroyed()) {
          win.webContents.send("dashboard:switch-tab", "files");
        }
      }
    } catch (err) {
      logger.error("Error in second-instance handler:", err);
      showAppNotification({
        title: "LocalShare Error",
        body: "Failed to process new files. Check logs for details.",
      });
    }
  });

  // ==========================
  // IPC Handlers
  // ==========================

  // Dashboard navigation request
  ipcMain.on("dashboard:navigate", (event, tab) => {
    navigateDashboard(tab);
  });

  // Dashboard state query
  ipcMain.on("dashboard:get-state", (event) => {
    event.sender.send("dashboard:state-updated", getDashboardState());
  });

  // Legacy dashboard support
  ipcMain.on("get-file-lists", (event) => {
    event.sender.send("file-lists", {
      sentFiles: getFormattedFiles(),
      receivedFiles: getConfig("receivedFiles") || [],
    });
  });

  // Add files to share (via file picker dialog or drag-and-drop paths)
  ipcMain.on("dashboard:add-files", async (event, customPaths = null) => {
    await addFilesToShare(customPaths);
  });

  // Remove single file
  ipcMain.on(
    "dashboard:remove-file",
    async (event, { path: filePath, id, tab }) => {
      try {
        if (tab === "send" || !tab) {
          await removeSharedFile(filePath, id);
        } else if (tab === "received") {
          const received = getConfig("receivedFiles") || [];
          const updated = received.filter(
            (item, index) => index !== id && item.path !== filePath,
          );
          setConfig("receivedFiles", updated);
          broadcastDashboardState();
        }
      } catch (err) {
        logger.error("Error removing file:", err);
      }
    },
  );

  ipcMain.on("remove-file", async (event, data) => {
    const filePath =
      data && data.path
        ? data.path
        : typeof data.id === "number" && sharedFiles[data.id]
          ? sharedFiles[data.id]
          : null;
    ipcMain.emit("dashboard:remove-file", event, {
      path: filePath,
      id: data.id,
      tab: data.tab,
    });
  });

  // Push text snippet to web clients
  ipcMain.on("dashboard:add-text", async (event, payload) => {
    try {
      const content =
        payload && typeof payload.content === "string" ? payload.content : "";
      if (!content.trim()) return;

      const item = {
        id:
          (payload && payload.id) ||
          `text-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title:
          payload && typeof payload.title === "string"
            ? payload.title.trim()
            : "",
        content,
        createdAt:
          (payload && payload.createdAt) || new Date().toISOString(),
      };

      sharedTexts = [
        item,
        ...sharedTexts.filter((existing) => String(existing.id) !== String(item.id)),
      ];

      if (!serverProcess || !serverProcess.connected) {
        await startServer(sharedFiles);
      } else {
        syncTextsToServer();
      }
      broadcastDashboardState();
    } catch (err) {
      logger.error("Error adding shared text:", err);
    }
  });

  // Remove single shared text snippet
  ipcMain.on("dashboard:remove-text", (event, textId) => {
    try {
      const targetId = String(textId || "");
      sharedTexts = sharedTexts.filter((t) => String(t.id) !== targetId);
      syncTextsToServer();
      broadcastDashboardState();
    } catch (err) {
      logger.error("Error removing shared text:", err);
    }
  });

  // Remove all shared/received items
  ipcMain.on("dashboard:remove-all", async (event, tab) => {
    try {
      if (tab === "send" || !tab) {
        const hadFiles = sharedFiles.length > 0;
        sharedFiles.length = 0;
        sharedTexts = [];
        if (hadFiles || !serverProcess || !serverProcess.connected) {
          await startServer(sharedFiles);
        } else {
          syncTextsToServer();
        }
        updateTrayMenu(sharedFiles);
        broadcastDashboardState();
      } else if (tab === "received") {
        setConfig("receivedFiles", []);
        broadcastDashboardState();
      }
    } catch (err) {
      logger.error("Error removing all files:", err);
    }
  });

  ipcMain.on("remove-all-files", async (event, tab) => {
    ipcMain.emit("dashboard:remove-all", event, tab);
  });

  // Clear all history (recent files and received files)
  ipcMain.on("dashboard:clear-history", (event) => {
    setConfig("lastFiles", []);
    setConfig("receivedFiles", []);
    broadcastDashboardState();
    event.sender.send("dashboard:history-cleared", { success: true });
    showAppNotification({
      title: "LocalShare",
      body: "Transfer history cleared successfully.",
    });
  });

  // Quick action: Open QR code view
  ipcMain.on("dashboard:open-qr", () => {
    navigateDashboard("connect");
  });

  // Quick action: Open in browser
  ipcMain.on("dashboard:open-browser", () => {
    const port = getConfig("port") || 5199;
    shell.openExternal(`http://localhost:${port}`);
  });

  // Quick action: Reveal in file manager
  ipcMain.on("dashboard:open-folder", (event, filePath) => {
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
    }
  });

  // Quick action: Copy server link
  ipcMain.on("dashboard:copy-link", (event) => {
    const port = getConfig("port") || 5199;
    const ip = getLocalIP();
    const url = `http://${ip}:${port}`;
    clipboard.writeText(url);
  });

  // ==========================
  // Device Pairing & Polling IPC
  // ==========================

  const recentPollMetaByOrigin = new Map();

  const pairingManager = createPairingManager({
    saveDevice: async (pairedDevice) => {
      const res = upsertPairedDevice(pairedDevice);
      return res.savedDevice;
    },
    emitProgress: (progress) => {
      const win = getDashboardWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send("devices:pair-progress", progress);
      }
    },
  });

  // Scan local subnets for Tasker /alive responders
  ipcMain.handle("devices:scan", async (event, options = {}) => {
    try {
      const port = Number(options?.port) || getConfig("deviceScanPort") || 8000;
      const probePath =
        options?.path || getConfig("deviceProbePath") || "/alive";
      const saved = getConfig("devices") || [];
      const preferNear =
        options?.preferNear || saved.find((d) => d.ip)?.ip || null;
      const res = await lanScanner.scanSubnets({
        port,
        path: probePath,
        preferNear,
        includeSelf: Boolean(options?.includeSelf),
        timeoutMs: options?.timeoutMs,
      });
      const candidates = res.candidates.map((c) => ({
        ...c,
        alreadyPaired: Boolean(findMatchingDevice(saved, c)),
      }));
      return {
        lan: res.lan,
        scanned: res.scanned,
        tookMs: res.tookMs,
        candidates,
      };
    } catch (err) {
      logger.error("devices:scan error:", err);
      return { lan: null, scanned: 0, tookMs: 0, candidates: [], error: err.message };
    }
  });

  // Start main-process confirm-on-phone pairing session
  ipcMain.handle("devices:pair-start", async (event, options = {}) => {
    const port = Number(options?.port) || getConfig("deviceScanPort") || 8000;
    const probePath =
      options?.probePath || getConfig("deviceProbePath") || "/alive";
    return pairingManager.startPairing({
      ip: options?.ip,
      port,
      model: options?.model || null,
      customName: options?.customName || "",
      probePath,
    });
  });

  // Cancel active confirm-on-phone pairing session
  ipcMain.handle("devices:pair-cancel", async (event, { attemptId } = {}) => {
    const cancelled = pairingManager.cancelPairing(attemptId);
    return { cancelled };
  });

  // Trigger immediate relocate / rescan
  ipcMain.handle("devices:rescan", async () => {
    if (deviceWatcher && typeof deviceWatcher.relocateNow === "function") {
      await deviceWatcher.relocateNow({ manual: true });
      return { started: true, devices: getDevicesWithRuntime() };
    }
    return { started: false, devices: getDevicesWithRuntime() };
  });

  // Poll device server to check if 6-digit key was entered and accepted
  ipcMain.handle(
    "devices:poll-check",
    async (event, { deviceUrl, pairingKey }) => {
      if (!deviceUrl) {
        return {
          connected: false,
          error: "Empty URL",
          message: "Enter device URL",
        };
      }

      let urlStr = deviceUrl.trim();
      if (!/^https?:\/\//i.test(urlStr)) {
        urlStr = `http://${urlStr}`;
      }

      try {
        const parsedUrl = new URL(urlStr);
        // Append pairing parameters if not already present
        if (!parsedUrl.searchParams.has("key")) {
          parsedUrl.searchParams.set("key", pairingKey);
        }
        parsedUrl.searchParams.set("pc", os.hostname());

        logger.info(`devices:poll-check fetching: ${parsedUrl.toString()}`);

        const result = await fetchPairOnce({
          url: parsedUrl.toString(),
          pairingKey,
          pcName: os.hostname(),
          // Allow up to 25s for mobile user to enter PIN in popup dialog
          timeoutMs: 25000,
        });

        logger.info(`devices:poll-check response status: ${result.status}`);
        if (result.json) {
          logger.info(`devices:poll-check JSON body:`, result.json);
        }

        if (result.state === "denied") {
          return {
            connected: false,
            denied: true,
            final: true,
            status: result.status,
            message: result.message || "Pairing denied on phone",
          };
        }

        if (result.state === "error") {
          return {
            connected: false,
            error: "invalid_response",
            final: true,
            status: result.status,
            message: result.message || "Invalid response from device",
          };
        }

        if (result.state === "pending") {
          return {
            connected: false,
            pending: true,
            status: result.status,
            message: result.message || "Waiting for key entry on mobile...",
          };
        }

        if (result.state === "accepted") {
          recentPollMetaByOrigin.set(parsedUrl.origin, {
            model: result.phoneModel || null,
            deviceId: result.deviceId || null,
            battery: result.battery ?? null,
            mode: result.mode ?? null,
            token: result.token ?? null,
            latencyMs: result.latencyMs,
            expiresAt: Date.now() + 60000,
          });
          return {
            connected: true,
            status: result.status,
            deviceName: result.deviceName,
            phoneModel: result.phoneModel,
            deviceId: result.deviceId,
            battery: result.battery,
            mode: result.mode,
            token: result.token,
            data: result.json,
          };
        }

        if (result.state === "plain_2xx") {
          const lowerText = (result.text || "").toLowerCase().trim();
          if (
            lowerText.includes("wait") ||
            lowerText.includes("pending") ||
            lowerText.includes("unauthorized") ||
            lowerText.includes("invalid") ||
            lowerText.includes("not ready")
          ) {
            return {
              connected: false,
              status: result.status,
              message: "Waiting for key entry on mobile...",
            };
          }

          return {
            connected: true,
            status: result.status,
            text: result.text,
          };
        }

        return {
          connected: false,
          status: result.status,
          message:
            result.message ||
            `HTTP ${result.status}: Waiting for authorization...`,
        };
      } catch (err) {
        logger.error("devices:poll-check error:", err);
        if (err.name === "AbortError" || err.message?.includes("aborted")) {
          return {
            connected: false,
            error: "timeout",
            message: "Waiting for PIN entry on phone...",
          };
        }
        return {
          connected: false,
          error: err.code || err.message,
          message: `${err.message || "Connection failed"}`,
        };
      }
    },
  );

  // Save new paired device (deduping by id / deviceId / model / url)
  ipcMain.handle("devices:save", async (event, newDevice) => {
    try {
      let enriched = { ...(newDevice || {}) };
      if (enriched.url) {
        try {
          const origin = new URL(
            /^https?:\/\//i.test(enriched.url)
              ? enriched.url
              : `http://${enriched.url}`,
          ).origin;
          const cached = recentPollMetaByOrigin.get(origin);
          if (cached && cached.expiresAt > Date.now()) {
            recentPollMetaByOrigin.delete(origin);
            enriched = {
              ...enriched,
              model: enriched.model || cached.model,
              deviceId: enriched.deviceId || cached.deviceId,
              token: enriched.token || cached.token,
              battery: enriched.battery ?? cached.battery,
              mode: enriched.mode ?? cached.mode,
              latencyMs: enriched.latencyMs ?? cached.latencyMs,
            };
          }
        } catch {
          // Ignore URL parse issues here; upsertDeviceInList will normalize
        }
      }
      const res = upsertPairedDevice(enriched);
      return { success: true, devices: res.devices, savedDevice: res.savedDevice };
    } catch (err) {
      logger.error("Error saving device:", err);
      return { success: false, error: err.message };
    }
  });

  // Remove paired device
  ipcMain.handle("devices:remove", async (event, deviceId) => {
    try {
      const devices = getConfig("devices") || [];
      const updated = devices.filter((d) => d.id !== deviceId);
      setConfig("devices", updated);
      deviceRuntimeMap.delete(deviceId);
      deviceWatcher?.removeDeviceRuntime(deviceId);
      broadcastDashboardState();
      deviceWatcher?.handleDevicesChanged();
      return { success: true, devices: getDevicesWithRuntime() };
    } catch (err) {
      logger.error("Error removing device:", err);
      return { success: false, error: err.message };
    }
  });

  // Test single device connection
  ipcMain.handle("devices:test-connection", async (event, deviceUrl) => {
    const start = Date.now();
    try {
      let urlStr = deviceUrl.trim();
      if (!/^https?:\/\//i.test(urlStr)) urlStr = `http://${urlStr}`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 2500);
      const res = await fetch(urlStr, { signal: controller.signal });
      clearTimeout(timeoutId);
      return {
        online: res.status < 500,
        status: res.status,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      return {
        online: false,
        error: err.message,
        latencyMs: Date.now() - start,
      };
    }
  });

  // Send PC clipboard (or provided text) to phone clipboard via GET /command?clip=
  ipcMain.handle("devices:send-clipboard", async (_event, payload = {}) => {
    return sendClipboardToPhone(payload);
  });

  // Write text onto phone via GET /command?write=
  ipcMain.handle("devices:write-text", async (_event, payload = {}) => {
    const res = await writeTextToPhone(payload);
    if (res && res.success && payload?.notify) {
      showAppNotification({
        title: "Text Written to Device",
        body: `Sent text to ${payload.deviceName || "device"}.`,
      });
    }
    return res;
  });

  // Pick file(s) and upload sequentially to PhoneServer POST /files
  ipcMain.handle("devices:send-file", async (_event, payload = {}) => {
    return sendFilesToPhone(payload);
  });

  // Standalone Send with LocalShare popup handlers
  ipcMain.handle("send-files-modal:share-web", async (_event, { filePaths } = {}) => {
    const validPaths = filterValidFiles(filePaths);
    if (validPaths.length === 0) {
      return { success: false, error: "No valid files selected" };
    }
    await addFilesToShare(validPaths);
    const { serverInfo } = await getSendFilesTargetsSnapshot();
    return { success: true, serverInfo };
  });

  ipcMain.handle(
    "send-files-modal:send-device",
    async (_event, { deviceUrl, deviceName, filePaths } = {}) => {
      const res = await sendFilesToPhone({ deviceUrl, filePaths });
      if (res && res.success) {
        const label =
          res.sentCount === 1 && Array.isArray(filePaths) && filePaths[0]
            ? path.basename(filePaths[0])
            : `${res.sentCount} file(s)`;
        showAppNotification({
          title: "LocalShare - Sent to Device",
          body: `Sent ${label} to ${deviceName || "device"}.`,
        });
      }
      return res;
    },
  );

  ipcMain.handle(
    "send-files-modal:send-adb",
    async (_event, { serial, deviceName, filePaths } = {}) => {
      const res = await scrcpyManager.pushFilesToAdbDevice({ serial, filePaths });
      if (res && res.success) {
        const label =
          res.sentCount === 1 && Array.isArray(filePaths) && filePaths[0]
            ? path.basename(filePaths[0])
            : `${res.sentCount} file(s)`;
        showAppNotification({
          title: "LocalShare - Sent via ADB",
          body: `Sent ${label} to ${deviceName || serial} (${res.remoteDir}).`,
        });
      }
      return res;
    },
  );

  ipcMain.handle("send-files-modal:refresh", async () => {
    if (deviceWatcher && typeof deviceWatcher.relocateNow === "function") {
      await deviceWatcher.relocateNow({ manual: true }).catch(() => {});
    }
    return getSendFilesTargetsSnapshot();
  });

  ipcMain.handle("send-files-modal:open-dashboard", async (_event, { tab } = {}) => {
    navigateDashboard(tab || "files");
    return { success: true };
  });

  // ================= SCRCPY SCREEN MIRROR IPC HANDLERS =================

  // Check binary status (scrcpy and adb)
  ipcMain.handle("scrcpy:get-status", async () => {
    return await scrcpyManager.checkBinaries();
  });

  // List connected ADB devices
  ipcMain.handle("scrcpy:list-devices", async () => {
    const devices = await scrcpyManager.listAdbDevices();
    if (typeof updateTrayAdbDevices === "function") {
      updateTrayAdbDevices(devices);
    }
    return devices;
  });

  // Enable wireless TCP/IP mode on USB device
  ipcMain.handle("scrcpy:enable-tcpip", async (event, { serial, port }) => {
    return await scrcpyManager.enableTcpIp(serial, port);
  });

  // Connect to wireless ADB device by IP
  ipcMain.handle("scrcpy:connect-wireless", async (event, { ip, port }) => {
    const res = await scrcpyManager.connectWireless(ip, port);
    if (res.success && typeof pollAdbDevices === "function") {
      pollAdbDevices();
    }
    return res;
  });

  // Disconnect from wireless ADB device
  ipcMain.handle("scrcpy:disconnect-wireless", async (event, target) => {
    const res = await scrcpyManager.disconnectWireless(target);
    if (typeof pollAdbDevices === "function") {
      pollAdbDevices();
    }
    return res;
  });

  // Start scrcpy mirror session
  ipcMain.handle("scrcpy:start-session", async (event, options) => {
    return scrcpyManager.startMirror(
      options,
      (sessionId, exitCode, errorMsg) => {
        const win = getDashboardWindow();
        if (win && !win.isDestroyed()) {
          win.webContents.send("scrcpy:session-ended", {
            sessionId,
            exitCode,
            error: errorMsg,
          });
        }
      },
    );
  });

  // Stop running scrcpy mirror session
  ipcMain.handle("scrcpy:stop-session", async (event, sessionId) => {
    return scrcpyManager.stopMirror(sessionId);
  });

  // Take screenshot and copy to clipboard
  ipcMain.handle("scrcpy:take-screenshot", async (event, serial) => {
    return await scrcpyManager.takeScreenshot(serial);
  });

  // Get device battery status
  ipcMain.handle("scrcpy:get-battery", async (event, serial) => {
    return await scrcpyManager.getDeviceBattery(serial);
  });

  // Execute arbitrary ADB command on device(s)
  ipcMain.handle("scrcpy:exec-command", async (event, params) => {
    return await scrcpyManager.executeCustomAdbCommand(params);
  });

  // Get active sessions
  ipcMain.handle("scrcpy:get-active-sessions", async () => {
    return scrcpyManager.getActiveSessions();
  });

  // Send file(s) to an ADB device (opens file picker if filePaths not provided)
  ipcMain.handle("scrcpy:send-file", async (event, payload = {}) => {
    const {
      serial,
      deviceName,
      remoteDir = "/sdcard/Download/LocalShare",
      notify = true,
    } = payload || {};
    let filePaths = Array.isArray(payload?.filePaths) ? payload.filePaths : null;

    if (!serial) {
      return { success: false, error: "No ADB device selected" };
    }

    if (!filePaths || filePaths.length === 0) {
      const parentWin = BrowserWindow.fromWebContents(event.sender) || getDashboardWindow();
      const dialogOpts = {
        title: `Send File(s) to ${deviceName || serial}`,
        properties: ["openFile", "multiSelections"],
      };
      const picked =
        parentWin && !parentWin.isDestroyed()
          ? await dialog.showOpenDialog(parentWin, dialogOpts)
          : await dialog.showOpenDialog(dialogOpts);
      if (picked.canceled || !picked.filePaths || picked.filePaths.length === 0) {
        return { success: false, canceled: true };
      }
      filePaths = picked.filePaths;
    }

    const res = await scrcpyManager.pushFilesToAdbDevice({
      serial,
      filePaths,
      remoteDir,
    });
    if (res && res.success && notify) {
      const label =
        res.sentCount === 1 && filePaths[0]
          ? path.basename(filePaths[0])
          : `${res.sentCount} file(s)`;
      showAppNotification({
        title: "LocalShare - Sent via ADB",
        body: `Sent ${label} to ${deviceName || serial} (${res.remoteDir}).`,
      });
    }
    return res;
  });

  // Send PC clipboard text to an ADB device
  ipcMain.handle("scrcpy:send-clipboard", async (_event, payload = {}) => {
    const { serial, deviceName, notify = false } = payload || {};
    const text =
      typeof payload?.text === "string" ? payload.text : clipboard.readText() || "";
    if (!text) {
      return { success: false, empty: true, error: "PC clipboard has no text" };
    }
    const res = await scrcpyManager.sendClipboardToAdbDevice({ serial, text });
    if (res && res.success) {
      const preview = text.length > 48 ? `${text.slice(0, 48)}...` : text;
      if (notify) {
        showAppNotification({
          title: "Clipboard Sent via ADB",
          body: `Sent to ${deviceName || serial}: "${preview}"`,
        });
      }
      return { ...res, preview };
    }
    return res;
  });

  // Write/type text onto an ADB device
  ipcMain.handle("scrcpy:write-text", async (_event, payload = {}) => {
    const { serial, deviceName, text, notify = false } = payload || {};
    const res = await scrcpyManager.writeTextToAdbDevice({ serial, text });
    if (res && res.success && notify) {
      showAppNotification({
        title: "Text Written via ADB",
        body: `Typed text onto ${deviceName || serial}.`,
      });
    }
    return res;
  });

  // List files/folders on an ADB device
  ipcMain.handle("scrcpy:list-dir", async (_event, { serial, remotePath } = {}) => {
    return await scrcpyManager.listAdbDirectory({ serial, remotePath });
  });

  // Copy/pull a file or entire folder from ADB device to PC
  ipcMain.handle("scrcpy:pull-to-pc", async (event, payload = {}) => {
    const { serial, remotePath, openFolder = false } = payload || {};
    let localDestDir = payload?.localDestDir;

    if (!serial || !remotePath) {
      return { success: false, error: "Missing device serial or remote path" };
    }

    if (!localDestDir) {
      const parentWin = BrowserWindow.fromWebContents(event.sender) || getDashboardWindow();
      const baseName = path.posix.basename(remotePath.replace(/\/+$/, "")) || "item";
      const dialogOpts = {
        title: `Copy "${baseName}" from Phone to PC Folder`,
        defaultPath: path.join(os.homedir(), "Downloads"),
        properties: ["openDirectory", "createDirectory"],
      };
      const picked =
        parentWin && !parentWin.isDestroyed()
          ? await dialog.showOpenDialog(parentWin, dialogOpts)
          : await dialog.showOpenDialog(dialogOpts);
      if (picked.canceled || !picked.filePaths || picked.filePaths.length === 0) {
        return { success: false, canceled: true };
      }
      localDestDir = picked.filePaths[0];
    }

    const res = await scrcpyManager.pullAdbPathToPc({
      serial,
      remotePath,
      localDestDir,
    });
    if (res && res.success && openFolder) {
      shell.showItemInFolder(res.localPath);
    }
    return res;
  });

  // Get cached image preview for Gallery view / lightbox
  ipcMain.handle("scrcpy:get-preview", async (_event, { serial, remotePath } = {}) => {
    return await scrcpyManager.getAdbImagePreview({ serial, remotePath });
  });

  // Create folder on ADB device
  ipcMain.handle("scrcpy:mkdir", async (_event, { serial, remotePath } = {}) => {
    return await scrcpyManager.createAdbDirectory({ serial, remotePath });
  });

  // Phone Notification Listener IPC handlers
  ipcMain.handle("notifications:get-history", async () => {
    return [...phoneNotificationHistory];
  });

  ipcMain.handle("notifications:clear-history", async () => {
    phoneNotificationHistory.length = 0;
    return { success: true };
  });

  ipcMain.handle("notifications:test", async () => {
    const sampleSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#10b981"/><path d="M20 34l8 8 16-18" stroke="#fff" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    const iconDataUri = `data:image/svg+xml;base64,${Buffer.from(sampleSvg).toString("base64")}`;
    return handleIncomingPhoneNotification({
      title: "New Message from Alex",
      subtitle: "WhatsApp",
      text: "Hey! Are we still meeting at 5 PM?",
      deviceName: "Realme GT",
      packageName: "com.whatsapp",
      icon: iconDataUri,
    });
  });

  // Open main dashboard window
  ipcMain.on("show-dashboard", () => {
    logger.info("IPC: Opening dashboard window");
    showDashboardWindow();
  });

  // Open settings view
  ipcMain.on("open-settings", () => {
    logger.info("IPC: Navigating to settings view");
    navigateDashboard("settings");
  });

  // Get settings
  ipcMain.on("settings:get", (event) => {
    logger.info("IPC: Getting settings");
    const config = getConfig();
    event.sender.send("settings:current", config);
  });

  // Direct toggle for clipboard auto-paste
  ipcMain.on("settings:update-direct-paste", (event, enabled) => {
    logger.info("IPC: update-direct-paste", enabled);
    setConfig("directPaste", !!enabled);
    broadcastDashboardState();
  });

  // Save settings including tray synchronization
  ipcMain.on("settings:save", (event, newSettings) => {
    logger.info("IPC: Saving settings", newSettings);
    try {
      // Get current autostart setting before updating
      const currentAutostart = getConfig("autostart");

      // Save the new settings
      const success = updateConfig(newSettings);

      // If autostart setting changed, update system login items
      if (success && currentAutostart !== newSettings.autostart) {
        logger.info("Autostart setting changed, updating system");
        app.setLoginItemSettings({
          openAtLogin: newSettings.autostart === true,
          path: process.execPath,
          args: [],
        });
      }

      broadcastDashboardState();
      updateTrayMenu(sharedFiles);
      deviceWatcher?.handleSettingsChanged();

      event.sender.send("settings:saved", {
        success,
        updatedConfig: getConfig(),
      });
    } catch (err) {
      logger.error("Error saving settings:", err);
      event.sender.send("settings:saved", {
        success: false,
        error: err.message,
      });
    }
  });

  // Open logs file
  ipcMain.on("logs:open", (event) => {
    logger.info("IPC: Opening logs file");
    try {
      shell.openPath(logger.getLogPath());
    } catch (err) {
      logger.error("Error opening logs file:", err);
    }
  });

  // Restart server (for port changes)
  ipcMain.on("server:restart", async (event) => {
    logger.info("IPC: Restarting server");
    try {
      // Get the current port from config
      const port = getConfig("port");

      // Restart the server with the new port
      const success = await startServer(sharedFiles, port);

      if (success) {
        // Update tray menu with new port info
        updateTrayMenu(sharedFiles, port);
        broadcastDashboardState();

        showAppNotification({
          title: "LocalShare",
          body: `Server restarted on port ${port}`,
        });
      }

      event.sender.send("server:restarted", { success });
    } catch (err) {
      logger.error("Error restarting server:", err);
      event.sender.send("server:restarted", {
        success: false,
        error: err.message,
      });
    }
  });

  // Application ready event
  app.whenReady().then(async () => {
    logger.info("App starting with initial args:", process.argv);
    try {
      // Now we can safely access config
      configReady = true;
      ensureDeviceIds();

      // Set autostart based on config (default is true)
      const autostart = getConfig("autostart");
      logger.info("Setting login item settings:", { autostart });

      app.setLoginItemSettings({
        openAtLogin: autostart === false ? false : true, // Default to true if undefined
        path: process.execPath,
        args: [],
      });

      // Process initial files from command line arguments
      const initialFiles = filterValidFiles(process.argv.slice(1));
      sharedFiles = [];
      logger.info("Initial CLI files:", initialFiles);

      // Create tray with quick action handlers and live state sync
      tray = createTray(
        sharedFiles,
        startServer,
        () => updateTrayMenu(sharedFiles),
        clearAllSharedFiles,
        {
          addFilesToShare,
          removeSharedFile,
          broadcastDashboardState,
          getPairedDevices: getDevicesWithRuntime,
          sendClipboardToDevice: sendClipboardToPhone,
          sendFilesToDevice: sendFilesToPhone,
        },
      );

      // Check if dashboard should be opened at start (skip forcing dashboard when launched via SendTo)
      const openDashboardAtStart = getConfig("openDashboardAtStart");
      if (initialFiles.length === 0 && openDashboardAtStart !== false) {
        showDashboardWindow();
      }

      // Start server with shared files
      const success = await startServer(sharedFiles);
      logger.info("Server start result:", success);

      const watcher = initDeviceWatcher();
      watcher.start();

      if (initialFiles.length > 0) {
        await openSendFilesPopup(initialFiles);
      }

      powerMonitor.on("resume", () => {
        logger.info("System resumed from sleep; triggering device watcher check");
        watcher.handleResume();
      });

      app.on("activate", () => {
        showDashboardWindow();
      });
    } catch (err) {
      logger.error("Error during app startup:", err);
      new Notification({
        title: "LocalShare Error",
        body: "Failed to start app. Check logs for details.",
        icon: getAppIcon(),
      }).show();
    }
  });

  app.on("window-all-closed", () => {
    logger.debug("All windows closed");
  });

  // Handle app quit properly
  app.on("before-quit", () => {
    app.isQuiting = true;
    logger.info("App quitting...");
    destroyTrayMenuWindows();
    closeWriteTextModalWindow();
    closeSendFilesModalWindow();
    deviceWatcher?.stop();
    pairingManager.stopAll();
    scrcpyManager.stopAllSessions();
    if (serverProcess) {
      logger.info("Killing server process on app quit...");
      try {
        serverProcess.kill("SIGTERM");
      } catch (err) {
        logger.error("Error killing server process during quit:", err);
      }
      serverProcess = null;
    }
  });
}

// Export functions needed by other modules
module.exports = {
  sharedFiles,
  startServer,
  createMainWindow,
  clearAllSharedFiles,
  addFilesToShare,
  removeSharedFile,
  broadcastDashboardState,
  navigateDashboard,
  showAppNotification,
};
