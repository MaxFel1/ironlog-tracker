/* Baut das auslieferbare PWA-Bundle nach dist/.
   App-Dateien und optionale Garmin-Protokollmodule werden kopiert;
   Testwerkzeuge und Quellartefakte bleiben draußen. */
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist');
const files = ['index.html', 'garmin-catalog.js', 'garmin.js', 'garmin-codec.js', 'garmin-ble.js', 'garmin-connect.js', 'garmin-sync.js', 'manifest.json', 'sw.js', 'icon-192.png', 'icon-512.png'];

// Sicherstellen, dass APP_VERSION in index.html und CACHE in sw.js synchron sind
const htmlSrc = await fs.readFile(path.join(root, 'index.html'), 'utf8');
const swSrc = await fs.readFile(path.join(root, 'sw.js'), 'utf8');
const appVerMatch = htmlSrc.match(/const\s+APP_VERSION\s*=\s*["']([^"']+)["']/);
const swVerMatch = swSrc.match(/const\s+CACHE\s*=\s*['"]ironlog-([^'"]+)['"]/);
if (!appVerMatch || !swVerMatch) {
  throw new Error('APP_VERSION in index.html oder CACHE in sw.js nicht gefunden.');
}
if (appVerMatch[1] !== swVerMatch[1]) {
  throw new Error(`Versions-Mismatch: index.html APP_VERSION=${appVerMatch[1]} vs. sw.js CACHE=ironlog-${swVerMatch[1]}`);
}
console.log(`Version: ${appVerMatch[1]} (index.html ↔ sw.js synchron)\n`);

await fs.mkdir(out, {recursive: true});
for (const file of files) await fs.rm(path.join(out, file), {force: true});

for (const file of files) {
  const bytes = await fs.readFile(path.join(root, file));
  await fs.writeFile(path.join(out, file), bytes);
  console.log(`${file.padEnd(14)} ${String(bytes.length).padStart(7)} Bytes  ${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}`);
}
console.log(`\nBundle: ${path.relative(process.cwd(), out)}/  (${files.length} Dateien)`);
