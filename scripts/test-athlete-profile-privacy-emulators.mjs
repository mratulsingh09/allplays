import { copyFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const root = resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const { projectId, host, ports } = require('../functions/test/athlete-profile-privacy-local.cjs');
if (process.versions.node.split('.')[0] !== '22') throw new Error('Node 22 required for the isolated privacy suite');
const at = port => ({ host, port });
const dir = mkdtempSync(join(tmpdir(), 'allplays-privacy-emulators-'));
try {
  symlinkSync(join(root, 'functions/node_modules'), join(dir, 'node_modules'));
  for (const name of ['firestore.rules', 'storage.rules']) copyFileSync(join(root, name), join(dir, name));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    main: 'index.cjs', engines: { node: '22' },
    dependencies: { 'firebase-admin': '12.7.0', 'firebase-functions': '5.1.1' }
  }));
  writeFileSync(join(dir, 'index.cjs'),
    `module.exports = require(${JSON.stringify(join(root, 'functions/test/athlete-profile-privacy-worker.cjs'))});\n`);
  writeFileSync(join(dir, 'firebase.json'), JSON.stringify({
    functions: { source: '.', ignore: ['node_modules', 'firebase.json'] },
    firestore: { rules: 'firestore.rules' }, storage: { rules: 'storage.rules' },
    emulators: {
      auth: at(ports.auth), firestore: { ...at(ports.firestore), websocketPort: 9550 },
      functions: at(ports.functions), storage: at(ports.storage), eventarc: at(9399),
      hub: at(4502), logging: at(4602), ui: { enabled: false }, singleProjectMode: true
    }
  }));
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, JAVA_HOME: process.env.JAVA_HOME,
    CI: 'true', GCLOUD_PROJECT: projectId, FIREBASE_CLI_DISABLE_TELEMETRY: '1'
  };
  const result = spawnSync(join(root, 'node_modules/.bin/firebase'), [
    'emulators:exec', '--config', join(dir, 'firebase.json'), '--project', projectId,
    '--only', 'auth,firestore,functions,storage',
    `node --test ${JSON.stringify(join(root, 'functions/test/athlete-profile-privacy.emulator.cjs'))}`
  ], { cwd: dir, env, stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
