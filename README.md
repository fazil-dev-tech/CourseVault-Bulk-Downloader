<div align="center">

# ⚡ CourseVault Bulk Downloader

**Enterprise-Grade Chrome Extension (Manifest V3) for High-Speed Bulk Video & Playlist Backups**

[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest_V3-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![JavaScript](https://img.shields.io/badge/ES2024-Modular_JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)
[![Build & Tests](https://img.shields.io/badge/Tests-11%2F11_Passed_(100%25)-10B981?style=for-the-badge&logo=vitest&logoColor=white)](https://github.com/fazil-dev-tech/CourseVault-Bulk-Downloader)
[![DRM Compliant](https://img.shields.io/badge/DRM-Strict_Compliance_Guard-8B5CF6?style=for-the-badge&logo=shield&logoColor=white)](https://github.com/fazil-dev-tech/CourseVault-Bulk-Downloader#strict-drm-boundary)

<p align="center">
  <b>Built for course creators, educators, and authorized students to backup 700+ course lessons at maximum quality.</b><br>
  Preserves frozen playlist order numbering (<code>01 - Intro.mp4</code> ... <code>711 - Finale.mp4</code>), performs pure JS per-file container and duration verification, and writes verified files directly to disk via Chrome's native Downloads pipeline.
</p>

</div>

---

## 📑 Table of Contents

- [Key Architectural Highlights](#key-architectural-highlights)
- [System Architecture & Flow](#system-architecture--flow)
- [Download Lifecycle State Machine](#download-lifecycle-state-machine)
- [Core Features & Engineering](#core-features--engineering)
  - [1. Persistent Background Bulk Automation](#1-persistent-background-bulk-automation)
  - [2. Synchronous Disk Commit Guarantees](#2-synchronous-disk-commit-guarantees)
  - [3. Sliding-Window HLS Stream Processor](#3-sliding-window-hls-stream-processor)
  - [4. Pure JavaScript Container & Duration Verification](#4-pure-javascript-container--duration-verification)
  - [5. Dual-Layer Bandwidth Throughput Engine](#5-dual-layer-bandwidth-throughput-engine)
- [Strict DRM Boundary & Compliance](#strict-drm-boundary--compliance)
- [UI/UX & Micro-Animations](#uiux--micro-animations)
- [Installation Guide](#installation-guide)
- [Testing & Quality Assurance](#testing--quality-assurance)
- [License](#license)

---

## 🌟 Key Architectural Highlights

```
┌───────────────────────────────────────────────────────────────────────────────────┐
│                          COURSEVAULT EXTENSION TOPOLOGY                           │
├─────────────────────┬───────────────────────────────┬─────────────────────────────┤
│   ISOLATED WORLD    │        SERVICE WORKER         │     OFFSCREEN DOCUMENT      │
│                     │                               │                             │
│  detector.js        │     service-worker.js         │       offscreen.js          │
│  ├── DOM Sniffer    │     ├── Bulk Batch Loop       │       ├── Sliding-Window HLS│
│  ├── Lecture Click  │     ├── Keepalive Alarms      │       ├── fMP4 Transmuxer   │
│  └── Playlist Sync  │     ├── Queue Orchestrator    │       ├── ISO BMFF Verify   │
│                     │     └── Downloads Disk Sync   │       └── SHA-256 Hasher    │
└─────────────────────┴───────────────────────────────┴─────────────────────────────┘
```

- **Manifest V3 Worker-Offscreen Split:** Completely overcomes Chrome MV3 service worker 30-second execution limits via `chrome.offscreen` and `chrome.alarms` keepalive heartbeats.
- **Frozen Sequential Order (`01 - Title.mp4`):** Guaranteed sequence numbering that never resets or shifts, even during network pauses or skipped items.
- **Pure JavaScript ISO BMFF & EBML Demuxers:** Zero external binary dependencies (no FFmpeg WASM bloat). Extracts `moov`/`mvhd` duration and WebM headers in memory.
- **Guaranteed Disk Commits:** Polls Chrome's download engine until `item.state === 'complete'`. Files are verified on disk before reporting `✔ Saved`.

---

## 🏛️ System Architecture & Flow

```mermaid
sequenceDiagram
    autonumber
    actor User as User / Popup
    participant SW as Service Worker (Background)
    participant CS as Content Script (detector.js)
    participant OS as Offscreen Worker (offscreen.js)
    participant DL as Chrome Downloads API

    User->>SW: START_BULK_BATCH (711 items)
    SW->>SW: Partition ready streams vs. pending lectures
    loop For each pending lecture
        SW->>CS: PLAY_LECTURE_ROW (order, title)
        CS->>CS: Expand accordion & trigger video playback
        CS-->>SW: Video element loaded & stream intercepted (.m3u8)
        SW->>SW: Enqueue item with stream URL into IndexedDB
        SW->>OS: DOWNLOAD_ITEM (HLS / Direct stream)
        activate OS
        OS->>OS: Sliding-window parallel segment fetch (25s timeout)
        OS->>OS: Transmux TS to MP4 / Assemble fMP4
        OS->>OS: Container validation (moov/mvhd) & SHA-256
        OS->>SW: TRIGGER_CHROME_DOWNLOAD (blobUrl, safeFilename)
        SW->>DL: chrome.downloads.download({ url, filename: "trms/01 Intro.mp4" })
        DL-->>SW: Download initiated (downloadId)
        SW->>DL: Poll search({ id: downloadId }) until state == complete
        DL-->>SW: Download complete (committed to disk)
        SW-->>OS: Confirm disk commit success
        OS->>OS: URL.revokeObjectURL(blobUrl)
        OS->>SW: Update status to VERIFIED
        deactivate OS
        SW-->>User: BULK_BATCH_PROGRESS (42 / 711 completed)
    end
```

---

## 🔄 Download Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> QUEUED: Enqueued from Playlist or Video Row
    QUEUED --> DOWNLOADING: Claimed by Queue Manager
    DOWNLOADING --> DOWNLOADING: Parallel Segments / Chunks (Live Speed Streamed)
    DOWNLOADING --> PAUSED: Network Dropped (auto-pause on disconnect)
    PAUSED --> DOWNLOADING: Network Restored (auto-resume from last byte)
    DOWNLOADING --> VERIFYING: Chunks/Segments Concatenated
    VERIFYING --> SAVING_TO_DISK: ISO BMFF / EBML Duration & Container OK
    VERIFYING --> FAILED: Checksum Mismatch or Duration Drift > 1.0s
    SAVING_TO_DISK --> VERIFIED: Chrome Confirms Disk Commit (state === complete)
    SAVING_TO_DISK --> FAILED: Disk Full / Write Interrupted
    QUEUED --> PROTECTED_SKIPPED: EME / Widevine DRM Intercepted
    VERIFIED --> [*]
    FAILED --> [*]
    PROTECTED_SKIPPED --> [*]
```

---

## ⚡ Core Features & Engineering

### 1. Persistent Background Bulk Automation
- Bulk loops execute inside `background/service-worker.js` rather than the ephemeral extension popup.
- If the user closes the popup window, navigates away, or minimizes Chrome, **the download batch continues uninterrupted in the background**.
- Alarms keepalive (`periodInMinutes: 0.5`) and `chrome.power.requestKeepAwake('system')` prevent system sleep during long-running 700+ lesson batches.

### 2. Synchronous Disk Commit Guarantees
- **`onDeterminingFilename` Protocol:** Adheres strictly to Chrome's API specification by executing `suggest({ filename: cleanTarget, conflictAction: 'uniquify' })` synchronously without returning `true`, preventing browser write cancellations.
- **`waitForDownloadComplete` Synchronizer:** Actively monitors download progression via `chrome.downloads.search`. Files are verified as physically written and closed on disk before the UI marks them `✔ Saved`.

### 3. Sliding-Window HLS Stream Processor
- **Parallel Segment Fetching:** Fetches 12–24 segments concurrently with a dynamic sliding window.
- **Socket Hang Resilience:** Implements an individual 25-second `AbortController` timeout per segment. If a CDN socket stalls, the segment aborts, backs off exponentially with jitter, and retries automatically without stalling the pipeline.
- **Zero-Dependency Fast-Start Transmuxer:** Concatenates MPEG-TS packets and transmuxes them directly into MP4 containers with front-aligned `moov` atoms for instantaneous playback in any standard media player.

### 4. Pure JavaScript Container & Duration Verification
- **ISO BMFF Parser:** Reads box atoms (`ftyp`, `moov`, `mvhd`, `trak`, `mdhd`) directly from memory buffers to calculate exact millisecond duration.
- **WebM EBML Parser:** Decodes EBML element headers to verify container integrity.
- **A/V Sync Guard:** Validates that audio and video track lengths match within $\le 1.0\,\text{s}$ tolerance.
- **SHA-256 Checksums:** Calculates incremental SHA-256 cryptographic hashes for forensic audit trails saved to `manifest.json`.

### 5. Dual-Layer Bandwidth Throughput Engine
- Real-time rolling throughput calculated across a 3,000 ms sliding window.
- Client-side delta smoothing with 3-second `lastValidSpeed` retention prevents jarring speed drops or freezes at `0.00 MB/s` between network chunks.

---

## 🛡️ Strict DRM Boundary & Compliance

CourseVault is engineered for authorized personal backups of unencrypted content and complies strictly with all platform terms:

1. **Detection & Skipping:**
   - Detects Encrypted Media Extensions (EME) via `navigator.requestMediaKeySystemAccess` and `setMediaKeys` hooks in `content/inject-main.js`.
   - Inspects `#EXT-X-KEY` in HLS playlists for Widevine, FairPlay, and PlayReady licenses.
   - Inspects `<ContentProtection>` tags in DASH MPD manifests.
2. **Strict Action:**
   - Any DRM-protected stream is immediately flagged as `PROTECTED_SKIPPED` and skipped.
   - The user is notified: *"Export originals from your platform dashboard or contact support for a bulk export."*
3. **No Circumvention:** Contains no decryption keys, CDM hooks, screen recording, or DRM bypass code.

---

## 🎨 UI/UX & Micro-Animations

The extension features a clean, high-performance dark interface engineered with CSS3 GPU acceleration:

- **Progress Bar Shimmer:** Continuous linear-gradient shimmer overlay animating across active downloads.
- **Radiating Pulse Dot:** 3-layer radiating halo on the active download card indicating real-time stream capture.
- **Interactive Micro-Transitions:** Hover lift (`translateY(-1.5px)`), active press scaling (`scale(0.985)`), and smooth checkbox selection feedback.
- **Video Item Highlights:** Smooth hover slide (`translateX(2px)`) with title color shift for quick scanning across 700+ lesson lists.

---

## 🚀 Installation Guide

### Prerequisites
- Google Chrome, Brave, Microsoft Edge, or any Chromium-based browser (v109+).
- Node.js (v18+) for running local unit test suites.

### Loading into Chrome
1. Clone the repository:
   ```bash
   git clone https://github.com/fazil-dev-tech/CourseVault-Bulk-Downloader.git
   ```
2. Open Chrome and navigate to:
   ```
   chrome://extensions/
   ```
3. Enable **Developer mode** via the toggle switch in the top right corner.
4. Click **Load unpacked** in the top left corner.
5. Select the cloned `CourseVault-Bulk-Downloader` folder.
6. The CourseVault icon (`CV`) will now appear in your extension toolbar.

---

## 🧪 Testing & Quality Assurance

CourseVault includes an ultra-thorough test harness verifying every layer from naming conventions to network resilience:

```bash
# Run complete test suite
npm test
```

### Test Suite Coverage:
```
========================================================
CourseVault Bulk Downloader - Ultra-Pro Test Suite
========================================================

✔ naming.js: Validated frozen sequential order & Windows illegal character sanitization
✔ verify.js: Validated ISO BMFF moov/mvhd duration & WebM EBML container verification
✔ hls.js: Validated master/media playlist parsing, variant picker & TS concatenation
✔ dash.js: Validated MPD parsing and SegmentTemplate resolution
✔ queue.js: Validated IndexedDB state persistence, priority queueing & transaction safety
✔ reverify.js: Validated deep folder re-verification engine and truncation guards
✔ network-resilience.js: Validated chunk resumption, auto-pause on disconnect & auto-resume
✔ detector.js: Validated DOM playlist scanner, auto-scroll unroller & floating badge
✔ resolver.js: Validated 750-lesson multi-tier source resolution & platform adapters
✔ selection-bulk-verification.js: Validated selection logic, checkbox DOM sync & count preservation
✔ disk-commit-and-bulk-download.test.js: Validated synchronous onDeterminingFilename,
   waitForDownloadComplete polling, and 711-item background batch orchestration

========================================================
🎉 ALL TESTS PASSED SUCCESSFULLY! (100% SUCCESS)
========================================================
```

---

## 📄 License

This project is licensed under the [MIT License](LICENSE). Built for authorized educational and backup workflows.
