// Fixes in yt-cast-receiver 2.x, applied to the installed library's files.
//
// 1. Session.end() leaves the lounge token refresh timer running. A receiver that was stopped
//    (Tube2U[PnP] replaces one whose YouTube connection broke) then comes back to life when
//    that timer fires: the old session refreshes its token and binds to YouTube again under
//    the same screen, next to the live one, and swallows messages meant for it (the app's
//    commands half work, our status never reaches the app).
// 2. YouTube Music (seen with app 9.49, December 2026) launches the cast with
//    theme=cl&topic=music, so the receiver puts it in the YouTube session (screen), where the
//    phone's YouTube app sits too. Since then YouTube Music doesn't follow playback, and the
//    YouTube app joins as a "SECONDARY" remote that can't switch videos. topic=music now picks
//    the YouTube Music session, as theme=m does.
//
// Run as `node src/ytcrPatch.js` by `npm install`/`npm ci` (postinstall) and in the Docker
// build; index.js checks at start that it was. Idempotent. If the library changed so that a
// spot isn't found, it warns and leaves that file alone.

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PATCHES = [
  {
    name: 'Session.end() clears the lounge token refresh timer',
    file: ['lib', 'app', 'Session.js'],
    marker: '/* tube2upnp: end() clears the lounge token refresh timer */',
    requires: '_Session_clearLoungeTokenRefreshTimer = function',
    anchor: `    async end(error) {
        if (__classPrivateFieldGet(this, _Session_status, "f") === STATUSES.STOPPED || __classPrivateFieldGet(this, _Session_status, "f") === STATUSES.STOPPING) {
            return;
        }
        __classPrivateFieldSet(this, _Session_status, STATUSES.STOPPING, "f");
`,
    // Inserted after the anchor.
    add: (marker) => `        ${marker} __classPrivateFieldGet(this, _Session_instances, "m", _Session_clearLoungeTokenRefreshTimer).call(this);
`,
  },
  {
    name: 'YouTube Music casting with topic=music goes to the YouTube Music session',
    file: ['lib', 'app', 'YouTubeApp.js'],
    marker: '/* tube2upnp: topic=music is YouTube Music */',
    requires: 'Invalid launch data. Unknown theme',
    anchor: `        const theme = (Array.isArray(themeData) ? themeData[0] : themeData);
`,
    // Replaces the anchor.
    replace: (marker) => `        let theme = (Array.isArray(themeData) ? themeData[0] : themeData);
        ${marker} if ([].concat(launchData.topic ?? []).includes('music')) theme = 'm';
`,
  },
];

/** Session.end()'s marker (the first patch), kept for callers that check only that one. */
export const MARKER = PATCHES[0].marker;

/** The patched source, and whether it was 'patched' now, 'already' patched, or the spot is 'missing'. */
export function patchSource(src, patch = PATCHES[0]) {
  if (src.includes(patch.marker)) return { src, status: 'already' };
  const at = src.indexOf(patch.anchor);
  if (at < 0 || !src.includes(patch.requires)) return { src, status: 'missing' };
  const end = at + patch.anchor.length;
  const fixed = patch.add ? src.slice(0, end) + patch.add(patch.marker) + src.slice(end)
    : src.slice(0, at) + patch.replace(patch.marker) + src.slice(end);
  return { src: fixed, status: 'patched' };
}

/** A file of the installed yt-cast-receiver, relative to its main file's folder. */
export function libFile(parts) {
  const main = createRequire(import.meta.url).resolve('yt-cast-receiver');
  return path.join(path.dirname(main), ...parts);
}

export const sessionFile = () => libFile(PATCHES[0].file);

/** Is the installed yt-cast-receiver patched (all of it)? true, false, or null (can't tell). */
export function isPatched() {
  try {
    return PATCHES.every((p) => readFileSync(libFile(p.file), 'utf8').includes(p.marker));
  } catch {
    return null;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const patch of PATCHES) {
    let file;
    try {
      file = libFile(patch.file);
    } catch {
      console.log('patch-yt-cast-receiver: yt-cast-receiver is not installed - nothing to patch');
      process.exit(0);
    }
    const { src, status } = patchSource(readFileSync(file, 'utf8'), patch);
    if (status === 'patched') writeFileSync(file, src);
    console.log(status === 'missing'
      ? `patch-yt-cast-receiver: WARNING - not patched (this yt-cast-receiver version looks different): ${patch.name}`
      : `patch-yt-cast-receiver: ${status === 'patched' ? 'patched' : 'already patched'}: ${patch.name}`);
  }
}
