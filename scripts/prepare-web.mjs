import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const rootDir = resolve(import.meta.dirname, '..');
const outDir = resolve(rootDir, 'www');

// Only stage the static PWA files into www/ so Capacitor never bundles
// node_modules, android/, scripts/, or repository metadata into the APK.
const webEntries = ['index.html', 'manifest.json', 'sw.js', 'css', 'js'];

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

for (const entry of webEntries) {
  const src = resolve(rootDir, entry);
  const dest = resolve(outDir, entry);
  if (existsSync(src)) {
    cpSync(src, dest, { recursive: true });
  }
}

console.log(`[prepare:web] Staged ${webEntries.join(', ')} -> www/`);
