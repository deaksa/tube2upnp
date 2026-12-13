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
// 3-8. A screen id with a secret. Since mid-December 2026 YouTube Music (phone app and
//    music.youtube.com) connected but ignored the receiver's state: 0:00, a play button, no
//    controls. YouTube's own TV client (youtube.com/tv) asks generate_screen_id for an id with
//    a secret (enable_screen_id_secret_generation=true; the answer is JSON with screenId and
//    screenIdSecret) and sends screenIdSecret with enforce_screen_id_secret_validation=true in
//    every lounge bind and pairing request. Doing the same fixed it. The secret is stored with
//    the screen id (mdxContext); a stored screen id without one is replaced by a new one,
//    which apps see as a new screen with the same name.
//    Tried before that and taken out again, because none of it helped: messages copied from a
//    TV (nowPlaying fields and timing, getPartyGamesMode, getSubtitlesTrack, audio track and
//    quality, the "mus" capability), a TV's deviceInfo and client version, the TV app's screen
//    name (lb-v4), mdxVersion 3, and one session for both apps.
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
  {
    name: 'screen ids come with a secret (generate_screen_id)',
    file: ['lib', 'app', 'Session.js'],
    marker: '/* tube2upnp: screen id with a secret */',
    requires: '_Session_generateScreenId = async function',
    anchor: `        response = await fetch(url);
    }
    catch (error) {
        throw new ConnectionError(\`(\${__classPrivateFieldGet(this, _Session_client, "f").name}) Connection error in generating screen Id\`, url, error);
    }
    try {
        const screenId = await response.text();
`,
    replace: (marker) => `        ${marker} response = await fetch(\`\${url}?enable_screen_id_secret_generation=true\`);
    }
    catch (error) {
        throw new ConnectionError(\`(\${__classPrivateFieldGet(this, _Session_client, "f").name}) Connection error in generating screen Id\`, url, error);
    }
    try {
        const body = (await response.text()).trim();
        let screenId = body;
        if (body.startsWith('{')) {
            const json = JSON.parse(body);
            screenId = json.screenId;
            __classPrivateFieldGet(this, _Session_screen, "f").secret = __classPrivateFieldGet(this, _Session_bindParams, "f").screenIdSecret = json.screenIdSecret;
        }
`,
  },
  {
    name: 'a stored screen id is used only with its secret',
    file: ['lib', 'app', 'Session.js'],
    marker: '/* tube2upnp: stored screen id with its secret */',
    requires: 'const storedMdxContext = await',
    anchor: `            if (storedMdxContext?.screenId) {
                __classPrivateFieldGet(this, _Session_screen, "f").id = storedMdxContext.screenId;
`,
    // A screen id stored before (without a secret) is dropped, so a new one with a secret is made.
    replace: (marker) => `            ${marker} if (storedMdxContext?.screenId && storedMdxContext.screenIdSecret) {
                __classPrivateFieldGet(this, _Session_screen, "f").secret = __classPrivateFieldGet(this, _Session_bindParams, "f").screenIdSecret = storedMdxContext.screenIdSecret;
                __classPrivateFieldGet(this, _Session_screen, "f").id = storedMdxContext.screenId;
`,
  },
  {
    name: 'the screen id secret is stored with the screen id',
    file: ['lib', 'app', 'Session.js'],
    marker: '/* tube2upnp: store the screen id secret */',
    requires: '_Session_mdxContext_get = function',
    anchor: `        screenId: __classPrivateFieldGet(this, _Session_screen, "f").id
    };
`,
    replace: (marker) => `        screenId: __classPrivateFieldGet(this, _Session_screen, "f").id,
        ${marker} screenIdSecret: __classPrivateFieldGet(this, _Session_screen, "f").secret
    };
`,
  },
  {
    name: 'register_pairing_code sends the screen id secret',
    file: ['lib', 'app', 'Session.js'],
    marker: '/* tube2upnp: register_pairing_code with the secret */',
    requires: 'URLS.REGISTER_PAIRING_CODE',
    anchor: `            'device_id': __classPrivateFieldGet(this, _Session_bindParams, "f").id
        });
        const url = URLS.REGISTER_PAIRING_CODE;
`,
    replace: (marker) => `            'device_id': __classPrivateFieldGet(this, _Session_bindParams, "f").id,
            ${marker} ...(__classPrivateFieldGet(this, _Session_screen, "f").secret ? { screenIdSecret: __classPrivateFieldGet(this, _Session_screen, "f").secret, enforce_screen_id_secret_validation: 'true' } : {})
        });
        const url = URLS.REGISTER_PAIRING_CODE;
`,
  },
  {
    name: 'get_pairing_code sends the screen id secret',
    file: ['lib', 'app', 'PairingCodeRequestService.js'],
    marker: '/* tube2upnp: get_pairing_code with the secret */',
    requires: 'URLS.GET_PAIRING_CODE',
    anchor: `        'device_id': __classPrivateFieldGet(this, _PairingCodeRequestService_bindParams, "f").id
    });
    const url = URLS.GET_PAIRING_CODE;
`,
    replace: (marker) => `        'device_id': __classPrivateFieldGet(this, _PairingCodeRequestService_bindParams, "f").id,
        ${marker} ...(__classPrivateFieldGet(this, _PairingCodeRequestService_bindParams, "f").screenIdSecret ? { screenIdSecret: __classPrivateFieldGet(this, _PairingCodeRequestService_bindParams, "f").screenIdSecret, screenId: __classPrivateFieldGet(this, _PairingCodeRequestService_screen, "f").id, enforce_screen_id_secret_validation: 'true' } : {})
    });
    const url = URLS.GET_PAIRING_CODE;
`,
  },
  {
    name: 'the lounge bind sends the screen id secret',
    file: ['lib', 'app', 'BindParams.js'],
    marker: '/* tube2upnp: bind with the screen id secret */',
    requires: 'class BindParams',
    anchor: `            t: this.t
        };
`,
    add: (marker) => `        ${marker} if (this.screenIdSecret) Object.assign(commonParams, { screenIdSecret: this.screenIdSecret, enforce_screen_id_secret_validation: 'true' });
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
