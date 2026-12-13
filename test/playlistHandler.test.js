import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Playlist, PlaylistRequestHandler, AUTOPLAY_MODES } from 'yt-cast-receiver';
import { QueuePlaylistRequestHandler } from '../src/playlistHandler.js';
import { Logger } from '../src/logger.js';

/** Stands in for YouTube's /next: what the default handler now gets back (nothing), or an autoplay pick. */
class FakeYouTube extends PlaylistRequestHandler {
  calls = [];
  constructor(next = null) { super(); this.next = next; }
  async getPreviousNextVideos(target) {
    this.calls.push(target.id);
    return { previous: null, next: this.next };
  }
}

const client = { key: 'YTMUSIC', theme: 'm', name: 'YouTube Music' };
async function queue(youtube, { videoIds = 'a,b,c', index = 0, autoplay = AUTOPLAY_MODES.DISABLED } = {}) {
  const p = new Playlist();
  const handler = new QueuePlaylistRequestHandler(youtube);
  handler.setLogger(new Logger('none'));
  p.setLogger(new Logger('none'));
  p.setRequestHandler(handler);
  await p.setAutoplayMode(autoplay);
  const ids = videoIds.split(',');
  // What the YouTube Music app sends when a mix is cast (trimmed).
  await p.updateByMessage({ name: 'setPlaylist', payload: {
    listId: 'RQ4S8mii7wChxjK9', videoIds, currentIndex: String(index), videoId: ids[index], params: 'OAHy', ctt: 'APmk',
  } }, client);
  return p;
}

test('a cast mix has next and previous tracks from its own list, even when YouTube gives none', async () => {
  const before = new Playlist(); // the library's way: whatever YouTube's /next says
  before.setRequestHandler(new FakeYouTube());
  await before.updateByMessage({ name: 'setPlaylist', payload: { listId: 'L', videoIds: 'a,b,c', currentIndex: '0', videoId: 'a' } }, client);
  assert.equal(before.hasNext, false, 'the bug: nothing next in a 3-track list');

  const youtube = new FakeYouTube();
  const p = await queue(youtube);
  assert.equal(p.hasNext, true);
  assert.deepEqual(p.getState().next, { id: 'b', client, context: { playlistId: 'RQ4S8mii7wChxjK9', index: 1, params: 'OAHy' } });
  assert.equal(await p.next().then((v) => v.id), 'b');
  assert.equal(p.getState().previous.id, 'a');
  assert.equal(p.getState().next.id, 'c');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(youtube.calls, ['a', 'b'], 'YouTube still asked in the background (marks tracks watched)');
});

test('at the end of the list: next only from autoplay', async () => {
  const off = await queue(new FakeYouTube({ id: 'z', client }), { index: 2 });
  assert.equal(off.hasNext, false, 'autoplay off: the queue ends');
  const on = await queue(new FakeYouTube({ id: 'z', client }), { index: 2, autoplay: AUTOPLAY_MODES.ENABLED });
  assert.equal(on.getState().autoplay.id, 'z', "autoplay on: YouTube's pick");
});

test('without a list (a single video), YouTube decides', async () => {
  const youtube = new FakeYouTube({ id: 'z', client });
  const p = new Playlist();
  p.setLogger(new Logger('none'));
  p.setRequestHandler(new QueuePlaylistRequestHandler(youtube));
  const nav = await new QueuePlaylistRequestHandler(youtube).getPreviousNextVideos({ id: 'x', client }, p);
  assert.deepEqual(nav, { previous: null, next: { id: 'z', client } });
  assert.deepEqual(youtube.calls, ['x']);
});
