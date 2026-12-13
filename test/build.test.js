import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { patchSource, sessionFile, libFile, isPatched, MARKER, PATCHES, EXPERIMENTS } from '../src/ytcrPatch.js';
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

test('yt-cast-receiver: a cast launched with topic=music goes to the YouTube Music session', () => {
  const patch = PATCHES[1];
  const installed = readFileSync(libFile(patch.file), 'utf8');
  const original = installed.split('\n').filter((l) => !l.includes(patch.marker)).join('\n')
    .replace('        let theme = (Array.isArray(themeData)', '        const theme = (Array.isArray(themeData)');
  const { src, status } = patchSource(original, patch);
  assert.equal(status, 'patched');
  assert.equal(patchSource(src, patch).status, 'already');
  // The patched lines, run as launch() runs them.
  const from = src.indexOf('        let theme =');
  const lines = src.slice(from, src.indexOf('        const session =', from));
  const pick = new Function('themeData', 'launchData', lines + 'return theme;');
  assert.equal(pick('cl', { theme: 'cl', topic: 'music', pairingCode: 'x' }), 'm', 'YouTube Music, December 2026');
  assert.equal(pick('cl', { theme: 'cl', pairingCode: 'x' }), 'cl', 'the YouTube app');
  assert.equal(pick('m', { theme: 'm' }), 'm', 'YouTube Music as before');
  assert.equal(pick(['cl'], { topic: ['music'] }), 'm');
});

test('yt-cast-receiver: the patches that make it talk like a TV apply cleanly and only once', () => {
  const patches = PATCHES.slice(2);
  const files = [...new Set(patches.map((p) => p.file.join('/')))];
  for (const file of files) {
    const mine = patches.filter((p) => p.file.join('/') === file);
    const installed = readFileSync(libFile(file.split('/')), 'utf8');
    // Undo them, last first (a later one can sit next to an earlier one's text) ...
    let original = installed;
    for (const patch of [...mine].reverse()) {
      const done = patch.add ? patch.anchor + patch.add(patch.marker) : patch.replace(patch.marker);
      assert.ok(original.includes(done), `installed: ${patch.name}`);
      original = original.replace(done, patch.anchor);
    }
    // ... and apply them again, in order.
    let src = original;
    for (const patch of mine) {
      const r = patchSource(src, patch);
      assert.equal(r.status, 'patched', patch.name);
      assert.equal(patchSource(r.src, patch).status, 'already', patch.name);
      src = r.src;
    }
    assert.equal(src, installed, file);
  }
});

test('yt-cast-receiver: YTCR_EXPERIMENTS switches the experiments on, one by one', () => {
  const app = readFileSync(libFile(['lib', 'app', 'YouTubeApp.js']), 'utf8');
  const from = app.indexOf('        let theme =');
  const lines = app.slice(from, app.indexOf('        const session =', from));
  const pick = (env, themeData, launchData) => {
    const saved = process.env.YTCR_EXPERIMENTS;
    if (env === undefined) delete process.env.YTCR_EXPERIMENTS; else process.env.YTCR_EXPERIMENTS = env;
    try {
      return new Function('themeData', 'launchData', lines + 'return theme;')(themeData, launchData);
    } finally {
      if (saved === undefined) delete process.env.YTCR_EXPERIMENTS; else process.env.YTCR_EXPERIMENTS = saved;
    }
  };
  const music = { theme: 'cl', topic: 'music' };
  assert.equal(pick(undefined, 'cl', music), 'm');
  assert.equal(pick('dialfull', 'cl', music), 'm');
  assert.equal(pick('dialfull, ytsession', 'cl', music), 'cl', 'the YouTube session, as a TV');
  assert.equal(pick('ytsession', 'm', { theme: 'm' }), 'm', 'theme=m stays YouTube Music');
  assert.deepEqual(EXPERIMENTS, ['ytsession', 'dialfull', 'tvhello', 'lbapp', 'tvstate', 'clientver', 'mdx3']);
});

test('yt-cast-receiver: nowPlaying carries what a TV sends, and getPartyGamesMode is answered', async () => {
  const { default: Message } = await import(libFile(['lib', 'app', 'Message.js']));
  const state = { status: 1, position: 5, duration: 100, cpn: 'c', queue: { current: { id: 'abcdefghijk', context: { playlistId: 'L', index: 2 } } } };
  const { payload } = new Message.NowPlaying(1, state);
  assert.equal(payload.playabilityStatus, 'OK');
  assert.equal(payload.mdxExpandedReceiverVideoIdList, 'abcdefghijk');
  assert.equal(payload.allowLike, true);
  assert.equal(payload.currentTime, 5);
  assert.deepEqual(new Message.NowPlaying(1, null).payload, {}, 'nothing playing: an empty nowPlaying, as before');
  const app = readFileSync(libFile(['lib', 'app', 'YouTubeApp.js']), 'utf8');
  assert.match(app, /case 'getPartyGamesMode':[^\n]*\{\n\s+sendMessages\.push\(new Message\(AID, 'onPartyGamesModeChanged', \{ isActive: false \}\)\);/);
});

test('yt-cast-receiver: tvstate, clientver and mdx3 change only what they name, and only when on', async () => {
  const { default: Message } = await import(libFile(['lib', 'app', 'Message.js']));
  const { default: BindParams } = await import(libFile(['lib', 'app', 'BindParams.js']));
  const state = (status) => ({ status, position: 5, duration: 100, cpn: 'c', queue: { videoIds: ['a', 'b', 'c'], current: { id: 'b', context: {} } } });
  const bind = (theme) => new BindParams({ theme, deviceId: 'd', screenName: 'n', screenApp: 'ytcr', brand: 'b', model: 'm' });
  const saved = process.env.YTCR_EXPERIMENTS;
  try {
    delete process.env.YTCR_EXPERIMENTS;
    assert.equal(new Message.OnStateChange(1, state(1)).payload.playabilityStatus, undefined);
    assert.equal(new Message.NowPlaying(1, state(1)).payload.mdxExpandedReceiverVideoIdList, 'b');
    assert.equal(bind('m').mdxVersion, 2);
    assert.equal(bind('m').deviceInfo.clientVersion, undefined);

    process.env.YTCR_EXPERIMENTS = 'tvstate,clientver,mdx3';
    assert.equal(new Message.OnStateChange(1, state(1)).payload.playabilityStatus, 'OK');
    assert.equal(new Message.OnStateChange(1, state(2)).payload.playabilityStatus, 'OK');
    assert.equal(new Message.OnStateChange(1, state(3)).payload.playabilityStatus, undefined, 'not while loading, as the TV');
    assert.equal(new Message.NowPlaying(1, state(1)).payload.mdxExpandedReceiverVideoIdList, 'a,b,c');
    assert.deepEqual(new Message.NowPlaying(1, null).payload, {});
    assert.equal(bind('m').mdxVersion, 3);
    assert.equal(bind('m').deviceInfo.clientVersion, '7.20261209.18.00.MUSIC');
    assert.equal(bind('cl').deviceInfo.clientVersion, undefined, 'only the YouTube Music screen');
  } finally {
    if (saved === undefined) delete process.env.YTCR_EXPERIMENTS; else process.env.YTCR_EXPERIMENTS = saved;
  }
  const app = readFileSync(libFile(['lib', 'app', 'YouTubeApp.js']), 'utf8');
  assert.match(app, /if \(\(process\.env\.YTCR_EXPERIMENTS[^\n]*includes\('tvstate'\) && nowPlayingChanged[^\n]*'onAudioTrackChanged'[^\n]*'onVideoQualityChanged'/);
});
