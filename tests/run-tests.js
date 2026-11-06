/**
 * CourseVault Bulk Downloader - Test Suite Runner
 */

import { runNamingTests } from './naming.test.js';
import { runVerifyTests } from './verify.test.js';
import { runHLSTests } from './hls.test.js';
import { runDASHTests } from './dash.test.js';
import { runQueueTests } from './queue.test.js';
import { runReverifyTests } from './reverify.test.js';
import { runNetworkResilienceTests } from './network-resilience.test.js';
import { runDetectorTests } from './detector.test.js';
import { runResolverTests } from './resolver.test.js';
import { installMockFetch } from './mock-server.js';
import { ChunkedDownloader } from '../core/downloader.js';
import { downloadHLSStream, DRMProtectedError } from '../core/hls.js';
import assert from 'node:assert';

async function runAllTests() {
  console.log('========================================================');
  console.log('CourseVault Bulk Downloader - Ultra-Pro Test Suite');
  console.log('========================================================\n');

  try {
    // 1. Unit Tests
    await runNamingTests();
    await runVerifyTests();
    await runHLSTests();
    await runDASHTests();
    await runQueueTests();
    await runReverifyTests();
    await runNetworkResilienceTests();
    await runDetectorTests();
    await runResolverTests();
    await import('./selection-bulk-verification.test.js');
    await import('./message-audit.test.js');
    await import('./disk-commit-and-bulk-download.test.js');
    await import('./bulk-end-to-end.test.js');

    // 2. Integration Tests with Mock In-Memory Fetch
    console.log('\nRunning Integration Tests against Mock Media Streams...');
    const uninstall = installMockFetch();

    try {
      // Test direct file chunked range downloader
      const downloader = new ChunkedDownloader({ chunkSize: 256 * 1024, concurrency: 2 });
      const probe = await downloader.probeUrl('http://mock.coursevault.local/direct-video.mp4');
      assert.strictEqual(probe.supportsRange, true);
      assert.strictEqual(probe.contentLength, 1024 * 1024);

      const dlResult = await downloader.downloadFile({
        url: 'http://mock.coursevault.local/direct-video.mp4'
      });
      assert.strictEqual(dlResult.totalBytes, 1024 * 1024);
      assert.strictEqual(typeof dlResult.checksum, 'string');
      assert.strictEqual(dlResult.checksum.length, 64);
      console.log('✔ Parallel range chunked download passed!');

      // Test DRM stream detection and skip
      let drmDetected = false;
      try {
        await downloadHLSStream({
          playlistUrl: 'http://mock.coursevault.local/protected-drm/playlist.m3u8'
        });
      } catch (err) {
        if (err instanceof DRMProtectedError || err.isProtected) {
          drmDetected = true;
          assert.ok(err.message.includes('Export originals from your platform dashboard'));
        }
      }
      assert.strictEqual(drmDetected, true, 'DRM stream must be detected and rejected');
      console.log('✔ DRM stream skipped and reported compliant!');

      // Test unencrypted HLS stream download
      const hlsResult = await downloadHLSStream({
        playlistUrl: 'http://mock.coursevault.local/unencrypted-hls/master.m3u8',
        concurrency: 2
      });
      assert.strictEqual(hlsResult.segmentCount, 2);
      assert.strictEqual(hlsResult.totalDurationSec, 10.0);
      assert.ok(hlsResult.bytes.byteLength > 0);
      console.log('✔ Unencrypted HLS stream downloaded and assembled!');

    } finally {
      uninstall();
    }

    console.log('\n========================================================');
    console.log('🎉 ALL TESTS PASSED SUCCESSFULLY! (100% SUCCESS)');
    console.log('========================================================\n');
  } catch (err) {
    console.error('\n❌ Test suite failed:', err);
    process.exit(1);
  }
}

runAllTests();
