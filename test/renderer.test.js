// Drives the Renderer against a fake UPnP device, with YouTube and yt-dlp stubbed out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Renderer } from '../src/renderer.js';
import { PLAYER_STATUSES } from 'yt-cast-receiver';
import { QueuePlaylistRequestHandler } from '../src/playlistHandler.js';
import { Logger, onLog } from '../src/logger.js';
import { startFakeRenderer } from './fakeRenderer.js';
import { makeSecret } from './makeSecret.js';
import { RendererDataStore } from '../src/dataStore.js';

class FakeReceiver extends EventEmitter {
  status = 'stopped';
  starts = 0;
  stops = 0;
  async start() { this.status = 'running'; this.starts++; }
  async stop() { this.status = 'stopped'; this.stops++; }
  enableAutoplayOnConnect() {}
  senders = [];
  getConnectedSenders() { return this.senders; }
}

function setup(fake, overrides = {}, dataDir = mkdtempSync(path.join(tmpdir(), 'tube2upnp-')), extraDeps = {}) {
  let receiverOpts;
  let receiver;
  const receivers = [];
  const registered = [];
  const resolves = [];
  const config = {
    nameTemplate: '🔊 {name}', include: null, exclude: null, outputFormat: 'auto',
    advertiseIp: null, mediaPort: 8000, pollIntervalMs: 50, startTimeoutMs: 200, autoplayOnConnect: true,
    logLevel: 'none', dataDir, ...overrides,
  };
  const r = new Renderer({
    udn: 'fake-renderer', location: fake.location, address: '127.0.0.1', maxAge: 1800, port: 3000,
    deps: {
      config,
      logger: new Logger('none'),
      resolver: { resolve: async (id) => { resolves.push(id); return ({ url: 'https://example/v', ext: 'm4a', mime: 'audio/mp4',
        headers: {}, title: `Song & Dance – Pitypang ő ű ${id}`, artist: 'Band', album: '', thumbnail: 'https://i/x.jpg', duration: 210 }); } },
      mediaServer: {
        prepare: async () => {},
        register: (e) => {
          e.onRequest?.();
          registered.push(e);
          return `/stream/${String(registered.length).padStart(32, '0')}.${e.format === 'direct' ? e.ext : e.format}`;
        },
      },
      createReceiver: (_p, opts) => { receiverOpts = opts; receivers.push(receiver = new FakeReceiver()); return receiver; },
      ...extraDeps,
    },
  });
  return { r, registered, resolves, opts: () => receiverOpts, receiver: () => receiver, receivers };
}

test('init handles embedded renderer and names the receiver', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, opts } = setup(fake);
  assert.equal(await r.init(), true);
  assert.equal(opts().device.name, '🔊 Living Room Speaker');
  assert.equal(opts().dial.port, 3000);
  await r.destroy();
});

test('doPlay loads short URL with DIDL metadata and plays', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, registered } = setup(fake);
  await r.init();
  assert.equal(await r.doPlay({ id: 'dQw4w9WgXcQ' }, 0), true);
  const set = fake.calls.find((c) => c.action === 'SetAVTransportURI');
  assert.match(set.body, /http:\/\/127\.0\.0\.1:8000\/stream\/0{31}1\.m4a/);
  assert.match(set.body, /Song &amp;amp; Dance/);
  assert.ok(fake.calls.some((c) => c.action === 'Play'));
  assert.equal(registered[0].format, 'direct');
  assert.equal(await r.doGetPosition(), 65);
  assert.equal(await r.doGetDuration(), 210);
  assert.deepEqual(await r.doGetVolume(), { level: 30, muted: false });
  await r.destroy();
});

test('picks the first format the renderer advertises (lossless ADTS before MP3)', async (t) => {
  const fake = await startFakeRenderer({ sink: 'http-get:*:audio/vnd.dlna.adts:*' });
  t.after(() => fake.server.close());
  const { r, registered } = setup(fake);
  await r.init();
  await r.doPlay({ id: 'dQw4w9WgXcQ' }, 0);
  assert.equal(registered[0].format, 'adts');
  await r.destroy();
});

test('prefers lossless FLAC over MP3 when the renderer lists FLAC but no AAC', async (t) => {
  const fake = await startFakeRenderer({ sink: 'http-get:*:audio/mpeg:*,http-get:*:audio/x-flac:*' });
  t.after(() => fake.server.close());
  const { r, registered } = setup(fake);
  await r.init();
  await r.doPlay({ id: 'dQw4w9WgXcQ' }, 0);
  assert.equal(registered[0].format, 'flac');
  assert.match(fake.calls.find((c) => c.action === 'SetAVTransportURI').body, /audio\/flac:DLNA.ORG_OP=01/);
  await r.destroy();
});

test('FLAC: if the renderer rejects Seek, a new FLAC starting at the offset is sent', async (t) => {
  const fake = await startFakeRenderer({ bareFaultOn: ['Seek'] });
  t.after(() => fake.server.close());
  const { r, registered } = setup(fake, { outputFormat: 'flac' });
  await r.init();
  await r.doPlay({ id: 'dQw4w9WgXcQ' }, 0);
  assert.equal(await r.doSeek(50), true);
  assert.deepEqual(registered.map((e) => [e.format, e.startAt]), [['flac', 0], ['flac', 50]]);
  await r.destroy();
});

test('MP3 only when the renderer advertises nothing better', async (t) => {
  const fake = await startFakeRenderer({ sink: 'http-get:*:audio/mpeg:*' });
  t.after(() => fake.server.close());
  const { r, registered } = setup(fake);
  await r.init();
  await r.doPlay({ id: 'dQw4w9WgXcQ' }, 0);
  assert.equal(registered[0].format, 'mp3');
  assert.match(fake.calls.find((c) => c.action === 'SetAVTransportURI').body, /audio\/mpeg/);
  await r.destroy();
});

test('exclude filter skips renderer', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake, { exclude: /living/i });
  assert.equal(await r.init(), false);
});

test('renderer errors without UPnP fault body do not crash, and UTF-8 bodies have byte-accurate length', async (t) => {
  const fake = await startFakeRenderer({ bareFaultOn: ['Pause'] });
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  assert.equal(await r.doPlay({ id: 'dQw4w9WgXcQ' }, 0), true);
  assert.equal(await r.doPause(), false); // reported as failure, process survives
  for (const c of fake.calls) assert.equal(c.contentLength, c.bytes, `${c.action} Content-Length`);
  await r.destroy();
});

test('walks the format chain when the renderer never starts, and remembers the winner', async (t) => {
  const fake = await startFakeRenderer({ neverPlay: true });
  t.after(() => fake.server.close());
  const dataDir = mkdtempSync(path.join(tmpdir(), 'tube2upnp-'));
  const { r, registered } = setup(fake, {}, dataDir);
  await r.init();
  r.setLogger(new Logger('none'));
  // Renderer "starts working" once it gets an MP4 (non-fragmented) stream.
  const realPlay = fake.state;
  let lastUri = '';
  fake.server.prependListener('request', (req) => {
    let b = ''; req.on('data', (d) => { b += d; });
    req.on('end', () => { if (/SetAVTransportURI/.test(req.headers.soapaction ?? '')) lastUri = b; });
  });
  const iv = setInterval(() => { if (/audio\/mp4:DLNA.ORG_PN/.test(lastUri)) realPlay.transport = 'PLAYING'; }, 20);
  t.after(() => clearInterval(iv));

  await r.play({ id: 'dQw4w9WgXcQ', client: { key: 'YT' } }, 0);
  await new Promise((res) => setTimeout(res, 900));
  assert.deepEqual(registered.map((e) => e.format), ['direct', 'mp4']);
  await r.destroy();

  // A fresh process starts straight with the remembered format.
  const again = setup(fake, {}, dataDir);
  await again.r.init();
  await again.r.doPlay({ id: 'dQw4w9WgXcQ' }, 0);
  assert.equal(again.registered[0].format, 'mp4');
  await again.r.destroy();
});

test('MP4: if the renderer rejects Seek, a new MP4 starting at the offset is sent', async (t) => {
  const fake = await startFakeRenderer({ bareFaultOn: ['Seek'] });
  t.after(() => fake.server.close());
  const { r, registered } = setup(fake, { outputFormat: 'mp4' });
  await r.init();
  await r.doPlay({ id: 'dQw4w9WgXcQ' }, 0);
  assert.equal(await r.doSeek(80), true);
  assert.deepEqual(registered.map((e) => [e.format, e.startAt]), [['mp4', 0], ['mp4', 80]]);
  assert.equal(await r.doGetPosition(), 80 + 65);
  await r.destroy();
});

test('seeking a non-seekable stream (mp3/adts) restarts it at the offset', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, registered } = setup(fake, { outputFormat: 'mp3' });
  await r.init();
  await r.doPlay({ id: 'dQw4w9WgXcQ' }, 0);
  assert.equal(await r.doSeek(95.7), true);
  assert.equal(registered.length, 2);
  assert.equal(registered[1].format, 'mp3');
  assert.equal(registered[1].startAt, 95);
  assert.equal(await r.doGetPosition(), 95 + 65); // offset + renderer RelTime (fake reports 0:01:05)
  assert.equal(await r.doGetDuration(), 210);
  assert.ok(!fake.calls.some((c) => c.action === 'Seek'), 'no AVTransport Seek on a non-seekable stream');
  await r.destroy();
});

test('casting mid-video with a non-seekable format starts the stream at that position', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, registered } = setup(fake, { outputFormat: 'adts' });
  await r.init();
  await r.doPlay({ id: 'dQw4w9WgXcQ' }, 36);
  assert.equal(registered[0].startAt, 36);
  assert.match(fake.calls.find((c) => c.action === 'SetAVTransportURI').body, /duration=&quot;0:02:54\.000&quot;/);
  await r.destroy();
});

const A = 'AAAAAAAAAAA';
const B = 'BBBBBBBBBBB';
const C = 'CCCCCCCCCCC';
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
/** Wait for a condition instead of a fixed time, so a loaded machine can't make a test flaky. */
async function until(cond, ms = 5000) {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await wait(20);
}

test('gapless: next track is prepared, queued with SetNextAVTransportURI, and adopted without reloading', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, registered } = setup(fake, { prefetch: true, gapless: true });
  await r.init();
  r.getUpcomingVideo = () => ({ id: B });
  assert.equal(await r.doPlay({ id: A }, 0), true);
  await wait(300);

  const setNext = fake.calls.find((c) => c.action === 'SetNextAVTransportURI');
  assert.ok(setNext, 'next track handed to renderer');
  assert.equal(registered[1].videoId, B);
  assert.match(fake.state.nextUri, new RegExp(`/stream/0{31}2\\.m4a$`));
  assert.deepEqual(r.upNext, { title: `Song & Dance – Pitypang ő ű ${B}`, artist: 'Band', gapless: true }, 'for the status page');

  // Renderer finishes A and plays on into B by itself. What yt-cast-receiver does:
  r.next = async () => r.doPlay({ id: B }, 0);
  r.getUpcomingVideo = () => null;
  const loadsBefore = fake.calls.filter((c) => c.action === 'SetAVTransportURI').length;
  fake.advance();
  await wait(300);
  assert.equal(r.nowPlaying.videoId, B);
  assert.equal(fake.calls.filter((c) => c.action === 'SetAVTransportURI').length, loadsBefore, 'B was not reloaded');
  assert.equal(fake.state.transport, 'PLAYING');
  await r.destroy();
});

test('gapless: yt-cast-receiver stopping the player before play() does not cut off or reload the track', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake, { prefetch: true, gapless: true });
  await r.init();
  r.setLogger(new Logger('none'));
  const yt = (id) => ({ id, client: { key: 'YT' } });
  r.getUpcomingVideo = () => ({ id: B });
  // Through Player.play() like a real cast, so the player is PLAYING when the next track comes.
  assert.equal(await r.play(yt(A), 0), true);
  await until(() => fake.state.nextUri);

  // Player.next() -> Player.play(): stops a PLAYING player first, then plays.
  r.next = async () => r.play(yt(B), 0);
  r.getUpcomingVideo = () => null;
  const count = (action) => fake.calls.filter((c) => c.action === action).length;
  const loadsBefore = count('SetAVTransportURI');
  const stopsBefore = count('Stop');
  fake.advance();
  await until(() => r.nowPlaying?.videoId === B);
  assert.equal(r.nowPlaying.videoId, B);
  assert.equal(count('SetAVTransportURI'), loadsBefore, 'B was not reloaded');
  assert.equal(count('Stop'), stopsBefore, 'renderer was not stopped');
  assert.equal(fake.state.transport, 'PLAYING');
  await r.destroy();
});

test('gapless: if the queue turns out to be over, the track the renderer played on into is stopped', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake, { prefetch: true, gapless: true });
  await r.init();
  r.setLogger(new Logger('none'));
  r.getUpcomingVideo = () => ({ id: B });
  assert.equal(await r.play({ id: A, client: { key: 'YT' } }, 0), true);
  await until(() => fake.state.nextUri);

  // Player.next() with nothing left: stop(), return false.
  r.next = async () => { await r.stop(); return false; };
  r.getUpcomingVideo = () => null;
  fake.advance();
  await until(() => fake.state.transport === 'STOPPED');
  assert.equal(fake.state.transport, 'STOPPED');
  await r.destroy();
});

test('no gapless support: falls back cleanly and uses the prepared track at end of song', async (t) => {
  const fake = await startFakeRenderer({ noGapless: true });
  t.after(() => fake.server.close());
  const { r, resolves } = setup(fake, { prefetch: true, gapless: true });
  await r.init();
  r.getUpcomingVideo = () => ({ id: B });
  await r.doPlay({ id: A }, 0);
  await wait(300);
  assert.deepEqual(resolves, [A, B], 'B resolved ahead of time');

  // Song ends; renderer stops; YouTube asks for B.
  assert.equal(await r.doPlay({ id: B }, 0), true);
  assert.deepEqual(resolves, [A, B], 'B not resolved again - prepared item reused');
  assert.match(fake.state.currentUri, /0{31}2\.m4a$/);
  await r.destroy();
});

test('queue change replaces the prepared next track', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake, { prefetch: true, gapless: true });
  await r.init();
  r.getUpcomingVideo = () => ({ id: B });
  await r.doPlay({ id: A }, 0);
  await wait(250);
  const C = 'CCCCCCCCCCC';
  r.getUpcomingVideo = () => ({ id: C });
  await wait(250);
  const nexts = fake.calls.filter((c) => c.action === 'SetNextAVTransportURI');
  assert.equal(nexts.length, 2);
  r.getUpcomingVideo = () => null; // end of queue, autoplay off: renderer's next slot cleared
  await wait(250);
  assert.equal(fake.state.nextUri, '');
  await r.destroy();
});

test('a next track that cannot be prepared is not retried on every poll', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, resolves } = setup(fake, { prefetch: true, gapless: true });
  const resolve = r.resolver.resolve;
  r.resolver.resolve = async (id) => {
    if (id === B) { resolves.push(id); throw new Error('Video unavailable'); }
    return resolve(id);
  };
  await r.init();
  r.getUpcomingVideo = () => ({ id: B });
  await r.doPlay({ id: A }, 0);
  await wait(500); // ~10 polls
  assert.deepEqual(resolves, [A, B], 'one attempt, then back off');
  assert.ok(!fake.calls.some((c) => c.action === 'SetNextAVTransportURI'));

  // When the song ends YouTube asks for it anyway: a normal load, not blocked by the backoff.
  await r.doPlay({ id: B }, 0);
  assert.deepEqual(resolves, [A, B, B]);
  await r.destroy();
});

test('a renderer removed while a track is loading stays stopped', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  const resolve = r.resolver.resolve;
  r.resolver.resolve = async (id) => { await wait(200); return resolve(id); }; // slow yt-dlp
  await r.init();
  const play = r.doPlay({ id: A }, 0);
  await wait(50);
  await r.destroy(); // device went away (byebye / stale) mid-load
  assert.equal(await play, false);
  const calls = fake.calls.length;
  await wait(300);
  assert.equal(fake.calls.length, calls, 'no SOAP calls (polls, Play) after destroy');
  assert.ok(!fake.calls.some((c) => c.action === 'SetAVTransportURI'));
});

test('per-renderer format override wins over the global setting and is persisted', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const dataDir = mkdtempSync(path.join(tmpdir(), 'tube2upnp-'));
  const { r, registered } = setup(fake, { outputFormat: 'mp4' }, dataDir);
  await r.init();
  await r.setFormatOverride('flac');
  await r.doPlay({ id: A }, 0);
  assert.equal(registered.at(-1).format, 'flac');
  assert.equal(r.statusInfo().format.mode, 'flac');
  await assert.rejects(r.setFormatOverride('ogg'), /Unknown format/);
  await r.destroy();

  const again = setup(fake, { outputFormat: 'mp4' }, dataDir);
  await again.r.init();
  assert.equal(again.r.statusInfo().format.override, 'flac', 'override survives restart');
  await again.r.setFormatOverride(null);
  await again.r.doPlay({ id: A }, 0);
  assert.equal(again.registered.at(-1).format, 'mp4', 'back to the global setting');
  await again.r.destroy();
});

test('SponsorBlock: seeks past a segment the renderer is inside', async (t) => {
  const fake = await startFakeRenderer(); // reports RelTime 0:01:05
  t.after(() => fake.server.close());
  const sponsorblock = { enabled: true, segments: async () => [{ start: 60, end: 90, category: 'music_offtopic' }] };
  const { r } = setup(fake, {}, undefined, { sponsorblock });
  await r.init();
  r.setLogger(new Logger('none'));
  await r.play({ id: A, client: { key: 'YT' } }, 0);
  await wait(400);
  const seek = fake.calls.find((c) => c.action === 'Seek');
  assert.ok(seek, 'seeked');
  assert.match(seek.body, /<Target>00:01:30<\/Target>/);
  assert.equal(r.statusInfo().sponsorblock.skipped, 1);
  const seeks = fake.calls.filter((c) => c.action === 'Seek').length;
  await wait(300);
  assert.equal(fake.calls.filter((c) => c.action === 'Seek').length, seeks, 'each segment skipped once');
  await r.destroy();
});

test('SponsorBlock: a segment running to the end skips to the next track', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const sponsorblock = { enabled: true, segments: async () => [{ start: 60, end: 210, category: 'outro' }] };
  const { r } = setup(fake, {}, undefined, { sponsorblock });
  await r.init();
  r.setLogger(new Logger('none'));
  let nexts = 0;
  r.next = async () => { nexts++; return true; };
  await r.play({ id: A, client: { key: 'YT' } }, 0);
  await wait(400);
  assert.equal(nexts, 1);
  assert.ok(!fake.calls.some((c) => c.action === 'Seek'));
  await r.destroy();
});

test('SponsorBlock off: no lookups, no seeks', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  let lookups = 0;
  const sponsorblock = { enabled: false, segments: async () => { lookups++; return [{ start: 60, end: 90, category: 'x' }]; } };
  const { r } = setup(fake, {}, undefined, { sponsorblock });
  await r.init();
  r.setLogger(new Logger('none'));
  await r.play({ id: A, client: { key: 'YT' } }, 0);
  await wait(300);
  assert.equal(lookups, 0);
  assert.ok(!fake.calls.some((c) => c.action === 'Seek'));
  await r.destroy();
});

test('duration comes from the video, not a renderer still reporting the previous track', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake); // resolver stub: duration 210 s (3:30)
  await r.init();
  await r.doPlay({ id: A }, 0);

  // Renderer briefly still reports the previous, longer track (4:58 at 2:40).
  Object.assign(fake.state, { trackDuration: '0:04:58', relTime: '0:02:40', reportedUri: 'http://192.168.0.85:8000/stream/' + 'f'.repeat(32) + '.m4a' });
  assert.equal(await r.doGetDuration(), 210, 'video length, not the stale 4:58');
  assert.equal(await r.doGetPosition(), 0, 'stale position ignored');

  // Once it reports our stream, its position is used again.
  Object.assign(fake.state, { reportedUri: undefined, relTime: '0:00:07' });
  assert.equal(await r.doGetPosition(), 7);
  await r.destroy();
});

// History: a play counts after historyMinPlayS of actual PLAYING (scaled down for tests).
function withHistory(fake, overrides = {}) {
  const records = [];
  const s = setup(fake, { historyMinPlayS: 0.25, ...overrides }, undefined, { history: { record: (e) => records.push(e) } });
  return { ...s, records };
}

test('history: a track is counted once, after it has played long enough', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, records } = withHistory(fake);
  await r.init();
  await r.doPlay({ id: A }, 0);
  await wait(100);
  assert.equal(records.length, 0, 'not yet');
  await wait(400);
  assert.equal(records.length, 1);
  assert.equal(records[0].videoId, A);
  assert.equal(records[0].udn, 'fake-renderer');
  assert.equal(records[0].speakerName, '🔊 Living Room Speaker');
  assert.equal(records[0].format, 'direct');
  assert.equal(records[0].info.duration, 210);
  await wait(300);
  assert.equal(records.length, 1, 'counted once');
  await r.destroy();
});

test('history: quick skips and paused time do not count', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, records } = withHistory(fake);
  await r.init();
  await r.doPlay({ id: A }, 0);
  await r.doStop();
  await r.doPlay({ id: B }, 0);
  await r.doPause();
  await wait(500);
  assert.equal(records.length, 0);
  await r.destroy();
});

test('history: seek restarts do not double-count, playing the track again does', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, records } = withHistory(fake, { outputFormat: 'mp3' });
  await r.init();
  await r.doPlay({ id: A }, 0);
  await wait(450);
  assert.equal(await r.doSeek(50), true); // mp3: reloads the stream
  await wait(450);
  assert.equal(records.length, 1);
  await r.doPlay({ id: A }, 0); // the app plays it again
  await wait(450);
  assert.equal(records.length, 2);
  await r.destroy();
});

test('history: gapless continuation counts both tracks', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, records } = withHistory(fake, { prefetch: true, gapless: true });
  await r.init();
  r.getUpcomingVideo = () => ({ id: B });
  await r.doPlay({ id: A }, 0);
  await wait(450);
  r.next = async () => r.doPlay({ id: B }, 0);
  r.getUpcomingVideo = () => null;
  fake.advance();
  await wait(500);
  assert.deepEqual(records.map((e) => e.videoId), [A, B]);
  await r.destroy();
});

test('volume for the status page: read at start, scaled to the device range, refreshed while playing', async (t) => {
  const fake = await startFakeRenderer({ volumeRange: [0, 80] });
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  assert.deepEqual(r.statusInfo().volume, { level: 38, raw: 30, min: 0, max: 80, muted: false, rangeKnown: true, db: null });

  await r.doPlay({ id: A }, 0);
  Object.assign(fake.state, { volume: 60, muted: true }); // turned up on the device, then muted
  await until(() => r.statusInfo().volume.raw === 60);
  assert.deepEqual(r.statusInfo().volume, { level: 75, raw: 60, min: 0, max: 80, muted: true, rangeKnown: true, db: null });

  assert.equal(await r.doSetVolume({ level: 20, muted: false }), true);
  assert.equal(r.statusInfo().volume.raw, 20, 'a change from the app shows at once');
  assert.deepEqual(await r.doGetVolume(), { level: 20, muted: false }, 'the app still gets the raw value, as before');
  await r.destroy();
});

test('volume: a device without a range in its SCPD is assumed to be 0-100', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  assert.deepEqual(r.statusInfo().volume, { level: 30, raw: 30, min: 0, max: 100, muted: false, rangeKnown: false, db: null });
  await r.destroy();
});

test('speaker details: device page, icon, volume in dB, transport actions', async (t) => {
  const fake = await startFakeRenderer({ page: true, volumeDb: -9088, transportActions: 'Play,Stop,Seek' });
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  const info = r.statusInfo();
  assert.equal(info.presentationURL, new URL('/web/index.html', fake.location).toString(), 'from the root device');
  assert.equal(info.icon, true);
  assert.equal(r.icon.type, 'image/png', 'the 48 px PNG, not the 120 px JPEG');
  assert.equal(info.volume.db, -35.5, '-9088 / 256');
  assert.ok(info.actions.supported.includes('Seek') && info.actions.supported.includes('SetNextAVTransportURI'));
  assert.deepEqual(info.actions.allowed, ['Play', 'Stop', 'Seek']);
  await r.destroy();
});

test('volume in dB: plain dB when the device range says so; not asked when not listed', async (t) => {
  const fake = await startFakeRenderer({ volumeDb: -35, volumeDbRange: [-80, 16] });
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  assert.equal(r.statusInfo().volume.db, -35);
  await r.destroy();

  const plain = await startFakeRenderer();
  t.after(() => plain.server.close());
  const other = setup(plain);
  await other.r.init();
  assert.equal(other.r.statusInfo().volume.db, null);
  assert.ok(!plain.calls.some((c) => c.action === 'GetVolumeDB'), 'no call the device does not list');
  assert.equal(other.r.statusInfo().presentationURL, null);
  assert.equal(other.r.statusInfo().icon, false);
  await other.r.destroy();
});

test('playing another source is reported while we are idle, with its title', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  Object.assign(fake.state, {
    transport: 'PLAYING', currentUri: 'x-sonos-spotify:spotify%3atrack%3a1',
    metaData: '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/">'
      + '<item><dc:title>Bohemian Rhapsody</dc:title><dc:creator>Queen</dc:creator></item></DIDL-Lite>',
  });
  const { r } = setup(fake);
  await r.init();
  assert.deepEqual(r.statusInfo().external, { state: 'PLAYING', title: 'Bohemian Rhapsody', artist: 'Queen', source: 'spotify' });

  Object.assign(fake.state, { transport: 'PAUSED_PLAYBACK', currentUri: 'http://radio.example:8000/live', metaData: '' });
  await r.refreshStatus();
  assert.deepEqual(r.statusInfo().external, { state: 'PAUSED_PLAYBACK', title: null, artist: null, source: 'radio.example' });

  await r.doPlay({ id: A }, 0); // now we play: not "another source"
  await r.refreshStatus();
  assert.equal(r.statusInfo().external, null);
  await r.doStop();
  Object.assign(fake.state, { transport: 'PAUSED_PLAYBACK', currentUri: 'http://10.0.0.5:8000/stream/' + 'a'.repeat(32) + '.m4a' });
  await r.refreshStatus();
  assert.equal(r.statusInfo().external, null, 'one of our own streams left loaded');
  await r.destroy();
});

test('Yamaha Extended Control: input, what plays on it, standby, master volume in dB', async (t) => {
  const fake = await startFakeRenderer({ yamaha: {} });
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  let info = r.statusInfo();
  assert.equal(info.external, null, 'the server input is ours to watch over UPnP');
  assert.equal(info.power, 'on');
  assert.equal(info.model, 'Speaker 1', 'the model number is not repeated when the name has it (RX-V4A V4A)');
  assert.deepEqual(info.volume, { level: 7, raw: 12, min: 0, max: 161, muted: false, rangeKnown: true, db: -74.5 },
    'the master volume as the display shows it, not RenderingControl (30)');

  fake.state.yxc.main = { ...fake.state.yxc.main, input: 'tuner', input_text: 'TUNER' };
  fake.state.yxc.tuner = { band: 'fm', fm: { freq: 103900 }, rds: { program_service: 'PETOFI', radio_text_a: '' } };
  await r.refreshStatus();
  assert.deepEqual(r.statusInfo().external, { state: 'PLAYING', title: 'PETOFI', artist: 'FM 103.90 MHz', source: 'TUNER', art: null },
    'UPnP says STOPPED, YXC knows the radio plays');

  fake.state.yxc.main = { ...fake.state.yxc.main, input: 'net_radio', input_text: 'NET RADIO' };
  // As the RX-V4A reports it.
  fake.state.yxc.netusb = { input: 'net_radio', playback: 'play', artist: 'FM 103.9 A ROCK (Budapest/Hungarian)', album: '',
    track: "Queen - Don't Stop Me Now", albumart_url: '/YamahaRemoteControl/AlbumART/AlbumART2229.png' };
  await r.refreshStatus();
  const ext = r.statusInfo().external;
  assert.deepEqual({ ...ext, art: undefined }, { state: 'PLAYING', title: "Queen - Don't Stop Me Now", artist: null,
    source: 'FM 103.9 A ROCK (Budapest/Hungarian)', art: undefined }, 'the station is the source');
  assert.match(ext.art, /^[0-9a-f]{16}$/, 'a cover to show, versioned by its content');
  assert.equal(r.art.type, 'image/png');
  assert.match(r.art.data.toString(), /AlbumART2229/);
  await r.refreshStatus();
  assert.equal(r.statusInfo().external.art, ext.art, 'same cover: not fetched again');
  assert.equal(fake.calls.filter((c) => c.action === 'albumart').length, 1);

  fake.state.yxc.netusb = { ...fake.state.yxc.netusb, track: 'Next song', albumart_url: '/YamahaRemoteControl/AlbumART/AlbumART2230.png' };
  await r.refreshStatus();
  assert.notEqual(r.statusInfo().external.art, ext.art, 'a new cover gets a new version');
  assert.match(r.art.data.toString(), /AlbumART2230/);

  fake.state.yxc.netusb = { ...fake.state.yxc.netusb, albumart_url: 'http://evil.example/x.png' };
  await r.refreshStatus();
  assert.equal(r.statusInfo().external.art, null, 'never fetched from another host');
  fake.state.yxc.netusb = { ...fake.state.yxc.netusb, albumart_url: '/YamahaRemoteControl/moved' };
  await r.refreshStatus();
  assert.equal(r.statusInfo().external.art, null, 'redirects are not followed (they could lead anywhere)');
  assert.ok(!fake.calls.some((c) => c.url === '/YamahaRemoteControl/AlbumART/moved.png'));

  fake.state.yxc.netusb = { input: 'net_radio', playback: 'pause', track: '', artist: 'Jazz FM', album: '' };
  await r.refreshStatus();
  assert.deepEqual(r.statusInfo().external, { state: 'PAUSED_PLAYBACK', title: 'Jazz FM', artist: null, source: 'NET RADIO', art: null },
    'a station without song titles');

  fake.state.yxc.main = { ...fake.state.yxc.main, input: 'hdmi1', input_text: 'TV', volume: 80, mute: true };
  await r.refreshStatus();
  info = r.statusInfo();
  assert.deepEqual(info.external, { state: 'PLAYING', title: null, artist: null, source: 'TV', art: null });
  assert.equal(info.volume.level, 50);
  assert.equal(info.volume.muted, true);

  fake.state.yxc.main = { ...fake.state.yxc.main, power: 'standby' };
  await r.refreshStatus();
  assert.equal(r.statusInfo().external, null, 'nothing plays in standby');
  assert.equal(r.statusInfo().power, 'standby');
  await r.destroy();
});

test('Yamaha Extended Control: found on a Yamaha that does not announce it; UPnP numbers when it fails', async (t) => {
  const fake = await startFakeRenderer({ yamaha: { announce: false, main: { input: 'tuner', input_text: 'TUNER' } } });
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  assert.equal(r.statusInfo().external?.source, 'TUNER');

  fake.state.yxc.broken = true;
  await r.refreshStatus();
  const info = r.statusInfo();
  assert.equal(info.external, null, 'back to UPnP, which sees nothing playing');
  assert.equal(info.power, null);
  assert.equal(info.volume.raw, 30);
  await r.destroy();

  const plain = await startFakeRenderer();
  t.after(() => plain.server.close());
  const other = setup(plain);
  await other.r.init();
  assert.ok(!plain.calls.some((c) => c.service === 'YXC'), 'not asked of other makes');
  await other.r.destroy();
});

test('the YouTube app gets the position again a few seconds into a track (the renderer may still have the old clock)', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake, { prefetch: true, gapless: true, positionResyncMs: 300 });
  await r.init();
  r.setLogger(new Logger('none'));
  const yt = (id) => ({ id, client: { key: 'YT' } });
  const sent = []; // what yt-cast-receiver would send to the app
  r.on('state', ({ current }) => sent.push([current.queue?.current?.id ?? null, current.status, current.position]));
  r.getUpcomingVideo = () => ({ id: B });
  await r.play(yt(A), 0);
  await until(() => fake.state.nextUri);

  // Like the RX-V4A: right after playing on into B it still reports A's clock (1:08).
  r.next = async () => r.play(yt(B), 0);
  r.getUpcomingVideo = () => null;
  fake.state.relTime = '0:01:08';
  fake.advance();
  await until(() => sent.at(-1)?.[0] === B && sent.at(-1)?.[1] === 1); // play() done: B is PLAYING
  const startedAt = sent.length;
  assert.equal(sent.at(-1)[2], 68, 'the wrong position the app got at the switch');

  fake.state.relTime = '0:00:04';
  await until(() => sent.length > startedAt);
  assert.deepEqual(sent.at(-1), [B, 1, 4], 'corrected: same status, the real position');
  await wait(400);
  assert.equal(sent.length, startedAt + 1, 'once per track');
  await r.destroy();
});

test('switched off mid-track: not skipped; shown paused there, and Play loads it again from there', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  r.setLogger(new Logger('none'));
  let nexts = 0;
  r.next = async () => { nexts++; return true; };
  await r.play({ id: A, client: { key: 'YT' } }, 0);
  fake.state.relTime = '0:01:20';
  await wait(200);

  fake.state.transport = 'STOPPED'; // the Yamaha going to standby
  fake.state.relTime = '0:00:00';
  await until(() => r.status === 2); // PAUSED
  await wait(200);
  assert.equal(nexts, 0, 'not skipped to the next track');
  assert.equal(r.status, 2);
  assert.equal(await r.getPosition(), 80, 'the app shows where it stopped');

  const loads = fake.calls.filter((c) => c.action === 'SetAVTransportURI').length;
  assert.equal(await r.resume(), true);
  assert.equal(r.status, 1);
  assert.equal(fake.calls.filter((c) => c.action === 'SetAVTransportURI').length, loads + 1, 'loaded again');
  assert.match(fake.calls.filter((c) => c.action === 'Seek').at(-1).body, /<Target>0?0:01:20<\/Target>/);
  await r.destroy();
});

test('a track that stops at its end, or on a renderer that reports no position, advances the queue', async (t) => {
  for (const [relTime, why] of [['0:03:26', 'near the end (3:26 of 3:30)'], ['0:00:00', 'position never moved']]) {
    const fake = await startFakeRenderer();
    t.after(() => fake.server.close());
    const { r } = setup(fake);
    await r.init();
    r.setLogger(new Logger('none'));
    let nexts = 0;
    r.next = async () => { nexts++; return true; };
    await r.play({ id: A, client: { key: 'YT' } }, 0);
    fake.state.relTime = relTime;
    await wait(200);
    fake.state.transport = 'STOPPED';
    await until(() => nexts > 0, 1000);
    assert.equal(nexts, 1, why);
    await r.destroy();
  }
});

test('switched on again playing something else: stays paused, nothing counted or skipped', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  r.setLogger(new Logger('none'));
  let nexts = 0;
  r.next = async () => { nexts++; return true; };
  await r.play({ id: A, client: { key: 'YT' } }, 0);
  fake.state.relTime = '0:01:20';
  await wait(200);
  fake.state.transport = 'STOPPED';
  await until(() => r.status === 2);

  // The Yamaha comes back on and resumes a track from another media server.
  Object.assign(fake.state, { transport: 'PLAYING', currentUri: 'http://192.168.0.5:9000/music/other.flac', relTime: '0:02:30' });
  await wait(300);
  assert.equal(r.status, 2, 'still paused in the app');
  assert.equal(await r.getPosition(), 80, 'still where ours stopped');
  fake.state.transport = 'STOPPED'; // the other track ends
  await wait(300);
  assert.equal(nexts, 0, 'its end is not ours to advance on');

  assert.equal(await r.resume(), true, 'Play in the app loads ours again');
  assert.match(fake.state.currentUri, /\/stream\//);
  assert.equal(r.status, 1);
  await r.destroy();
});

test('the renderer gets the cover from our media server when it can serve it', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  r.media.registerArt = (url) => (url === 'https://i/x.jpg' ? `/art/${'a'.repeat(32)}.jpg` : null);
  await r.init();
  await r.doPlay({ id: A }, 0);
  const set = fake.calls.find((c) => c.action === 'SetAVTransportURI');
  assert.match(set.body, /albumArtURI dlna:profileID=&quot;JPEG_SM&quot;&gt;http:\/\/[^&]+:8000\/art\/a{32}\.jpg/);
  await r.destroy();
});

const ytVideo = (id) => ({ id, client: { key: 'YT' } });
/** The stub resolver refuses these ids (or '*': all), like yt-dlp when YouTube wants a sign-in. */
function refuse(r, ids) {
  const resolve = r.resolver.resolve;
  r.resolver.resolve = async (id) => {
    if (ids === '*' || ids.includes(id)) throw new Error(`yt-dlp failed for ${id}: Please sign in`);
    return resolve(id);
  };
}

async function skipSetup(t, fakeOpts, delay) {
  const fake = await startFakeRenderer(fakeOpts);
  t.after(() => fake.server.close());
  const { r } = setup(fake, { skipUnplayableDelayMs: delay });
  await r.init();
  r.setLogger(new Logger('none'));
  t.after(() => r.destroy());
  return { r, fake };
}

test('unplayable: a track YouTube refuses is skipped to the next one', async (t) => {
  const { r } = await skipSetup(t, {}, 50);
  refuse(r, [A]);
  let nexts = 0;
  r.next = async () => { nexts++; return r.play(ytVideo(B), 0); };
  assert.equal(await r.play(ytVideo(A), 0), false);
  await until(() => r.nowPlaying?.videoId === B, 2000);
  assert.equal(nexts, 1);
  assert.equal(r.nowPlaying.videoId, B);
});

test('unplayable: a device that refuses Play (standby) is not skipped through', async (t) => {
  const { r } = await skipSetup(t, { bareFaultOn: ['Play'] }, 50);
  let nexts = 0;
  r.next = async () => { nexts++; return false; };
  assert.equal(await r.play(ytVideo(A), 0), false);
  await wait(200);
  assert.equal(nexts, 0);
});

test('unplayable: gives up after 5 in a row', async (t) => {
  const { r } = await skipSetup(t, {}, 20);
  refuse(r, '*');
  let n = 0;
  let nexts = 0;
  r.next = async () => { nexts++; return r.play(ytVideo(`V${String(++n).padStart(10, '0')}`), 0); };
  await r.play(ytVideo(A), 0);
  await wait(600);
  assert.equal(nexts, 5, 'stopped after 5 unplayable tracks in a row');
});

test('unplayable: a new cast during the pause before skipping wins', async (t) => {
  const { r } = await skipSetup(t, {}, 200);
  refuse(r, [A]);
  let nexts = 0;
  r.next = async () => { nexts++; return true; };
  await r.play(ytVideo(A), 0);
  await r.play(ytVideo(B), 0); // the user picks something else
  await wait(350);
  assert.equal(nexts, 0);
  assert.equal(r.nowPlaying.videoId, B);
});

test('now playing shows the stream quality; the history records it', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, records } = withHistory(fake, { historyMinPlayS: 0 });
  const resolve = r.resolver.resolve;
  r.resolver.resolve = async (id) => ({ ...(await resolve(id)), acodec: 'mp4a.40.2', abr: 258, asr: 44100, formatId: '141' });
  await r.init();
  await r.doPlay({ id: A }, 0);
  assert.deepEqual(r.statusInfo().nowPlaying.quality, {
    codec: 'AAC', kbps: 258, sampleRate: 44100, youtubeFormat: '141', high: true, output: 'direct', outputKbps: null,
  });
  await until(() => records.length > 0, 2000);
  assert.equal(records[0].quality, 'AAC 258 kbps');
  await r.destroy();
});

test('playback controls: pause, resume, next, seek, volume; only while our track plays', async (t) => {
  const fake = await startFakeRenderer({ volumeRange: [0, 80] });
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  r.setLogger(new Logger('none'));
  const count = (action) => fake.calls.filter((c) => c.action === action).length;

  await assert.rejects(r.control('pause'), { status: 409 }, 'nothing playing yet');
  await r.play(ytVideo(A), 0);

  assert.equal(await r.control('pause'), true);
  assert.equal(r.status, 2);
  assert.equal(fake.state.transport, 'PAUSED_PLAYBACK');
  assert.equal(await r.control('resume'), true);
  assert.equal(r.status, 1);

  await r.control('seek', 999);
  assert.match(fake.calls.filter((c) => c.action === 'Seek').at(-1).body, /<Target>0?0:03:29<\/Target>/, 'clamped to the track');
  await r.control('seek', -5);
  assert.match(fake.calls.filter((c) => c.action === 'Seek').at(-1).body, /<Target>0?0:00:00<\/Target>/);

  await r.control('volume', 50);
  assert.equal(fake.state.volume, 40, '50% of the device range 0-80');
  assert.equal(r.statusInfo().volumeControl, 50);

  let nexts = 0;
  r.next = async () => { nexts++; return true; };
  await r.control('next');
  assert.equal(nexts, 1);

  await assert.rejects(r.control('volume', 'loud'), { status: 400 });
  await assert.rejects(r.control('jump'), { status: 400 });
  assert.ok(count('Pause') >= 1);
  await r.destroy();
});

test('playback controls: "previous" restarts the track a few seconds in, or with nothing before it', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  r.setLogger(new Logger('none'));
  let previous = 0;
  r.previous = async () => { previous++; return true; };
  await r.play(ytVideo(A), 0);
  const seeks = () => fake.calls.filter((c) => c.action === 'Seek').length;

  fake.state.relTime = '0:01:05';
  let before = seeks();
  await r.control('previous');
  assert.equal(seeks(), before + 1, '65 s in: back to the start');
  assert.equal(previous, 0);

  fake.state.relTime = '0:00:02';
  r.getNavInfo = () => ({ hasPrevious: true, hasNext: false });
  await r.control('previous');
  assert.equal(previous, 1, 'just started, and there is a track before it');

  r.getNavInfo = () => ({ hasPrevious: false, hasNext: false });
  before = seeks();
  await r.control('previous');
  assert.equal(previous, 1);
  assert.equal(seeks(), before + 1, 'nothing before it: restart instead of stopping');
  await r.destroy();
});

test('a track cached as a file starts without a yt-dlp lookup; streamed formats still look it up', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const entries = [];
  const mediaServer = {
    prepare: async () => {},
    register: (e) => { entries.push(e); return `/stream/${String(entries.length).padStart(32, '0')}.m4a`; },
    cachedInfo: async (id) => (id === 'cachedtrack' ? { fromCache: true, title: 'From cache', artist: 'Band', album: '', thumbnail: '', duration: 200, ext: 'm4a', mime: 'audio/mp4' } : null),
  };
  for (const [outputFormat, lookups] of [['mp4', []], ['direct', ['cachedtrack']]]) {
    const { r, resolves } = setup(fake, { outputFormat }, undefined, { mediaServer });
    await r.init();
    assert.equal(await r.doPlay({ id: 'cachedtrack' }, 0), true);
    assert.deepEqual(resolves, lookups, outputFormat);
    assert.equal(r.nowPlaying.title, outputFormat === 'mp4' ? 'From cache' : 'Song & Dance – Pitypang ő ű cachedtrack');
    await r.destroy();
  }
  assert.equal(entries[0].info.fromCache, true, 'the media server is told the details came from the cache');
});

test('after its YouTube connection broke, the cast receiver is replaced once, when nothing plays', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, opts, receivers } = setup(fake, { receiverCheckMs: 20, receiverSettleMs: 60 });
  await r.init();
  const first = receivers[0];
  const log = opts().logger;
  // yt-cast-receiver reports it like this, once per client (YouTube, YouTube Music).
  log.error('[yt-cast-receiver] (YouTube) RPC connection terminated due to error:', new Error('bad response'));
  log.error('[yt-cast-receiver] (YouTube Music) RPC connection terminated due to error:', new Error('bad response'));
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(first.stops, 0, 'not while the errors are still coming');
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(first.stops, 1, 'the old one stopped');
  assert.equal(receivers.length, 2, 'a new one, not the old one started again');
  assert.equal(first.starts, 1);
  assert.equal(receivers[1].status, 'running');
  assert.equal(first.listenerCount('terminate'), 0, 'the old one can no longer reach the device manager');
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(receivers.length, 2, 'only once');

  opts().logger.error('[yt-cast-receiver] (YouTube) RPC connection terminated due to error:', new Error('again'));
  await r.destroy();
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(receivers.length, 2, 'not after the device is gone');
});

test('a broken YouTube connection never restarts the receiver mid-track', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r, opts, receiver, receivers } = setup(fake, { receiverCheckMs: 20, receiverSettleMs: 20 });
  await r.init();
  r.setLogger(new Logger('none'));
  await r.play({ id: 'dQw4w9WgXcQ', client: { key: 'YT' } }, 0);
  assert.equal(r.status, PLAYER_STATUSES.PLAYING);
  opts().logger.error('[yt-cast-receiver] (YouTube) RPC connection terminated due to error:', new Error('x'));
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(receiver().stops, 0, 'the music goes on');
  await r.stop();
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(receivers.length, 2, 'replaced once it stopped');
  await r.destroy();
});

test('when the renderer starts late (a Yamaha waking up), the app gets the real position again', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake, { positionResyncMs: 50, driftResyncS: 0.5, driftResyncEveryMs: 300 });
  await r.init();
  r.setLogger(new Logger('none'));
  const sent = [];
  r.on('state', ({ current }) => sent.push({ status: current.status, position: current.position, at: Date.now() }));
  fake.state.relTime = '0:00:00'; // PLAYING, but the clock doesn't move yet
  await r.play({ id: A, client: { key: 'YT' } }, 0);
  await wait(900);
  const resent = sent.filter((s) => s.status === 1).slice(1);
  assert.ok(resent.length >= 2, `sent again while the renderer stood still (${resent.length})`);
  assert.ok(resent.every((s) => s.position === 0), 'with the renderer\'s position');
  for (let i = 2; i < resent.length; i++) assert.ok(resent[i].at - resent[i - 1].at >= 280, 'not on every poll');

  // It started: the app is told where it really is.
  fake.state.relTime = '0:00:07';
  await until(() => sent.at(-1).position === 7);
  await r.destroy();
});

test('an app that finds us but never connects gets a new cast receiver, then a restarted speaker', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const terminated = [];
  const { r, opts, receivers } = setup(fake, { senderConnectTimeoutMs: 80 }, undefined, { onTerminate: (e) => terminated.push(e.message) });
  await r.init();
  const dial = () => opts().logger.info('[yt-cast-receiver] Connecting sender through DIAL...');

  // Works: the sender connects in time.
  dial();
  receivers[0].emit('senderConnect', { name: 'Phone', user: { name: 'Sándor' } });
  await wait(150);
  assert.equal(receivers.length, 1);

  // The session is broken: DIAL answers, nobody connects.
  dial();
  await wait(150);
  assert.equal(receivers.length, 2, 'replaced');
  assert.equal(receivers[0].stops, 1);

  // Still nobody: the device manager starts the speaker afresh.
  dial();
  await wait(150);
  assert.equal(receivers.length, 2);
  assert.deepEqual(terminated, ['Apps could not connect, even after a new cast receiver']);
  await r.destroy();
});

test('a lone track after a queue: the old "next" is cleared, and never played into', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake, { prefetch: true, gapless: true });
  await r.init();
  r.setLogger(new Logger('none'));
  // A YouTube Music queue: A, with B queued on the renderer.
  r.getUpcomingVideo = () => ({ id: B });
  await r.doPlay({ id: A }, 0);
  await until(() => fake.state.nextUri !== '');
  const staleNext = fake.state.nextUri;
  assert.match(staleNext, /\/stream\//);

  // The session switches (yt-cast-receiver resets the player), and a lone video is cast.
  await r.doStop();
  r.getUpcomingVideo = () => null;
  const C = 'CCCCCCCCCCC';
  await r.doPlay({ id: C }, 0);
  assert.equal(fake.state.nextUri, staleNext, 'loading a track left it there, as a Yamaha does');
  await until(() => fake.state.nextUri === '');
  assert.equal(fake.state.nextUri, '', 'cleared');

  // A renderer that ignores the clearing plays on into it after the end of C: stopped, and
  // the queue advances as at the end of a track.
  fake.state.nextUri = staleNext;
  let nexts = 0;
  r.next = async () => { nexts++; return false; };
  fake.state.relTime = '0:01:00';
  await wait(150);
  fake.state.relTime = '0:03:28';
  await wait(150);
  fake.advance();
  fake.state.relTime = '0:00:02';
  await until(() => nexts > 0);
  assert.equal(nexts, 1, 'went on as if C had ended');
  assert.equal(fake.state.transport, 'STOPPED', 'the stray track was stopped');
  assert.equal(r.nowPlaying?.videoId ?? C, C);
  await r.destroy();
});

test('a renderer still naming the previous stream right after a load is not taken for playing on', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const { r } = setup(fake);
  await r.init();
  r.setLogger(new Logger('none'));
  let nexts = 0;
  r.next = async () => { nexts++; return false; };
  fake.state.relTime = '0:03:28';
  await r.doPlay({ id: A }, 0);
  const first = fake.state.currentUri;
  await r.doPlay({ id: B }, 0);
  fake.state.reportedUri = first; // B loaded, the renderer still reports A near its end
  await wait(300);
  assert.equal(nexts, 0);
  assert.equal(fake.state.transport, 'PLAYING');
  await r.destroy();
});

test('a screen id secret too old is renewed: at start, and later once no app uses the receiver', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const dataDir = mkdtempSync(path.join(tmpdir(), 'tube2upnp-'));
  const store = new RendererDataStore(dataDir, 'fake-renderer');
  const day = 24 * 3600 * 1000;
  const stored = (daysOld) => ({ screenId: `screen-${daysOld}`, screenIdSecret: makeSecret(Math.floor((Date.now() - daysOld * day) / 1000)) });
  const keys = ['mdxContext.cl', 'mdxContext.m'];

  // At start: an old one is forgotten before the receiver reads it, a young one is kept.
  await store.set(keys[0], stored(3));
  await store.set(keys[1], stored(9));
  let { r } = setup(fake, { screenSecretCheckMs: 20 }, dataDir);
  await r.init();
  assert.equal(await store.get(keys[0]), null, 'both sessions get a new one');
  assert.equal(await store.get(keys[1]), null);
  await r.destroy();

  await store.set(keys[0], stored(3));
  ({ r } = setup(fake, { screenSecretCheckMs: 20 }, dataDir));
  await r.init();
  await wait(80);
  assert.equal((await store.get(keys[0])).screenId, 'screen-3', 'young enough');
  await r.destroy();

  // Later: the receiver is replaced, not while something plays or an app is connected...
  const setupLater = setup(fake, { screenSecretCheckMs: 20, screenIdMaxAgeDays: 8 }, dataDir);
  r = setupLater.r;
  await r.init();
  r.setLogger(new Logger('none'));
  const { receivers } = setupLater;
  await store.set(keys[1], stored(8.5)); // as if the receiver had been running for days
  await r.play({ id: A, client: { key: 'YT' } }, 0);
  await wait(100);
  assert.equal(receivers.length, 1, 'not while playing');
  await r.stop();
  receivers[0].senders = [{ name: 'Phone' }];
  await wait(100);
  assert.equal(receivers.length, 1, 'not while an app is connected');
  receivers[0].senders = [];
  await until(() => receivers.length === 2);
  assert.equal(receivers[0].stops, 1);
  assert.equal(receivers[1].status, 'running');
  assert.equal(await store.get(keys[1]), null, 'the new receiver gets a new screen id');
  await wait(100);
  assert.equal(receivers.length, 2, 'once');

  // ...unless it is overdue: then only something playing holds it off.
  await store.set(keys[1], stored(10));
  receivers[1].senders = [{ name: 'Phone' }];
  await until(() => receivers.length === 3);
  await r.destroy();
});

test('after its YouTube connection broke, the new cast receiver gets a new screen id, and the answer is logged', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const dataDir = mkdtempSync(path.join(tmpdir(), 'tube2upnp-'));
  const store = new RendererDataStore(dataDir, 'fake-renderer');
  const ctx = { screenId: 'young', screenIdSecret: makeSecret(Math.floor(Date.now() / 1000) - 3600) };
  await store.set('mdxContext.m', ctx);
  await store.set('mdxContext.cl', ctx);
  const lines = [];
  t.after(onLog((l) => lines.push(l.text ?? String(l))));
  const { r, opts, receivers } = setup(fake, { receiverCheckMs: 20, receiverSettleMs: 20 }, dataDir, { logger: new Logger('warn') });
  await r.init();
  assert.equal((await store.get('mdxContext.m')).screenId, 'young', 'kept at start: it is young');

  const token = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
  const err = Object.assign(new Error('RPC connection request returned bad response'), {
    info: { url: `https://www.youtube.com/api/lounge/bc/bind?screenIdSecret=${token}`, response: { status: 400, statusText: 'Bad Request', bodyUsed: false, text: async () => `<html>Unknown SID ${token}</html>` } },
  });
  opts().logger.error('[yt-cast-receiver] (YouTube Music) RPC connection terminated due to error:', err);
  await until(() => receivers.length === 2);
  assert.equal(await store.get('mdxContext.m'), null, 'a new screen id for the new receiver');
  assert.equal(await store.get('mdxContext.cl'), null);
  const answer = lines.find((l) => l.includes('YouTube answered the reconnect with HTTP 400 Bad Request'));
  assert.ok(answer, 'the HTTP status is logged');
  assert.match(answer, /Unknown SID/);
  assert.ok(!lines.some((l) => l.includes(token)), 'no token in the log: neither the URL nor the answer');
  await r.destroy();
});

test('play after reconnecting goes on with the queue the app had, not with nothing', async (t) => {
  const fake = await startFakeRenderer();
  t.after(() => fake.server.close());
  const youtube = { getPreviousNextVideos: async () => ({ previous: null, next: null }), setLogger() {}, reset() {} };
  const { r, resolves, receiver } = setup(fake, {}, undefined, { createPlaylistHandler: () => new QueuePlaylistRequestHandler(youtube) });
  await r.init();
  r.setLogger(new Logger('none'));
  r.queue.setLogger(new Logger('none'));
  r.queue.setRequestHandler(new QueuePlaylistRequestHandler(youtube));
  const MUSIC = { key: 'YTMUSIC', theme: 'm', name: 'YouTube Music' };
  const YT = { key: 'YT', theme: 'cl', name: 'YouTube' };
  const connect = (client) => receiver().emit('senderConnect', { name: 'Phone', client });
  const setPlaylist = (listId, ids, i, client) => r.queue.updateByMessage(
    { name: 'setPlaylist', payload: { listId, videoIds: ids.join(','), videoId: ids[i], currentIndex: String(i) } }, client);

  connect(MUSIC);
  await setPlaylist('RDmusic', [A, B, C], 1, MUSIC);
  await r.play(r.queue.current, 40);
  await r.pause();
  const position = Math.floor(await r.getPosition());
  assert.ok(position > 0, 'paused somewhere in the track');
  await r.reset(); // disconnected
  await r.reset(); // and once more, when the other app takes over
  assert.equal(r.queue.current, null);

  // The other app has nothing to go on with, and doesn't get the music.
  connect(YT);
  assert.equal(await r.resume(), false);
  assert.equal(r.status, PLAYER_STATUSES.IDLE);

  // Back in YouTube Music: play, tapped twice.
  connect(MUSIC);
  const plays = [];
  const play = r.play.bind(r);
  r.play = (v, pos, aid) => { plays.push([v.id, pos]); return play(v, pos, aid); };
  const [first, second] = await Promise.all([r.resume(), r.resume()]);
  assert.equal(first, true);
  assert.equal(second, false, 'the second tap does not load it again');
  assert.deepEqual(plays, [[B, position]]);
  assert.equal(r.status, PLAYER_STATUSES.PLAYING);
  assert.equal(r.queue.id, 'RDmusic');
  assert.deepEqual(r.getNavInfo().hasNext && r.getNavInfo().hasPrevious, true, 'next and previous work again');
  assert.ok(resolves.includes(B));

  // The app came back with another list: the old track must not start.
  await r.reset();
  await r.queue.updateByMessage({ name: 'updatePlaylist', payload: { listId: 'RDother', videoIds: A } }, MUSIC);
  assert.equal(await r.resume(), false);
  assert.equal(plays.length, 1);
  await r.destroy();
});
