import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { patchSource, sessionFile, isPatched, MARKER } from '../src/ytcrPatch.js';
import { readGit, buildInfo } from '../src/buildInfo.js';

const installed = readFileSync(sessionFile(), 'utf8');
const original = installed.split('\n').filter((l) => !l.includes(MARKER)).join('\n');

test('yt-cast-receiver: Session.end() is patched to clear the lounge token refresh timer', () => {
  const { src, status } = patchSource(original);
  assert.equal(status, 'patched');
  const end = src.slice(src.indexOf('    async end(error) {'));
  const fix = end.indexOf(MARKER);
  assert.ok(fix > 0 && fix < end.indexOf('try {'), 'first thing once the session is stopping');
  assert.match(end.slice(fix, end.indexOf('\n', fix)), /_Session_clearLoungeTokenRefreshTimer\)\.call\(this\);$/);
  assert.equal(patchSource(src).status, 'already', 'idempotent');
  assert.deepEqual(patchSource('class Session { async end() {} }'), { src: 'class Session { async end() {} }', status: 'missing' });
});

test('the installed yt-cast-receiver is patched (postinstall)', () => {
  assert.equal(isPatched(), true);
});

test('the build is read from .git, loose or packed refs, or from build-info.json', () => {
  const repo = (head, files = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'git-'));
    mkdirSync(path.join(dir, '.git', 'refs', 'heads', 'feature'), { recursive: true });
    writeFileSync(path.join(dir, '.git', 'HEAD'), head + '\n');
    for (const [f, c] of Object.entries(files)) writeFileSync(path.join(dir, '.git', f), c);
    return dir;
  };
  const sha = 'e74cdd9' + '0'.repeat(33);
  assert.deepEqual(readGit(repo('ref: refs/heads/feature/x', { 'refs/heads/feature/x': sha + '\n' })), { commit: 'e74cdd9', ref: 'feature/x' });
  assert.deepEqual(readGit(repo('ref: refs/heads/main', { 'packed-refs': `# pack-refs\n${sha} refs/heads/main\n` })), { commit: 'e74cdd9', ref: 'main' });
  assert.deepEqual(readGit(repo(sha)), { commit: 'e74cdd9', ref: null }, 'detached (CI checkout)');
  assert.equal(readGit(repo('ref: refs/heads/../../etc/passwd')), null);
  assert.equal(readGit(mkdtempSync(path.join(tmpdir(), 'nogit-'))), null);

  const app = mkdtempSync(path.join(tmpdir(), 'app-'));
  writeFileSync(path.join(app, 'build-info.json'), JSON.stringify({ commit: 'abcdef1234', ref: 'development' }));
  assert.deepEqual(buildInfo(app), { commit: 'abcdef1', ref: 'development' }, 'the Docker build');
  writeFileSync(path.join(app, 'build-info.json'), '{}'); // built without .git
  assert.equal(buildInfo(app), null);
});
