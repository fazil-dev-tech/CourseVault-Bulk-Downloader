/**
 * CourseVault Bulk Downloader - Mock Server & Mock Fetch Handler
 *
 * Provides:
 * 1. installMockFetch(): In-memory fetch dispatcher (runs without network sockets)
 * 2. startMockServer(): Real HTTP server (when socket access is permitted)
 */

export function installMockFetch() {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async function(input, init = {}) {
    const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');

    if (!urlStr.includes('mock.coursevault.local')) {
      return originalFetch.apply(this, arguments);
    }

    const url = new URL(urlStr);
    const method = (init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers || {});

    if (url.pathname === '/direct-video.mp4') {
      const totalSize = 1024 * 1024; // 1MB
      const rangeHeader = headers.get('range');

      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'Content-Length': String(totalSize),
            'Content-Type': 'video/mp4',
            'Accept-Ranges': 'bytes'
          }
        });
      }

      if (rangeHeader) {
        const match = /bytes=(\d+)-(\d+)?/.exec(rangeHeader);
        if (match) {
          const start = parseInt(match[1], 10);
          const end = match[2] ? parseInt(match[2], 10) : totalSize - 1;
          const chunkSize = end - start + 1;
          const chunkData = new Uint8Array(chunkSize);
          chunkData.fill(0x42);

          return new Response(chunkData, {
            status: 206,
            headers: {
              'Content-Range': `bytes ${start}-${end}/${totalSize}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': String(chunkSize),
              'Content-Type': 'video/mp4'
            }
          });
        }
      }

      const fullData = new Uint8Array(totalSize);
      fullData.fill(0x42);
      return new Response(fullData, {
        status: 200,
        headers: {
          'Content-Length': String(totalSize),
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes'
        }
      });
    }

    if (url.pathname === '/unencrypted-hls/master.m3u8') {
      const body = `
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
media.m3u8
`;
      return new Response(body.trim(), {
        status: 200,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
      });
    }

    if (url.pathname === '/unencrypted-hls/media.m3u8') {
      const body = `
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:5
#EXTINF:5.0,
seg-0.ts
#EXTINF:5.0,
seg-1.ts
#EXT-X-ENDLIST
`;
      return new Response(body.trim(), {
        status: 200,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
      });
    }

    if (url.pathname.startsWith('/unencrypted-hls/seg-')) {
      const fakeTS = new Uint8Array(188 * 10);
      for (let i = 0; i < 10; i++) {
        fakeTS[i * 188] = 0x47; // TS Sync byte
      }
      return new Response(fakeTS, {
        status: 200,
        headers: { 'Content-Type': 'video/mp2t' }
      });
    }

    if (url.pathname === '/protected-drm/playlist.m3u8') {
      const body = `
#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fps.example.com",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:10.0,
segment0.mp4
`;
      return new Response(body.trim(), {
        status: 200,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
      });
    }

    return new Response('Not Found', { status: 404 });
  };

  return () => {
    globalThis.fetch = originalFetch;
  };
}
