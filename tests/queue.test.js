/**
 * Unit Tests - Queue & Persistence Module
 */

import assert from 'node:assert';
import { QueueManager, QueueItemStatus } from '../core/queue.js';
import { generateReportSummary, generateCSVReport } from '../core/report.js';

export async function runQueueTests() {
  console.log('Testing queue.js and report.js...');

  const queue = new QueueManager();
  await queue.init();
  await queue.clear();

  // 1. Add 700 items in batch to simulate a massive 700-lesson course
  const items = [];
  for (let i = 1; i <= 700; i++) {
    items.push({
      order: i,
      title: `Lesson ${i}: Advanced Topic`,
      pageUrl: `https://example.com/course/lesson-${i}`,
      sizeBytes: 15 * 1024 * 1024,
      expectedDurationSec: 600,
      protected: i === 57 || i === 250 // simulate 2 protected DRM streams
    });
  }

  const added = await queue.addItems(items);
  assert.strictEqual(added.length, 700);

  // 2. Order is frozen 1..700
  const all = await queue.getAllItems();
  assert.strictEqual(all.length, 700);
  assert.strictEqual(all[0].order, 1);
  assert.strictEqual(all[699].order, 700);
  assert.strictEqual(all[0].filename, '1 - Lesson 1: Advanced Topic.mp4');
  assert.strictEqual(all[699].filename, '700 - Lesson 700: Advanced Topic.mp4');

  // Check DRM items marked PROTECTED_SKIPPED
  assert.strictEqual(all[56].status, QueueItemStatus.PROTECTED_SKIPPED);
  assert.strictEqual(all[56].protected, true);
  assert.strictEqual(all[249].status, QueueItemStatus.PROTECTED_SKIPPED);

  // 3. Next queued item respects priority then order
  const next = await queue.getNextQueuedItem();
  assert.strictEqual(next.order, 1);

  // Increase priority of item 42
  await queue.updateItem(all[41].id, { priority: 100 });
  const prioritizedNext = await queue.getNextQueuedItem();
  assert.strictEqual(prioritizedNext.order, 42);

  // Reset item 42 priority back to 0
  await queue.updateItem(all[41].id, { priority: 0 });

  // 4. Test In-Flight Exclusion for Concurrent Downloading
  const inFlightSet = new Set([all[0].id, all[1].id]); // Items 1 & 2 are in flight
  const nextConcurrent = await queue.getNextQueuedItem(inFlightSet);
  assert.strictEqual(nextConcurrent.order, 3, 'Concurrent queue pump must skip in-flight items and return next distinct item');

  // 5. Mark some items VERIFIED, FAILED
  await queue.updateItem(all[0].id, { status: QueueItemStatus.VERIFIED, actualSize: 15 * 1024 * 1024 });
  await queue.updateItem(all[1].id, { status: QueueItemStatus.FAILED, reason: 'Network timeout' });

  // 6. Test Retry Failed Only
  const retriedCount = await queue.retryFailed();
  assert.strictEqual(retriedCount, 1); // Only item 2 reset
  const item2 = await queue.getItem(all[1].id);
  assert.strictEqual(item2.status, QueueItemStatus.QUEUED);

  // 7. Test Report Generation
  const summary = generateReportSummary(all);
  assert.strictEqual(summary.totalExpected, 700);
  assert.strictEqual(summary.protectedSkippedCount, 2);
  assert.ok(summary.drmNotice.includes('Export originals'));

  const csv = generateCSVReport(all.slice(0, 5));
  assert.ok(csv.includes('Order,Original Title,Saved Filename'));
  assert.ok(csv.includes('1 - Lesson 1: Advanced Topic.mp4'));

  console.log('✔ queue.js and report.js tests passed!');
}

