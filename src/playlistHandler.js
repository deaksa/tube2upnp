// Previous / next track for yt-cast-receiver's queue, from the list the app sent.
//
// yt-cast-receiver's DefaultPlaylistRequestHandler asks YouTube's /next endpoint (as an old TV
// client) for them, even though the app's setPlaylist message carries the whole list. By
// December 2026 that answer came back without them, so a cast YouTube Music mix had no next
// track: playback stopped after the first one, and the app's next button did nothing
// (hasNext: false). The neighbours in the list are what the app shows anyway.
//
// YouTube is still asked where the list can't answer: no list (a single video), the target not
// in it, or the end of the list with autoplay on. Otherwise it is asked in the background only,
// for what the default handler also does on the way: marking the track watched (the account's
// history).

import { PlaylistRequestHandler, DefaultPlaylistRequestHandler, AUTOPLAY_MODES } from 'yt-cast-receiver';

export class QueuePlaylistRequestHandler extends PlaylistRequestHandler {
  #youtube;

  /** @param {PlaylistRequestHandler} [youtube] - asks YouTube (default: the library's own) */
  constructor(youtube = new DefaultPlaylistRequestHandler()) {
    super();
    this.#youtube = youtube;
  }

  setLogger(logger) {
    super.setLogger(logger);
    this.#youtube.setLogger(logger);
  }

  reset() {
    this.#youtube.reset();
  }

  async getPreviousNextVideos(target, playlist) {
    const ids = playlist.videoIds ?? [];
    let index = target.context?.index;
    if (ids[index] !== target.id) index = ids.indexOf(target.id);
    if (!playlist.id || index < 0) return this.#youtube.getPreviousNextVideos(target, playlist);

    const at = (i) => ({
      id: ids[i],
      client: target.client,
      context: { playlistId: playlist.id, index: i, ...(target.context?.params ? { params: target.context.params } : {}) },
    });
    const previous = index > 0 ? at(index - 1) : null;
    if (index < ids.length - 1) {
      this.#youtube.getPreviousNextVideos(target, playlist).catch(() => {}); // marks it watched
      return { previous, next: at(index + 1) };
    }
    // The end of the list: only YouTube knows what autoplay would play next.
    if (playlist.autoplayMode === AUTOPLAY_MODES.ENABLED) {
      const nav = await this.#youtube.getPreviousNextVideos(target, playlist).catch(() => null);
      return { previous, next: nav?.next ?? null };
    }
    this.#youtube.getPreviousNextVideos(target, playlist).catch(() => {});
    return { previous, next: null };
  }
}
