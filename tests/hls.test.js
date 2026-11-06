/**
 * Unit Tests - HLS Module & DRM Protection Detection
 */

import assert from 'node:assert';
import {
  parseMasterPlaylist,
  parseMediaPlaylist,
  pickVariant,
  checkHLSDrm,
  DRMProtectedError
} from '../core/hls.js';

export async function runHLSTests() {
  console.log('Testing hls.js...');

  // 1. Master Playlist parsing
  const masterM3U8 = `
#EXTM3U
#EXT-X-VERSION:4
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
360p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
1080p.m3u8
`;

  const parsedMaster = parseMasterPlaylist(masterM3U8, 'https://example.com/stream/master.m3u8');
  assert.strictEqual(parsedMaster.isMaster, true);
  assert.strictEqual(parsedMaster.variants.length, 3);

  // Highest bandwidth first
  assert.strictEqual(parsedMaster.variants[0].height, 1080);
  assert.strictEqual(parsedMaster.variants[0].bandwidth, 5000000);
  assert.strictEqual(parsedMaster.variants[2].height, 360);

  // 2. Variant Quality Selection
  const bestVariant = pickVariant(parsedMaster.variants, 'best');
  assert.strictEqual(bestVariant.height, 1080);

  const v720 = pickVariant(parsedMaster.variants, '720p');
  assert.strictEqual(v720.height, 720);

  const smallest = pickVariant(parsedMaster.variants, 'smallest');
  assert.strictEqual(smallest.height, 360);

  // Fallback rule: request 1440p (not available) -> takes next lower (1080p)
  const v1440Fallback = pickVariant(parsedMaster.variants, '1440p');
  assert.strictEqual(v1440Fallback.height, 1080);

  // Fallback rule: request 480p (not directly in 360/720/1080) -> takes 360p
  const v480Fallback = pickVariant(parsedMaster.variants, '480p');
  assert.strictEqual(v480Fallback.height, 360);

  // 3. Media Playlist parsing & Duration Summation
  const mediaM3U8 = `
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:10
#EXTINF:10.0,
seg-0.ts
#EXTINF:9.5,
seg-1.ts
#EXTINF:10.5,
seg-2.ts
#EXT-X-ENDLIST
`;

  const parsedMedia = parseMediaPlaylist(mediaM3U8, 'https://example.com/stream/index.m3u8');
  assert.strictEqual(parsedMedia.segments.length, 3);
  assert.strictEqual(parsedMedia.totalDurationSec, 30.0);
  assert.strictEqual(parsedMedia.segments[0].url, 'https://example.com/stream/seg-0.ts');

  // 4. STRICT DRM DETECTION: Apple FairPlay
  const fairPlayM3U8 = `
#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fps.example.com",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:6.0,
seg0.mp4
`;

  assert.throws(
    () => checkHLSDrm(fairPlayM3U8),
    (err) => err instanceof DRMProtectedError && err.isProtected === true
  );

  // 5. STRICT DRM DETECTION: Widevine UUID
  const widevineM3U8 = `
#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;base64,AAA...",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"
#EXTINF:6.0,
seg0.mp4
`;

  assert.throws(
    () => checkHLSDrm(widevineM3U8),
    (err) => err instanceof DRMProtectedError && err.message.includes('DRM key format detected')
  );

  // 6. Unencrypted HLS does NOT throw
  assert.doesNotThrow(() => checkHLSDrm(mediaM3U8));

  console.log('✔ hls.js tests passed!');
}

