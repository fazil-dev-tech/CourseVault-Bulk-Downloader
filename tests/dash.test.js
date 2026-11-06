/**
 * Unit Tests - DASH Module & DRM Protection Detection
 */

import assert from 'node:assert';
import {
  parseISO8601Duration,
  formatTemplateUrl,
  checkDASHDrm,
  parseDASHManifest
} from '../core/dash.js';
import { DRMProtectedError } from '../core/hls.js';

export async function runDASHTests() {
  console.log('Testing dash.js...');

  // 1. ISO 8601 Duration parsing
  assert.strictEqual(parseISO8601Duration('PT10M'), 600);
  assert.strictEqual(parseISO8601Duration('PT1H2M30S'), 3750);
  assert.strictEqual(parseISO8601Duration('PT45.5S'), 45.5);

  // 2. Template formatting
  const formatted = formatTemplateUrl('chunk-$RepresentationID$-$Number%04d$.m4s', {
    representationId: 'video_1080p',
    number: 7
  });
  assert.strictEqual(formatted, 'chunk-video_1080p-0007.m4s');

  // 3. Unencrypted DASH parsing
  const cleanMPD = `
  <MPD mediaPresentationDuration="PT10M">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="1080p" bandwidth="4500000" width="1920" height="1080" codecs="avc1.640028" />
        <Representation id="720p" bandwidth="2200000" width="1280" height="720" codecs="avc1.4d401f" />
      </AdaptationSet>
    </Period>
  </MPD>
  `;

  const parsed = parseDASHManifest(cleanMPD, 'https://example.com/dash/manifest.mpd');
  assert.strictEqual(parsed.totalDurationSec, 600);
  assert.strictEqual(parsed.representations.length, 2);
  assert.strictEqual(parsed.representations[0].id, '1080p');
  assert.strictEqual(parsed.representations[0].height, 1080);

  // 4. STRICT DRM DETECTION: Widevine ContentProtection tag
  const widevineMPD = `
  <MPD mediaPresentationDuration="PT10M">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" />
        <Representation id="1080p" bandwidth="4500000" />
      </AdaptationSet>
    </Period>
  </MPD>
  `;

  assert.throws(
    () => checkDASHDrm(widevineMPD),
    (err) => err instanceof DRMProtectedError && err.message.includes('Widevine')
  );

  // 5. STRICT DRM DETECTION: PlayReady ContentProtection tag
  const playReadyMPD = `
  <MPD mediaPresentationDuration="PT10M">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95" />
        <Representation id="1080p" bandwidth="4500000" />
      </AdaptationSet>
    </Period>
  </MPD>
  `;

  assert.throws(
    () => checkDASHDrm(playReadyMPD),
    (err) => err instanceof DRMProtectedError && err.message.includes('PlayReady')
  );

  console.log('✔ dash.js tests passed!');
}

