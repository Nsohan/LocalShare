const { ipcRenderer, clipboard } = require("electron");

const summaryEl = document.getElementById("selectedFilesSummary");
const filesListEl = document.getElementById("selectedFilesList");
const webServerUrlEl = document.getElementById("webServerUrlLabel");
const shareToWebBtn = document.getElementById("shareToWebBtn");
const copyWebUrlBtn = document.getElementById("copyWebUrlBtn");
const devicesListEl = document.getElementById("connectedDevicesList");
const devicesCountEl = document.getElementById("devicesCountBadge");
const refreshBtn = document.getElementById("refreshTargetsBtn");
const closeBtn = document.getElementById("closeSendFilesModalBtn");
const cancelBtn = document.getElementById("cancelSendFilesBtn");
const openDashboardBtn = document.getElementById("openDashboardBtn");
const errBox = document.getElementById("sendFilesErrorAlert");
const errText = document.getElementById("sendFilesErrorText");

let state = {
  files: [],
  serverInfo: {},
  devices: [],
  adbDevices: [],
  webShared: false,
  busy: false,
};

function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let candidate = rawUrl.trim();
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

function applyTheme(theme) {
  document.body.setAttribute("data-theme", theme === "light" ? "light" : "dark");
}

function showError(message) {
  if (errText) errText.textContent = message;
  if (errBox) errBox.style.display = "flex";
}

function hideError() {
  if (errBox) errBox.style.display = "none";
}

function getFilePaths() {
  return (state.files || []).map((f) => f.path).filter(Boolean);
}

function renderFiles() {
  const files = Array.isArray(state.files) ? state.files : [];
  const totalBytes = files.reduce((sum, f) => sum + (Number(f.sizeBytes) || 0), 0);

  if (summaryEl) {
    if (files.length === 0) {
      summaryEl.textContent = "No files selected";
    } else if (files.length === 1) {
      summaryEl.textContent = `${files[0].name} (${files[0].size || formatBytes(totalBytes)})`;
    } else {
      summaryEl.textContent = `${files.length} files selected (${formatBytes(totalBytes)})`;
    }
  }

  if (filesListEl) {
    filesListEl.innerHTML = "";
    files.slice(0, 6).forEach((f) => {
      const chip = document.createElement("span");
      chip.className = "selected-file-chip";
      chip.title = f.path || f.name || "";
      chip.innerHTML = `
        <span class="file-chip-name">${escapeHtml(f.name)}</span>
        <span class="file-chip-size">${escapeHtml(f.size || "")}</span>
      `;
      filesListEl.appendChild(chip);
    });
    if (files.length > 6) {
      const more = document.createElement("span");
      more.className = "selected-file-chip";
      more.textContent = `+${files.length - 6} more`;
      filesListEl.appendChild(more);
    }
  }
}

function renderWebTarget() {
  const ip = state.serverInfo?.ip || "localhost";
  const port = state.serverInfo?.port || 4000;
  const url = state.serverInfo?.url || `http://${ip}:${port}`;

  if (webServerUrlEl) {
    webServerUrlEl.textContent = state.webShared
      ? `Shared • Download at ${url}`
      : url;
  }

  if (shareToWebBtn) {
    shareToWebBtn.disabled = state.busy || getFilePaths().length === 0;
    if (state.webShared) {
      shareToWebBtn.textContent = "✓ Shared";
      shareToWebBtn.className = "btn btn-sm btn-success-flat";
    } else {
      shareToWebBtn.textContent = "Share";
      shareToWebBtn.className = "btn btn-sm btn-primary";
    }
  }

  if (copyWebUrlBtn) {
    copyWebUrlBtn.style.display = state.webShared ? "inline-flex" : "none";
  }
}

function buildUnifiedDeviceEntries() {
  const wifiList = (Array.isArray(state.devices) ? state.devices : []).map((d) => {
    const isOnline = d.status === "online" || d.status === "connected";
    const isChecking = d.status === "checking";
    const safeUrl = sanitizeHttpUrl(d.url);
    const details = [];
    if (isOnline) details.push("Online");
    else if (isChecking) details.push("Checking...");
    else details.push("Offline");

    if (typeof d.battery === "number") details.push(`${d.battery}%`);
    if (d.mode) details.push(d.mode);
    if (d.ip) details.push(d.ip);

    return {
      kind: "wifi",
      sortRank: isOnline ? 0 : isChecking ? 2 : 4,
      ready: isOnline && Boolean(safeUrl),
      statusClass: isOnline ? "online" : isChecking ? "checking" : "offline",
      name: d.name || d.model || "Mobile Device",
      badgeText: "Wi-Fi",
      badgeClass: "wifi",
      subtitle: details.join(" • "),
      deviceUrl: safeUrl,
      raw: d,
    };
  });

  const adbList = (Array.isArray(state.adbDevices) ? state.adbDevices : []).map((a) => {
    const isReady = a.state === "device";
    const isUnauthorized = a.state === "unauthorized";
    const badgeText = a.isWireless ? "ADB Wi-Fi" : "ADB USB";
    const statusLabel = isReady
      ? "Connected"
      : isUnauthorized
        ? "Unauthorized (Allow USB debugging)"
        : a.state || "Offline";

    return {
      kind: "adb",
      sortRank: isReady ? 1 : 3,
      ready: isReady,
      statusClass: isReady ? "online" : isUnauthorized ? "checking" : "offline",
      name: a.model || "Android Device",
      badgeText,
      badgeClass: "adb",
      subtitle: `${statusLabel} • ${a.serial}`,
      serial: a.serial,
      raw: a,
    };
  });

  return [...wifiList, ...adbList].sort((a, b) => a.sortRank - b.sortRank);
}

function renderDevices() {
  if (!devicesListEl) return;

  const entries = buildUnifiedDeviceEntries();
  if (devicesCountEl) {
    const readyCount = entries.filter((e) => e.ready).length;
    devicesCountEl.textContent =
      readyCount > 0 ? `${readyCount} ready` : String(entries.length);
  }

  devicesListEl.innerHTML = "";

  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-devices-note";
    empty.innerHTML =
      "No paired Wi-Fi or connected ADB devices found.<br/>You can still <strong>Share on Web</strong> above, or pair a device in the Dashboard.";
    devicesListEl.appendChild(empty);
    return;
  }

  entries.forEach((entry) => {
    const row = document.createElement("div");
    row.className = `target-row ${entry.ready ? "is-ready" : "is-muted"}`;

    const iconSvg =
      entry.kind === "adb"
        ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
             <path d="M12 2v6"></path>
             <path d="M8 5l4 3 4-3"></path>
             <rect x="6" y="8" width="12" height="14" rx="2"></rect>
             <line x1="12" y1="18" x2="12.01" y2="18"></line>
           </svg>`
        : `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
             <rect x="5" y="2" width="14" height="20" rx="2" ry="2"></rect>
             <line x1="12" y1="18" x2="12.01" y2="18"></line>
           </svg>`;

    row.innerHTML = `
      <div class="target-icon ${entry.kind === "adb" ? "adb" : ""}">
        ${iconSvg}
      </div>
      <div class="target-meta">
        <div class="target-name-row">
          <span class="target-name" title="${escapeHtml(entry.name)}">${escapeHtml(entry.name)}</span>
          <span class="transport-badge ${entry.badgeClass}">${escapeHtml(entry.badgeText)}</span>
        </div>
        <span class="target-sub" title="${escapeHtml(entry.subtitle)}">
          <span class="status-dot-inline ${entry.statusClass}"></span>
          <span>${escapeHtml(entry.subtitle)}</span>
        </span>
      </div>
      <div class="target-actions">
        <button
          type="button"
          class="btn btn-sm ${entry.ready ? "btn-primary" : "btn-secondary"}"
          data-action="send"
          ${!entry.ready || state.busy || getFilePaths().length === 0 ? "disabled" : ""}
        >
          Send
        </button>
      </div>
    `;

    const sendBtn = row.querySelector('[data-action="send"]');
    if (sendBtn && entry.ready) {
      sendBtn.addEventListener("click", () => handleSendToEntry(entry, sendBtn));
    }

    devicesListEl.appendChild(row);
  });
}

function renderAll() {
  renderFiles();
  renderWebTarget();
  renderDevices();
}

function setBusy(busy) {
  state.busy = busy;
  if (refreshBtn) refreshBtn.disabled = busy;
  renderWebTarget();
  renderDevices();
}

async function handleShareToWeb() {
  const filePaths = getFilePaths();
  if (state.busy || filePaths.length === 0) return;

  hideError();
  setBusy(true);
  if (shareToWebBtn) shareToWebBtn.textContent = "Sharing...";

  try {
    const res = await ipcRenderer.invoke("send-files-modal:share-web", {
      filePaths,
    });
    if (res && res.success) {
      state.webShared = true;
      if (res.serverInfo) state.serverInfo = res.serverInfo;
    } else {
      showError(res?.error || "Failed to share files on Web Server.");
    }
  } catch (err) {
    showError(err?.message || "Failed to share files on Web Server.");
  } finally {
    setBusy(false);
  }
}

async function handleSendToEntry(entry, buttonEl) {
  const filePaths = getFilePaths();
  if (state.busy || filePaths.length === 0) return;

  hideError();
  setBusy(true);
  if (buttonEl) buttonEl.textContent = "Sending...";

  try {
    const channel =
      entry.kind === "adb"
        ? "send-files-modal:send-adb"
        : "send-files-modal:send-device";
    const payload =
      entry.kind === "adb"
        ? { serial: entry.serial, deviceName: entry.name, filePaths }
        : { deviceUrl: entry.deviceUrl, deviceName: entry.name, filePaths };

    const res = await ipcRenderer.invoke(channel, payload);
    if (res && res.success) {
      window.close();
      return;
    }
    showError(res?.error || `Failed to send to ${entry.name}`);
  } catch (err) {
    showError(err?.message || `Failed to send to ${entry.name}`);
  } finally {
    setBusy(false);
  }
}

async function handleRefreshTargets() {
  if (state.busy) return;
  hideError();
  const icon = refreshBtn?.querySelector("svg");
  if (icon) icon.classList.add("spin-icon");
  if (refreshBtn) refreshBtn.disabled = true;

  try {
    const res = await ipcRenderer.invoke("send-files-modal:refresh");
    if (res) {
      if (Array.isArray(res.devices)) state.devices = res.devices;
      if (Array.isArray(res.adbDevices)) state.adbDevices = res.adbDevices;
      if (res.serverInfo) state.serverInfo = res.serverInfo;
      renderAll();
    }
  } catch (err) {
    showError(err?.message || "Failed to refresh devices.");
  } finally {
    if (icon) icon.classList.remove("spin-icon");
    if (refreshBtn) refreshBtn.disabled = state.busy;
  }
}

ipcRenderer.on("send-files-modal:init", (_event, payload = {}) => {
  state.files = Array.isArray(payload.files) ? payload.files : [];
  state.serverInfo = payload.serverInfo || {};
  state.devices = Array.isArray(payload.devices) ? payload.devices : [];
  state.adbDevices = Array.isArray(payload.adbDevices) ? payload.adbDevices : [];
  state.webShared = false;
  state.busy = false;

  applyTheme(payload.theme);
  hideError();
  renderAll();
});

ipcRenderer.on("devices:status-updated", (_event, payload = {}) => {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.devices)
      ? payload.devices
      : null;
  if (list) {
    state.devices = list;
    if (payload?.serverInfo) {
      state.serverInfo = { ...state.serverInfo, ...payload.serverInfo };
    }
    renderWebTarget();
    renderDevices();
  }
});

if (shareToWebBtn) shareToWebBtn.addEventListener("click", handleShareToWeb);

if (copyWebUrlBtn) {
  copyWebUrlBtn.addEventListener("click", () => {
    const ip = state.serverInfo?.ip || "localhost";
    const port = state.serverInfo?.port || 4000;
    const url = state.serverInfo?.url || `http://${ip}:${port}`;
    clipboard.writeText(url);
    copyWebUrlBtn.textContent = "Copied!";
    setTimeout(() => {
      if (copyWebUrlBtn) copyWebUrlBtn.textContent = "Copy URL";
    }, 1500);
  });
}

if (refreshBtn) refreshBtn.addEventListener("click", handleRefreshTargets);
if (closeBtn) closeBtn.addEventListener("click", () => window.close());
if (cancelBtn) cancelBtn.addEventListener("click", () => window.close());

if (openDashboardBtn) {
  openDashboardBtn.addEventListener("click", async () => {
    await ipcRenderer.invoke("send-files-modal:open-dashboard", {
      tab: state.webShared ? "files" : "devices",
    });
    window.close();
  });
}

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !state.busy) {
    window.close();
  }
});
