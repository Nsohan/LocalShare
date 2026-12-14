# LocalShare v1.3.5

## What's New

### ADB Quick Actions & Phone File Explorer / Gallery
- **ADB Device Quick Actions**: Added **Send File**, **Send Clipboard**, and **Write Text** actions to ADB device cards in **ADB Devices** and the System Tray **ADB Devices** submenu.
- **Phone File Explorer & Gallery**: Browse Android `/sdcard` folders, quick-jump to **Gallery (DCIM/Camera)**, **Pictures**, **Downloads**, **Documents**, and **Movies**, toggle between **List** and **Gallery Grid** views with lazy image thumbnails and a full-size **Lightbox** preview, upload files directly to the active phone folder, and **Copy Folder / File to PC** recursively via `adb pull`.

### Phone Notification Listener API
- **REST Endpoints (`POST /api/notifications`, `POST /api/notify`, `GET /api/notifications`)**: Push phone notifications with `icon` (base64 PNG/JPG/WebP), `title`, `subtitle`, `text`, `deviceName`, and `packageName`.
- **Windows Toast with App Icon**: Decodes single-line and multi-line base64 app icons into cached PNGs so Windows desktop notifications display the source app's icon.
- **Live Phone Notifications Feed**: Added the `/api/notifications` card, **Send Test** button, and a live notification feed in **API Explorer**.

### Reliability Fixes
- **Automatic Port Fallback on `EACCES`**: When Windows reserves the configured port (e.g. `4000` in an excluded TCP port range), LocalShare automatically falls back to an available port (`5199`) and syncs the active port to the Dashboard and Tray.
