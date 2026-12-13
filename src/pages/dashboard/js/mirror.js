/**
 * LocalShare Desktop Dashboard - Mirror Section Controller
 * Complete scrcpy Master Toolbox: Live Mirror, Stealth Mode, UHID Control, Screenshot to Clipboard,
 * MP4 Recording, HD Webcam, Battery Diagnostics, and Wireless ADB Pairing.
 */

const { ipcRenderer, shell } = require("electron");
const { currentState, showToast } = require("./state");
const { openWriteTextModal } = require("./modals");

let isScanning = false;
let currentSelectedDevice = null;
let lastDetectedDevices = [];

// ADB Phone File Explorer & Gallery State
const explorerState = {
  serial: "",
  currentPath: "/sdcard",
  entries: [],
  viewMode: "list", // "list" | "grid"
  searchQuery: "",
  isLoading: false,
  lightboxImages: [],
  lightboxIndex: -1,
  previewQueueToken: 0,
};

// ADB Command Terminal History & State
let adbCommandHistory = [];
try {
  const saved = localStorage.getItem("localshare_adb_cmd_history");
  if (saved) adbCommandHistory = JSON.parse(saved);
} catch (e) {}
let historyIndex = -1;
let historyDraft = "";
let isExecutingAdbCmd = false;

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function saveAdbCommandHistory(cmd) {
  if (!cmd || !cmd.trim()) return;
  const trimmed = cmd.trim();
  // Don't duplicate if identical to last
  if (adbCommandHistory[adbCommandHistory.length - 1] !== trimmed) {
    adbCommandHistory.push(trimmed);
    if (adbCommandHistory.length > 50) adbCommandHistory.shift();
    try {
      localStorage.setItem("localshare_adb_cmd_history", JSON.stringify(adbCommandHistory));
    } catch (e) {}
  }
  historyIndex = -1;
  historyDraft = "";
}

/**
 * Check scrcpy & ADB binary status and update the compact inline status pill
 */
async function checkScrcpyStatus() {
  const pill = document.getElementById("mirrorEnginePill");
  const pillText = document.getElementById("mirrorEnginePillText");
  const warningBanner = document.getElementById("mirrorWarningBanner");
  const warningActions = document.getElementById("mirrorWarningActions");

  try {
    const status = await ipcRenderer.invoke("scrcpy:get-status");

    if (status && status.ready && status.adbReady) {
      if (pill) {
        pill.className = "mirror-engine-pill ready";
        pill.style.display = "inline-flex";
      }
      
      // Clean version string: e.g. "scrcpy 4.1"
      let ver = "v4.1";
      if (status.binaries?.scrcpy?.version) {
        const match = status.binaries.scrcpy.version.match(/scrcpy\s+([\d.]+)/i);
        if (match) ver = `v${match[1]}`;
      }

      if (pillText) {
        pillText.textContent = `scrcpy ${ver} • ${status.binaries.scrcpy.bundled ? "Bundled" : "System"}`;
      }
      if (warningBanner) warningBanner.style.display = "none";
    } else {
      if (pill) {
        pill.className = "mirror-engine-pill warning";
        pill.style.display = "inline-flex";
      }
      if (pillText) pillText.textContent = "Setup Required";

      if (warningBanner) {
        warningBanner.style.display = "flex";
        if (warningActions) {
          warningActions.innerHTML = `
            <button class="btn btn-secondary btn-sm" id="btnOpenScrcpyHelp">
              <span>Download scrcpy</span>
            </button>
          `;
          const btn = document.getElementById("btnOpenScrcpyHelp");
          if (btn) {
            btn.addEventListener("click", () => {
              shell.openExternal("https://github.com/genymobile/scrcpy/releases");
            });
          }
        }
      }
    }
  } catch (err) {
    console.error("Error checking scrcpy status:", err);
  }
}

/**
 * Retrieve current mirror options from UI inputs
 */
function getMirrorOptionsFromUI() {
  const maxSize = document.getElementById("mirrorMaxSizeSelect")?.value || "1080";
  const bitRate = document.getElementById("mirrorBitRateSelect")?.value || "8M";
  const maxFps = document.getElementById("mirrorMaxFpsSelect")?.value || "60";
  const turnScreenOff = document.getElementById("mirrorTurnScreenOffCheck")?.checked || false;
  const stayAwake = document.getElementById("mirrorStayAwakeCheck")?.checked ?? true;
  const alwaysOnTop = document.getElementById("mirrorAlwaysOnTopCheck")?.checked || false;
  const forwardAudio = document.getElementById("mirrorAudioCheck")?.checked ?? true;
  const record = document.getElementById("mirrorRecordCheck")?.checked || false;

  return {
    maxSize: Number(maxSize),
    bitRate,
    maxFps: Number(maxFps),
    turnScreenOff,
    stayAwake,
    alwaysOnTop,
    noAudio: !forwardAudio,
    record,
  };
}

/**
 * Update the Target Device selector dropdown in the ADB Terminal
 */
function updateAdbDeviceSelector(devices = []) {
  const select = document.getElementById("adbCmdDeviceSelect");
  const targetPill = document.getElementById("adbCmdTargetPill");
  if (!select) return;

  const previousVal = select.value;
  select.innerHTML = "";

  const autoOpt = document.createElement("option");
  autoOpt.value = "auto";
  autoOpt.textContent = devices.length > 0 
    ? `Auto (${devices[0].model || devices[0].serial})`
    : "Auto (First Connected)";
  select.appendChild(autoOpt);

  if (devices.length > 1) {
    const allOpt = document.createElement("option");
    allOpt.value = "all";
    allOpt.textContent = `All Connected Devices (${devices.length})`;
    select.appendChild(allOpt);
  }

  for (const d of devices) {
    const opt = document.createElement("option");
    opt.value = d.serial;
    const isConn = d.isWireless ? "Wi-Fi" : "USB";
    opt.textContent = `${d.model || "Device"} • ${d.serial} [${isConn}]`;
    select.appendChild(opt);
  }

  // Restore previous selection if valid
  const hasPrev = Array.from(select.options).some(o => o.value === previousVal);
  if (hasPrev) {
    select.value = previousVal;
  } else {
    select.value = "auto";
  }

  updateAdbTargetPill();
}

/**
 * Update the visual prompt tag in the input bar
 */
function updateAdbTargetPill() {
  const select = document.getElementById("adbCmdDeviceSelect");
  const targetPill = document.getElementById("adbCmdTargetPill");
  if (!select || !targetPill) return;

  const val = select.value;
  if (val === "auto") {
    if (lastDetectedDevices.length > 0) {
      targetPill.textContent = `-s ${lastDetectedDevices[0].serial}`;
      targetPill.title = `Targeting: ${lastDetectedDevices[0].model || "Device"} (${lastDetectedDevices[0].serial})`;
    } else {
      targetPill.textContent = `-s auto`;
      targetPill.title = "Auto-targeting first connected ADB device";
    }
  } else if (val === "all") {
    targetPill.textContent = `-s all (${lastDetectedDevices.length})`;
    targetPill.title = `Executing simultaneously on all ${lastDetectedDevices.length} devices`;
  } else {
    targetPill.textContent = `-s ${val}`;
    targetPill.title = `Targeting device ${val}`;
  }
}

/**
 * Select a specific device in the ADB Command Terminal and scroll to it
 */
function selectDeviceInTerminal(serial) {
  const select = document.getElementById("adbCmdDeviceSelect");
  const input = document.getElementById("adbCmdInput");
  const terminalSection = document.getElementById("adbTerminalSection");

  if (select) {
    select.value = serial;
    updateAdbTargetPill();
  }

  if (terminalSection) {
    terminalSection.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  if (input) {
    input.focus();
    input.select();
  }
  showToast(`🎯 ADB Terminal targeted to ${serial}`);
}

/**
 * Render ADB devices list with live Battery Diagnostics and quick actions
 */
async function renderAdbDevices(devices = []) {
  lastDetectedDevices = devices || [];
  const listEl = document.getElementById("adbDevicesList");
  const emptyEl = document.getElementById("adbEmptyState");
  const badgeEl = document.getElementById("adbOnlineBadge");

  // Update terminal device dropdown
  updateAdbDeviceSelector(lastDetectedDevices);
  updateAdbExplorerDeviceSelector(lastDetectedDevices);

  if (!listEl || !emptyEl) return;

  const count = devices ? devices.length : 0;
  if (badgeEl) badgeEl.textContent = `${count} Device${count !== 1 ? "s" : ""}`;

  if (count > 0 && !currentSelectedDevice) {
    currentSelectedDevice = devices[0];
  } else if (count === 0) {
    currentSelectedDevice = null;
  }

  listEl.innerHTML = "";

  if (count === 0) {
    emptyEl.style.display = "flex";
    listEl.style.display = "none";
    return;
  }

  emptyEl.style.display = "none";
  listEl.style.display = "flex";

  for (const device of devices) {
    const card = document.createElement("div");
    card.className = `adb-device-card ${device.isMirroring ? "mirroring" : ""}`;

    const isReady = device.state === "device";
    const stateClass = isReady ? "ready" : device.state === "unauthorized" ? "unauthorized" : "offline";
    const stateText = isReady ? "Ready" : device.state === "unauthorized" ? "Needs Permission" : "Offline";

    card.innerHTML = `
      <div class="adb-device-header">
        <div class="adb-device-info">
          <div class="adb-device-avatar">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="5" y="2" width="14" height="20" rx="2" ry="2"></rect>
              <line x1="12" y1="18" x2="12.01" y2="18"></line>
            </svg>
          </div>
          <div class="adb-device-names">
            <span class="adb-device-title">${device.model || "Android Device"}</span>
            <span class="adb-device-serial">${device.serial}</span>
          </div>
        </div>

        <div class="adb-badge-group">
          <span class="adb-conn-badge ${device.isWireless ? "wifi" : "usb"}">
            ${device.isWireless ? "Wi-Fi (TCP/IP)" : "USB"}
          </span>
          <span class="adb-state-pill ${stateClass}">
            <span class="status-dot"></span>
            <span>${stateText}</span>
          </span>
        </div>
      </div>

      <!-- Battery & Diagnostic Status Row -->
      <div class="adb-battery-row" id="batteryRow-${device.serial.replace(/[^a-zA-Z0-9]/g, '_')}">
        <div class="adb-battery-item">
          <span>🔋 Battery:</span>
          <span class="adb-battery-val" id="batLevel-${device.serial.replace(/[^a-zA-Z0-9]/g, '_')}">Reading...</span>
        </div>
        <div class="adb-battery-item">
          <span>⚡ Status:</span>
          <span class="adb-battery-val" id="batStatus-${device.serial.replace(/[^a-zA-Z0-9]/g, '_')}">-</span>
        </div>
        <div class="adb-battery-item">
          <span>🌡️ Temp:</span>
          <span class="adb-battery-val" id="batTemp-${device.serial.replace(/[^a-zA-Z0-9]/g, '_')}">-</span>
        </div>
      </div>

      <div class="adb-device-actions">
        <button class="btn btn-sm btn-secondary" data-action="send-file" data-serial="${device.serial}" data-model="${escapeHtml(device.model || device.serial)}" title="Send file(s) to phone via ADB" ${!isReady ? "disabled" : ""}>
          <span>📤 Send File</span>
        </button>

        <button class="btn btn-sm btn-secondary" data-action="send-clipboard" data-serial="${device.serial}" data-model="${escapeHtml(device.model || device.serial)}" title="Send PC clipboard text to phone" ${!isReady ? "disabled" : ""}>
          <span>📋 Send Clipboard</span>
        </button>

        <button class="btn btn-sm btn-secondary" data-action="write-text" data-serial="${device.serial}" data-model="${escapeHtml(device.model || device.serial)}" title="Write/type text onto phone" ${!isReady ? "disabled" : ""}>
          <span>⌨️ Write Text</span>
        </button>

        <button class="btn btn-sm btn-secondary" data-action="browse-files" data-serial="${device.serial}" title="Browse phone files &amp; Gallery via ADB" ${!isReady ? "disabled" : ""}>
          <span>📁 Files</span>
        </button>

        <button class="btn btn-sm btn-secondary" data-action="open-terminal" data-serial="${device.serial}" title="Open ADB Command Terminal for this device">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="4 17 10 11 4 5"></polyline>
            <line x1="12" y1="19" x2="20" y2="19"></line>
          </svg>
          <span>Terminal</span>
        </button>

        <button class="btn btn-sm btn-secondary" data-action="screenshot" data-serial="${device.serial}" title="Take Screenshot to Downloads and Clipboard">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path>
          </svg>
          <span>Screenshot</span>
        </button>

        <button class="btn btn-sm btn-secondary" data-action="stealth" data-serial="${device.serial}" data-model="${device.model}" title="Mirror on PC with Phone Screen OFF">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
          </svg>
          <span>Stealth</span>
        </button>

        ${
          !device.isWireless && isReady
            ? `<button class="btn btn-sm btn-secondary" data-action="switch-wifi" data-serial="${device.serial}" title="Switch to Wireless ADB mode (port 5555)">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M5 12.55a11 11 0 0 1 14.08 0"></path>
                </svg>
                <span>Wi-Fi Mode</span>
              </button>`
            : ""
        }

        ${
          device.isWireless
            ? `<button class="btn btn-sm btn-ghost danger" data-action="disconnect-wifi" data-target="${device.serial}" title="Disconnect wireless ADB">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <line x1="18" y1="6" x2="6" y2="18"></line>
                  <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
                <span>Disconnect</span>
              </button>`
            : ""
        }

        ${
          device.isMirroring
            ? `<button class="btn btn-sm btn-danger" data-action="stop-mirror" data-session="${device.sessionId}">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <rect x="6" y="6" width="12" height="12"></rect>
                </svg>
                <span>Stop Mirror</span>
              </button>`
            : `<button class="btn btn-sm btn-primary" data-action="start-mirror" data-serial="${device.serial}" data-model="${device.model}" ${!isReady ? "disabled" : ""}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                  <polygon points="5 3 19 12 5 21 5 3"></polygon>
                </svg>
                <span>Live Mirror</span>
              </button>`
        }
      </div>
    `;

    // Attach Action listeners
    const sendFileBtn = card.querySelector('[data-action="send-file"]');
    if (sendFileBtn) {
      sendFileBtn.addEventListener("click", () =>
        sendFileToAdbDevice(device.serial, device.model || device.serial)
      );
    }

    const sendClipBtn = card.querySelector('[data-action="send-clipboard"]');
    if (sendClipBtn) {
      sendClipBtn.addEventListener("click", () =>
        sendClipboardToAdbDevice(device.serial, device.model || device.serial)
      );
    }

    const writeTextBtn = card.querySelector('[data-action="write-text"]');
    if (writeTextBtn) {
      writeTextBtn.addEventListener("click", () =>
        openAdbWriteTextModal(device.serial, device.model || device.serial)
      );
    }

    const browseFilesBtn = card.querySelector('[data-action="browse-files"]');
    if (browseFilesBtn) {
      browseFilesBtn.addEventListener("click", () =>
        browseAdbDevice(device.serial)
      );
    }

    const terminalBtn = card.querySelector('[data-action="open-terminal"]');
    if (terminalBtn) {
      terminalBtn.addEventListener("click", () => selectDeviceInTerminal(device.serial));
    }

    const startBtn = card.querySelector('[data-action="start-mirror"]');
    if (startBtn) {
      startBtn.addEventListener("click", () => launchToolboxAction("live", device));
    }

    const stopBtn = card.querySelector('[data-action="stop-mirror"]');
    if (stopBtn) {
      stopBtn.addEventListener("click", () => stopMirroring(device.sessionId));
    }

    const stealthBtn = card.querySelector('[data-action="stealth"]');
    if (stealthBtn) {
      stealthBtn.addEventListener("click", () => launchToolboxAction("stealth", device));
    }

    const screenshotBtn = card.querySelector('[data-action="screenshot"]');
    if (screenshotBtn) {
      screenshotBtn.addEventListener("click", () => captureScreenshotAction(device.serial));
    }

    const wifiBtn = card.querySelector('[data-action="switch-wifi"]');
    if (wifiBtn) {
      wifiBtn.addEventListener("click", () => switchDeviceToWifi(device.serial));
    }

    const disconnectBtn = card.querySelector('[data-action="disconnect-wifi"]');
    if (disconnectBtn) {
      disconnectBtn.addEventListener("click", () => disconnectWirelessAdb(device.serial));
    }

    listEl.appendChild(card);

    // Fetch and populate battery info asynchronously
    if (isReady) {
      fetchDeviceBatteryInfo(device.serial);
    }
  }
}

/**
 * Fetch and display battery diagnostics on device card
 */
async function fetchDeviceBatteryInfo(serial) {
  try {
    const key = serial.replace(/[^a-zA-Z0-9]/g, "_");
    const res = await ipcRenderer.invoke("scrcpy:get-battery", serial);

    if (res && res.success && res.battery) {
      const { percent, isCharging, temperature, voltage, status } = res.battery;
      const levelEl = document.getElementById(`batLevel-${key}`);
      const statusEl = document.getElementById(`batStatus-${key}`);
      const tempEl = document.getElementById(`batTemp-${key}`);

      if (levelEl) levelEl.textContent = `${percent}% ${isCharging ? "⚡" : ""}`;
      if (statusEl) statusEl.textContent = status || (isCharging ? "Charging" : "Battery");
      if (tempEl) tempEl.textContent = `${temperature || "--"} (${voltage || "--"})`;
    }
  } catch (e) {
    console.debug("Battery info fetch skipped:", e.message);
  }
}

/**
 * Scan for connected ADB devices
 */
async function scanAdbDevices() {
  if (isScanning) return;
  isScanning = true;

  const refreshBtn = document.getElementById("mirrorRefreshDevicesBtn");
  if (refreshBtn) refreshBtn.classList.add("loading");

  try {
    const res = await ipcRenderer.invoke("scrcpy:list-devices");
    if (res && res.success) {
      renderAdbDevices(res.devices);
    } else {
      renderAdbDevices([]);
    }
  } catch (err) {
    console.error("Error scanning ADB devices:", err);
    renderAdbDevices([]);
  } finally {
    isScanning = false;
    if (refreshBtn) refreshBtn.classList.remove("loading");
  }
}

/**
 * Launch any tool action from the Master Toolbox (Live, Stealth, UHID, Screenshot, Record, Camera)
 */
async function launchToolboxAction(actionType, targetDevice = null) {
  const device = targetDevice || currentSelectedDevice || (lastDetectedDevices.length > 0 ? lastDetectedDevices[0] : null);

  if (actionType === "screenshot") {
    return captureScreenshotAction(device ? device.serial : null);
  }

  if (!device && lastDetectedDevices.length === 0) {
    showToast("⚠️ Please connect an Android device or connect via Wireless IP first.");
    const ipInput = document.getElementById("wirelessIpInput");
    if (ipInput) ipInput.focus();
    return;
  }

  const baseOptions = getMirrorOptionsFromUI();
  const options = {
    serial: device ? device.serial : null,
    model: device ? device.model : "Android Device",
    ...baseOptions,
    mode: actionType,
  };

  if (actionType === "uhid") {
    options.mode = "uhid_control";
    showToast(`🕹️ Launching UHID Keyboard & Mouse Control for ${device ? device.model : "device"}...`);
  } else if (actionType === "stealth") {
    options.mode = "stealth";
    showToast(`🕶️ Launching Stealth Mirror (Phone screen OFF)...`);
  } else if (actionType === "record") {
    options.mode = "record";
    showToast(`🎥 Starting Screen Mirroring with MP4 recording...`);
  } else if (actionType === "camera") {
    options.mode = "camera_webcam";
    showToast(`📷 Starting HD Camera Webcam mode...`);
  } else {
    options.mode = "live";
    showToast(`🚀 Launching Live Mirroring for ${device ? device.model : "device"}...`);
  }

  try {
    const res = await ipcRenderer.invoke("scrcpy:start-session", options);
    if (res && res.success) {
      showToast(`✓ scrcpy launched (${options.mode})`);
      if (res.recordPath) {
        showToast(`🎥 Recording to Downloads/LocalShare/Recordings`);
      }
      setTimeout(scanAdbDevices, 500);
    } else {
      showToast(`❌ Failed to start: ${res.error || "Unknown error"}`);
    }
  } catch (err) {
    showToast(`❌ Error: ${err.message}`);
  }
}

/**
 * Capture screenshot from phone, save to Downloads and copy to clipboard
 */
async function captureScreenshotAction(serial) {
  showToast("📸 Capturing screenshot from phone...");
  try {
    const res = await ipcRenderer.invoke("scrcpy:take-screenshot", serial);
    if (res && res.success) {
      showToast(`✓ Screenshot saved to Downloads & copied to clipboard! [Ctrl+V]`);
    } else {
      showToast(`❌ Screenshot capture failed: ${res.error || "Device not responding"}`);
    }
  } catch (err) {
    showToast(`❌ Screenshot Error: ${err.message}`);
  }
}

/**
 * Stop mirroring session
 */
async function stopMirroring(sessionId) {
  if (!sessionId) return;
  try {
    const res = await ipcRenderer.invoke("scrcpy:stop-session", sessionId);
    if (res && res.success) {
      showToast("Mirroring session stopped.");
      setTimeout(scanAdbDevices, 400);
    }
  } catch (err) {
    console.error("Error stopping mirror session:", err);
  }
}

/**
 * Switch USB device to TCP/IP wireless mode
 */
async function switchDeviceToWifi(serial) {
  showToast("Switching device to Wi-Fi mode (port 5555)...");
  try {
    const res = await ipcRenderer.invoke("scrcpy:enable-tcpip", { serial, port: 5555 });
    if (res && res.success) {
      showToast("✓ Switched to wireless mode. You can now connect via Wi-Fi IP!");
      scanAdbDevices();
    } else {
      showToast(`❌ Failed: ${res.error || "Could not switch to TCP/IP"}`);
    }
  } catch (err) {
    showToast(`❌ Error: ${err.message}`);
  }
}

/**
 * Connect to Wireless ADB IP
 */
async function connectWirelessAdb(ip, port = 5555) {
  const btn = document.getElementById("wirelessConnectBtn");
  if (btn) btn.disabled = true;

  showToast(`Connecting to ${ip}:${port}...`);
  try {
    const res = await ipcRenderer.invoke("scrcpy:connect-wireless", { ip, port });
    if (res && res.success) {
      showToast(`✓ Successfully connected to ${res.target}`);
      scanAdbDevices();
    } else {
      showToast(`❌ Connection failed: ${res.message || res.error || "Device unreachable"}`);
    }
  } catch (err) {
    showToast(`❌ Error: ${err.message}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

/**
 * Disconnect Wireless ADB
 */
async function disconnectWirelessAdb(target) {
  try {
    const res = await ipcRenderer.invoke("scrcpy:disconnect-wireless", target);
    if (res && res.success) {
      showToast(`Disconnected ${target}`);
      scanAdbDevices();
    }
  } catch (err) {
    showToast(`❌ Error: ${err.message}`);
  }
}

/**
 * Run custom ADB command typed by user or clicked from presets
 */
async function runAdbCustomCommand(cmdToRun = null) {
  if (isExecutingAdbCmd) return;

  const input = document.getElementById("adbCmdInput");
  const runBtn = document.getElementById("adbRunCmdBtn");
  const deviceSelect = document.getElementById("adbCmdDeviceSelect");
  const terminalScreen = document.getElementById("adbTerminalOutput");

  const rawCmd = (cmdToRun !== null ? cmdToRun : (input ? input.value : "")).trim();

  if (!rawCmd) {
    if (input) {
      input.focus();
      input.classList.add("input-error-shake");
      setTimeout(() => input.classList.remove("input-error-shake"), 500);
    }
    showToast("⚠️ Please enter an ADB command to run");
    return;
  }

  // Save to history & update input
  saveAdbCommandHistory(rawCmd);
  if (input) input.value = rawCmd;

  const selectedTarget = deviceSelect ? deviceSelect.value : "auto";
  let targetSerial = selectedTarget;
  if (selectedTarget === "auto") {
    targetSerial = lastDetectedDevices.length > 0 ? lastDetectedDevices[0].serial : undefined;
  }

  // Target label for prompt display
  let displayTarget = "";
  if (selectedTarget === "all") {
    displayTarget = `-s all (${lastDetectedDevices.length})`;
  } else if (targetSerial) {
    displayTarget = `-s ${targetSerial}`;
  }

  isExecutingAdbCmd = true;
  if (runBtn) {
    runBtn.disabled = true;
    runBtn.classList.add("loading");
    runBtn.innerHTML = `
      <span class="btn-spinner"></span>
      <span>Running...</span>
    `;
  }

  // Current timestamp formatted HH:MM:SS
  const now = new Date();
  const timeStr = now.toTimeString().split(" ")[0];

  // Clean prompt command display
  let cleanCmdDisplay = rawCmd;
  if (/^adb\s+/i.test(cleanCmdDisplay)) {
    cleanCmdDisplay = cleanCmdDisplay.replace(/^adb\s+/i, "");
  }

  // Create terminal entry block
  const block = document.createElement("div");
  block.className = "terminal-cmd-block running";
  block.innerHTML = `
    <div class="terminal-prompt-line">
      <span class="prompt-icon">➜</span>
      <span class="prompt-prefix">adb</span>
      ${displayTarget ? `<span class="prompt-target-tag">${escapeHtml(displayTarget)}</span>` : ""}
      <span class="prompt-cmd">${escapeHtml(cleanCmdDisplay)}</span>
      <span class="prompt-time">${timeStr}</span>
    </div>
    <div class="terminal-output-body pending">
      <div class="terminal-running-indicator">
        <span class="terminal-spinner"></span>
        <span>Executing ADB command...</span>
      </div>
    </div>
  `;

  if (terminalScreen) {
    terminalScreen.appendChild(block);
    terminalScreen.scrollTop = terminalScreen.scrollHeight;
  }

  try {
    const res = await ipcRenderer.invoke("scrcpy:exec-command", {
      serial: selectedTarget === "all" ? "all" : targetSerial,
      command: rawCmd,
    });

    block.classList.remove("running");
    const outputBody = block.querySelector(".terminal-output-body");

    if (res && res.isMultiDevice && Array.isArray(res.results)) {
      // Multi-device output rendering
      let multiHtml = "";
      for (const devRes of res.results) {
        const isDevOk = devRes.success;
        const text = devRes.stdout || devRes.stderr || devRes.error || "(No output)";
        multiHtml += `
          <div class="multi-device-subentry ${isDevOk ? 'sub-ok' : 'sub-err'}">
            <div class="multi-dev-header">
              <span class="multi-dev-badge">📱 ${escapeHtml(devRes.serial)}</span>
              <span class="multi-dev-status ${isDevOk ? 'ok' : 'err'}">${isDevOk ? 'exit 0' : 'err ' + (devRes.exitCode || 1)}</span>
              <span class="multi-dev-duration">${devRes.durationMs}ms</span>
            </div>
            <pre class="terminal-pre ${isDevOk ? 'text-success' : 'text-error'}">${escapeHtml(text)}</pre>
          </div>
        `;
      }

      if (outputBody) {
        outputBody.className = `terminal-output-body ${res.success ? 'success' : 'error'}`;
        outputBody.innerHTML = multiHtml;
      }

      // Add footer summary
      const footer = document.createElement("div");
      footer.className = "terminal-status-footer";
      footer.innerHTML = `
        <span class="status-code-pill ${res.success ? 'ok' : 'err'}">${res.success ? 'ALL OK' : 'PARTIAL / ERROR'}</span>
        <span class="status-duration">${res.results.reduce((acc, r) => acc + (r.durationMs || 0), 0)}ms total</span>
        <span class="status-device-tag">${res.results.length} Devices</span>
      `;
      block.appendChild(footer);

    } else if (res) {
      const isSuccess = Boolean(res.success);
      const outputText = isSuccess
        ? (res.stdout || res.stderr || "(Command completed with no output)")
        : (res.stderr || res.stdout || res.error || "Execution failed");

      if (outputBody) {
        outputBody.className = `terminal-output-body ${isSuccess ? 'success' : 'error'}`;
        outputBody.innerHTML = `<pre class="terminal-pre ${isSuccess ? 'text-success' : 'text-error'}">${escapeHtml(outputText)}</pre>`;
      }

      const footer = document.createElement("div");
      footer.className = "terminal-status-footer";
      footer.innerHTML = `
        <span class="status-code-pill ${isSuccess ? 'ok' : 'err'}">${isSuccess ? 'exit 0' : 'exit ' + (res.exitCode || 1)}</span>
        <span class="status-duration">${res.durationMs || 0}ms</span>
        <span class="status-device-tag">${escapeHtml(res.serial || targetSerial || "default")}</span>
      `;
      block.appendChild(footer);
    } else {
      if (outputBody) {
        outputBody.className = "terminal-output-body error";
        outputBody.innerHTML = `<pre class="terminal-pre text-error">No response from main process.</pre>`;
      }
    }

    if (terminalScreen) {
      terminalScreen.scrollTop = terminalScreen.scrollHeight;
    }

  } catch (err) {
    block.classList.remove("running");
    const outputBody = block.querySelector(".terminal-output-body");
    if (outputBody) {
      outputBody.className = "terminal-output-body error";
      outputBody.innerHTML = `<pre class="terminal-pre text-error">IPC Error: ${escapeHtml(err.message)}</pre>`;
    }
    showToast(`❌ Command failed: ${err.message}`);
  } finally {
    isExecutingAdbCmd = false;
    if (runBtn) {
      runBtn.disabled = false;
      runBtn.classList.remove("loading");
      runBtn.innerHTML = `
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polygon points="5 3 19 12 5 21 5 3" fill="currentColor"></polygon>
        </svg>
        <span>Run</span>
      `;
    }
  }
}

/**
 * Clear the ADB terminal output screen
 */
function clearTerminalOutput() {
  const terminalScreen = document.getElementById("adbTerminalOutput");
  if (terminalScreen) {
    terminalScreen.innerHTML = `
      <div class="terminal-welcome-line">
        <span class="term-dim">// Terminal output cleared.</span>
      </div>
    `;
    showToast("Terminal screen cleared");
  }
}

/**
 * Copy entire text content of the terminal output to clipboard
 */
function copyTerminalOutput() {
  const terminalScreen = document.getElementById("adbTerminalOutput");
  if (!terminalScreen) return;

  const rawText = terminalScreen.innerText || terminalScreen.textContent;
  if (!rawText || !rawText.trim()) {
    showToast("Terminal is empty");
    return;
  }

  navigator.clipboard.writeText(rawText).then(() => {
    showToast("📋 Terminal output copied to clipboard!");
  }).catch((err) => {
    console.error("Failed to copy clipboard:", err);
    showToast("❌ Could not copy to clipboard");
  });
}

/**
 * Initialize Mirror Module Events
 */
function initMirror() {
  const refreshBtn = document.getElementById("mirrorRefreshDevicesBtn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      checkScrcpyStatus();
      scanAdbDevices();
    });
  }

  const emptyScanBtn = document.getElementById("emptyScanBtn");
  if (emptyScanBtn) {
    emptyScanBtn.addEventListener("click", scanAdbDevices);
  }

  const setupHelpBtn = document.getElementById("mirrorSetupHelpBtn");
  if (setupHelpBtn) {
    setupHelpBtn.addEventListener("click", () => {
      shell.openExternal("https://github.com/genymobile/scrcpy#prerequisites");
    });
  }

  // Master Toolbox action buttons
  const toolButtons = document.querySelectorAll("[data-tool-action]");
  toolButtons.forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const action = btn.getAttribute("data-tool-action");
      launchToolboxAction(action);
    });
  });

  // Wireless connect form
  const wirelessForm = document.getElementById("wirelessConnectForm");
  if (wirelessForm) {
    wirelessForm.addEventListener("submit", (e) => {
      e.preventDefault();
      let ip = document.getElementById("wirelessIpInput")?.value.trim() || "";
      const port = document.getElementById("wirelessPortInput")?.value || 5555;

      if (!ip.startsWith("192.168.") && !ip.includes(".")) {
        ip = `192.168.${ip}`;
      }

      if (ip) {
        connectWirelessAdb(ip, port);
      }
    });
  }

  // ADB Command Form & Inputs
  const adbCmdForm = document.getElementById("adbCommandForm");
  const adbCmdInput = document.getElementById("adbCmdInput");
  const adbInputClearBtn = document.getElementById("adbInputClearBtn");
  const adbCmdDeviceSelect = document.getElementById("adbCmdDeviceSelect");
  const adbClearTerminalBtn = document.getElementById("adbClearTerminalBtn");
  const adbCopyTerminalBtn = document.getElementById("adbCopyTerminalBtn");

  if (adbCmdForm) {
    adbCmdForm.addEventListener("submit", (e) => {
      e.preventDefault();
      runAdbCustomCommand();
    });
  }

  if (adbCmdInput) {
    // Toggle clear button on input
    adbCmdInput.addEventListener("input", () => {
      if (adbInputClearBtn) {
        adbInputClearBtn.style.display = adbCmdInput.value ? "flex" : "none";
      }
    });

    // Arrow Up / Down command history navigation
    adbCmdInput.addEventListener("keydown", (e) => {
      if (e.key === "ArrowUp") {
        if (adbCommandHistory.length === 0) return;
        e.preventDefault();
        if (historyIndex === -1) {
          historyDraft = adbCmdInput.value;
          historyIndex = adbCommandHistory.length - 1;
        } else if (historyIndex > 0) {
          historyIndex--;
        }
        adbCmdInput.value = adbCommandHistory[historyIndex] || "";
        if (adbInputClearBtn) adbInputClearBtn.style.display = "flex";
      } else if (e.key === "ArrowDown") {
        if (historyIndex === -1) return;
        e.preventDefault();
        if (historyIndex < adbCommandHistory.length - 1) {
          historyIndex++;
          adbCmdInput.value = adbCommandHistory[historyIndex] || "";
        } else {
          historyIndex = -1;
          adbCmdInput.value = historyDraft;
        }
        if (adbInputClearBtn) {
          adbInputClearBtn.style.display = adbCmdInput.value ? "flex" : "none";
        }
      }
    });
  }

  if (adbInputClearBtn) {
    adbInputClearBtn.addEventListener("click", () => {
      if (adbCmdInput) {
        adbCmdInput.value = "";
        adbCmdInput.focus();
      }
      adbInputClearBtn.style.display = "none";
    });
  }

  if (adbCmdDeviceSelect) {
    adbCmdDeviceSelect.addEventListener("change", () => {
      updateAdbTargetPill();
    });
  }

  if (adbClearTerminalBtn) {
    adbClearTerminalBtn.addEventListener("click", clearTerminalOutput);
  }

  if (adbCopyTerminalBtn) {
    adbCopyTerminalBtn.addEventListener("click", copyTerminalOutput);
  }

  // Preset Chips
  const presetChips = document.querySelectorAll(".adb-chip[data-adb-cmd]");
  presetChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      const cmd = chip.getAttribute("data-adb-cmd");
      if (cmd) {
        if (adbCmdInput) {
          adbCmdInput.value = cmd;
          if (adbInputClearBtn) adbInputClearBtn.style.display = "flex";
        }
        runAdbCustomCommand(cmd);
      }
    });
  });

  // Listen for session ended IPC events
  ipcRenderer.on("scrcpy:session-ended", (event, data) => {
    scanAdbDevices();
  });

  // Initialize Phone File Explorer & Gallery listeners
  initAdbFileExplorer();

  // Initial check and scan
  checkScrcpyStatus();
  scanAdbDevices();
}

/**
 * Send File(s) to an ADB device
 */
async function sendFileToAdbDevice(serial, deviceName, remoteDir = "/sdcard/Download/LocalShare") {
  try {
    const res = await ipcRenderer.invoke("scrcpy:send-file", {
      serial,
      deviceName,
      remoteDir,
      notify: true,
    });
    if (res && res.canceled) return false;
    if (res && res.success) {
      showToast(`📤 Sent ${res.sentCount} file(s) to ${deviceName} (${res.remoteDir})`);
      return true;
    }
    showToast(`❌ ${res?.error || "Failed to send file(s) via ADB"}`);
    return false;
  } catch (err) {
    showToast(`❌ ${err.message || "Failed to send file(s)"}`);
    return false;
  }
}

/**
 * Send PC clipboard text to an ADB device
 */
async function sendClipboardToAdbDevice(serial, deviceName) {
  try {
    const res = await ipcRenderer.invoke("scrcpy:send-clipboard", {
      serial,
      deviceName,
      notify: false,
    });
    if (res && res.empty) {
      showToast("⚠️ PC clipboard has no text");
      return;
    }
    if (res && res.success) {
      showToast(`📋 Sent clipboard to ${deviceName}: "${res.preview}"`);
    } else {
      showToast(`❌ ${res?.error || "Failed to send clipboard via ADB"}`);
    }
  } catch (err) {
    showToast(`❌ ${err.message || "Failed to send clipboard"}`);
  }
}

/**
 * Open Write Text modal targeting an ADB device
 */
function openAdbWriteTextModal(serial, deviceName) {
  openWriteTextModal({
    deviceName: deviceName || serial,
    adbSerial: serial,
  });
}

/**
 * Format file byte size into human-readable string
 */
function formatBytes(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let val = num / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 10 ? 1 : 2)} ${units[idx]}`;
}

/**
 * Sync the Explorer device selector with connected ready ADB devices
 */
function updateAdbExplorerDeviceSelector(devices = []) {
  const select = document.getElementById("adbExplorerDeviceSelect");
  if (!select) return;

  const readyDevices = (devices || []).filter((d) => d.state === "device");
  const prevSerial = explorerState.serial || select.value;
  select.innerHTML = "";

  if (readyDevices.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No Ready Device";
    select.appendChild(opt);
    explorerState.serial = "";
    renderAdbExplorerEmpty("Connect an Android device with USB Debugging enabled to browse files.");
    return;
  }

  for (const d of readyDevices) {
    const opt = document.createElement("option");
    opt.value = d.serial;
    opt.textContent = `${d.model || "Android"} (${d.serial})`;
    select.appendChild(opt);
  }

  const stillValid = readyDevices.some((d) => d.serial === prevSerial);
  const nextSerial = stillValid ? prevSerial : readyDevices[0].serial;
  select.value = nextSerial;

  if (explorerState.serial !== nextSerial) {
    explorerState.serial = nextSerial;
    loadAdbDirectory(explorerState.currentPath || "/sdcard");
  }
}

function browseAdbDevice(serial, targetPath = "/sdcard") {
  const select = document.getElementById("adbExplorerDeviceSelect");
  const section = document.getElementById("adbFileExplorerSection");
  if (select && serial) {
    select.value = serial;
    explorerState.serial = serial;
  }
  if (section) {
    section.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  loadAdbDirectory(targetPath);
}

function renderAdbExplorerEmpty(message) {
  const contentEl = document.getElementById("adbExplorerContent");
  const statusEl = document.getElementById("adbExplorerStatus");
  if (statusEl) statusEl.textContent = message;
  if (contentEl) {
    contentEl.innerHTML = `<div class="adb-explorer-empty">${escapeHtml(message)}</div>`;
  }
}

function renderExplorerBreadcrumbs(remotePath) {
  const bcEl = document.getElementById("adbExplorerBreadcrumbs");
  if (!bcEl) return;

  const clean = remotePath || "/";
  const parts = clean.split("/").filter(Boolean);
  bcEl.innerHTML = "";

  const rootBtn = document.createElement("button");
  rootBtn.type = "button";
  rootBtn.className = "adb-bc-item";
  rootBtn.textContent = "/";
  rootBtn.addEventListener("click", () => loadAdbDirectory("/"));
  bcEl.appendChild(rootBtn);

  let accum = "";
  parts.forEach((part, idx) => {
    accum += `/${part}`;
    const sep = document.createElement("span");
    sep.className = "adb-bc-sep";
    sep.textContent = "/";
    bcEl.appendChild(sep);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `adb-bc-item ${idx === parts.length - 1 ? "active" : ""}`;
    btn.textContent = part;
    const target = accum;
    btn.addEventListener("click", () => loadAdbDirectory(target));
    bcEl.appendChild(btn);
  });
}

function setExplorerViewMode(mode) {
  explorerState.viewMode = mode === "grid" ? "grid" : "list";
  const listBtn = document.getElementById("adbExplorerViewListBtn");
  const gridBtn = document.getElementById("adbExplorerViewGridBtn");
  const contentEl = document.getElementById("adbExplorerContent");

  if (listBtn) listBtn.classList.toggle("active", explorerState.viewMode === "list");
  if (gridBtn) gridBtn.classList.toggle("active", explorerState.viewMode === "grid");
  if (contentEl) {
    contentEl.classList.toggle("list-mode", explorerState.viewMode === "list");
    contentEl.classList.toggle("grid-mode", explorerState.viewMode === "grid");
  }
  renderAdbExplorerEntries();
}

async function loadAdbDirectory(remotePath = "/sdcard") {
  if (!explorerState.serial) {
    renderAdbExplorerEmpty("No ready ADB device selected.");
    return;
  }

  explorerState.isLoading = true;
  explorerState.previewQueueToken++;
  const statusEl = document.getElementById("adbExplorerStatus");
  if (statusEl) statusEl.textContent = `Loading ${remotePath}...`;

  try {
    const res = await ipcRenderer.invoke("scrcpy:list-dir", {
      serial: explorerState.serial,
      remotePath,
    });

    if (res && res.success) {
      explorerState.currentPath = res.path || remotePath;
      explorerState.entries = res.entries || [];
      renderExplorerBreadcrumbs(explorerState.currentPath);
      updateShortcutActiveState(explorerState.currentPath);
      renderAdbExplorerEntries();
    } else {
      renderAdbExplorerEmpty(res?.error || `Could not open ${remotePath}`);
    }
  } catch (err) {
    renderAdbExplorerEmpty(err.message || "Error reading phone directory");
  } finally {
    explorerState.isLoading = false;
  }
}

function updateShortcutActiveState(currentPath) {
  document.querySelectorAll(".adb-shortcut-chip").forEach((chip) => {
    const p = chip.getAttribute("data-adb-path");
    chip.classList.toggle("active", p === currentPath);
  });
}

async function pullAdbItemToPc(remotePath, label) {
  if (!explorerState.serial || !remotePath) return;
  showToast(`⏳ Copying "${label}" to PC...`);
  try {
    const res = await ipcRenderer.invoke("scrcpy:pull-to-pc", {
      serial: explorerState.serial,
      remotePath,
      openFolder: true,
    });
    if (res && res.canceled) return;
    if (res && res.success) {
      showToast(`✅ Copied "${label}" to ${res.localDestDir}`);
    } else {
      showToast(`❌ ${res?.error || "Failed to copy from phone"}`);
    }
  } catch (err) {
    showToast(`❌ ${err.message || "Failed to copy from phone"}`);
  }
}

function getFilteredExplorerEntries() {
  const q = (explorerState.searchQuery || "").trim().toLowerCase();
  if (!q) return explorerState.entries;
  return explorerState.entries.filter((e) => e.name.toLowerCase().includes(q));
}

function getEntryIcon(entry) {
  if (entry.isDir) return "📁";
  if (entry.isImage) return "🖼️";
  if (entry.isVideo) return "🎬";
  if (entry.isAudio) return "🎵";
  if (entry.ext === ".apk") return "🤖";
  if (entry.ext === ".pdf") return "📕";
  if (entry.ext === ".zip" || entry.ext === ".rar" || entry.ext === ".7z") return "🗜️";
  return "📄";
}

function renderAdbExplorerEntries() {
  const contentEl = document.getElementById("adbExplorerContent");
  const statusEl = document.getElementById("adbExplorerStatus");
  if (!contentEl) return;

  const filtered = getFilteredExplorerEntries();
  const dirCount = filtered.filter((e) => e.isDir).length;
  const fileCount = filtered.length - dirCount;
  const imgCount = filtered.filter((e) => e.isImage).length;

  if (statusEl) {
    statusEl.textContent = `${explorerState.currentPath} • ${dirCount} folder(s), ${fileCount} file(s)${imgCount > 0 ? ` (${imgCount} image${imgCount !== 1 ? "s" : ""})` : ""}`;
  }

  contentEl.innerHTML = "";
  if (filtered.length === 0) {
    contentEl.innerHTML = `<div class="adb-explorer-empty">${
      explorerState.searchQuery ? "No matching files or folders." : "This folder is empty."
    }</div>`;
    return;
  }

  explorerState.lightboxImages = filtered.filter((e) => e.isImage);
  const previewTargets = [];

  for (const entry of filtered) {
    const item = document.createElement("div");
    item.className = `adb-explorer-item ${entry.isDir ? "is-dir" : "is-file"} ${entry.isImage ? "is-image" : ""}`;

    if (explorerState.viewMode === "grid") {
      item.innerHTML = `
        <div class="adb-grid-thumb" data-role="thumb">
          <span class="adb-grid-emoji">${getEntryIcon(entry)}</span>
        </div>
        <div class="adb-grid-meta">
          <div class="adb-grid-name" title="${escapeHtml(entry.name)}">${escapeHtml(entry.name)}</div>
          <div class="adb-grid-sub">${entry.isDir ? "Folder" : formatBytes(entry.size)}</div>
        </div>
        <button type="button" class="btn btn-secondary btn-xs adb-grid-pull-btn" title="Copy to PC">↓</button>
      `;

      if (entry.isImage) {
        const thumbEl = item.querySelector('[data-role="thumb"]');
        previewTargets.push({ entry, thumbEl });
      }
    } else {
      item.innerHTML = `
        <div class="adb-list-main">
          <span class="adb-list-icon">${getEntryIcon(entry)}</span>
          <span class="adb-list-name" title="${escapeHtml(entry.path)}">${escapeHtml(entry.name)}</span>
        </div>
        <div class="adb-list-meta">
          <span class="adb-list-size">${entry.isDir ? "Folder" : formatBytes(entry.size)}</span>
          <span class="adb-list-date">${escapeHtml(entry.modified || "")}</span>
        </div>
        <div class="adb-list-actions">
          ${
            entry.isImage
              ? `<button type="button" class="btn btn-secondary btn-xs" data-role="preview">👁️ View</button>`
              : ""
          }
          <button type="button" class="btn btn-secondary btn-xs" data-role="pull" title="Copy to PC">↓ Copy to PC</button>
        </div>
      `;
    }

    const openAction = () => {
      if (entry.isDir) {
        loadAdbDirectory(entry.path);
      } else if (entry.isImage) {
        openAdbLightbox(entry);
      } else {
        pullAdbItemToPc(entry.path, entry.name);
      }
    };

    item.addEventListener("dblclick", openAction);
    if (explorerState.viewMode === "grid") {
      const thumbEl = item.querySelector('[data-role="thumb"]');
      if (thumbEl) thumbEl.addEventListener("click", openAction);
    } else {
      const mainEl = item.querySelector(".adb-list-main");
      if (mainEl) mainEl.addEventListener("click", openAction);
    }

    const pullBtn = item.querySelector('[data-role="pull"], .adb-grid-pull-btn');
    if (pullBtn) {
      pullBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        pullAdbItemToPc(entry.path, entry.name);
      });
    }

    const previewBtn = item.querySelector('[data-role="preview"]');
    if (previewBtn) {
      previewBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openAdbLightbox(entry);
      });
    }

    contentEl.appendChild(item);
  }

  if (explorerState.viewMode === "grid" && previewTargets.length > 0) {
    loadGalleryThumbnails(previewTargets, explorerState.previewQueueToken);
  }
}

async function loadGalleryThumbnails(targets, token) {
  const concurrency = 3;
  let idx = 0;

  async function worker() {
    while (idx < targets.length) {
      if (token !== explorerState.previewQueueToken) return;
      const current = targets[idx++];
      try {
        const res = await ipcRenderer.invoke("scrcpy:get-preview", {
          serial: explorerState.serial,
          remotePath: current.entry.path,
        });
        if (token !== explorerState.previewQueueToken) return;
        if (res && res.success && res.fileUrl && current.thumbEl) {
          current.thumbEl.innerHTML = `<img src="${escapeHtml(res.fileUrl)}" alt="${escapeHtml(current.entry.name)}" loading="lazy" />`;
        }
      } catch (e) {
        // Keep fallback emoji icon on error
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, targets.length) }, () => worker());
  await Promise.all(workers);
}

async function openAdbLightbox(entry) {
  const overlay = document.getElementById("adbGalleryLightbox");
  const titleEl = document.getElementById("adbLightboxTitle");
  const imgEl = document.getElementById("adbLightboxImg");
  if (!overlay || !imgEl) return;

  const idx = explorerState.lightboxImages.findIndex((i) => i.path === entry.path);
  explorerState.lightboxIndex = idx >= 0 ? idx : 0;

  overlay.style.display = "flex";
  if (titleEl) titleEl.textContent = `Loading ${entry.name}...`;
  imgEl.src = "";

  const res = await ipcRenderer.invoke("scrcpy:get-preview", {
    serial: explorerState.serial,
    remotePath: entry.path,
  });
  if (res && res.success && res.fileUrl) {
    imgEl.src = res.fileUrl;
    if (titleEl) titleEl.textContent = `${entry.name} (${formatBytes(entry.size)})`;
  } else {
    if (titleEl) titleEl.textContent = `Failed to load ${entry.name}`;
    showToast(`❌ ${res?.error || "Could not load image preview"}`);
  }
}

function closeAdbLightbox() {
  const overlay = document.getElementById("adbGalleryLightbox");
  const imgEl = document.getElementById("adbLightboxImg");
  if (overlay) overlay.style.display = "none";
  if (imgEl) imgEl.src = "";
}

function stepAdbLightbox(delta) {
  const imgs = explorerState.lightboxImages;
  if (!imgs || imgs.length === 0) return;
  const nextIdx = (explorerState.lightboxIndex + delta + imgs.length) % imgs.length;
  openAdbLightbox(imgs[nextIdx]);
}

function initAdbFileExplorer() {
  const devSelect = document.getElementById("adbExplorerDeviceSelect");
  const upBtn = document.getElementById("adbExplorerUpBtn");
  const refreshBtn = document.getElementById("adbExplorerRefreshBtn");
  const viewListBtn = document.getElementById("adbExplorerViewListBtn");
  const viewGridBtn = document.getElementById("adbExplorerViewGridBtn");
  const searchInput = document.getElementById("adbExplorerSearchInput");
  const uploadBtn = document.getElementById("adbExplorerUploadBtn");
  const pullCurrentBtn = document.getElementById("adbExplorerPullCurrentBtn");
  const mkdirBtn = document.getElementById("adbExplorerMkdirBtn");
  const mkdirBar = document.getElementById("adbExplorerMkdirBar");
  const mkdirInput = document.getElementById("adbExplorerMkdirInput");
  const mkdirConfirmBtn = document.getElementById("adbExplorerMkdirConfirmBtn");
  const mkdirCancelBtn = document.getElementById("adbExplorerMkdirCancelBtn");

  if (devSelect) {
    devSelect.addEventListener("change", () => {
      explorerState.serial = devSelect.value;
      loadAdbDirectory(explorerState.currentPath || "/sdcard");
    });
  }

  if (upBtn) {
    upBtn.addEventListener("click", () => {
      const cur = explorerState.currentPath || "/sdcard";
      if (cur === "/") return;
      const parent = cur.split("/").slice(0, -1).join("/") || "/";
      loadAdbDirectory(parent);
    });
  }

  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      loadAdbDirectory(explorerState.currentPath || "/sdcard");
    });
  }

  if (viewListBtn) viewListBtn.addEventListener("click", () => setExplorerViewMode("list"));
  if (viewGridBtn) viewGridBtn.addEventListener("click", () => setExplorerViewMode("grid"));

  if (searchInput) {
    searchInput.addEventListener("input", () => {
      explorerState.searchQuery = searchInput.value || "";
      renderAdbExplorerEntries();
    });
  }

  document.querySelectorAll(".adb-shortcut-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const targetPath = chip.getAttribute("data-adb-path") || "/sdcard";
      const preferredView = chip.getAttribute("data-view-mode");
      if (preferredView) setExplorerViewMode(preferredView);
      loadAdbDirectory(targetPath);
    });
  });

  if (uploadBtn) {
    uploadBtn.addEventListener("click", async () => {
      if (!explorerState.serial) {
        showToast("⚠️ Connect a ready ADB device first.");
        return;
      }
      const ok = await sendFileToAdbDevice(
        explorerState.serial,
        explorerState.serial,
        explorerState.currentPath || "/sdcard/Download/LocalShare"
      );
      if (ok) loadAdbDirectory(explorerState.currentPath);
    });
  }

  if (pullCurrentBtn) {
    pullCurrentBtn.addEventListener("click", () => {
      if (!explorerState.serial) {
        showToast("⚠️ Connect a ready ADB device first.");
        return;
      }
      const cur = explorerState.currentPath || "/sdcard";
      const label = cur === "/" ? "phone-root" : cur.split("/").pop();
      pullAdbItemToPc(cur, label);
    });
  }

  if (mkdirBtn && mkdirBar) {
    mkdirBtn.addEventListener("click", () => {
      mkdirBar.style.display = mkdirBar.style.display === "none" ? "flex" : "none";
      if (mkdirBar.style.display === "flex" && mkdirInput) {
        mkdirInput.value = "";
        mkdirInput.focus();
      }
    });
  }

  if (mkdirCancelBtn && mkdirBar) {
    mkdirCancelBtn.addEventListener("click", () => {
      mkdirBar.style.display = "none";
    });
  }

  if (mkdirConfirmBtn && mkdirInput && mkdirBar) {
    mkdirConfirmBtn.addEventListener("click", async () => {
      const name = mkdirInput.value.trim().replace(/[\\/]/g, "");
      if (!name || !explorerState.serial) return;
      const base = explorerState.currentPath === "/" ? "" : explorerState.currentPath;
      const res = await ipcRenderer.invoke("scrcpy:mkdir", {
        serial: explorerState.serial,
        remotePath: `${base}/${name}`,
      });
      if (res && res.success) {
        mkdirBar.style.display = "none";
        showToast(`📁 Created folder "${name}"`);
        loadAdbDirectory(explorerState.currentPath);
      } else {
        showToast(`❌ ${res?.error || "Failed to create folder"}`);
      }
    });
  }

  // Lightbox controls
  const lbOverlay = document.getElementById("adbGalleryLightbox");
  const lbClose = document.getElementById("adbLightboxCloseBtn");
  const lbPrev = document.getElementById("adbLightboxPrevBtn");
  const lbNext = document.getElementById("adbLightboxNextBtn");
  const lbSave = document.getElementById("adbLightboxSaveBtn");

  if (lbClose) lbClose.addEventListener("click", closeAdbLightbox);
  if (lbPrev) lbPrev.addEventListener("click", () => stepAdbLightbox(-1));
  if (lbNext) lbNext.addEventListener("click", () => stepAdbLightbox(1));
  if (lbSave) {
    lbSave.addEventListener("click", () => {
      const current = explorerState.lightboxImages[explorerState.lightboxIndex];
      if (current) pullAdbItemToPc(current.path, current.name);
    });
  }
  if (lbOverlay) {
    lbOverlay.addEventListener("click", (e) => {
      if (e.target === lbOverlay) closeAdbLightbox();
    });
  }
}

module.exports = {
  checkScrcpyStatus,
  scanAdbDevices,
  renderAdbDevices,
  launchToolboxAction,
  captureScreenshotAction,
  runAdbCustomCommand,
  clearTerminalOutput,
  copyTerminalOutput,
  initMirror,
};
