# 🚀 LocalShare v1.3.0 — Unified Send Popup, Direct ADB Push & Direct Paste

Welcome to **LocalShare v1.3.0**! This release introduces the standalone floating **Send with LocalShare** popup for Windows Explorer, **direct ADB file pushing** (`USB` & `Wireless ADB`), **Direct Paste** (`Ctrl+V` at your active cursor), a **plain-text `/api/clipboard` mode**, and Windows installer reliability improvements.

---

### 🌟 What's New in v1.3.0

#### 📤 Unified "Send with LocalShare" Floating Popup
- **Explorer Right-Click Picker**: Using **Send to &rarr; Send with LocalShare** (or launching with file arguments) now opens a compact, always-on-top floating popup instead of forcing the full dashboard open.
- **Share on Web**: Add selected files to the LocalShare HTTP server (`http://<ip>:<port>`) with one click and copy the server URL right from the popup.
- **Send to Paired Wi-Fi Devices**: Push files directly to any online paired phone (`POST /files`) with live battery, ringer mode, and connection status updates.
- **Send to Connected ADB Devices**: Lists all connected **ADB USB** and **ADB Wi-Fi** devices (including unauthorized device hints) with one-click **`adb push`** into `/sdcard/Download/LocalShare` and automatic Android MediaScanner refresh.
- **Live Rescan & Theme Sync**: Refresh Wi-Fi and ADB targets on demand from the popup header, with automatic dark/light theme support.

#### 📋 Direct Paste & Plain-Text Clipboard API
- **Direct Paste (`directPaste`)**: Automatically simulates `Ctrl+V` at your active Windows cursor when text arrives from your phone (powered by `bin/paste.vbs` with a hidden PowerShell fallback).
- **Dashboard Toggles**: Quickly toggle **Direct Paste** from both the Dashboard **API** view and **Settings**.
- **Plain-Text `/api/clipboard`**: Accepts raw plain-text request bodies and returns direct plain-text responses (with `?format=json` still available when structured JSON is needed).
- **Web Client Fix**: Updated the mobile web interface to send plain-text clipboard payloads cleanly without JSON parsing errors.

#### 🛠️ Installer & Stability Improvements
- **NSIS Running-App Detection**: Added `customCheckAppRunning` and a tray-exit check on uninstall in `installer.nsh` for smoother upgrades and clean removals.
- **Lifecycle Cleanup**: Properly tears down the floating Send popup window on app exit.

---

### ✨ Core Features

- **⚡ Lightning-Fast LAN Sharing**: Transfer files across devices with zero cloud dependency and maximum local network speed.
- **📱 Zero-Install Mobile Web Client**: Upload and download files from any smartphone browser without installing an app.
- **🪞 Android Screen Mirroring**: Control and mirror Android devices via ADB/Scrcpy with an interactive terminal and quick presets.
- **🔐 Confirm-on-Phone Pairing & Discovery**: Subnet `/alive` scanning, PIN verification, and live device telemetry.
- **📷 Instant QR Code Connect**: Quick onboarding by scanning the high-resolution QR code.
- **🪟 Windows Explorer Integration**: Right-click &rarr; **Send to** &rarr; **Send with LocalShare** popup for Web, Wi-Fi, or ADB transfers.
- **📌 System Tray Utility**: Quick per-device actions (**Send Clipboard**, **Write Text...**, **Send File...**) from the taskbar.

---

### 📦 Installation

1. Download **`LocalShare-Setup-v1.3.0.exe`** (or **`LocalShare-Setup.exe`**) from the Assets below.
2. Run the installer on Windows 10 / 11.
3. Launch **LocalShare** and enjoy high-speed local file sharing and phone control!

---

### 🔒 Privacy & Security

- All transfers, auto-discovery scans, ADB commands, and PhoneServer calls operate strictly over your **local Wi-Fi / LAN or USB connection**.
- **100% private**: No external cloud servers, no remote tracking, and no third-party data collection.

---

### 💬 Feedback & Community

Found an issue or want to request a feature?
- **Issues**: [GitHub Issues](https://github.com/Nsohan/LocalShare/issues)
- **Repository**: [Nsohan/LocalShare](https://github.com/Nsohan/LocalShare)
