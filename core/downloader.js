/**
 * CourseVault Bulk Downloader - Chunked Parallel Range Downloader
 *
 * Implements:
 * 1. HEAD / Range probe to detect Accept-Ranges: bytes and Content-Length
 * 2. Parallel chunked downloading (4-8 chunks of 4-16MB)
 * 3. Fallback to sequential streaming if Range is unsupported
 * 4. Incremental SHA-256 calculation
 * 5. Exponential backoff with jitter (up to 6 retries per chunk)
 * 6. Resume capability from last verified chunk offset
 * 7. Network pause detection & preservation of completed chunks
 */

import { IncrementalHasher } from './verify.js';

export class NetworkDisconnectedError extends Error {
  constructor(message = 'Network connection lost during download') {
    super(message);
    this.name = 'NetworkDisconnectedError';
    this.isNetworkError = true;
  }
}

export class ChunkedDownloader {
  /**
   * @param {Object} options
   * @param {number} [options.chunkSize=8388608] - 8MB default chunk size
   * @param {number} [options.concurrency=4] - Parallel chunks per file
   * @param {number} [options.maxRetries=6] - Per-chunk retry limit
   * @param {Object} [options.bandwidthManager]
   */
  constructor({
    chunkSize = 8 * 1024 * 1024,
    concurrency = 4,
    maxRetries = 6,
    bandwidthManager = null
  } = {}) {
    this.chunkSize = chunkSize;
    this.concurrency = concurrency;
    this.maxRetries = maxRetries;
    this.bandwidthManager = bandwidthManager;
  }

  /**
   * Probes URL to check Content-Length and Range support
   *
   * @param {string} url
   * @param {Record<string, string>} [headers={}]
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ supportsRange: boolean, contentLength: number, contentType: string }>}
   */
  async probeUrl(url, headers = {}, signal = null) {
    try {
      const headRes = await fetch(url, { method: 'HEAD', headers, signal });
      if (headRes.ok) {
        const acceptRanges = headRes.headers.get('accept-ranges');
        const contentLength = parseInt(headRes.headers.get('content-length') || '0', 10);
        const contentType = headRes.headers.get('content-type') || '';
        const supportsRange = acceptRanges === 'bytes' && contentLength > 0;
        return { supportsRange, contentLength, contentType };
      }
    } catch (e) {
      // Fall through to GET probe
    }

    // Small GET range request (bytes=0-0)
    try {
      const probeRes = await fetch(url, {
        method: 'GET',
        headers: { ...headers, Range: 'bytes=0-0' },
        signal
      });

      if (probeRes.status === 206) {
        const contentRange = probeRes.headers.get('content-range') || '';
        const match = /\/(\d+)$/.exec(contentRange);
        const contentLength = match ? parseInt(match[1], 10) : 0;
        return {
          supportsRange: true,
          contentLength,
          contentType: probeRes.headers.get('content-type') || ''
        };
      } else if (probeRes.ok) {
        const contentLength = parseInt(probeRes.headers.get('content-length') || '0', 10);
        return {
          supportsRange: false,
          contentLength,
          contentType: probeRes.headers.get('content-type') || ''
        };
      }
    } catch (err) {
      // Return conservative fallback
    }

    return { supportsRange: false, contentLength: 0, contentType: '' };
  }

  /**
   * Downloads a direct file using parallel range chunks or sequential streaming
   */
  async downloadFile({
    url,
    headers = {},
    fileWriter = null,
    completedChunkIndices = [],
    onChunkComplete = null,
    onProgress = null,
    onUrlExpired = null,
    signal = null
  }) {
    const probe = await this.probeUrl(url, headers, signal);
    const hasher = new IncrementalHasher();
    await hasher.init();

    if (probe.supportsRange && probe.contentLength > 0) {
      return this._downloadParallelChunks({
        url,
        headers,
        totalSize: probe.contentLength,
        fileWriter,
        completedChunkIndices,
        hasher,
        onChunkComplete,
        onProgress,
        onUrlExpired,
        signal
      });
    } else {
      return this._downloadSequential({
        url,
        headers,
        expectedLength: probe.contentLength,
        fileWriter,
        hasher,
        onProgress,
        onUrlExpired,
        signal
      });
    }
  }

  async _downloadParallelChunks({
    url,
    headers,
    totalSize,
    fileWriter,
    completedChunkIndices,
    hasher,
    onChunkComplete,
    onProgress,
    onUrlExpired,
    signal
  }) {
    let currentUrl = url;
    const numChunks = Math.ceil(totalSize / this.chunkSize);
    const completedSet = new Set(completedChunkIndices);
    const chunkBuffers = fileWriter ? null : new Array(numChunks);
    let downloadedBytes = 0;

    const chunkDefs = [];
    for (let i = 0; i < numChunks; i++) {
      const start = i * this.chunkSize;
      const end = Math.min(start + this.chunkSize - 1, totalSize - 1);
      chunkDefs.push({ index: i, start, end, size: end - start + 1 });
    }

    let activeIndex = 0;
    const fetchChunk = async (chunkDef) => {
      let attempt = 0;
      while (attempt <= this.maxRetries) {
        if (signal && signal.aborted) throw new Error('Download aborted');

        // Check if device went offline
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          throw new NetworkDisconnectedError('Device is offline');
        }

        try {
          if (this.bandwidthManager) {
            await this.bandwidthManager.throttle(chunkDef.size);
          }

          const rangeHeaders = {
            ...headers,
            Range: `bytes=${chunkDef.start}-${chunkDef.end}`
          };

          const timeoutCtrl = new AbortController();
          const timer = setTimeout(() => {
            timeoutCtrl.abort(new Error('Chunk fetch timeout'));
          }, 35000);

          const onAbort = () => timeoutCtrl.abort(new Error('Download aborted'));
          if (signal) signal.addEventListener('abort', onAbort, { once: true });

          let res;
          try {
            res = await fetch(currentUrl, { headers: rangeHeaders, signal: timeoutCtrl.signal });
          } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
          }

          if (!res.ok && res.status !== 206) {
            // Check for expired signed URLs (401, 403, 410)
            if ((res.status === 401 || res.status === 403 || res.status === 410) && onUrlExpired) {
              try {
                const refreshed = await onUrlExpired();
                if (refreshed) {
                  currentUrl = refreshed;
                  res = await fetch(currentUrl, { headers: rangeHeaders, signal });
                }
              } catch (e) {}
            }

            if (!res.ok && res.status !== 206) {
              if (res.status === 429 || res.status === 503) {
                if (this.bandwidthManager) this.bandwidthManager.onRateLimitEncountered();
                const retryAfterHeader = res.headers.get('retry-after');
                if (retryAfterHeader) {
                  const retrySec = parseInt(retryAfterHeader, 10);
                  if (!isNaN(retrySec) && retrySec > 0) {
                    await new Promise(r => setTimeout(r, Math.min(retrySec * 1000, 30000)));
                  }
                }
              }
              throw new Error(`HTTP ${res.status}`);
            }
          }

          const data = new Uint8Array(await res.arrayBuffer());

          if (this.bandwidthManager) {
            this.bandwidthManager.recordBytes(data.byteLength);
          }

          // Write chunk directly to file at byte offset
          if (fileWriter && fileWriter.writeAtOffset) {
            await fileWriter.writeAtOffset(data, chunkDef.start);
          } else if (chunkBuffers) {
            chunkBuffers[chunkDef.index] = data;
          }

          downloadedBytes += data.byteLength;
          hasher.update(data);

          if (onChunkComplete) {
            onChunkComplete(chunkDef.index, chunkDef.start, chunkDef.end);
          }
          if (onProgress) {
            onProgress(downloadedBytes, totalSize);
          }

          return;
        } catch (err) {
          if (err instanceof NetworkDisconnectedError || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
            throw new NetworkDisconnectedError('Network disconnected mid-transfer');
          }

          attempt++;
          if (attempt > this.maxRetries || (signal && signal.aborted)) {
            throw new Error(`Chunk ${chunkDef.index} failed after ${this.maxRetries} retries: ${err.message}`);
          }
          const delay = Math.min(6000, 250 * Math.pow(2, attempt) + Math.random() * 200);
          await new Promise(r => setTimeout(r, delay));
        }
      }
    };

    const workerCount = Math.min(this.concurrency, numChunks);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        if (signal && signal.aborted) break;
        const i = activeIndex++;
        if (i >= numChunks) break;

        if (completedSet.has(i)) {
          downloadedBytes += chunkDefs[i].size;
          continue;
        }

        await fetchChunk(chunkDefs[i]);
      }
    });

    await Promise.all(workers);

    const checksum = await hasher.digest();
    return {
      totalBytes: totalSize,
      checksum,
      chunks: chunkBuffers
    };
  }

  async _downloadSequential({
    url,
    headers,
    expectedLength,
    fileWriter,
    hasher,
    onProgress,
    onUrlExpired,
    signal
  }) {
    let currentUrl = url;
    let res = await fetch(currentUrl, { headers, signal });
    if (!res.ok && (res.status === 401 || res.status === 403 || res.status === 410) && onUrlExpired) {
      try {
        const refreshed = await onUrlExpired();
        if (refreshed) {
          currentUrl = refreshed;
          res = await fetch(currentUrl, { headers, signal });
        }
      } catch (e) {}
    }
    if (!res.ok) {
      throw new Error(`Sequential download failed: HTTP ${res.status}`);
    }

    const reader = res.body ? res.body.getReader() : null;
    let downloadedBytes = 0;
    const memoryChunks = fileWriter ? null : [];

    if (reader) {
      while (true) {
        if (signal && signal.aborted) throw new Error('Download aborted');
        const { done, value } = await reader.read();
        if (done) break;

        if (this.bandwidthManager) {
          await this.bandwidthManager.throttle(value.byteLength);
          this.bandwidthManager.recordBytes(value.byteLength);
        }

        hasher.update(value);
        downloadedBytes += value.byteLength;

        if (fileWriter && fileWriter.write) {
          await fileWriter.write(value);
        } else if (memoryChunks) {
          memoryChunks.push(value);
        }

        if (onProgress) {
          onProgress(downloadedBytes, expectedLength || downloadedBytes);
        }
      }
    } else {
      const data = new Uint8Array(await res.arrayBuffer());
      hasher.update(data);
      downloadedBytes = data.byteLength;
      if (fileWriter && fileWriter.write) {
        await fileWriter.write(data);
      } else if (memoryChunks) {
        memoryChunks.push(data);
      }
    }

    const checksum = await hasher.digest();
    return {
      totalBytes: downloadedBytes,
      checksum,
      chunks: memoryChunks
    };
  }
}
