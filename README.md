# Local Image Compress

Compress PNG and JPEG files directly in your Obsidian vault on desktop and mobile, without cloud services or APIs. Reduce the disk space used by images by 30–70% without sacrificing quality.

On phones and tablets the plugin runs with mobile-safe limits: a single compression worker and inputs up to 25 MB / 50 megapixels; larger files are skipped with a clear reason. Opening backup folders in the system file manager stays desktop-only.

Read in your language: [English](https://github.com/Haperone/local-image-compress/blob/main/README.md) • [العربية](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ar.md) • [Deutsch](https://github.com/Haperone/local-image-compress/blob/main/assets/README.de.md) • [Español](https://github.com/Haperone/local-image-compress/blob/main/assets/README.es.md) • [فارسی](https://github.com/Haperone/local-image-compress/blob/main/assets/README.fa.md) • [Français](https://github.com/Haperone/local-image-compress/blob/main/assets/README.fr.md) • [Bahasa Indonesia](https://github.com/Haperone/local-image-compress/blob/main/assets/README.id.md) • [Italiano](https://github.com/Haperone/local-image-compress/blob/main/assets/README.it.md) • [Nederlands](https://github.com/Haperone/local-image-compress/blob/main/assets/README.nl.md) • [Polski](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pl.md) • [Português](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pt.md) • [Português (Brasil)](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pt-br.md) • [Русский](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ru.md) • [ไทย](https://github.com/Haperone/local-image-compress/blob/main/assets/README.th.md) • [Türkçe](https://github.com/Haperone/local-image-compress/blob/main/assets/README.tr.md) • [Українська](https://github.com/Haperone/local-image-compress/blob/main/assets/README.uk.md) • [Tiếng Việt](https://github.com/Haperone/local-image-compress/blob/main/assets/README.vi.md) • [日本語](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ja.md) • [한국어](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ko.md) • [中文简体](https://github.com/Haperone/local-image-compress/blob/main/assets/README.zh-cn.md) • [中文繁體](https://github.com/Haperone/local-image-compress/blob/main/assets/README.zh-tw.md)

![Local Image Compress features](https://raw.githubusercontent.com/Haperone/local-image-compress/main/assets/Features.gif)

### Table of contents
- [Features](#features)
- [Supported formats](#supported-formats)
- [Settings](#settings)
- [How it works](#how-it-works)
- [Data storage and backups](#data-storage-and-backups)
- [Automation](#automation)
- [Interaction with Paste Image Rename](#interaction-with-paste-image-rename)
- [Privacy and external behavior](#privacy-and-external-behavior)
- [Tips](#tips)
- [FAQ](#faq)
- [License](#license)

### Features
- **Local compression**: PNG and JPEG images are compressed locally.
- **Commands**:
  - **Compress all images in note**: Processes images referenced or used in the active note.
  - **Compress all images in folder**: Lets you select a folder and compresses all supported images inside it, excluding the output folder.
  - **Compress all images in vault**: Scans the entire vault, excluding the output folder.
  - **Move compressed files**: Moves compressed results to the original file locations. Before moving, it creates backups of both the original and compressed versions.
- **Automation**:
  - Automatically compress new files when they are added
  - Background compression after user inactivity when the number of uncompressed images in the vault reaches the threshold.
- **UI and convenience**:
  - Context menu for files and folders
  - Space savings indicator with a detailed tooltip
  - Status bar progress indicator
- **Safety and reliability**:
  - Cache of processed files with cache backups
  - Backups created before moving compressed files, with automatic deletion.

### Supported formats
- PNG (`imagequant` WASM pipeline)
- JPEG/JPG (`mozjpeg` WASM pipeline)

WebP, GIF, BMP, HEIC/HEIF, and AVIF are intentionally skipped in this release because the plugin does not include encoders for those formats.

### Settings

| Setting | Description | Type/range | Default |
|---|---|---|---|
| PNG quality (min-max) | Quality range for lossy PNG quantization | 1-100 (e.g. `65-80`) | `65-80` |
| JPEG quality | JPEG compression quality | 1-95 | `85` |
| Allowed roots | Relative paths where compression is allowed. Empty = entire vault | list of strings | empty |
| Output folder | Folder where compressed files are saved | string | `Compressed` |
| Save resources | Compress one image at a time and limit parallel file checks. Image quality stays the same. | boolean | `false` |
| Auto-compress new files | Compress new images when they are added | boolean | `false` |
| Background compression | Compress in the background when inactive | boolean | `true` |
| Background threshold | Number of uncompressed images required to start background compression automatically | 10-1000 | `50` |
| Inactivity threshold | Minutes without user activity before background compression starts | 1-60 minutes | `2` |
| Auto backup retention | Automatically delete old pre-move backups | boolean | `false` |
| Keep backups, days | Delete move backups older than N days when automatic retention is enabled | 1-365 | `30` |
| Auto-move compressed files | Move compressed files back to the original image locations on startup, replacing the originals | boolean | `false` |
| Auto-move threshold | Number of compressed files ready to move that triggers auto-move | 1-1000 | `50` |


### How it works
1. Compressed files are saved in the `Compressed` folder while preserving the original path structure.
2. The cache records processed files and their original sizes to prevent repeated compression and calculate savings correctly.
3. “Move compressed files” moves files from `Compressed` back to their original locations when the original is inside an allowed root. A backup is created before moving.

Before a manual batch starts, review the estimated savings. You can pause, resume or cancel the queue. In settings, see why files were skipped in the last batch of this session and compare savings by folder and format.

Before a manual move, check which files will be replaced and how much space the backup needs. You can check history without modifying it and compare a backup with the current history before confirming a restore.

Minimum sizes for compression: very small files are usually skipped (`<5KB` for PNG and `<10KB` for JPEG).

Platform safety limits are explicit: desktop accepts inputs up to `100 MB / 100 MP`; mobile accepts up to `25 MB / 50 MP` and uses one compression worker. Larger inputs are skipped before full processing.

### Data storage and backups
- **Primary cache:** stored in the plugin folder.
- **Cache backups:** stored in `Vault/.local-image-compress/backups/cache/`; up to 50 files are kept.
- **Image backups:** stored in `Vault/.local-image-compress/backups/originals/`; created before the originals are replaced.
- **Cache restore (`restore parity`):** cache backups can be restored on desktop and mobile. Only opening the backup folder in the system file manager is desktop-only.
- **Migration recovery (`durable migration journal`):** before legacy data is quarantined, the plugin writes recovery metadata; startup reconciles interrupted migrations without silently deleting conflicting bytes.

### Automation
- Enabling “Background compression” makes two sliders available:
  - Background compression threshold: 10–1000 images, default 50.
  - Inactivity threshold: 1–60 minutes, default 2.
- Enabling “Keep backups, days” shows the retention-period slider.
- Enabling “Auto-move compressed files” shows the file-count threshold. On startup, moving begins when the number of files in `Compressed` meets or exceeds the threshold.

### Interaction with Paste Image Rename

This plugin temporarily disables the third-party plugin `obsidian-paste-image-rename` while compressing or moving files. This protection cannot be turned off because mapping compressed output to its original depends on newly created files not being renamed by another plugin.

<details>
<summary>Why this protection is needed</summary>

Why it is needed:

- Paste Image Rename registers a `vault.on("create")` handler that fires for every image added to the vault within about one second of creation. It always acts on files whose name starts with `Pasted image `, and on all other images when its "Handle all attachments" option is enabled.
- When this plugin writes compressed copies to the output folder, those new files trigger that handler. With an active Markdown view, Paste Image Rename either renames the newly written output, breaking the compressed-to-original mapping used by the move operation, or shows a rename dialog for every file. Without an active Markdown view, it shows an `Error: No active file found` notice for every created file, flooding the interface with errors during batch processing.
- Obsidian has no public API that lets one plugin ask another to pause, so temporarily disabling this one plugin is the only reliable solution.

How this is handled safely:

- Only the known plugin ID `obsidian-paste-image-rename` is affected, and only during compression or move operations.
- The plugin is restored afterward, with retries when needed, unless its state changes externally. The guard records whether it disabled the plugin and does not attempt to restore it after such a change.
- Enabling or disabling the plugin uses Obsidian's internal `app.plugins` API because no public equivalent exists. Calls are guarded by feature detection, and errors are handled gracefully.

</details>

### Privacy and external behavior

- **Network**: the plugin makes no runtime network requests. PNG/JPEG codecs are bundled in `main.js`; images are not uploaded.
- **Telemetry and ads**: no analytics, telemetry, crash reporting, tracking, dynamic ads, or self-update mechanism is included.
- **Accounts and payments**: no account, subscription, license key, or payment is required. The optional Buy Me a Coffee, Ko-fi, and Telegram support links in settings open external pages only when clicked.
- **Vault files**: the plugin reads supported images selected by commands, automation, or allowed roots. It writes compressed output to the configured vault-relative folder and replaces originals only through the documented move or auto-move workflow after creating backups.
- **Local state**: cache data is stored in the plugin folder. Cache and move backups are stored under `Vault/.local-image-compress/backups/`.
- **External files**: plugin-managed data stays inside the current vault. The “Open folder” actions only ask the operating system to reveal documented backup folders; they do not transmit data.
- **Other plugins**: `obsidian-paste-image-rename` may be temporarily disabled during compression or move operations, as described above, and is then restored with ownership checks.

### Tips
- Reasonable quality ranges: PNG `65-80`, JPEG `75-90`.
- Configure “Allowed roots” if you want to compress only in specific folders, such as `files/` or `images/`.
- Use background compression when the vault contains many uncompressed images.

### FAQ
**The plugin reports that the WebAssembly modules failed to initialize.**
Reload the plugin. If the error occurs again, include your Obsidian version, platform, and console error in the bug report.

**Where are compressed files stored?**
They are stored in `Compressed` by default. To replace the originals, use “Move compressed files”.

**How are savings calculated?**
The plugin compares the original size with the size of the compressed result. For older records missing the original size, it uses conservative estimates with capped ratios and marks the result with `~`. Skipped and unprocessed images contribute no savings.

**How do I keep my settings and history when updating?**
Keep `data.json` and `tinyLocal-cache.json` in the plugin folder. A manual update only needs `main.js`, `manifest.json` and `styles.css`. The plugin verifies a backup before migrating an older cache. If settings cannot be read, startup stops to protect your folder restrictions. Check `data.json` and reload the plugin.

### License
GPL-3.0-or-later. Third-party licenses and notices: [THIRD_PARTY_NOTICES.md](https://github.com/Haperone/local-image-compress/blob/main/THIRD_PARTY_NOTICES.md).
