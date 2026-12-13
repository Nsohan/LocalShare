const { clipboard, ipcRenderer } = require("electron");
const { currentState, showToast } = require("./state");

let phoneNotifications = [];

function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeNotificationIcon(rawIcon) {
  if (typeof rawIcon !== "string" || !rawIcon.trim()) return "";
  const trimmed = rawIcon.trim();
  if (/^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);base64,[a-zA-Z0-9+/=\s]+$/i.test(trimmed)) {
    return trimmed;
  }
  if (/^[a-zA-Z0-9+/=]{32,}$/.test(trimmed)) {
    return `data:image/png;base64,${trimmed}`;
  }
  return "";
}

function formatNotifTime(isoString) {
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return "Just now";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function renderNotificationFeed() {
  const listEl = document.getElementById("notifFeedList");
  const badgeEl = document.getElementById("notifFeedCountBadge");
  if (!listEl) return;

  if (badgeEl) {
    badgeEl.textContent = `${phoneNotifications.length} Received`;
  }

  if (phoneNotifications.length === 0) {
    listEl.innerHTML = `
      <div class="notif-feed-empty" id="notifFeedEmpty">
        No phone notifications received yet. Send a POST request to <code>/api/notifications</code> or click <strong>Send Test</strong> above.
      </div>
    `;
    return;
  }

  listEl.innerHTML = "";
  for (const item of phoneNotifications) {
    const card = document.createElement("div");
    card.className = "notif-item-card";

    const safeIconSrc = sanitizeNotificationIcon(item.icon);
    const iconHtml = safeIconSrc
      ? `<img src="${escapeHtml(safeIconSrc)}" alt="App Icon" class="notif-app-icon-img" />`
      : `<div class="notif-app-icon-fallback">🔔</div>`;

    card.innerHTML = `
      <div class="notif-item-icon">${iconHtml}</div>
      <div class="notif-item-body">
        <div class="notif-item-top">
          <span class="notif-item-title">${escapeHtml(item.title || "Notification")}</span>
          ${item.subtitle ? `<span class="notif-item-subtitle">${escapeHtml(item.subtitle)}</span>` : ""}
          <span class="notif-device-badge">${escapeHtml(item.deviceName || "Phone")}</span>
          <span class="notif-item-time">${escapeHtml(formatNotifTime(item.receivedAt))}</span>
        </div>
        ${item.text ? `<div class="notif-item-text">${escapeHtml(item.text)}</div>` : ""}
      </div>
      <div class="notif-item-actions">
        <button type="button" class="btn btn-secondary btn-sm notif-copy-btn" title="Copy notification text">Copy</button>
      </div>
    `;

    const copyBtn = card.querySelector(".notif-copy-btn");
    if (copyBtn) {
      copyBtn.addEventListener("click", () => {
        const content = [item.title, item.subtitle, item.text].filter(Boolean).join(" — ");
        clipboard.writeText(content);
        showToast("Notification text copied!");
      });
    }

    listEl.appendChild(card);
  }
}

async function loadNotificationHistory() {
  try {
    const history = await ipcRenderer.invoke("notifications:get-history");
    phoneNotifications = Array.isArray(history) ? history : [];
    renderNotificationFeed();
  } catch (err) {
    console.debug("Could not load notification history:", err.message);
  }
}

function syncDirectPasteUI(enabled) {
  const toggle = document.getElementById("apiDirectPasteToggle");
  const desc = document.getElementById("apiClipboardDesc");
  if (toggle) {
    toggle.checked = !!enabled;
  }
  if (desc) {
    desc.innerHTML = enabled
      ? '<span class="paste-status-on">Direct Paste: ON</span>'
      : '<span class="paste-status-off">Direct Paste: OFF (Ctrl+V)</span>';
  }
}

function updateApiTokens() {
  const apiHostTokens = document.querySelectorAll(".api-host-token");
  const { serverInfo, config } = currentState;
  const hostString = `${serverInfo.ip}:${serverInfo.port}`;

  apiHostTokens.forEach((token) => {
    token.textContent = hostString;
  });

  if (config) {
    syncDirectPasteUI(config.directPaste);
  }
}

function initApi() {
  const apiCodeBlocks = document.querySelectorAll(".api-code-block");
  apiCodeBlocks.forEach((block) => {
    block.style.cursor = "pointer";
    block.setAttribute("title", "Click to copy curl command");
    block.addEventListener("click", () => {
      const codeText = block.innerText.trim();
      clipboard.writeText(codeText);
      showToast("cURL command copied to clipboard!");
    });
  });

  const apiDirectPasteToggle = document.getElementById("apiDirectPasteToggle");
  if (apiDirectPasteToggle) {
    apiDirectPasteToggle.addEventListener("change", () => {
      const isChecked = apiDirectPasteToggle.checked;
      syncDirectPasteUI(isChecked);
      ipcRenderer.send("settings:update-direct-paste", isChecked);
      showToast(
        isChecked
          ? "Direct paste enabled - incoming text will paste automatically"
          : "Direct paste disabled - press Ctrl+V to paste"
      );
    });
  }

  const apiTestNotificationBtn = document.getElementById("apiTestNotificationBtn");
  if (apiTestNotificationBtn) {
    apiTestNotificationBtn.addEventListener("click", async () => {
      try {
        await ipcRenderer.invoke("notifications:test");
        showToast("🔔 Sent test phone notification!");
      } catch (err) {
        showToast(`❌ ${err.message || "Failed to send test notification"}`);
      }
    });
  }

  const notifFeedClearBtn = document.getElementById("notifFeedClearBtn");
  if (notifFeedClearBtn) {
    notifFeedClearBtn.addEventListener("click", async () => {
      await ipcRenderer.invoke("notifications:clear-history");
      phoneNotifications = [];
      renderNotificationFeed();
      showToast("Cleared notification feed");
    });
  }

  ipcRenderer.on("dashboard:phone-notification", (_event, item) => {
    if (!item) return;
    phoneNotifications.unshift(item);
    if (phoneNotifications.length > 50) phoneNotifications.length = 50;
    renderNotificationFeed();
  });

  updateApiTokens();
  loadNotificationHistory();
}

module.exports = {
  updateApiTokens,
  syncDirectPasteUI,
  initApi,
};
