/**
 * Standalone floating Send with LocalShare modal window launched from Explorer SendTo
 */
const { BrowserWindow, screen, nativeTheme } = require("electron");
const path = require("path");
const logger = require("../../config/logger");
const { getAppIconPath, getAppNativeImage } = require("../utils");

let sendFilesModalWindow = null;

function resolveTheme(theme) {
  if (theme === "light") return "light";
  if (theme === "dark") return "dark";
  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

function getCenteredBounds(winWidth, winHeight) {
  const cursorPoint = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursorPoint);
  const workArea = display?.workArea || { x: 0, y: 0, width: 1280, height: 800 };
  return {
    x: Math.round(workArea.x + (workArea.width - winWidth) / 2),
    y: Math.round(workArea.y + (workArea.height - winHeight) / 2),
  };
}

/**
 * Open or focus the standalone Send with LocalShare modal window without showing the dashboard
 */
function showSendFilesModalWindow({
  files = [],
  serverInfo = {},
  devices = [],
  adbDevices = [],
  theme = "dark",
} = {}) {
  const resolvedTheme = resolveTheme(theme);
  const initPayload = {
    files: Array.isArray(files) ? files : [],
    serverInfo: serverInfo || {},
    devices: Array.isArray(devices) ? devices : [],
    adbDevices: Array.isArray(adbDevices) ? adbDevices : [],
    theme: resolvedTheme,
  };

  try {
    if (sendFilesModalWindow && !sendFilesModalWindow.isDestroyed()) {
      const bounds = sendFilesModalWindow.getBounds();
      const { x, y } = getCenteredBounds(bounds.width, bounds.height);
      sendFilesModalWindow.setPosition(x, y);
      sendFilesModalWindow.webContents.send("send-files-modal:init", initPayload);
      if (sendFilesModalWindow.isMinimized()) sendFilesModalWindow.restore();
      sendFilesModalWindow.show();
      sendFilesModalWindow.focus();
      return sendFilesModalWindow;
    }

    const winWidth = 520;
    const winHeight = 560;
    const { x, y } = getCenteredBounds(winWidth, winHeight);
    const appIcon = getAppNativeImage() || getAppIconPath();

    sendFilesModalWindow = new BrowserWindow({
      width: winWidth,
      height: winHeight,
      x,
      y,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: false,
      alwaysOnTop: true,
      title: "Send with LocalShare",
      icon: appIcon,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
      },
    });

    sendFilesModalWindow.setAlwaysOnTop(true, "pop-up-menu");

    const pagePath = path.join(
      __dirname,
      "../../pages/send-files-modal/index.html"
    );
    sendFilesModalWindow.loadFile(pagePath);

    sendFilesModalWindow.webContents.once("did-finish-load", () => {
      if (sendFilesModalWindow && !sendFilesModalWindow.isDestroyed()) {
        sendFilesModalWindow.webContents.send("send-files-modal:init", initPayload);
      }
    });

    sendFilesModalWindow.once("ready-to-show", () => {
      if (sendFilesModalWindow && !sendFilesModalWindow.isDestroyed()) {
        sendFilesModalWindow.show();
        sendFilesModalWindow.focus();
      }
    });

    sendFilesModalWindow.on("closed", () => {
      sendFilesModalWindow = null;
    });

    return sendFilesModalWindow;
  } catch (err) {
    logger.error("Failed to open standalone Send Files modal window:", err);
    return null;
  }
}

function getSendFilesModalWindow() {
  return sendFilesModalWindow;
}

function closeSendFilesModalWindow() {
  if (sendFilesModalWindow && !sendFilesModalWindow.isDestroyed()) {
    sendFilesModalWindow.close();
  }
  sendFilesModalWindow = null;
}

module.exports = {
  showSendFilesModalWindow,
  getSendFilesModalWindow,
  closeSendFilesModalWindow,
};
