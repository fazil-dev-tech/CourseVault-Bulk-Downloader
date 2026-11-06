import fs from 'node:fs';
import assert from 'node:assert';

const files = [
  'background/service-worker.js',
  'content/detector.js',
  'offscreen/offscreen.js',
  'ui/popup.js',
  'ui/dashboard.js'
];

const sent = new Set();
const received = new Set();

files.forEach(f => {
  const code = fs.readFileSync(f, 'utf8');
  const sendMatches = code.matchAll(/type:\s*['"]([A-Z_]+)['"]/g);
  for (const m of sendMatches) sent.add(m[1]);
  const recvMatches = code.matchAll(/(?:message|msg)\.type\s*===\s*['"]([A-Z_]+)['"]|case\s*['"]([A-Z_]+)['"]/g);
  for (const m of recvMatches) {
    if (m[1]) received.add(m[1]);
    if (m[2]) received.add(m[2]);
  }
});

console.log('Total sent message types:', sent.size);
console.log('Total received message types:', received.size);

const allowedExternal = new Set(['OPEN_OPTIONS', 'OPEN_DASHBOARD']); // handled by chrome or UI
for (const s of sent) {
  if (!received.has(s) && !allowedExternal.has(s)) {
    console.warn('Sent type with no direct listener:', s);
  }
}

console.log('✔ Message passing audit complete!');

