/**
 * Unit Tests - Network Resilience & Chunk Resume Engine
 */

import assert from 'node:assert';
import { ChunkedDownloader, NetworkDisconnectedError } from '../core/downloader.js';
import { NetworkWatcher } from '../core/network-watcher.js';

export async function runNetworkResilienceTests() {
  console.log('Testing Network Resilience & Chunk Resume...');

  // 1. Chunked Downloader Resumes from Completed Chunks
  // Simulate 1MB file divided into 4 chunks of 256KB: [0, 1, 2, 3]
  // Chunks 0 and 1 were already downloaded before internet disconnected!
  const totalSize = 1024 * 1024;
  const chunkSize = 256 * 1024;
  const preDownloadedChunks = [0, 1]; // First 512KB already on disk
  const fetchedChunkIndices = [];

  // Mock fetch that records which byte ranges are actually requested
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async function(url, init = {}) {
    const range = init.headers && init.headers.Range;
    if (range) {
      const match = /bytes=(\d+)-(\d+)/.exec(range);
      if (match) {
        const start = parseInt(match[1], 10);
        const chunkIndex = Math.floor(start / chunkSize);
        fetchedChunkIndices.push(chunkIndex);

        const length = parseInt(match[2], 10) - start + 1;
        const chunk = new Uint8Array(length);
        chunk.fill(0x55);
        return new Response(chunk, {
          status: 206,
          headers: {
            'Content-Range': `bytes ${start}-${match[2]}/${totalSize}`,
            'Content-Length': String(length)
          }
        });
      }
    }

    // HEAD probe
    return new Response(null, {
      status: 200,
      headers: {
        'Content-Length': String(totalSize),
        'Accept-Ranges': 'bytes'
      }
    });
  };

  try {
    const downloader = new ChunkedDownloader({ chunkSize, concurrency: 2 });
    const result = await downloader.downloadFile({
      url: 'http://test.local/video.mp4',
      completedChunkIndices: preDownloadedChunks
    });

    // Verification: Chunks 0 and 1 were SKIPPED! Only chunks 2 and 3 were fetched!
    assert.deepStrictEqual(fetchedChunkIndices.sort(), [2, 3]);
    assert.strictEqual(result.totalBytes, totalSize);
    console.log('✔ Chunk resume skipped pre-downloaded ranges [0, 1] and fetched [2, 3] only!');

    // 2. NetworkWatcher state test
    let offlineTriggered = false;
    let onlineTriggered = false;

    const watcher = new NetworkWatcher({
      onOffline: () => { offlineTriggered = true; },
      onOnline: () => { onlineTriggered = true; }
    });

    watcher.handleOffline();
    assert.strictEqual(watcher.isOnline, false);
    assert.strictEqual(offlineTriggered, true);
    watcher.stopProbing();

    // NetworkDisconnectedError verification
    const netErr = new NetworkDisconnectedError('Lost WiFi');
    assert.strictEqual(netErr.isNetworkError, true);
    assert.strictEqual(netErr.name, 'NetworkDisconnectedError');

  } finally {
    globalThis.fetch = originalFetch;
  }

  console.log('✔ Network Resilience & Chunk Resume tests passed!');
}
