/**
 * Unit Tests - Multi-Lesson Resolver & Downloads Fallback
 */

import assert from 'node:assert';
import { AdapterBase } from '../adapters/adapter-base.js';
import { GenericAdapter } from '../adapters/generic.js';

export async function runResolverTests() {
  console.log('Testing 750-Lesson Multi-Tier Source Resolution...');

  const adapter = new AdapterBase('test-adapter');
  const genericAdapter = new GenericAdapter();

  // Test 1: Item with existing direct sources returns immediately
  const directItem = {
    order: 1,
    title: 'Lesson 1',
    sources: [{ kind: 'file', url: 'https://example.com/video.mp4', qualityLabel: '1080p' }]
  };
  const res1 = await adapter.resolveSources(directItem);
  assert.strictEqual(res1.length, 1);
  assert.strictEqual(res1[0].url, 'https://example.com/video.mp4');

  // Test 2: HTML with Bunny Stream embed
  const origFetch = globalThis.fetch;
  globalThis.fetch = async function(url) {
    if (url === 'https://example.com/lecture-2') {
      return new Response(`
        <html>
          <body>
            <iframe src="https://iframe.mediadelivery.net/embed/12345/abc-def-789"></iframe>
          </body>
        </html>
      `, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url === 'https://example.com/lecture-3') {
      return new Response(`
        <html>
          <body>
            <div data-video-src="https://cdn.example.com/master.m3u8?auth=123&amp;exp=456"></div>
          </body>
        </html>
      `, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url === 'https://example.com/lecture-4-cloudflare') {
      return new Response(`
        <html>
          <body>
            <iframe src="https://iframe.cloudflarestream.com/abc123def456/manifest/video.m3u8?token=xyz&amp;auth=abc"></iframe>
          </body>
        </html>
      `, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    return origFetch.apply(this, arguments);
  };

  try {
    const item2 = { order: 2, title: 'Lesson 2', pageUrl: 'https://example.com/lecture-2', sources: [] };
    const res2 = await adapter.resolveSources(item2);
    assert.strictEqual(res2.length, 1);
    assert.strictEqual(res2[0].kind, 'hls');
    assert.strictEqual(res2[0].url, 'https://video.bunnycdn.com/play/12345/abc-def-789/playlist.m3u8');

    // Test 3: GenericAdapter also resolves sources for items 2..750 with decoded entities
    const item3 = { order: 3, title: 'Lesson 3', pageUrl: 'https://example.com/lecture-3', sources: [] };
    const res3 = await genericAdapter.resolveSources(item3);
    assert.strictEqual(res3.length, 1);
    assert.strictEqual(res3[0].kind, 'hls');
    assert.strictEqual(res3[0].url, 'https://cdn.example.com/master.m3u8?auth=123&exp=456');

    // Test 4: Cloudflare Stream URL resolution
    const item4 = { order: 4, title: 'Lesson 4', pageUrl: 'https://example.com/lecture-4-cloudflare', sources: [] };
    const res4 = await genericAdapter.resolveSources(item4);
    assert.strictEqual(res4.length, 1);
    assert.strictEqual(res4[0].kind, 'hls');
    assert.strictEqual(res4[0].url, 'https://iframe.cloudflarestream.com/abc123def456/manifest/video.m3u8?token=xyz&auth=abc');

  } finally {
    globalThis.fetch = origFetch;
  }

  console.log('✔ Multi-Tier Source Resolution tests passed!');
}
