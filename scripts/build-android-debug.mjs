import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const rootDir = resolve(import.meta.dirname, '..');
const androidDir = resolve(rootDir, 'android');
const isWin = process.platform === 'win32';

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    shell: isWin
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

run(isWin ? 'npm.cmd' : 'npm', ['run', 'cap:sync'], rootDir);
run(isWin ? 'gradlew.bat' : './gradlew', ['assembleDebug'], androidDir);
