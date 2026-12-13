// Fixes a bug in yt-cast-receiver 2.x: Session.end() leaves the lounge token refresh timer
// running. A receiver that was stopped (Tube2U[PnP] replaces one whose YouTube connection
// broke) then comes back to life when that timer fires: the old session refreshes its token
// and binds to YouTube again under the same screen, next to the live one, and swallows
// messages meant for it (the app's commands half work, our status never reaches the app).
//
// Run as `node src/ytcrPatch.js` by `npm install`/`npm ci` (postinstall) and in the Docker
// build; index.js checks at start that it was. Idempotent. If the library changed so that the
// spot isn't found, it warns and leaves the file alone.

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MARKER = '/* tube2upnp: end() clears the lounge token refresh timer */';
const ANCHOR = `    async end(error) {
        if (__classPrivateFieldGet(this, _Session_status, "f") === STATUSES.STOPPED || __classPrivateFieldGet(this, _Session_status, "f") === STATUSES.STOPPING) {
            return;
        }
        __classPrivateFieldSet(this, _Session_status, STATUSES.STOPPING, "f");
`;
const FIX = `        ${MARKER} __classPrivateFieldGet(this, _Session_instances, "m", _Session_clearLoungeTokenRefreshTimer).call(this);
`;

/** The patched source, and whether it was 'patched' now, 'already' patched, or the spot is 'missing'. */
export function patchSource(src) {
  if (src.includes(MARKER)) return { src, status: 'already' };
  const at = src.indexOf(ANCHOR);
  if (at < 0 || !src.includes('_Session_clearLoungeTokenRefreshTimer = function')) return { src, status: 'missing' };
  return { src: src.slice(0, at + ANCHOR.length) + FIX + src.slice(at + ANCHOR.length), status: 'patched' };
}

/** yt-cast-receiver's Session.js, next to its main file. */
export function sessionFile() {
  const main = createRequire(import.meta.url).resolve('yt-cast-receiver');
  return path.join(path.dirname(main), 'lib', 'app', 'Session.js');
}

/** Is the installed yt-cast-receiver patched? true, false, or null (can't tell). */
export function isPatched() {
  try {
    return readFileSync(sessionFile(), 'utf8').includes(MARKER);
  } catch {
    return null;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let file;
  try {
    file = sessionFile();
  } catch {
    console.log('patch-yt-cast-receiver: yt-cast-receiver is not installed - nothing to patch');
    process.exit(0);
  }
  const { src, status } = patchSource(readFileSync(file, 'utf8'));
  if (status === 'patched') writeFileSync(file, src);
  console.log(status === 'missing'
    ? 'patch-yt-cast-receiver: WARNING - Session.end() looks different in this yt-cast-receiver version; not patched'
    : `patch-yt-cast-receiver: ${status === 'patched' ? 'patched' : 'already patched'} ${file}`);
}
