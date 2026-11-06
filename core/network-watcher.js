/**
 * CourseVault Bulk Downloader - Network Resilience & Auto-Resume Watcher
 *
 * Handles:
 * 1. Immediate detection of internet loss (window 'offline' event & failed fetches)
 * 2. Clean pausing of active downloads without losing chunk offsets
 * 3. Exponential backoff probing to confirm internet restoration
 * 4. Automatic queue resumption once network connectivity is verified
 */

export class NetworkWatcher {
  /**
   * @param {Object} options
   * @param {Function} [options.onOffline]
   * @param {Function} [options.onOnline]
   * @param {number} [options.probeIntervalMs=3000]
   */
  constructor({
    onOffline = null,
    onOnline = null,
    probeIntervalMs = 3000
  } = {}) {
    this.isOnline = (typeof navigator !== 'undefined' && navigator.onLine !== undefined)
      ? navigator.onLine
      : true;
    this.onOffline = onOffline;
    this.onOnline = onOnline;
    this.probeIntervalMs = probeIntervalMs;
    this._probeTimer = null;
    this._isProbing = false;
  }

  /**
   * Starts listening to browser network events
   */
  start() {
    if (typeof window !== 'undefined') {
      window.addEventListener('offline', () => this.handleOffline());
      window.addEventListener('online', () => this.handleOnline());
    } else if (typeof self !== 'undefined' && self.addEventListener) {
      self.addEventListener('offline', () => this.handleOffline());
      self.addEventListener('online', () => this.handleOnline());
    }
  }

  handleOffline() {
    if (!this.isOnline) return;
    this.isOnline = false;
    console.warn('[CourseVault] Internet connection lost. Cleanly pausing active transfers.');

    if (this.onOffline) {
      this.onOffline();
    }

    this.startProbing();
  }

  handleOnline() {
    console.log('[CourseVault] Network interface online detected. Verifying genuine internet reachability...');
    this.verifyConnectivity().then((reachable) => {
      if (reachable && !this.isOnline) {
        this.isOnline = true;
        this.stopProbing();
        console.log('[CourseVault] Internet verified restored. Auto-resuming download queue.');
        if (this.onOnline) {
          this.onOnline();
        }
      }
    });
  }

  /**
   * Probes external reachability using lightweight request
   * @returns {Promise<boolean>}
   */
  async verifyConnectivity() {
    try {
      // Use chrome.runtime.getURL for extension environment, or standard favicon/probe
      const probeUrl = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL)
        ? chrome.runtime.getURL('manifest.json')
        : 'https://www.google.com/favicon.ico';

      const res = await fetch(`${probeUrl}?_cb=${Date.now()}`, {
        method: 'HEAD',
        cache: 'no-store'
      });
      return res.ok || res.status === 200 || res.type === 'opaque';
    } catch (e) {
      return false;
    }
  }

  startProbing() {
    if (this._isProbing) return;
    this._isProbing = true;

    let delay = this.probeIntervalMs;
    const probeLoop = async () => {
      if (!this._isProbing) return;
      const reachable = await this.verifyConnectivity();
      if (reachable) {
        this.handleOnline();
      } else {
        // Exponential backoff up to 15 seconds
        delay = Math.min(15000, delay * 1.5);
        this._probeTimer = setTimeout(probeLoop, delay);
      }
    };

    this._probeTimer = setTimeout(probeLoop, delay);
  }

  stopProbing() {
    this._isProbing = false;
    if (this._probeTimer) {
      clearTimeout(this._probeTimer);
      this._probeTimer = null;
    }
  }
}
