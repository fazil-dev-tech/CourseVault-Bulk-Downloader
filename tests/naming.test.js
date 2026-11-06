/**
 * Unit Tests - Naming Module
 */

import assert from 'node:assert';
import { sanitizeTitle, buildFileName, applyRenameTemplate } from '../core/naming.js';

export async function runNamingTests() {
  console.log('Testing naming.js...');

  // 1. Exact title preservation (same wording, casing, spelling)
  const title1 = 'Introduction to the Course';
  assert.strictEqual(
    buildFileName({ order: 1, title: title1 }),
    '1 - Introduction to the Course.mp4'
  );

  const title700 = 'Final Revision and Next Steps';
  assert.strictEqual(
    buildFileName({ order: 700, title: title700 }),
    '700 - Final Revision and Next Steps.mp4'
  );

  // 2. Preserves non-Latin scripts and emoji
  const hindiTitle = 'अध्याय १ - पायथन प्रोग्रामिंग सीखें';
  assert.strictEqual(
    buildFileName({ order: 5, title: hindiTitle }),
    '5 - अध्याय १ - पायथन प्रोग्रामिंग सीखें.mp4'
  );

  const emojiTitle = '🚀 Deep Dive - Advanced Algorithms 🧠 & Systems';
  assert.strictEqual(
    buildFileName({ order: 42, title: emojiTitle }),
    '42 - 🚀 Deep Dive - Advanced Algorithms 🧠 & Systems.mp4'
  );

  // 3. Sanitizes forbidden OS characters \ / : * ? " < > |
  const unsafeTitle = 'Lesson 3: What is "React"? <A Deep Dive> | Part 1/2 *Must Watch*';
  const cleanFilename = buildFileName({ order: 3, title: unsafeTitle });
  assert.strictEqual(
    cleanFilename,
    '3 - Lesson 3 What is React A Deep Dive Part 1 - 2 Must Watch.mp4'
  );
  assert.ok(!/[\\\/:*?"<>|]/.test(cleanFilename));

  // 4. Windows reserved device names (CON, PRN, AUX, NUL, COM1...)
  assert.strictEqual(sanitizeTitle('CON'), 'CON_');
  assert.strictEqual(sanitizeTitle('prn'), 'prn_');
  assert.strictEqual(sanitizeTitle('NUL'), 'NUL_');
  assert.strictEqual(buildFileName({ order: 10, title: 'CON' }), '10 - CON_.mp4');

  // 5. Truncates only end of title if total length exceeds 240 chars (never order or extension)
  const veryLongTitle = 'A'.repeat(300);
  const truncatedFilename = buildFileName({ order: 555, title: veryLongTitle, maxPathLength: 240 });
  assert.ok(truncatedFilename.startsWith('555 - '));
  assert.ok(truncatedFilename.endsWith('.mp4'));
  assert.ok(truncatedFilename.length <= 240);
  assert.ok(truncatedFilename.length > 200);

  // 6. Zero-padding option
  assert.strictEqual(
    buildFileName({ order: 7, title: 'Intro', padNumbers: true, totalCount: 700 }),
    '007 - Intro.mp4'
  );
  assert.strictEqual(
    buildFileName({ order: 25, title: 'Intro', padNumbers: true, padWidth: 4 }),
    '0025 - Intro.mp4'
  );

  // 7. Rename-only helper
  const renamed = applyRenameTemplate('10 - Old Name.mp4', 10, 'New Touching Title');
  assert.strictEqual(renamed, '10 - New Touching Title.mp4');

  // 8. Real-world session naming preservation: "01 Orientation Recording", "02 Course Objective"
  assert.strictEqual(
    buildFileName({ order: 1, title: '01 Orientation Recording' }),
    '01 Orientation Recording.mp4'
  );
  assert.strictEqual(
    buildFileName({ order: 2, title: '02 Course Objective' }),
    '02 Course Objective.mp4'
  );
  assert.strictEqual(
    buildFileName({ order: 3, title: '03 Why did we choose Python?' }),
    '03 Why did we choose Python.mp4'
  );
  assert.strictEqual(
    buildFileName({ order: 99, title: '01 Orientation Recording' }),
    '01 Orientation Recording.mp4',
    'Pre-numbered session title must never get redundant order prepended'
  );
  assert.strictEqual(
    buildFileName({ order: 1, title: '01 Orientation Recording', ext: 'com/video/11783' }),
    '01 Orientation Recording.mp4',
    'Invalid URL path extensions must be safely sanitized to mp4'
  );

  // 9. Target folder relative path construction for trms/
  const targetFolder = 'trms';
  const fname = buildFileName({ order: 1, title: '01 Orientation Recording' });
  const fullRelativePath = `${targetFolder}/${fname}`;
  assert.strictEqual(fullRelativePath, 'trms/01 Orientation Recording.mp4');
  assert.ok(!/[\\:*?"<>|]/.test(fullRelativePath));

  console.log('✔ naming.js tests passed!');
}
