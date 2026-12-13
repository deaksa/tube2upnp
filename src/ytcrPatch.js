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
// 3-6. Since mid-December 2026 the YouTube Music app ignores our playback state (0:00, a play
//    button, grey cover) while it still follows a real TV. Listening in on an LG TV's lounge
//    showed what the TV does differently, and these copy it:
//    3. its nowPlaying carries playabilityStatus=OK, allowLike/allowDislike and
//       mdxExpandedReceiverVideoIdList (the library sends none of them);
//    4. it reports progress with nowPlaying, never onStateChange, so nowPlaying now goes out
//       with every state or position change too;
//    5. it answers getPartyGamesMode (onPartyGamesModeChanged isActive=false), which the
//       library leaves unanswered;
//    6. its screen capabilities include "mus".
// 7-9. Further guesses at what YouTube Music misses, switched on with YTCR_EXPERIMENTS (a
//    comma-separated list, read when the receiver runs) so they can be tried without a rebuild:
//    7. "ytsession": topic=music stays in the YouTube session (undoes 2), as a real TV keeps
//       one screen for both apps;
//    8. "dialfull": the screen's deviceInfo says DIAL additional data is fully supported by a
//       system DIAL server, as the TV's does;
//    9. "tvhello": getSubtitlesTrack (sent by the app on connecting) is answered, together
//       with onPlaylistModeChanged (shuffle and loop off), as the TV announces them.
//    "lbapp" needs no patch: the receiver binds to the lounge as app "lb-v4", the name YouTube's
//    own TV app uses, instead of the library's "ytcr" (Renderer passes it as screenApp). In
//    the TV's lounge every device carries a receiverIdentityMatchStatus, IS_RECEIVER for the
//    TV, so YouTube may now tell a recognised TV app from an unknown screen.
// 10. Recording what YouTube Music in a browser receives showed that YouTube does pass our
//    state on to it (it still shows nothing and offers no controls), so what's left is how
//    our screen and messages differ from the TV's:
//    "tvstate": onStateChange carries playabilityStatus=OK while playing or paused, nowPlaying's
//    mdxExpandedReceiverVideoIdList lists the whole queue, and each new track is announced with
//    onAudioTrackChanged and onVideoQualityChanged, as the TV does;
//    "clientver": the YouTube Music screen's deviceInfo carries a clientVersion like the TV's in
//    Music mode (7.20261209.18.00.MUSIC, a build from 9 December, when this started; ours had
//    none);
//    "mdx3": the screen binds with mdxVersion 3, as the browser does (the library uses 2).
//
// Run as `node src/ytcrPatch.js` by `npm install`/`npm ci` (postinstall) and in the Docker
// build; index.js checks at start that it was. Idempotent. If the library changed so that a
// spot isn't found, it warns and leaves that file alone.

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXP = "(process.env.YTCR_EXPERIMENTS ?? '').split(',').map((e) => e.trim()).includes(";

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
    name: 'nowPlaying carries the fields a TV sends',
    file: ['lib', 'app', 'Message.js'],
    marker: '/* tube2upnp: nowPlaying as a TV sends it */',
    requires: 'class NowPlaying extends Message',
    anchor: `                payload.seekableEndTime = playerState.duration;
`,
    add: (marker) => `                ${marker} Object.assign(payload, { playabilityStatus: 'OK', allowLike: true, allowDislike: true, mdxExpandedReceiverVideoIdList: playerState.queue.current.id });
`,
  },
  {
    name: 'nowPlaying goes out with every state or position change',
    file: ['lib', 'app', 'YouTubeApp.js'],
    marker: '/* tube2upnp: a TV reports progress with nowPlaying */',
    requires: '_YouTubeApp_handlePlayerStateEvent = function',
    anchor: `    if (volumeChanged) {
`,
    replace: (marker) => `    ${marker} if ((statusChanged || positionChanged) && !messages.some((m) => m.name === 'nowPlaying')) messages.push(new Message.NowPlaying(AID, current));
    if (volumeChanged) {
`,
  },
  {
    name: 'getPartyGamesMode is answered',
    file: ['lib', 'app', 'YouTubeApp.js'],
    marker: '/* tube2upnp: answer getPartyGamesMode as a TV does */',
    requires: "case 'getVolume':",
    anchor: '        default:\n            __classPrivateFieldGet(this, _YouTubeApp_logger, "f").debug(`[yt-cast-receiver] (AID: ${AID}) (${client.name}) Not handled: ',
    replace: (marker) => `        case 'getPartyGamesMode': ${marker} {
            sendMessages.push(new Message(AID, 'onPartyGamesModeChanged', { isActive: false }));
            break;
        }
` + '        default:\n            __classPrivateFieldGet(this, _YouTubeApp_logger, "f").debug(`[yt-cast-receiver] (AID: ${AID}) (${client.name}) Not handled: ',
  },
  {
    name: 'the screen announces the "mus" capability',
    file: ['lib', 'app', 'BindParams.js'],
    marker: '/* tube2upnp: a TV announces mus */',
    requires: 'class BindParams',
    anchor: `        this.capabilities = 'dsp,mic,dpa,ntb';
`,
    replace: (marker) => `        ${marker} this.capabilities = 'dsp,mic,dpa,ntb,mus';
`,
  },
  {
    name: 'YTCR_EXPERIMENTS=ytsession keeps topic=music in the YouTube session',
    file: ['lib', 'app', 'YouTubeApp.js'],
    marker: '/* tube2upnp: experiment ytsession */',
    requires: 'Invalid launch data. Unknown theme',
    anchor: `        /* tube2upnp: topic=music is YouTube Music */ if ([].concat(launchData.topic ?? []).includes('music')) theme = 'm';
`,
    add: (marker) => `        ${marker} if (EXP('ytsession')) theme = (Array.isArray(themeData) ? themeData[0] : themeData);
`,
  },
  {
    name: 'YTCR_EXPERIMENTS=dialfull describes the screen as a TV does',
    file: ['lib', 'app', 'BindParams.js'],
    marker: '/* tube2upnp: experiment dialfull */',
    requires: 'class BindParams',
    anchor: `            model: options.model
        };
`,
    add: (marker) => `        ${marker} if (EXP('dialfull')) Object.assign(this.deviceInfo, { dialAdditionalDataSupportLevel: 'full', mdxDialServerType: 'MDX_DIAL_SERVER_TYPE_SYSTEM' });
`,
  },
  {
    name: 'YTCR_EXPERIMENTS=tvhello answers getSubtitlesTrack as a TV does',
    file: ['lib', 'app', 'YouTubeApp.js'],
    marker: '/* tube2upnp: experiment tvhello */',
    requires: "case 'getVolume':",
    anchor: '        default:\n            __classPrivateFieldGet(this, _YouTubeApp_logger, "f").debug(`[yt-cast-receiver] (AID: ${AID}) (${client.name}) Not handled: ',
    // Without the experiment it falls through to default ("Not handled"), as before.
    replace: (marker) => `        case 'getSubtitlesTrack': ${marker} if (EXP('tvhello')) {
            const videoId = (await __classPrivateFieldGet(this, _YouTubeApp_player, "f").getState()).queue.current?.id ?? '';
            sendMessages.push(new Message(AID, 'onSubtitlesTrackChanged', { videoId }), new Message(AID, 'onPlaylistModeChanged', { shuffleEnabled: false, loopEnabled: false }));
            break;
        }
` + '        default:\n            __classPrivateFieldGet(this, _YouTubeApp_logger, "f").debug(`[yt-cast-receiver] (AID: ${AID}) (${client.name}) Not handled: ',
  },
  {
    name: 'YTCR_EXPERIMENTS=tvstate: onStateChange carries playabilityStatus, as a TV sends it',
    file: ['lib', 'app', 'Message.js'],
    marker: '/* tube2upnp: experiment tvstate (onStateChange) */',
    requires: 'class OnStateChange extends Message',
    anchor: `            super(AID, 'onStateChange', payload);
`,
    replace: (marker) => `            ${marker} if (EXP('tvstate') && (playerState?.status === PLAYER_STATUSES.PLAYING || playerState?.status === PLAYER_STATUSES.PAUSED)) payload.playabilityStatus = 'OK';
            super(AID, 'onStateChange', payload);
`,
  },
  {
    name: 'YTCR_EXPERIMENTS=tvstate: nowPlaying lists the whole queue, as a TV does',
    file: ['lib', 'app', 'Message.js'],
    marker: '/* tube2upnp: experiment tvstate (nowPlaying) */',
    requires: 'class NowPlaying extends Message',
    anchor: `            super(AID, 'nowPlaying', payload);
`,
    replace: (marker) => `            ${marker} if (EXP('tvstate') && playerState?.queue.current && playerState.queue.videoIds?.length) payload.mdxExpandedReceiverVideoIdList = playerState.queue.videoIds.join(',');
            super(AID, 'nowPlaying', payload);
`,
  },
  {
    name: 'YTCR_EXPERIMENTS=tvstate: a new track is announced with its audio track and quality',
    file: ['lib', 'app', 'YouTubeApp.js'],
    marker: '/* tube2upnp: experiment tvstate (track) */',
    requires: '_YouTubeApp_handlePlayerStateEvent = function',
    anchor: `    if (autoplayChanged) {
`,
    replace: (marker) => `    ${marker} if (EXP('tvstate') && nowPlayingChanged && current.queue.current?.id) messages.push(new Message(AID, 'onAudioTrackChanged', { audioTrackId: 'und', videoId: current.queue.current.id }), new Message(AID, 'onVideoQualityChanged', { availableQualityLevels: '[0]', videoId: current.queue.current.id, qualityLevel: '0' }));
    if (autoplayChanged) {
`,
  },
  {
    name: 'YTCR_EXPERIMENTS=clientver: the YouTube Music screen gives the client version of a TV in Music mode',
    file: ['lib', 'app', 'BindParams.js'],
    marker: '/* tube2upnp: experiment clientver */',
    requires: 'class BindParams',
    anchor: `            model: options.model
        };
`,
    add: (marker) => `        ${marker} if (EXP('clientver') && this.theme === 'm') this.deviceInfo.clientVersion = '7.20261209.18.00.MUSIC';
`,
  },
  {
    name: 'YTCR_EXPERIMENTS=mdx3: the screen binds with mdxVersion 3',
    file: ['lib', 'app', 'BindParams.js'],
    marker: '/* tube2upnp: experiment mdx3 */',
    requires: 'class BindParams',
    anchor: `        this.mdxVersion = 2;
`,
    replace: (marker) => `        this.mdxVersion = 2; ${marker} if (EXP('mdx3')) this.mdxVersion = 3;
`,
  },
].map((p) => ({ ...p, add: p.add && ((m) => p.add(m).replaceAll('EXP(', EXP)), replace: p.replace && ((m) => p.replace(m).replaceAll('EXP(', EXP)) }));

/** The experiments YTCR_EXPERIMENTS can switch on (see 7-10 and lbapp above). */
export const EXPERIMENTS = ['ytsession', 'dialfull', 'tvhello', 'lbapp', 'tvstate', 'clientver', 'mdx3'];

/** Is this YTCR_EXPERIMENTS experiment switched on? */
export function experimentOn(name, env = process.env) {
  return (env.YTCR_EXPERIMENTS ?? '').split(',').map((e) => e.trim()).includes(name);
}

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
