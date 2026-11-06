# CourseVault Bulk Downloader (Manifest V3)

> Production-grade Google Chrome Extension (Manifest V3) engineered for video course owners and authorized users to back up 700+ videos from playlists or pages to local storage at maximum quality, with exact original titles, playlist order numbering (`1 - Title.mp4` ... `700 - Title.mp4`), per-file duration & container verification, and strict DRM compliance.

---

## 1. Key Features

- **Exact Playlist Naming:** Preserves the video's exact title from the page or LMS API unchanged (casing, spelling, emoji, non-Latin scripts such as Hindi, Arabic, Chinese, Cyrillic) prefixed with its playlist number (`1 - Introduction.mp4`, `2 - Setup.mp4`, ... `700 - Final Steps.mp4`).
- **Frozen Playlist Order:** Numbers never get reused or reordered even if an item fails or is skipped (item 57 remains `57 - ...`).
- **Per-File Mandatory Verification:**
  - **Size Integrity:** Byte comparison against `Content-Length` or segment sums.
  - **Duration Check:** Pure JavaScript ISO BMFF (`moov`/`mvhd`) and WebM EBML duration extraction compared against expected duration with configurable tolerance (`|actual - expected| <= max(1.0s, 0.5%)`).
  - **Container Sanity & A/V Sync:** Validates `ftyp`, `moov`, and that audio/video track durations differ by $\le 1.0\,\text{s}$.
  - **SHA-256 Checksums:** Incremental cryptographic hashing saved to `index.csv` and `manifest.json`.
- **Parallel Chunked Acceleration:**
  - Direct files: 4–8 parallel range requests (4–16 MB chunks) with `Accept-Ranges: bytes`.
  - HLS: 8–32 parallel segment workers with sliding-window assembly and TS/fMP4 transmuxing.
- **Direct-to-Disk Streaming:** Streams directly into the chosen folder via the **File System Access API** (`createWritable()`), eliminating high RAM usage. Fallback to `chrome.downloads` when needed.
- **Resilient Queue & Restart Recovery:** Queue state and chunk progress persisted in **IndexedDB**. If the browser closes or the network disconnects, transfers resume from the last verified chunk.
- **Anti-Sleep & Offscreen Worker:** Uses `chrome.offscreen` to prevent service worker termination and `chrome.power.requestKeepAwake('system')` while downloads are active.
- **Auto-Scroll Unroller:** Automatically unrolls lazy-loaded playlists and paginated lists (e.g., 700+ lessons on Teachable, Thinkific, Kajabi).
- **Hard DRM Boundary:** Detects protected streams (EME `requestMediaKeySystemAccess`, Widevine, FairPlay, PlayReady, `#EXT-X-KEY`, DASH `<ContentProtection>`), marks them `PROTECTED, skipped`, and logs notice without attempting circumvention.

---

## 2. Strict DRM Boundary & Hard Compliance

The extension downloads **only** authorized content delivered without DRM or access-control circumvention:
- Direct video/audio files (`.mp4`, `.webm`, `.mov`, `.mkv`, `.mp3`, `.pdf`, attachments)
- Unencrypted HLS (`.m3u8`) and DASH (`.mpd`) streams
- Official platform export/download links

### Detection & Skipping Behavior:
1. **MAIN-World Hook:** Hooks `navigator.requestMediaKeySystemAccess` and `HTMLMediaElement.prototype.setMediaKeys` in `content/inject-main.js` to catch DRM key requests immediately.
2. **HLS & DASH Detection:** `core/hls.js` inspects `#EXT-X-KEY` for FairPlay, Widevine, PlayReady, or license URIs; `core/dash.js` inspects `<ContentProtection>` tags.
3. **Skipping Action:** Any protected item is immediately set to status `PROTECTED_SKIPPED`, never fetched, and reported with the notice:
   > *"Export originals from your platform dashboard or ask support for a bulk export."*
4. **No circumvention code:** Does not include CDM access, license replay, key extraction, screen capture, or re-encoding.

---

## 3. Architecture & File Structure

```
CourseVault-Bulk-Downloader/
├── manifest.json              # MV3 configuration with strict permissions
├── package.json               # Test script and dependencies
├── README.md                  # Documentation and user manual
│
├── background/
│   └── service-worker.js      # Queue loop, alarms, keep-awake, offscreen lifecycle
│
├── offscreen/
│   ├── offscreen.html         # Offscreen document entry point
│   └── offscreen.js           # Parallel chunk fetching, HLS segment pipeline, verification
│
├── content/
│   ├── inject-main.js         # MAIN-world hook (EME / requestMediaKeySystemAccess, media sniffer)
│   └── detector.js            # ISOLATED-world DOM playlist scanner, auto-scroll, floating badge
│
├── adapters/
│   ├── adapter-base.js        # Adapter interface definition
│   ├── generic.js             # Fallback: <video>, <source>, links, intercepted streams
│   ├── vimeo.js               # Vimeo progressive MP4 & HLS resolver
│   ├── bunny.js               # BunnyCDN / Bunny Stream embed adapter
│   ├── wistia.js              # Wistia video embed & asset resolver
│   ├── jwplayer.js            # JW Player API & DOM adapter
│   ├── teachable.js           # Teachable curriculum & lecture sidebar adapter
│   ├── thinkific.js           # Thinkific course player curriculum adapter
│   ├── kajabi.js              # Kajabi syllabus & post player adapter
│   ├── gdrive-dropbox.js      # Google Drive & Dropbox shared folders
│   └── index.js               # Adapter registry & fingerprint detector
│
├── core/
│   ├── queue.js               # Priority queue, states, IndexedDB persistence
│   ├── downloader.js          # Chunked parallel range downloader with backoff
│   ├── hls.js                 # m3u8 parser, variant picker, parallel segment fetcher
│   ├── dash.js                # DASH MPD parser, segment template resolver
│   ├── muxer.js               # fMP4 assembler, TS concatenator, faststart moov organizer
│   ├── verify.js              # MP4 moov/mvhd & WebM duration parser, SHA-256, A/V sync guard
│   ├── naming.js              # Ordered naming (1 - Title.mp4), OS sanitization, length guard
│   ├── storage.js             # File System Access API streaming writer & manifest generator
│   ├── bandwidth.js           # Rolling throughput calculation, concurrency tuner, speed cap
│   ├── report.js              # CSV & JSON audit report generator
│   └── i18n.js                # Translation helper (English and Hindi-ready)
│
├── ui/
│   ├── popup.html             # Extension action popup
│   ├── popup.css              # Popup styling
│   ├── popup.js               # Quick scan, quality picker, bulk trigger
│   ├── dashboard.html         # Comprehensive full-tab queue manager
│   ├── dashboard.css          # Dark-mode responsive dashboard styling
│   └── dashboard.js           # Live throughput chart, drag-and-drop table, range selection
│
├── options/
│   ├── options.html           # Settings UI (concurrency, speed cap, schedule, tolerance)
│   ├── options.css            # Options styling
│   └── options.js             # Storage persistence for user settings
│
├── _locales/
│   ├── en/messages.json       # English locale
│   └── hi/messages.json       # Hindi locale
│
├── assets/
│   ├── icon16.png / icon32.png / icon48.png / icon128.png
│   └── generate_icons.js      # Native Node.js PNG generator
│
└── tests/
    ├── naming.test.js         # Naming, exact title, OS sanitization, 240-char truncation tests
    ├── verify.test.js         # MP4 moov/mvhd duration, 10:00 video +/- 1s, truncation tests
    ├── hls.test.js            # Master playlist, quality selection, DRM detection tests
    ├── dash.test.js           # MPD manifest, template, ContentProtection DRM tests
    ├── queue.test.js          # 700-item order freeze, retry failed, priority tests
    ├── mock-server.js         # Integration mock server & in-memory fetch provider
    └── run-tests.js           # Test suite runner
```

---

## 4. Installation & Setup

1. Open Google Chrome.
2. Navigate to `chrome://extensions/`.
3. Enable **Developer mode** using the toggle switch in the upper-right corner.
4. Click **Load unpacked**.
5. Select this project's root folder (`HCAK-to-STUFF`).
6. The **CourseVault Bulk Downloader** icon will appear in your Chrome toolbar.

---

## 5. Usage Guide

### A. Scanning & Bulk Downloading a Course
1. Open any supported course page, playlist, or video page (Teachable, Thinkific, Kajabi, Vimeo, Bunny, etc.).
2. Click the **CourseVault** toolbar icon.
3. The popup displays:
   - The detected platform
   - Total playlist items found
   - Target quality selector (Best Available, 1080p, 720p, 480p, Smallest, Audio Only)
4. If the course page uses lazy-loading (e.g. 700 lessons that load as you scroll), click **Auto-Scroll Playlist (Unroll All)**. CourseVault will scroll the playlist until all items are unrolled and the counter shows e.g. `Found 712 items`.
5. Click **Bulk Download Playlist**.

### B. Managing Downloads in the Full Dashboard
1. The dashboard opens automatically in a dedicated browser tab.
2. **Select Destination Folder:** Click **Choose Folder** in the top bar to choose where files are saved via the File System Access API. Files are streamed directly to disk as `.part` files and renamed upon verification.
3. **Queue Controls:**
   - **Start Queue:** Starts or resumes downloading with adaptive concurrency.
   - **Pause:** Cleanly pauses all active transfers.
   - **Retry Failed Only:** One-click re-queue of failed or flagged items.
   - **Re-verify Folder:** Re-scans downloaded files on disk, checking size, container sanity, and duration.
   - **Export CSV / Export JSON:** Generates a full audit report matching the files on disk.
4. **Drag & Drop Reordering:** Before starting, drag any table row up or down to adjust priority or order.
5. **Selection Tools:** Use Shift-click for range selection, or click **Select Range...** (e.g. `101-250`).

### C. Manual URL / CSV Import
To back up videos from external lists or Python scripts:
1. In the Dashboard, click **Import URLs / CSV**.
2. Paste URLs one per line (optional format: `Lesson Title | https://url`) or CSV format (`title,url`).
3. Click **Add to Queue**. Items are assigned consecutive playlist numbers automatically.

---

## 6. Verification Pipeline

Every downloaded file must pass 4 verification checks:

| Check | Requirement | Pass Condition | Failure Action |
|---|---|---|---|
| **Size Integrity** | Actual byte count equals expected size | Actual bytes == Content-Length | Flagged as `FAILED` |
| **Duration Accuracy** | Video must match expected length | $\|t_{\text{actual}} - t_{\text{expected}}\| \le \max(1.0\,\text{s}, 0.5\%)$ | Re-download once; if persists, marked `NEEDS_ATTENTION` |
| **Container Sanity** | Valid MP4/WebM structure | `ftyp` and `moov` atoms present | Marked `FAILED` |
| **A/V Sync Guard** | Video & Audio duration sync | $\|t_{\text{video}} - t_{\text{audio}}\| \le 1.0\,\text{s}$ | Flagged `NEEDS_ATTENTION` |
| **Checksum** | SHA-256 integrity | Hash recorded in `manifest.json` & `index.csv` | Re-verifiable on demand |

---

## 7. Running Tests

The test suite validates all core modules without external dependencies:

```bash
npm test
```

### Tests Covered:
- **`tests/naming.test.js`**: Exact original titles, 1–700 numbering, OS sanitization of illegal characters (`\ / : * ? " < > |`), Windows reserved device names (`CON_`, `PRN_`), 240-char path limit truncation, zero-padding (`001 - Title.mp4`), rename-only mode.
- **`tests/verify.test.js`**: Synthetic MP4 box parser (`moov`/`mvhd`), 10-minute video duration accuracy ($\pm 1.0\,\text{s}$ tolerance rule), truncated container detection, size mismatch detection, SHA-256 calculation.
- **`tests/hls.test.js`**: Master playlist parsing, resolution/bitrate variant picker, Apple FairPlay and Widevine `#EXT-X-KEY` DRM detection and skip, segment duration calculation.
- **`tests/dash.test.js`**: ISO 8601 duration parser (`PT1H2M30S`), template URL expansion (`$RepresentationID$`, `$Number%05d$`), Widevine/PlayReady `<ContentProtection>` DRM detection.
- **`tests/queue.test.js`**: 700-item batch queue addition, 1-based order freeze, priority resolution, retry failed filter, CSV audit report formatting.
- **`tests/mock-server.js`**: Mock stream server testing HTTP 206 Partial Content range downloading, unencrypted HLS assembly, and DRM detection.

---

## 8. License

MIT License. Designed exclusively for authorized backups and course creators.

