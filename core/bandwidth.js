/**
 * CourseVault Bulk Downloader - Bandwidth & Rate Limiting Module
 *
 * Implements:
 * 1. Rolling throughput measurement (MB/s)
 * 2. Adaptive concurrency regulation (scaling up when speed rises, backoff on 429/5xx)
 * 3. Optional hard speed cap (token-bucket / sleep delay)
 * 4. Time window schedule checking (e.g. 1 AM to 6 AM)
 * 5. Retry-After header parsing
 */

export class BandwidthManager {
  /**
   * @param {Object} options
   * @param {number} [options.speedCapMBs=0] - 0 for unlimited, or e.g. 5 for 5 MB/s cap
   * @param {number} [options.minConcurrency=1]
   * @param {number} [options.maxConcurrency=16]
   * @param {number} [options.initialConcurrency=4]
   */
  constructor({
    speedCapMBs = 0,
    minConcurrency = 1,
    maxConcurrency = 16,
    initialConcurrency = 4
  } = {}) {
    this.speedCapMBs = speedCapMBs;
    this.minConcurrency = minConcurrency;
    this.maxConcurrency = maxConcurrency;
    this.currentConcurrency = initialConcurrency;

    // Sliding window samples: array of { timestamp, bytes }
    this._samples = [];
    this._windowDurationMs = 3000; // 3 second rolling window

    // Pacing for speed cap
    this._lastTokenUpdate = Date.now();
    this._tokens = 0; // bytes allowance

    // Concurrency tuning history
    this._lastTuningTime = Date.now();
    this._lastThroughput = 0;
    this._concurrencyDirection = 1; // +1 increasing, -1 decreasing
  }

  /**
   * Records newly received bytes to measure rolling throughput
   * @param {number} byteCount
   */
  recordBytes(byteCount) {
    if (byteCount <= 0) return;
    const now = Date.now();
    this._samples.push({ timestamp: now, bytes: byteCount });
    this._cleanupOldSamples(now);
  }

  _cleanupOldSamples(now) {
    const cutoff = now - this._windowDurationMs;
    while (this._samples.length > 0 && this._samples[0].timestamp < cutoff) {
      this._samples.shift();
    }
  }

  /**
   * Returns current rolling throughput in Bytes/sec
   * @returns {number}
   */
  getRollingThroughputBps() {
    const now = Date.now();
    this._cleanupOldSamples(now);

    if (this._samples.length === 0) return 0;

    let totalBytes = 0;
    for (const sample of this._samples) {
      totalBytes += sample.bytes;
    }

    const firstTime = this._samples[0].timestamp;
    const elapsedSec = Math.max(0.5, (now - firstTime) / 1000);
    const durationSec = Math.min(this._windowDurationMs / 1000, elapsedSec);
    return totalBytes / durationSec;
  }

  /**
   * Returns current rolling throughput in Megabytes/sec (MB/s)
   * @returns {number}
   */
  getRollingThroughputMBps() {
    return this.getRollingThroughputBps() / (1024 * 1024);
  }

  /**
   * Dynamically tunes concurrency every few seconds based on bandwidth trend
   */
  tuneConcurrency() {
    const now = Date.now();
    if (now - this._lastTuningTime < 5000) {
      return this.currentConcurrency;
    }

    const currentThroughput = this.getRollingThroughputBps();
    if (currentThroughput > 0 && this._lastThroughput > 0) {
      const delta = (currentThroughput - this._lastThroughput) / this._lastThroughput;

      if (delta > 0.08) {
        // Bandwidth increased significantly: continue in current direction
        this.currentConcurrency = Math.min(
          this.maxConcurrency,
          Math.max(this.minConcurrency, this.currentConcurrency + this._concurrencyDirection)
        );
      } else if (delta < -0.15) {
        // Throughput dropped significantly: reverse direction
        this._concurrencyDirection *= -1;
        this.currentConcurrency = Math.min(
          this.maxConcurrency,
          Math.max(this.minConcurrency, this.currentConcurrency + this._concurrencyDirection)
        );
      }
    }

    this._lastThroughput = currentThroughput;
    this._lastTuningTime = now;
    return this.currentConcurrency;
  }

  /**
   * Backs off concurrency immediately when server returns 429 / 503
   */
  onRateLimitEncountered() {
    this.currentConcurrency = Math.max(this.minConcurrency, Math.floor(this.currentConcurrency / 2));
    this._concurrencyDirection = -1;
  }

  /**
   * Throttles execution if a speed cap is active
   * @param {number} bytesToTransfer
   * @returns {Promise<void>}
   */
  async throttle(bytesToTransfer) {
    if (!this.speedCapMBs || this.speedCapMBs <= 0) return;

    const maxBytesPerSec = this.speedCapMBs * 1024 * 1024;
    const now = Date.now();
    const elapsedSec = (now - this._lastTokenUpdate) / 1000;
    this._lastTokenUpdate = now;

    this._tokens = Math.min(maxBytesPerSec * 2, this._tokens + elapsedSec * maxBytesPerSec);

    if (this._tokens < bytesToTransfer) {
      const neededTokens = bytesToTransfer - this._tokens;
      const delayMs = (neededTokens / maxBytesPerSec) * 1000;
      await new Promise(r => setTimeout(r, Math.min(delayMs, 10000)));
      this._tokens = 0;
    } else {
      this._tokens -= bytesToTransfer;
    }
  }

  /**
   * Parses standard HTTP Retry-After header
   * @param {string|null} retryAfterHeader
   * @returns {number} Delay in milliseconds
   */
  static parseRetryAfter(retryAfterHeader) {
    if (!retryAfterHeader) return 2000;

    // Check if integer seconds
    const seconds = parseInt(retryAfterHeader, 10);
    if (!isNaN(seconds)) {
      return Math.max(1000, seconds * 1000);
    }

    // Check if HTTP date string
    const targetDate = new Date(retryAfterHeader);
    if (!isNaN(targetDate.getTime())) {
      const diffMs = targetDate.getTime() - Date.now();
      return Math.max(1000, diffMs);
    }

    return 2000;
  }

  /**
   * Checks if current time is within user-specified active hours
   *
   * @param {Object} schedule
   * @param {boolean} schedule.enabled
   * @param {string} schedule.startTime - "HH:MM" 24h format (e.g. "01:00")
   * @param {string} schedule.endTime - "HH:MM" 24h format (e.g. "06:00")
   * @returns {{ isAllowed: boolean, msUntilNextWindow: number }}
   */
  static checkSchedule(schedule) {
    if (!schedule || !schedule.enabled || !schedule.startTime || !schedule.endTime) {
      return { isAllowed: true, msUntilNextWindow: 0 };
    }

    const now = new Date();
    const currentMins = now.getHours() * 60 + now.getMinutes();

    const [sH, sM] = schedule.startTime.split(':').map(Number);
    const [eH, eM] = schedule.endTime.split(':').map(Number);
    const startMins = sH * 60 + sM;
    const endMins = eH * 60 + eM;

    let isAllowed = false;
    if (startMins <= endMins) {
      // Normal range within same day (e.g. 09:00 to 17:00)
      isAllowed = currentMins >= startMins && currentMins < endMins;
    } else {
      // Overnight range (e.g. 23:00 to 06:00)
      isAllowed = currentMins >= startMins || currentMins < endMins;
    }

    let msUntilNext = 0;
    if (!isAllowed) {
      let minsUntilStart = startMins - currentMins;
      if (minsUntilStart < 0) minsUntilStart += 24 * 60;
      msUntilNext = minsUntilStart * 60 * 1000;
    }

    return { isAllowed, msUntilNextWindow: msUntilNext };
  }
}

