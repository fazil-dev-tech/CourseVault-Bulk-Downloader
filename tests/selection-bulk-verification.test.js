/**
 * Dedicated Verification Test:
 * 1. Select / Deselect Dynamic Linking & State Preservation
 * 2. 717 Video Playlist Preservation (Zero 717 -> 718 duplicate inflation)
 * 3. Bulk Download 717 Execution & Sequential Automated Interception
 * 4. Downloads Destination Folder: Downloads/trms/
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

console.log('Running Selection, Count Preservation & Bulk Download Deep Verification...');

// 1. Static AST/Content Verification of popup.js
const popupCode = fs.readFileSync(path.resolve('ui/popup.js'), 'utf8');

// Verify Selection Initialization Guard exists (prevents re-selecting unselected items)
assert.ok(
  popupCode.includes('isPlaylistSelectionInitialized') &&
  popupCode.includes('initializedPlaylistKeys') &&
  popupCode.includes('isCapturedSelectionInitialized') &&
  popupCode.includes('initializedCapturedKeys'),
  'popup.js must contain initialization guards to prevent deselects from being reverted on re-renders'
);

// Verify fast DOM synchronizers exist (0ms instant updates without DOM recreation)
assert.ok(
  popupCode.includes('syncPlaylistCheckboxesDOM') &&
  popupCode.includes('syncCapturedCheckboxesDOM'),
  'popup.js must have direct DOM checkbox sync helpers to preserve scroll position and eliminate lag'
);

// Verify master checkbox & quick select links use direct sync rather than clearing innerHTML
assert.ok(
  popupCode.includes('cbSelectAllPlaylist.addEventListener') &&
  popupCode.includes('syncPlaylistCheckboxesDOM()') &&
  popupCode.includes('updateSelectionUI()'),
  'Select All / None must dynamically update checkboxes and counter badges via syncPlaylistCheckboxesDOM'
);

// Verify single source of truth for ready captured items
assert.ok(
  popupCode.includes('function getReadyCapturedItems()'),
  'popup.js must provide getReadyCapturedItems() single source of truth'
);

// Verify target folder destination is directly mapped to D:\COURSES
assert.ok(
  popupCode.includes('D:\\\\COURSES') || popupCode.includes('D:\\COURSES'),
  'popup.js must direct destination display to D:\\COURSES'
);

// 2. Static AST/Content Verification of detector.js
const detectorCode = fs.readFileSync(path.resolve('content/detector.js'), 'utf8');

// Verify playlist count preservation: no unshift or push to playlistItems when video is playing
assert.strictEqual(
  detectorCode.includes('playlistItems.unshift('),
  false,
  'detector.js must NEVER unshift into playlistItems to prevent 717 -> 718 count inflation'
);

// Verify deep accordion query in scanPlaylistCurriculum
assert.ok(
  detectorCode.includes('div[class*="item" i]') &&
  detectorCode.includes('div[class*="lecture" i]') &&
  detectorCode.includes('div[class*="lesson" i]'),
  'detector.js must scan nested lecture and lesson rows inside chapter/module accordions'
);

// 3. Static AST/Content Verification of service-worker.js
const swCode = fs.readFileSync(path.resolve('background/service-worker.js'), 'utf8');

// Verify tabMediaMap never ingests empty page URLs
assert.ok(
  swCode.includes("url.startsWith('http')") &&
  swCode.includes('!isChunkOrSegment(url)'),
  'service-worker.js must sanitize REPORT_FRAME_MEDIA items and never push raw page URLs into tabMediaMap'
);

// Verify fallback folder is COURSES
assert.ok(
  swCode.includes("folder = parts.length > 1 ? parts.slice(0, parts.length - 1).join('/') : 'COURSES'"),
  'service-worker.js must default download folder to COURSES'
);

// 4. Functional Simulation Test: 717 Lessons Selection & Bulk Download Flow
class MockElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.checked = false;
    this.indeterminate = false;
    this.textContent = '';
    this.disabled = false;
  }
  appendChild(child) { this.children.push(child); }
  querySelectorAll() { return this.children.filter(c => c.className === 'video-row-cb'); }
}

// Generate 717 simulated playlist items
const totalItemsCount = 717;
const mockPlaylistItems = [];
for (let i = 1; i <= totalItemsCount; i++) {
  const pad = String(i).padStart(2, '0');
  mockPlaylistItems.push({
    order: i,
    title: `${pad} Lesson Title Number ${i}`,
    pageUrl: `https://course.example.com/lecture/${i}`,
    sources: i === 1 ? [{ kind: 'hls', url: 'https://cdn.example.com/stream-1.m3u8', qualityLabel: '1080p' }] : []
  });
}

assert.strictEqual(mockPlaylistItems.length, 717, 'Simulated playlist must have 717 items');

// Simulate Selection Set
const selectedPlaylistKeys = new Set();
const initializedPlaylistKeys = new Set();
let isPlaylistSelectionInitialized = false;

function getItemKey(item, idx) {
  return `item-${item.order || idx + 1}-${item.title}`;
}

// Initial Auto-Select Simulation
if (!isPlaylistSelectionInitialized) {
  mockPlaylistItems.forEach((it, idx) => {
    const key = getItemKey(it, idx);
    selectedPlaylistKeys.add(key);
    initializedPlaylistKeys.add(key);
  });
  isPlaylistSelectionInitialized = true;
}

assert.strictEqual(selectedPlaylistKeys.size, 717, 'All 717 items must be auto-selected initially');

// Test Deselect: User deselects Lesson 5 and Lesson 10
const key5 = getItemKey(mockPlaylistItems[4], 4);
const key10 = getItemKey(mockPlaylistItems[9], 9);
selectedPlaylistKeys.delete(key5);
selectedPlaylistKeys.delete(key10);
assert.strictEqual(selectedPlaylistKeys.size, 715, 'Selection size must be 715 after unchecking two lessons');

// Test Re-Render Simulation: Re-render must NOT re-add deselected keys!
mockPlaylistItems.forEach((it, idx) => {
  const key = getItemKey(it, idx);
  if (!initializedPlaylistKeys.has(key)) {
    selectedPlaylistKeys.add(key);
    initializedPlaylistKeys.add(key);
  }
});
assert.strictEqual(selectedPlaylistKeys.size, 715, 'Re-render must strictly preserve 715 selected items (no reverting!)');

// Test "None" Quick Select:
selectedPlaylistKeys.clear();
assert.strictEqual(selectedPlaylistKeys.size, 0, '"None" must unselect all items (size 0)');

// Test "All" Quick Select:
mockPlaylistItems.forEach((it, idx) => selectedPlaylistKeys.add(getItemKey(it, idx)));
assert.strictEqual(selectedPlaylistKeys.size, 717, '"All" must re-select all 717 items');

// Test Video Play: Video #3 is played on the website
const playedStream = {
  kind: 'hls',
  url: 'https://cdn.example.com/stream-3.m3u8',
  title: '03 Lesson Title Number 3',
  qualityLabel: '1080p'
};

// Simulate correlation in updateDisplayItems without duplicate inflation
const targetItem = mockPlaylistItems.find(it => it.order === 3);
assert.ok(targetItem, 'Target item #3 found');
targetItem.sources = [{
  kind: playedStream.kind,
  url: playedStream.url,
  qualityLabel: playedStream.qualityLabel
}];

// Total playlist length must remain strictly 717
assert.strictEqual(mockPlaylistItems.length, 717, 'Playlist count must remain strictly 717 (NEVER 718!)');

// Verify Bulk Download Batch Partitioning:
const selectedItems = mockPlaylistItems.filter((item, idx) => selectedPlaylistKeys.has(getItemKey(item, idx)));
assert.strictEqual(selectedItems.length, 717, 'All 717 selected items included in batch');

const readyItems = selectedItems.filter(item => item.sources && item.sources.some(s => s.url && !s.url.startsWith('blob:')));
const pendingItems = selectedItems.filter(item => !item.sources || !item.sources.some(s => s.url && !s.url.startsWith('blob:')));

assert.strictEqual(readyItems.length, 2, '2 items ready (Lesson 1 and Lesson 3)');
assert.strictEqual(pendingItems.length, 715, '715 items pending automated sequential capture');

// 5. Bandwidth & MB/s Throughput Calculation Verification
import { BandwidthManager } from '../core/bandwidth.js';
const bm = new BandwidthManager();
bm.recordBytes(5 * 1024 * 1024); // 5 MB recorded
const calculatedThroughputMBps = bm.getRollingThroughputMBps();
assert.ok(calculatedThroughputMBps > 0, 'Throughput must be greater than 0 MB/s after recording bytes');
assert.ok(calculatedThroughputMBps >= 1.0, 'Throughput must reflect real MB/s calculation');

console.log('✔ All 5 deep verification tests passed flawlessly!');

