/**
 * Scrcpy and ADB Process Manager for LocalShare
 * Handles binary location, ADB device discovery, wireless switching,
 * and spawning/tracking scrcpy mirror sessions.
 */

const { spawn, execFile } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { pathToFileURL } = require("url");
const logger = require("../config/logger");

// Map of active scrcpy sessions: sessionId -> { id, serial, process, options, startedAt }
const activeSessions = new Map();

/**
 * Locate scrcpy and adb binaries on the system
 * Prioritizes bundled binaries, then falls back to system PATH.
 */
function getBinaryPaths() {
  const isWin = process.platform === "win32";
  const scrcpyExeName = isWin ? "scrcpy.exe" : "scrcpy";
  const adbExeName = isWin ? "adb.exe" : "adb";

  const searchCandidates = [
    // 1. Packaged extraResources in production
    path.join(process.resourcesPath || "", "bin", "scrcpy"),
    path.join(process.resourcesPath || "", "bin"),
    // 2. Local workspace development folder
    path.join(__dirname, "../../bin/scrcpy"),
    path.join(__dirname, "../../bin"),
    path.join(process.cwd(), "bin", "scrcpy"),
    path.join(process.cwd(), "bin"),
  ];

  let resolvedScrcpy = null;
  let resolvedAdb = null;
  let isBundled = false;

  for (const dir of searchCandidates) {
    if (!dir) continue;
    const testScrcpy = path.join(dir, scrcpyExeName);
    const testAdb = path.join(dir, adbExeName);

    if (fs.existsSync(testScrcpy) && !resolvedScrcpy) {
      resolvedScrcpy = testScrcpy;
      isBundled = true;
    }
    if (fs.existsSync(testAdb) && !resolvedAdb) {
      resolvedAdb = testAdb;
    }
  }

  // Fallback to system command names if not found in bundle
  return {
    scrcpyPath: resolvedScrcpy || scrcpyExeName,
    adbPath: resolvedAdb || adbExeName,
    isBundled,
    foundScrcpy: Boolean(resolvedScrcpy),
    foundAdb: Boolean(resolvedAdb),
  };
}

/**
 * Check if binaries can be executed and retrieve version info
 */
async function checkBinaries() {
  const binaries = getBinaryPaths();

  const checkCommand = (binPath, args = ["--version"]) => {
    return new Promise((resolve) => {
      execFile(binPath, args, { timeout: 3000 }, (error, stdout, stderr) => {
        if (error) {
          resolve({ available: false, error: error.message, version: null });
        } else {
          const firstLine = (stdout || stderr || "").trim().split("\n")[0];
          resolve({ available: true, version: firstLine, path: binPath });
        }
      });
    });
  };

  const [scrcpyStatus, adbStatus] = await Promise.all([
    checkCommand(binaries.scrcpyPath, ["--version"]),
    checkCommand(binaries.adbPath, ["version"]),
  ]);

  return {
    ready: scrcpyStatus.available,
    adbReady: adbStatus.available,
    binaries: {
      scrcpy: {
        ...scrcpyStatus,
        path: binaries.scrcpyPath,
        bundled: binaries.isBundled,
      },
      adb: {
        ...adbStatus,
        path: binaries.adbPath,
        bundled: binaries.isBundled,
      },
    },
  };
}

/**
 * Execute an ADB command and return stdout
 */
function runAdb(args = [], timeout = 8000) {
  const { adbPath } = getBinaryPaths();
  return new Promise((resolve, reject) => {
    execFile(adbPath, args, { timeout }, (error, stdout, stderr) => {
      if (error) {
        logger.error(`ADB error (${args.join(" ")}):`, error.message, stderr);
        return reject(new Error(stderr?.trim() || error.message));
      }
      resolve(stdout ? stdout.trim() : "");
    });
  });
}

/**
 * Capture screenshot from Android device, save to Downloads and copy to clipboard
 */
async function takeScreenshot(serial) {
  const { adbPath } = getBinaryPaths();
  const screenshotsDir = path.join(
    os.homedir(),
    "Downloads",
    "LocalShare",
    "Screenshots",
  );
  if (!fs.existsSync(screenshotsDir)) {
    fs.mkdirSync(screenshotsDir, { recursive: true });
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `phone_screenshot_${timestamp}.png`;
  const filePath = path.join(screenshotsDir, filename);

  const args = serial
    ? ["-s", serial, "exec-out", "screencap", "-p"]
    : ["exec-out", "screencap", "-p"];

  return new Promise((resolve, reject) => {
    logger.info(`Taking screenshot for ${serial || "default"} -> ${filePath}`);
    const fileStream = fs.createWriteStream(filePath);
    const proc = spawn(adbPath, args, { stdio: ["ignore", "pipe", "pipe"] });

    proc.stdout.pipe(fileStream);

    let errData = "";
    proc.stderr.on("data", (chunk) => {
      errData += chunk.toString();
    });

    proc.on("error", (err) => {
      fileStream.close();
      logger.error("Screenshot process error:", err);
      reject(err);
    });

    proc.on("close", (code) => {
      fileStream.close(() => {
        if (
          code !== 0 ||
          !fs.existsSync(filePath) ||
          fs.statSync(filePath).size < 1000
        ) {
          logger.error(`Screenshot failed with code ${code}: ${errData}`);
          try {
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
          } catch (e) {}
          return reject(
            new Error(errData.trim() || `Screenshot failed (code ${code})`),
          );
        }

        // Copy to clipboard via Electron nativeImage/clipboard if available
        let copiedToClipboard = false;
        try {
          const { clipboard, nativeImage } = require("electron");
          if (clipboard && nativeImage) {
            const img = nativeImage.createFromPath(filePath);
            clipboard.writeImage(img);
            copiedToClipboard = true;
            logger.info("Screenshot copied to Windows clipboard.");
          }
        } catch (e) {
          logger.warn("Could not copy screenshot to clipboard:", e.message);
        }

        resolve({
          success: true,
          filePath,
          filename,
          copiedToClipboard,
        });
      });
    });
  });
}

/**
 * Get device battery and health status via dumpsys battery
 */
async function getDeviceBattery(serial) {
  try {
    const args = serial
      ? ["-s", serial, "shell", "dumpsys", "battery"]
      : ["shell", "dumpsys", "battery"];
    const raw = await runAdb(args, 4000);
    const lines = raw.split("\n");

    const data = {
      level: 100,
      scale: 100,
      status: "Unknown",
      health: "Good",
      voltage: null,
      temperature: null,
      isCharging: false,
      powerSource: "Battery",
    };

    const statusMap = {
      1: "Unknown",
      2: "Charging",
      3: "Discharging",
      4: "Not Charging",
      5: "Full",
    };

    const healthMap = {
      1: "Unknown",
      2: "Good",
      3: "Overheat",
      4: "Dead",
      5: "Over Voltage",
      6: "Unspecified Failure",
      7: "Cold",
    };

    lines.forEach((line) => {
      const parts = line.split(":");
      if (parts.length < 2) return;
      const k = parts[0].trim().toLowerCase();
      const v = parts[1].trim();

      if (k === "level") data.level = parseInt(v, 10) || data.level;
      if (k === "scale") data.scale = parseInt(v, 10) || 100;
      if (k === "status") {
        const num = parseInt(v, 10);
        data.status = statusMap[num] || v;
        data.isCharging = num === 2 || num === 5;
      }
      if (k === "health") {
        const num = parseInt(v, 10);
        data.health = healthMap[num] || v;
      }
      if (k === "voltage") {
        const mv = parseInt(v, 10);
        data.voltage = (mv / 1000).toFixed(2) + "V";
      }
      if (k === "temperature") {
        const temp = parseInt(v, 10);
        data.temperature = (temp / 10).toFixed(1) + "°C";
      }
      if (k === "ac powered" && v.toLowerCase() === "true")
        data.powerSource = "AC Charger";
      if (k === "usb powered" && v.toLowerCase() === "true")
        data.powerSource = "USB Port";
      if (k === "wireless powered" && v.toLowerCase() === "true")
        data.powerSource = "Wireless Pad";
    });

    data.percent = Math.round((data.level / data.scale) * 100);
    return { success: true, battery: data };
  } catch (err) {
    logger.error("Failed to get battery info:", err);
    return { success: false, error: err.message };
  }
}

/**
 * List all connected Android devices with rich metadata
 */
async function listAdbDevices() {
  try {
    const rawOutput = await runAdb(["devices", "-l"]);
    const lines = rawOutput
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const devices = [];

    // First line is usually "List of devices attached"
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line || line.startsWith("*")) continue;

      const tokens = line.split(/\s+/);
      if (tokens.length < 2) continue;

      const serial = tokens[0];
      const state = tokens[1]; // 'device', 'unauthorized', 'offline'

      const isWireless =
        serial.includes(":") ||
        /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(serial);

      // Parse key-value properties like model:Pixel_6 product:oriole transport_id:1
      let model = "";
      let product = "";
      let transportId = "";

      for (let j = 2; j < tokens.length; j++) {
        const [k, v] = tokens[j].split(":");
        if (k === "model") model = v.replace(/_/g, " ");
        if (k === "product") product = v;
        if (k === "transport_id") transportId = v;
      }

      // Check if this device has an active mirror session
      const activeSession = Array.from(activeSessions.values()).find(
        (s) => s.serial === serial,
      );

      devices.push({
        serial,
        state, // 'device' (ready), 'unauthorized', 'offline'
        model: model || (isWireless ? "Wireless Device" : "Android Device"),
        product,
        transportId,
        isWireless,
        isMirroring: Boolean(activeSession),
        sessionId: activeSession ? activeSession.id : null,
      });
    }

    return { success: true, devices };
  } catch (err) {
    logger.error("Failed to list ADB devices:", err);
    return { success: false, error: err.message, devices: [] };
  }
}

/**
 * Switch a connected USB device to TCP/IP wireless mode on specified port
 */
async function enableTcpIp(serial, port = 5555) {
  try {
    const args = serial
      ? ["-s", serial, "tcpip", String(port)]
      : ["tcpip", String(port)];
    logger.info(
      `Enabling TCP/IP mode on port ${port} for device ${serial || "default"}`,
    );
    const output = await runAdb(args);
    return {
      success: true,
      message: output || `Switched to TCP/IP port ${port}`,
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Connect to an Android device over Wi-Fi
 */
async function connectWireless(ip, port = 5555) {
  try {
    if (!ip) throw new Error("IP address is required");
    const target = ip.includes(":") ? ip : `${ip}:${port}`;
    logger.info(`Connecting to wireless device at ${target}`);
    const output = await runAdb(["connect", target]);

    const isConnected = output.toLowerCase().includes("connected to");
    return {
      success: isConnected,
      message: output,
      target,
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Disconnect from a wireless Android device
 */
async function disconnectWireless(target) {
  try {
    if (!target) throw new Error("Target address is required");
    logger.info(`Disconnecting wireless device ${target}`);
    const output = await runAdb(["disconnect", target]);
    return { success: true, message: output };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Launch scrcpy mirror session
 * @param {Object} options
 * @param {Function} [onExit] - callback when process terminates
 */
function startMirror(options = {}, onExit = null) {
  const { scrcpyPath, adbPath } = getBinaryPaths();
  const sessionId = `mirror_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;

  // Ensure recording directory exists if requested
  let recordPath = null;
  if (options.record) {
    const downloadsDir = path.join(
      os.homedir(),
      "Downloads",
      "LocalShare",
      "Recordings",
    );
    if (!fs.existsSync(downloadsDir)) {
      fs.mkdirSync(downloadsDir, { recursive: true });
    }
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const deviceName = (options.model || "screen").replace(
      /[^a-zA-Z0-9_-]/g,
      "_",
    );
    recordPath = path.join(downloadsDir, `${deviceName}_${timestamp}.mp4`);
  }

  // Construct CLI arguments
  const args = [];

  // Target device serial
  if (options.serial) {
    args.push("-s", options.serial);
  }

  // Custom Window Title
  const title =
    options.windowTitle ||
    `LocalShare Mirror - ${options.model || options.serial || "Android"}`;
  args.push("--window-title", title);

  // Video resolution / max size
  if (options.maxSize && Number(options.maxSize) > 0) {
    args.push("--max-size", String(options.maxSize));
  }

  // Video bitrate
  if (options.bitRate) {
    args.push("--video-bit-rate", String(options.bitRate));
  }

  // Max FPS
  if (options.maxFps && Number(options.maxFps) > 0) {
    args.push("--max-fps", String(options.maxFps));
  }

  // Audio configuration
  if (options.noAudio === true) {
    args.push("--no-audio");
  }

  // Mode specific flags
  if (options.mode === "uhid_control") {
    args.push("--no-video", "--no-audio", "--keyboard=uhid", "--mouse=uhid");
  } else if (options.mode === "camera_webcam") {
    args.push("--video-source=camera");
  }

  // Display and control flags
  if (options.turnScreenOff || options.mode === "stealth") {
    args.push("--turn-screen-off");
  }

  if (options.stayAwake || options.mode === "stealth") {
    args.push("--stay-awake");
  }

  if (options.alwaysOnTop) {
    args.push("--always-on-top");
  }

  if (options.fullscreen) {
    args.push("--fullscreen");
  }

  if (options.noControl) {
    args.push("--no-control");
  }

  if (recordPath || options.mode === "record") {
    if (!recordPath) {
      const downloadsDir = path.join(
        os.homedir(),
        "Downloads",
        "LocalShare",
        "Recordings",
      );
      if (!fs.existsSync(downloadsDir)) {
        fs.mkdirSync(downloadsDir, { recursive: true });
      }
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const deviceName = (options.model || "screen").replace(
        /[^a-zA-Z0-9_-]/g,
        "_",
      );
      recordPath = path.join(downloadsDir, `${deviceName}_${timestamp}.mp4`);
    }
    args.push("--record", recordPath);
  }

  // Pass ADB path environment variable if bundled ADB is used
  const env = { ...process.env };
  if (adbPath && fs.existsSync(adbPath)) {
    env.ADB = adbPath;
    const adbDir = path.dirname(adbPath);
    env.PATH = `${adbDir}${path.delimiter}${env.PATH || ""}`;
  }

  logger.info(`Spawning scrcpy: ${scrcpyPath} ${args.join(" ")}`);

  try {
    const proc = spawn(scrcpyPath, args, {
      env,
      detached: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const sessionInfo = {
      id: sessionId,
      serial: options.serial || "default",
      model: options.model || "Android Device",
      mode: options.mode || "live",
      pid: proc.pid,
      recordPath,
      options,
      startedAt: Date.now(),
      process: proc,
    };

    activeSessions.set(sessionId, sessionInfo);

    proc.stdout.on("data", (data) => {
      logger.debug(`[scrcpy ${sessionId}]:`, data.toString().trim());
    });

    proc.stderr.on("data", (data) => {
      logger.info(`[scrcpy ${sessionId}]:`, data.toString().trim());
    });

    proc.on("error", (err) => {
      logger.error(`scrcpy process error (${sessionId}):`, err);
      activeSessions.delete(sessionId);
      if (onExit) onExit(sessionId, -1, err.message);
    });

    proc.on("close", (code) => {
      logger.info(`scrcpy session ${sessionId} closed with code ${code}`);
      activeSessions.delete(sessionId);
      if (onExit) onExit(sessionId, code, null);
    });

    return {
      success: true,
      sessionId,
      pid: proc.pid,
      recordPath,
      mode: options.mode || "live",
    };
  } catch (err) {
    logger.error("Failed to spawn scrcpy process:", err);
    return { success: false, error: err.message };
  }
}

/**
 * Stop a running scrcpy mirror session
 */
function stopMirror(sessionId) {
  const session = activeSessions.get(sessionId);
  if (!session) {
    return { success: false, error: "Session not found or already stopped" };
  }

  try {
    logger.info(`Stopping scrcpy session ${sessionId} (PID ${session.pid})`);
    if (process.platform === "win32") {
      // Force kill on Windows to ensure SDL window closes immediately
      spawn("taskkill", ["/pid", String(session.pid), "/f", "/t"]);
    } else {
      session.process.kill("SIGTERM");
    }
    activeSessions.delete(sessionId);
    return { success: true };
  } catch (err) {
    logger.error(`Error stopping scrcpy session ${sessionId}:`, err);
    return { success: false, error: err.message };
  }
}

/**
 * Clean up all running scrcpy sessions (e.g. on application exit)
 */
function stopAllSessions() {
  logger.info(
    `Terminating all active scrcpy sessions (${activeSessions.size})`,
  );
  for (const [sessionId, session] of activeSessions.entries()) {
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(session.pid), "/f", "/t"]);
      } else {
        session.process.kill("SIGTERM");
      }
    } catch (e) {
      // ignore
    }
  }
  activeSessions.clear();
}

/**
 * Get list of currently running mirror sessions
 */
function getActiveSessions() {
  return Array.from(activeSessions.values()).map((s) => ({
    id: s.id,
    serial: s.serial,
    model: s.model,
    mode: s.mode,
    pid: s.pid,
    recordPath: s.recordPath,
    startedAt: s.startedAt,
    options: s.options,
  }));
}

/**
 * Parse an arbitrary command string into arguments array, respecting quotes
 */
function parseCommandArgs(cmdStr) {
  const args = [];
  let current = "";
  let inQuotes = false;
  let quoteChar = "";

  for (let i = 0; i < cmdStr.length; i++) {
    const char = cmdStr[i];
    if ((char === '"' || char === "'") && !inQuotes) {
      inQuotes = true;
      quoteChar = char;
    } else if (char === quoteChar && inQuotes) {
      inQuotes = false;
      quoteChar = "";
    } else if (char === " " && !inQuotes) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
    } else {
      current += char;
    }
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

/**
 * Execute an arbitrary ADB command against a specific device or all devices
 * @param {Object} params - { serial, command, timeoutMs }
 */
async function executeCustomAdbCommand({ serial, command, timeoutMs = 15000 } = {}) {
  const { adbPath } = getBinaryPaths();
  if (!command || typeof command !== "string" || !command.trim()) {
    return { success: false, error: "Command cannot be empty" };
  }

  let cleanCmd = command.trim();
  // Strip leading "adb " if user prefixed it
  if (/^adb\s+/i.test(cleanCmd)) {
    cleanCmd = cleanCmd.replace(/^adb\s+/i, "");
  }

  // Support running on all online devices
  if (serial === "all") {
    const devList = await listAdbDevices();
    const readyDevices = (devList.devices || []).filter((d) => d.state === "device");
    if (readyDevices.length === 0) {
      return { success: false, error: "No online devices connected." };
    }
    const results = await Promise.all(
      readyDevices.map((d) =>
        executeCustomAdbCommand({ serial: d.serial, command: cleanCmd, timeoutMs })
      )
    );
    return {
      success: results.every((r) => r.success),
      isMultiDevice: true,
      command: cleanCmd,
      results,
    };
  }

  const rawArgs = parseCommandArgs(cleanCmd);
  if (rawArgs.length === 0) {
    return { success: false, error: "No valid arguments provided" };
  }

  const finalArgs = [];
  if (serial && serial !== "default") {
    finalArgs.push("-s", serial);
  }
  finalArgs.push(...rawArgs);

  const startTime = Date.now();

  return new Promise((resolve) => {
    logger.info(`Executing ADB command: ${adbPath} ${finalArgs.join(" ")}`);
    execFile(
      adbPath,
      finalArgs,
      { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - startTime;
        const outStr = stdout ? stdout.toString().trim() : "";
        const errStr = stderr ? stderr.toString().trim() : "";

        if (error) {
          logger.warn(
            `ADB command failed (${finalArgs.join(" ")}):`,
            error.message
          );
          return resolve({
            success: false,
            command: cleanCmd,
            serial: serial || "default",
            args: finalArgs,
            stdout: outStr,
            stderr: errStr || error.message,
            error: error.message,
            exitCode: error.code || 1,
            durationMs,
          });
        }

        resolve({
          success: true,
          command: cleanCmd,
          serial: serial || "default",
          args: finalArgs,
          stdout: outStr,
          stderr: errStr,
          exitCode: 0,
          durationMs,
        });
      }
    );
  });
}

/**
 * Push one or more local files to an ADB-connected Android device via `adb push`.
 * @param {Object} params
 * @param {string} params.serial
 * @param {string[]} params.filePaths
 * @param {string} [params.remoteDir="/sdcard/Download/LocalShare"]
 */
async function pushFilesToAdbDevice({
  serial,
  filePaths = [],
  remoteDir = "/sdcard/Download/LocalShare",
} = {}) {
  if (!serial || typeof serial !== "string") {
    return { success: false, error: "Invalid ADB device serial" };
  }

  const validPaths = (Array.isArray(filePaths) ? filePaths : []).filter(
    (p) => typeof p === "string" && fs.existsSync(p) && fs.statSync(p).isFile()
  );
  if (validPaths.length === 0) {
    return { success: false, error: "No valid files to send" };
  }

  const { adbPath } = getBinaryPaths();
  const cleanRemoteDir = String(remoteDir || "/sdcard/Download/LocalShare").replace(/\/+$/, "");

  try {
    await runAdb(["-s", serial, "shell", "mkdir", "-p", cleanRemoteDir], 8000);
  } catch (err) {
    return {
      success: false,
      error: `Could not prepare destination folder on device: ${err.message}`,
    };
  }

  let sentCount = 0;
  const failed = [];

  for (const filePath of validPaths) {
    const fileName = path.basename(filePath);
    const remoteTarget = `${cleanRemoteDir}/${fileName}`;
    try {
      await new Promise((resolve, reject) => {
        execFile(
          adbPath,
          ["-s", serial, "push", filePath, remoteTarget],
          { timeout: 10 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 },
          (error, _stdout, stderr) => {
            if (error) {
              return reject(new Error(stderr?.trim() || error.message));
            }
            resolve();
          }
        );
      });
      sentCount++;

      // Best-effort MediaScanner notification so images/videos appear in Gallery
      const safeUri = `file://${remoteTarget}`.replace(/"/g, '\\"');
      runAdb(
        [
          "-s",
          serial,
          "shell",
          "am",
          "broadcast",
          "-a",
          "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
          "-d",
          `"${safeUri}"`,
        ],
        4000
      ).catch(() => {});
    } catch (err) {
      logger.error(`ADB push error (${fileName} -> ${serial}):`, err);
      failed.push({ fileName, error: err.message });
    }
  }

  if (sentCount === 0) {
    return {
      success: false,
      error: failed[0]?.error || "Failed to push file(s) via ADB",
      sentCount: 0,
      totalCount: validPaths.length,
      failed,
      remoteDir: cleanRemoteDir,
    };
  }

  return {
    success: true,
    sentCount,
    totalCount: validPaths.length,
    failed,
    remoteDir: cleanRemoteDir,
  };
}

/**
 * Quote a remote POSIX path for `adb shell` commands.
 */
function quoteAdbShellArg(value) {
  const str = String(value ?? "");
  return `'${str.replace(/'/g, "'\\''")}'`;
}

/**
 * Escape a single line of text for `adb shell input text`.
 * Android's `input text` treats `%s` as space and requires shell metacharacters escaped.
 */
function escapeAdbInputText(line) {
  return String(line)
    .replace(/\\/g, "\\\\")
    .replace(/([\"'`$()&;|<>*?~!#{}[\]])/g, "\\$1")
    .replace(/ /g, "%s");
}

/**
 * Type text onto an ADB-connected Android device using `adb shell input text`.
 * @param {Object} params - { serial, text }
 */
async function writeTextToAdbDevice({ serial, text } = {}) {
  if (!serial || typeof serial !== "string") {
    return { success: false, error: "Invalid ADB device serial" };
  }
  if (typeof text !== "string" || text.length === 0) {
    return { success: false, error: "Text cannot be empty" };
  }

  const hasNonAscii = /[^\x00-\x7F]/.test(text);
  const asciiText = text.replace(/[^\x00-\x7F]/g, "");
  if (!asciiText) {
    return {
      success: false,
      error: "ADB input text only supports ASCII characters. Use Live Mirror or Send Clipboard instead.",
    };
  }

  const lines = asciiText.split(/\r?\n/);

  try {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 0) {
        const escaped = escapeAdbInputText(line);
        await runAdb(["-s", serial, "shell", "input", "text", escaped], 10000);
      }
      if (i < lines.length - 1) {
        await runAdb(["-s", serial, "shell", "input", "keyevent", "66"], 5000);
      }
    }
    return { success: true, hasNonAscii };
  } catch (err) {
    logger.error(`ADB writeText error (${serial}):`, err);
    return { success: false, error: err.message || "Failed to write text via ADB" };
  }
}

/**
 * Set the Android device clipboard via `adb shell cmd clipboard set-text`.
 * @param {Object} params - { serial, text }
 */
async function sendClipboardToAdbDevice({ serial, text } = {}) {
  if (!serial || typeof serial !== "string") {
    return { success: false, error: "Invalid ADB device serial" };
  }
  if (typeof text !== "string" || text.length === 0) {
    return { success: false, error: "Clipboard text is empty" };
  }

  try {
    await runAdb(
      ["-s", serial, "shell", "cmd", "clipboard", "set-text", quoteAdbShellArg(text)],
      8000
    );
    return { success: true };
  } catch (err) {
    logger.warn(`ADB sendClipboard error (${serial}):`, err.message);
    return {
      success: false,
      error:
        err.message ||
        "Device rejected ADB clipboard write (supported on Android 10+ with shell clipboard access).",
    };
  }
}

const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".heic"]);
const VIDEO_EXTS = new Set([".mp4", ".mkv", ".mov", ".avi", ".webm", ".3gp"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"]);

/**
 * List files and directories on an ADB-connected Android device.
 * @param {Object} params - { serial, remotePath }
 */
async function listAdbDirectory({ serial, remotePath = "/sdcard" } = {}) {
  if (!serial || typeof serial !== "string") {
    return { success: false, error: "Invalid ADB device serial" };
  }

  let cleanPath = String(remotePath || "/sdcard").trim();
  if (!cleanPath.startsWith("/")) cleanPath = `/${cleanPath}`;
  if (cleanPath.length > 1) cleanPath = cleanPath.replace(/\/+$/, "");

  try {
    // Trailing slash helps resolve symlinked directories like /sdcard
    const targetForLs = cleanPath === "/" ? "/" : `${cleanPath}/`;
    const raw = await runAdb(
      ["-s", serial, "shell", "ls", "-la", quoteAdbShellArg(targetForLs)],
      12000
    );

    const entries = [];
    const lines = raw.split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("total ")) continue;

      const match = line.match(
        /^([dl\-cbps])([rwxstST\-]{9})\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(.+)$/
      );
      if (!match) continue;

      const typeChar = match[1];
      const size = parseInt(match[3], 10) || 0;
      const modified = match[4];
      let name = match[5];

      let symlinkTarget = null;
      if (typeChar === "l" && name.includes(" -> ")) {
        const arrowIdx = name.indexOf(" -> ");
        symlinkTarget = name.slice(arrowIdx + 4).trim();
        name = name.slice(0, arrowIdx).trim();
      }

      if (name === "." || name === "..") continue;

      const isDir = typeChar === "d" || typeChar === "l";
      const ext = isDir ? "" : path.posix.extname(name).toLowerCase();
      const fullPath = cleanPath === "/" ? `/${name}` : `${cleanPath}/${name}`;

      entries.push({
        name,
        path: fullPath,
        isDir,
        isSymlink: typeChar === "l",
        symlinkTarget,
        size,
        modified,
        ext,
        isImage: !isDir && IMAGE_EXTS.has(ext),
        isVideo: !isDir && VIDEO_EXTS.has(ext),
        isAudio: !isDir && AUDIO_EXTS.has(ext),
      });
    }

    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });

    return {
      success: true,
      path: cleanPath,
      entries,
    };
  } catch (err) {
    logger.error(`ADB listDir error (${serial} @ ${cleanPath}):`, err);
    return {
      success: false,
      path: cleanPath,
      error: err.message || "Could not list directory on device",
    };
  }
}

/**
 * Pull a file or entire folder from an ADB device to a local PC directory.
 * @param {Object} params - { serial, remotePath, localDestDir }
 */
async function pullAdbPathToPc({ serial, remotePath, localDestDir } = {}) {
  if (!serial || typeof serial !== "string") {
    return { success: false, error: "Invalid ADB device serial" };
  }
  if (!remotePath || typeof remotePath !== "string") {
    return { success: false, error: "Invalid remote path" };
  }
  if (!localDestDir || typeof localDestDir !== "string") {
    return { success: false, error: "Invalid local destination folder" };
  }

  const cleanRemote = remotePath.trim().replace(/\/+$/, "") || "/";
  if (!fs.existsSync(localDestDir)) {
    fs.mkdirSync(localDestDir, { recursive: true });
  }

  const { adbPath } = getBinaryPaths();
  const baseName = path.posix.basename(cleanRemote) || "adb_export";
  const expectedLocalPath = path.join(localDestDir, baseName);

  return new Promise((resolve) => {
    logger.info(`ADB pull: ${serial}:${cleanRemote} -> ${localDestDir}`);
    execFile(
      adbPath,
      ["-s", serial, "pull", cleanRemote, localDestDir],
      { timeout: 15 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          logger.error(`ADB pull failed (${cleanRemote}):`, stderr || error.message);
          return resolve({
            success: false,
            error: stderr?.trim() || error.message || "ADB pull failed",
          });
        }
        resolve({
          success: true,
          remotePath: cleanRemote,
          localPath: expectedLocalPath,
          localDestDir,
          output: (stdout || "").trim(),
        });
      }
    );
  });
}

/**
 * Pull an image file to a temporary cache directory for Gallery thumbnail / lightbox preview.
 * @param {Object} params - { serial, remotePath }
 */
async function getAdbImagePreview({ serial, remotePath } = {}) {
  if (!serial || !remotePath) {
    return { success: false, error: "Missing serial or remotePath" };
  }

  const safeSerial = serial.replace(/[^a-zA-Z0-9_-]/g, "_");
  const cacheDir = path.join(os.tmpdir(), "localshare-adb-preview", safeSerial);
  if (!fs.existsSync(cacheDir)) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }

  const ext = path.posix.extname(remotePath).toLowerCase() || ".jpg";
  const hash = crypto.createHash("md5").update(remotePath).digest("hex");
  const cacheFilePath = path.join(cacheDir, `${hash}${ext}`);

  if (fs.existsSync(cacheFilePath) && fs.statSync(cacheFilePath).size > 0) {
    return {
      success: true,
      localPath: cacheFilePath,
      fileUrl: pathToFileURL(cacheFilePath).href,
      cached: true,
    };
  }

  const { adbPath } = getBinaryPaths();
  return new Promise((resolve) => {
    execFile(
      adbPath,
      ["-s", serial, "pull", remotePath, cacheFilePath],
      { timeout: 20000, maxBuffer: 5 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error || !fs.existsSync(cacheFilePath)) {
          return resolve({
            success: false,
            error: stderr?.trim() || error?.message || "Failed to load preview",
          });
        }
        resolve({
          success: true,
          localPath: cacheFilePath,
          fileUrl: pathToFileURL(cacheFilePath).href,
          cached: false,
        });
      }
    );
  });
}

/**
 * Create a new directory on the ADB device.
 */
async function createAdbDirectory({ serial, remotePath } = {}) {
  if (!serial || !remotePath) {
    return { success: false, error: "Missing serial or folder path" };
  }
  try {
    await runAdb(["-s", serial, "shell", "mkdir", "-p", quoteAdbShellArg(remotePath)], 8000);
    return { success: true, path: remotePath };
  } catch (err) {
    return { success: false, error: err.message || "Failed to create folder" };
  }
}

module.exports = {
  getBinaryPaths,
  checkBinaries,
  listAdbDevices,
  pushFilesToAdbDevice,
  writeTextToAdbDevice,
  sendClipboardToAdbDevice,
  listAdbDirectory,
  pullAdbPathToPc,
  getAdbImagePreview,
  createAdbDirectory,
  enableTcpIp,
  connectWireless,
  disconnectWireless,
  takeScreenshot,
  getDeviceBattery,
  executeCustomAdbCommand,
  startMirror,
  stopMirror,
  stopAllSessions,
  getActiveSessions,
};
