/**
 * CourseVault Bulk Downloader - Queue Orchestration & IndexedDB Persistence
 *
 * Implements:
 * 1. Priority queue with robust state machine:
 *    IDLE -> QUEUED -> DOWNLOADING -> VERIFYING -> VERIFIED / FAILED / PROTECTED_SKIPPED / PAUSED
 * 2. Full persistence in IndexedDB across browser restarts and system sleeps
 * 3. Exact playlist order freezing (never renumbers skipped or failed items)
 * 4. Chunk progress tracking for immediate resume
 * 5. Drag-and-drop re-ordering support
 */

const DB_NAME = 'CourseVault_QueueDB';
const DB_VERSION = 1;
const ITEM_STORE = 'queue_items';
const STATE_STORE = 'queue_state';

export const QueueItemStatus = {
  QUEUED: 'QUEUED',
  DOWNLOADING: 'DOWNLOADING',
  VERIFYING: 'VERIFYING',
  VERIFIED: 'VERIFIED',
  FAILED: 'FAILED',
  NEEDS_ATTENTION: 'NEEDS_ATTENTION',
  PROTECTED_SKIPPED: 'PROTECTED_SKIPPED',
  PAUSED: 'PAUSED'
};

export class QueueManager {
  constructor() {
    this._db = null;
    this._isPaused = false;
  }

  /**
   * Initializes the IndexedDB database
   * @returns {Promise<IDBDatabase>}
   */
  async init() {
    if (this._db) return this._db;

    if (typeof indexedDB === 'undefined') {
      // Return mock in-memory store for non-browser testing
      this._db = new InMemoryQueueStore();
      return this._db;
    }

    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(ITEM_STORE)) {
          const store = db.createObjectStore(ITEM_STORE, { keyPath: 'id' });
          store.createIndex('order', 'order', { unique: false });
          store.createIndex('status', 'status', { unique: false });
          store.createIndex('priority', 'priority', { unique: false });
        }
        if (!db.objectStoreNames.contains(STATE_STORE)) {
          db.createObjectStore(STATE_STORE);
        }
      };
      req.onsuccess = () => {
        this._db = req.result;
        resolve(this._db);
      };
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * Adds new items to the queue, preserving 1-based order
   *
   * @param {Array<Object>} items
   * @returns {Promise<Array<Object>>}
   */
  async addItems(items) {
    const db = await this.init();
    const existing = await this.getAllItems();
    let currentMaxOrder = existing.reduce((max, it) => Math.max(max, it.order || 0), 0);

    const newItems = items.map((raw, idx) => {
      currentMaxOrder++;
      const order = raw.order > 0 ? raw.order : currentMaxOrder;
      const id = raw.id || `item_${order}_${Date.now()}_${idx}`;
      return {
        id,
        order,
        title: raw.title || `Lesson ${order}`,
        filename: raw.filename || `${order} - ${raw.title || `Lesson ${order}`}.mp4`,
        pageUrl: raw.pageUrl || '',
        status: raw.protected ? QueueItemStatus.PROTECTED_SKIPPED : QueueItemStatus.QUEUED,
        priority: raw.priority || 0,
        progress: 0,
        bytesDownloaded: 0,
        sizeBytes: raw.sizeBytes || 0,
        expectedDurationSec: raw.expectedDurationSec || 0,
        actualDurationSec: 0,
        checksum: '',
        qualityLabel: raw.qualityLabel || 'Source',
        sources: raw.sources || [],
        selectedSource: raw.selectedSource || (raw.sources && raw.sources[0]) || null,
        protected: !!raw.protected,
        reason: raw.protected ? 'Protected DRM stream. Export originals from platform dashboard.' : '',
        attempts: 0,
        completedChunkIndices: [],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
    });

    return new Promise((resolve, reject) => {
      const tx = db.transaction(ITEM_STORE, 'readwrite');
      const store = tx.objectStore(ITEM_STORE);
      for (const item of newItems) {
        store.put(item);
      }
      tx.oncomplete = () => resolve(newItems);
      tx.onerror = () => reject(tx.error);
    });
  }

  /**
   * Retrieves an item by its ID
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  async getItem(id) {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(ITEM_STORE, 'readonly');
      const req = tx.objectStore(ITEM_STORE).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * Updates fields of an item in the queue
   * @param {string} id
   * @param {Object} changes
   * @returns {Promise<Object>} Updated item
   */
  async updateItem(id, changes) {
    const db = await this.init();
    const item = await this.getItem(id);
    if (!item) {
      throw new Error(`Item ${id} not found in queue`);
    }

    const updated = {
      ...item,
      ...changes,
      updatedAt: Date.now()
    };

    return new Promise((resolve, reject) => {
      const tx = db.transaction(ITEM_STORE, 'readwrite');
      tx.objectStore(ITEM_STORE).put(updated);
      tx.oncomplete = () => resolve(updated);
      tx.onerror = () => reject(tx.error);
    });
  }

  /**
   * Returns all items ordered by playlist order
   * @returns {Promise<Array<Object>>}
   */
  async getAllItems() {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(ITEM_STORE, 'readonly');
      const store = tx.objectStore(ITEM_STORE);
      const req = store.getAll();
      req.onsuccess = () => {
        const items = req.result || [];
        // Sort by order ascending
        items.sort((a, b) => (a.order || 0) - (b.order || 0));
        resolve(items);
      };
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * Returns the next queued item to download, respecting priority then order
   * @param {Set<string>|null} [excludeIds=null] - IDs currently active in memory
   * @returns {Promise<Object|null>}
   */
  async getNextQueuedItem(excludeIds = null) {
    if (this._isPaused) return null;
    const items = await this.getAllItems();
    const queued = items.filter(it => it.status === QueueItemStatus.QUEUED && (!excludeIds || !excludeIds.has(it.id)));
    if (queued.length === 0) return null;

    // Sort by priority descending, then order ascending
    queued.sort((a, b) => {
      if ((b.priority || 0) !== (a.priority || 0)) {
        return (b.priority || 0) - (a.priority || 0);
      }
      return (a.order || 0) - (b.order || 0);
    });

    return queued[0];
  }

  /**
   * Reorders items (e.g. from drag-and-drop before job start)
   *
   * @param {Array<string>} orderedIds - Array of item IDs in desired new order
   */
  async reorderItems(orderedIds) {
    const items = await this.getAllItems();
    const itemMap = new Map(items.map(it => [it.id, it]));

    const db = await this.init();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(ITEM_STORE, 'readwrite');
      const store = tx.objectStore(ITEM_STORE);

      orderedIds.forEach((id, index) => {
        const it = itemMap.get(id);
        if (it) {
          it.order = index + 1;
          it.updatedAt = Date.now();
          store.put(it);
        }
      });

      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  /**
   * Resets all failed or needs_attention items back to QUEUED
   */
  async retryFailed() {
    const items = await this.getAllItems();
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(ITEM_STORE, 'readwrite');
      const store = tx.objectStore(ITEM_STORE);
      let count = 0;

      for (const item of items) {
        if (item.status === QueueItemStatus.FAILED || item.status === QueueItemStatus.NEEDS_ATTENTION) {
          item.status = QueueItemStatus.QUEUED;
          item.reason = '';
          item.attempts = 0;
          item.updatedAt = Date.now();
          store.put(item);
          count++;
        }
      }

      tx.oncomplete = () => resolve(count);
      tx.onerror = () => reject(tx.error);
    });
  }

  /**
   * Clears the entire queue
   */
  async clear() {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(ITEM_STORE, 'readwrite');
      tx.objectStore(ITEM_STORE).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  setPaused(paused) {
    this._isPaused = !!paused;
  }

  isPaused() {
    return this._isPaused;
  }
}

/**
 * In-Memory Fallback for Node.js unit tests
 */
class InMemoryQueueStore {
  constructor() {
    this._items = new Map();
  }

  transaction() {
    const store = this._items;
    return {
      objectStore: () => ({
        put: (item) => store.set(item.id, item),
        get: (id) => {
          const req = { onsuccess: null, onerror: null, result: store.get(id) || null };
          setTimeout(() => { if (req.onsuccess) req.onsuccess({ target: req }); }, 0);
          return req;
        },
        getAll: () => {
          const req = { onsuccess: null, onerror: null, result: Array.from(store.values()) };
          setTimeout(() => { if (req.onsuccess) req.onsuccess({ target: req }); }, 0);
          return req;
        },
        clear: () => store.clear()
      }),
      set oncomplete(cb) { setTimeout(cb, 5); },
      set onerror(cb) {}
    };
  }
}
