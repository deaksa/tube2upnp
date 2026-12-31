// One UPnP MediaRenderer exposed as one YouTube cast receiver.

import { createHash } from 'node:crypto';
import YouTubeCastReceiver, { Player, PLAYER_STATUSES, AUTOPLAY_MODES } from 'yt-cast-receiver';
import { RendererDataStore } from './dataStore.js';
import { SCREEN_CONTEXT_KEYS, secretCreatedAt } from './screenSecret.js';
import { fetchDescription, fetchScpd, fetchIcon, pickIcon, didlTitle, buildDidl, sinkAccepts } from './upnp.js';
import { localAddressFor } from './net.js';
import { callAction, parseSink, UpnpError } from './soap.js';
import { FORMATS, FALLBACK_CHAIN, FILE_FORMATS, dlnaFeatures, mimeOf } from './formats.js';
import { fmt as fmtSec } from './sponsorblock.js';
import { stats } from './stats.js';
import { YamahaExtendedControl } from './yamaha.js';
import { QueuePlaylistRequestHandler } from './playlistHandler.js';

// A next track that can't be prepared (unavailable, age-restricted, 403s) is retried
// after this long, doubling per failure - not on every poll.
const PREFETCH_RETRY_MS = 30 * 1000;
const PREFETCH_RETRY_MAX_MS = 10 * 60 * 1000;
const MAX_UNPLAYABLE_IN_A_ROW = 5;
const PREVIOUS_RESTARTS_AFTER_S = 5;
// The YouTube app counts the position on by itself from the last state we sent. When it
// drifts this far from the renderer's, send the position again (not more often than that).
const DRIFT_RESYNC_S = 3;
const DRIFT_RESYNC_EVERY_MS = 5000;
// After yt-cast-receiver reconnects to YouTube on its own (see #receiverBroke): how often to
// check whether the receiver can be restarted, how long after the last error, and how long
// a paused track holds that off.
const RECEIVER_CHECK_MS = 15 * 1000;
const RECEIVER_SETTLE_MS = 10 * 1000;
const RECEIVER_PAUSED_MAX_MS = 10 * 60 * 1000;
// An app that found us over DIAL normally connects within a few seconds.
const SENDER_CONNECT_TIMEOUT_MS = 20 * 1000;
// The screen ids' secrets are renewed SCREEN_ID_MAX_AGE_DAYS old (YouTube Music stopped taking
// one 14 days old, see screenSecret.js), checked this often. Until OVERDUE, it waits for a
// moment when no app is connected and nothing is paused; after that only for nothing playing.
const DAY_MS = 24 * 3600 * 1000;
const SCREEN_ID_MAX_AGE_DAYS = 7;
const SCREEN_SECRET_OVERDUE_MS = DAY_MS;
const SCREEN_SECRET_CHECK_MS = 3600 * 1000;

export class Renderer extends Player {
  #call;
  #receiver = null;
  #pollTimer = null;
  #expectStop = false;     // true while WE asked the renderer to stop/switch
  #sawPlaying = false;     // renderer actually reached PLAYING for the current item
  #loadSeq = 0;            // invalidates stale async loads when the user skips quickly
  #protocols = null;
  #ip = null;
  #store = null;
  #learnedFormat = null;   // format that worked on this renderer (persisted)
  #formatOverride = null;  // per-renderer setting from the status page (persisted)
  #transport = null;       // last polled transport state
  #position = null;        // { rel, dur, at } from the last poll
  #soap = { calls: 0, errors: 0, totalMs: 0 };
  #sb = { videoId: null, segments: [], skipped: new Set(), loading: false, timer: null };
  #listen = { videoId: null, playedMs: 0, lastTick: 0, counted: false }; // for the play history
  #polls = 0;
  #volume = null;          // { raw, muted } last read from the renderer, for the status page
  #volumeRange = null;     // { min, max } of its Volume variable (SCPD), when it says
  #volumeDb = null;        // dB as the device itself shows it (GetVolumeDB), when it has that
  #volumeDbUnit = 256;     // GetVolumeDB is in 1/256 dB per the spec; some devices send plain dB
  #scpd = { rc: null, avt: null }; // { actions, ranges } of RenderingControl and AVTransport
  #external = null;        // what the renderer plays when it isn't playing for us
  #allowedActions = null;  // GetCurrentTransportActions: what the renderer allows right now
  #yxc = null;             // Yamaha Extended Control client, for MusicCast devices
  #vendor = null;          // last YXC status: { power, input, inputText, volume, playing }
  #current = null;         // { video, format, startAt, loadedAt, fetched }
  #queued = null;          // prepared next track: { video, item, sentToRenderer }
  #lastQueues = new Map();  // app (client key) -> the queue it had when the receiver was reset
  #activeClient = null;     // client key of the app that connected last
  #restoring = false;
  #advanced = null;        // queued track the renderer already switched to by itself
  #prefetching = false;
  #trackFailed = false;    // the last #load failed on the track itself (yt-dlp, download), not the device
  #unplayable = 0;         // tracks skipped in a row because they couldn't be played
  #prefetchFailures = new Map(); // videoId -> { count, until }
  #polling = false;
  #gaplessSupported = null; // null = unknown, learned from SetNextAVTransportURI
  #nextOnRenderer = false; // a NextURI we sent may still be in the renderer's "next" slot
  #destroyed = false;
  #told = null;            // what the app was last told: { position, at, playing }
  #receiverStale = null;   // { at, timer, pausedSince } after its YouTube connection broke
  #connectWatch = null;    // timer: an app is connecting (DIAL); a sender should follow
  #connectFailures = 0;    // connections that never came, in a row
  #secretTimer = null;     // checks the age of the screen ids' secrets
  #renewing = false;       // replacing the receiver for a new screen id

  /**
   * @param {object} p
   * @param {string} p.udn       - unique device id (from SSDP USN)
   * @param {string} p.location  - device description URL
   * @param {string} p.address   - renderer IP (SSDP source address)
   * @param {number} p.maxAge    - SSDP cache max-age in seconds
   * @param {number} p.port      - DIAL port for this receiver
   * @param {object} p.deps      - { config, resolver, mediaServer, logger, sponsorblock?, history?, createReceiver? }
   */
  constructor({ udn, location, address, maxAge, port, deps }) {
    super();
    this.udn = udn;
    this.location = location;
    this.address = address;
    this.port = port;
    this.cfg = deps.config;
    this.resolver = deps.resolver;
    this.sponsorblock = deps.sponsorblock ?? null;
    this.history = deps.history ?? null;
    this.media = deps.mediaServer;
    this.createReceiver = deps.createReceiver ?? ((player, opts) => new YouTubeCastReceiver(player, opts));
    this.createPlaylistHandler = deps.createPlaylistHandler ?? (() => new QueuePlaylistRequestHandler());
    this.onTerminate = deps.onTerminate ?? null;
    this.baseLog = deps.logger;
    this.log = deps.logger.child(`[${address}]`);
    this.name = null;
    this.description = null;
    this.icon = null; // { type, data }: served by the status page (its CSP blocks LAN http images)
    this.nowPlaying = null;
    this.lastError = null;
    this.refresh(maxAge);
    // yt-cast-receiver sends every state the Player emits to the app.
    this.on('state', ({ current }) => {
      this.#told = { position: current.position ?? 0, at: Date.now(), playing: current.status === PLAYER_STATUSES.PLAYING };
    });
  }

  refresh(maxAge = this.maxAge) {
    this.maxAge = maxAge;
    this.lastSeen = Date.now();
  }

  get receiverStatus() {
    return this.#receiver?.status ?? 'stopped';
  }

  /** Title of the prepared next track, for the status page. */
  get upNext() {
    const q = this.#queued;
    return q ? { title: q.item.info.title, artist: q.item.info.artist || null, gapless: q.sentToRenderer } : null;
  }

  get connectedSenders() {
    return this.#receiver?.getConnectedSenders?.() ?? [];
  }

  /** Fetch description, verify AVTransport, start the cast receiver. Returns false to skip this device. */
  async init() {
    const desc = await fetchDescription(this.location);
    this.description = desc;

    if (!desc.services['urn:upnp-org:serviceId:AVTransport']) {
      this.log.warn(`"${desc.friendlyName}" has no AVTransport service - skipping (${this.location})`);
      return false;
    }

    const display = desc.friendlyName;
    if (this.cfg.include && !this.cfg.include.test(display)) return false;
    if (this.cfg.exclude && this.cfg.exclude.test(display)) return false;

    this.name = this.cfg.nameTemplate
      .replace('{name}', desc.friendlyName)
      .replace('{manufacturer}', desc.manufacturer)
      .replace('{model}', desc.modelName)
      .trim();
    this.log = this.baseLog.child(`[${desc.friendlyName}]`);

    this.#call = async (svc, action, params) => {
      const service = desc.services[`urn:upnp-org:serviceId:${svc}`];
      if (!service) throw new UpnpError(`${svc} service not provided`, { code: 'ENOSERVICE' });
      const t = Date.now();
      this.#soap.calls++;
      try {
        return await callAction(service, action, params);
      } catch (err) {
        this.#soap.errors++;
        throw err;
      } finally {
        this.#soap.totalMs += Date.now() - t;
      }
    };

    try {
      const r = await this.#call('ConnectionManager', 'GetProtocolInfo', {});
      this.#protocols = parseSink(r.Sink);
      this.log.debug('Sink protocols:', this.#protocols.map((p) => p.contentFormat).join(', '));
    } catch (err) {
      this.log.debug('GetProtocolInfo failed (will assume source format works):', err.message);
    }

    // What the device implements, from its service descriptions: the volume scale (UPnP
    // leaves it to the device), whether it reports dB, and its transport actions. Optional
    // calls are only made when listed, so they don't pile up as SOAP errors.
    const scpd = (svc) => fetchScpd(desc.services[`urn:upnp-org:serviceId:${svc}`]?.SCPDURL).catch(() => null);
    [this.#scpd.rc, this.#scpd.avt] = await Promise.all([scpd('RenderingControl'), scpd('AVTransport')]);
    this.#volumeRange = this.#scpd.rc?.ranges.Volume ?? null;
    if (this.#scpd.rc?.actions.has('GetVolumeDBRange')) {
      const r = await this.#safeCall('RenderingControl', 'GetVolumeDBRange', { InstanceID: 0, Channel: 'Master' });
      // A range within +-200 can't be 1/256 dB units (that would be under 1 dB): plain dB.
      const span = Math.max(Math.abs(Number(r?.MinValue) || 0), Math.abs(Number(r?.MaxValue) || 0));
      if (span && span <= 200) this.#volumeDbUnit = 1;
    }
    const icon = pickIcon(desc.icons ?? []);
    if (icon) this.icon = await fetchIcon(icon.url).catch(() => null);
    this.#yxc = await this.#findYxc(desc);
    await this.refreshStatus();

    this.#ip = this.cfg.advertiseIp ?? await localAddressFor(this.address);

    this.#store = new RendererDataStore(this.cfg.dataDir, this.udn);
    const learned = await this.#setting('format');
    if (FORMATS[learned]) {
      this.#learnedFormat = learned;
      this.log.info(`Using previously detected stream format "${learned}"`);
    }
    const override = await this.#setting('formatOverride');
    if (override === 'auto' || FORMATS[override]) {
      this.#formatOverride = override;
      this.log.info(`Stream format set to "${override}" for this renderer`);
    }

    const created = await this.#screenSecretCreated();
    if (created && Date.now() - created >= this.#secretMaxAge) await this.#dropScreenIds(this.#ageText(created));
    this.#receiver = this.#newReceiver();
    await this.#receiver.start();
    this.log.info(`Cast receiver "${this.name}" ready on ${this.#ip}:${this.port}`);
    this.#secretTimer = setInterval(() => {
      this.#checkScreenSecret().catch((err) => this.log.debug('Checking the screen id failed:', err.message));
    }, this.cfg.screenSecretCheckMs ?? SCREEN_SECRET_CHECK_MS);
    this.#secretTimer.unref?.();
    return true;
  }

  get #secretMaxAge() {
    return (this.cfg.screenIdMaxAgeDays ?? SCREEN_ID_MAX_AGE_DAYS) * DAY_MS;
  }

  /** When the oldest stored screen id secret was made (ms), or null if there's none. */
  async #screenSecretCreated() {
    let oldest = null;
    for (const key of SCREEN_CONTEXT_KEYS) {
      const at = secretCreatedAt((await this.#store.get(key))?.screenIdSecret);
      if (at && (oldest === null || at < oldest)) oldest = at;
    }
    return oldest;
  }

  /** Forget the stored screen ids, so the next receiver gets new ones with a new secret. */
  async #dropScreenIds(why) {
    this.log.info(`Getting a new YouTube screen id: ${why}`);
    for (const key of SCREEN_CONTEXT_KEYS) await this.#store.remove(key);
  }

  #ageText(created) {
    return `the old one is ${Math.floor((Date.now() - created) / DAY_MS)} day(s) old`;
  }

  /** Replace the receiver once its screen id secret is too old and the moment suits. */
  async #checkScreenSecret() {
    if (this.#destroyed || !this.#receiver || this.#receiverStale || this.#renewing) return;
    const created = await this.#screenSecretCreated();
    if (!created) return;
    const age = Date.now() - created;
    if (age < this.#secretMaxAge) return;
    if (this.status === PLAYER_STATUSES.PLAYING || this.status === PLAYER_STATUSES.LOADING) return;
    const overdue = age >= this.#secretMaxAge + (this.cfg.screenSecretOverdueMs ?? SCREEN_SECRET_OVERDUE_MS);
    if (!overdue && (this.status === PLAYER_STATUSES.PAUSED || this.connectedSenders.length)) return;
    this.#renewing = true;
    try {
      await this.#restartReceiver(this.#ageText(created));
    } finally {
      this.#renewing = false;
    }
  }

  /** A new yt-cast-receiver for this speaker (at start, and to replace one that broke). */
  #newReceiver() {
    const desc = this.description;
    const receiver = this.createReceiver(this, {
      // DIAL answers on every interface unless ADVERTISE_IP pins it (phone and speaker
      // may live on different VLANs).
      dial: { port: this.port, ...(this.cfg.advertiseIp ? { bindToAddresses: [this.cfg.advertiseIp] } : {}) },
      device: {
        name: this.name,
        screenName: this.name,
        brand: desc.manufacturer || 'Tube2U[PnP]',
        model: desc.modelName || 'UPnP Renderer',
      },
      dataStore: this.#store,
      // Next/previous from the list the app sent, not from YouTube (see playlistHandler.js).
      app: { playlistRequestHandler: this.createPlaylistHandler() },
      logger: this.#receiverLogger(this.baseLog.child(`[ytcr ${desc.friendlyName}]`)),
      logLevel: this.cfg.logLevel,
    });
    receiver.enableAutoplayOnConnect(this.cfg.autoplayOnConnect);
    receiver.on('senderConnect', (s) => {
      this.#senderConnected();
      this.#activeClient = s.client?.key ?? null;
      this.log.info(`Sender connected: ${s.user?.name ?? s.name}`);
    });
    receiver.on('senderDisconnect', (s) => this.log.info(`Sender disconnected: ${s.user?.name ?? s.name}`));
    receiver.on('error', (err) => this.log.warn('Cast receiver error:', err.message));
    receiver.on('terminate', (err) => {
      this.lastError = `Receiver terminated: ${err.message}`;
      this.log.error(this.lastError);
      this.onTerminate?.(err); // the device manager restarts it
    });
    return receiver;
  }

  /**
   * The logger handed to yt-cast-receiver, watching for one error. When its connection to
   * YouTube breaks (a network drop, the VM paused), it gets a new lounge token and carries
   * on without telling us, and that session can stay half-working: commands from the app
   * still arrive, but the app no longer takes our status (it shows 0:00 and a play button),
   * and reconnecting the app doesn't help. Only a fresh start does.
   */
  #receiverLogger(logger) {
    const error = logger.error.bind(logger);
    logger.error = (...m) => {
      error(...m);
      if (typeof m[0] === 'string' && m[0].includes('RPC connection terminated due to error')) {
        this.#logBadResponse(m.find((x) => x instanceof Error));
        this.#receiverBroke();
      }
    };
    const info = logger.info.bind(logger);
    logger.info = (...m) => {
      info(...m);
      if (typeof m[0] === 'string' && m[0].includes('Connecting sender through DIAL')) this.#senderConnecting();
    };
    return logger;
  }

  /**
   * An app found us (DIAL) and connects through YouTube's servers. A receiver whose session
   * broke still answers DIAL, so the app shows it but spins forever: if no sender connects
   * in time, replace the receiver. The app connects when the user taps it again.
   */
  #senderConnecting() {
    if (this.#destroyed || this.#connectWatch) return;
    this.#connectWatch = setTimeout(() => {
      this.#connectWatch = null;
      if (this.#destroyed || this.status === PLAYER_STATUSES.PLAYING || this.status === PLAYER_STATUSES.LOADING) return;
      // Someone is connected (an app tapping cast again need not reconnect): it works.
      if (this.connectedSenders.length) return;
      this.#connectFailures++;
      if (this.#connectFailures > 1) {
        // A new receiver didn't help either: let the device manager start this speaker afresh.
        this.#connectFailures = 0;
        this.lastError = 'Apps could not connect, even after a new cast receiver';
        this.log.error(`${this.lastError} - restarting the speaker`);
        this.onTerminate?.(new Error(this.lastError));
        return;
      }
      this.log.warn(`No sender connected within ${Math.round((this.cfg.senderConnectTimeoutMs ?? SENDER_CONNECT_TIMEOUT_MS) / 1000)} s`
        + ' of an app connecting - replacing the cast receiver');
      this.#clearReceiverStale();
      this.#restartReceiver('an app could not connect').catch(() => {});
    }, this.cfg.senderConnectTimeoutMs ?? SENDER_CONNECT_TIMEOUT_MS);
    this.#connectWatch.unref?.();
  }

  #senderConnected() {
    clearTimeout(this.#connectWatch);
    this.#connectWatch = null;
    this.#connectFailures = 0;
  }

  /**
   * What YouTube answered when the connection broke: the library only says "bad response".
   * Never the URL (it carries the lounge token and the screen id secret); long token-like
   * strings in the answer are cut out too.
   */
  #logBadResponse(err) {
    const res = err?.info?.response;
    if (!res || typeof res.status !== 'number') return;
    const head = `YouTube answered the reconnect with HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
    Promise.resolve(res.bodyUsed ? '' : res.text?.())
      .catch(() => '')
      .then((body) => {
        const text = String(body ?? '').replace(/[A-Za-z0-9_\-+/=]{24,}/g, '…').replace(/\s+/g, ' ').trim().slice(0, 300);
        this.log.warn(text ? `${head}: ${text}` : head);
      });
  }

  #receiverBroke() {
    if (this.#destroyed) return;
    if (this.#receiverStale) {
      this.#receiverStale.at = Date.now();
      return;
    }
    this.#receiverStale = { at: Date.now(), pausedSince: null, timer: setInterval(() => this.#checkReceiver(), this.cfg.receiverCheckMs ?? RECEIVER_CHECK_MS) };
    this.#receiverStale.timer.unref?.();
    this.log.info('YouTube connection broke - the cast receiver will restart once nothing is playing');
  }

  /** Restart the receiver once its YouTube connection settled and nothing plays (that would stop it). */
  #checkReceiver() {
    const stale = this.#receiverStale;
    if (!stale || this.#destroyed || !this.#receiver) return;
    if (Date.now() - stale.at < (this.cfg.receiverSettleMs ?? RECEIVER_SETTLE_MS)) return; // errors in a burst: let them pass
    if (this.status === PLAYER_STATUSES.PLAYING || this.status === PLAYER_STATUSES.LOADING) {
      stale.pausedSince = null;
      return;
    }
    // Paused: it may be resumed from the app (commands still arrive); not forever, though.
    if (this.status === PLAYER_STATUSES.PAUSED) {
      stale.pausedSince ??= Date.now();
      if (Date.now() - stale.pausedSince < RECEIVER_PAUSED_MAX_MS) return;
    }
    this.#clearReceiverStale();
    this.#restartReceiver('its YouTube connection broke').catch(() => {});
  }

  #clearReceiverStale() {
    clearInterval(this.#receiverStale?.timer);
    this.#receiverStale = null;
  }

  /**
   * A new receiver, with a new screen id. Also after the connection broke: a session that
   * reconnected by itself, and a receiver replaced with the same screen id, left YouTube Music
   * ignoring our state for good (December 2026, 3 days after a new id); a new id fixed it.
   * @param {string} why - for the log
   */
  async #restartReceiver(why) {
    // A new receiver, not stop() and start() of the old one: after YouTube dropped its session
    // ("Unknown SID") a restarted receiver still answered DIAL but no app could connect;
    // only starting afresh helped. The old one is silenced first so its own end (a
    // 'terminate' while stopping) can't reach the device manager.
    const old = this.#receiver;
    this.log.warn(`Replacing the cast receiver: ${why}`);
    old.removeAllListeners();
    try {
      if (old.status === 'running') await old.stop();
    } catch (err) {
      this.log.debug('Stopping the old cast receiver failed:', err.message);
    }
    if (this.#destroyed || this.#receiver !== old) return;
    try {
      await this.#dropScreenIds(why);
      this.#receiver = this.#newReceiver();
      await this.#receiver.start();
      this.log.info(`Cast receiver "${this.name}" ready again`);
    } catch (err) {
      // Leave it to the device manager, as when the receiver terminates by itself.
      this.lastError = `Receiver restart failed: ${err.message}`;
      this.log.error(this.lastError);
      this.onTerminate?.(err);
    }
  }

  async destroy() {
    // A load, prefetch or poll still in flight must not bring polling back afterwards.
    this.#destroyed = true;
    this.#clearReceiverStale();
    clearTimeout(this.#connectWatch);
    clearInterval(this.#secretTimer);
    this.#loadSeq++;
    this.#current = null;
    this.#queued = null;
    this.#advanced = null;
    this.#stopPolling();
    this.#resetSkips();
    try {
      if (this.#receiver?.status === 'running') await this.#receiver.stop();
    } catch (err) {
      this.log.warn('Error stopping receiver:', err.message);
    }
    this.#receiver = null;
  }

  /** Read a persisted per-renderer value, falling back to its key from before the rename. */
  async #setting(name) {
    const v = await this.#store.get(`tube2upnp.${name}`);
    return v ?? this.#store.get(`upnptube.${name}`);
  }

  /** Fetch a pairing code for "Link with TV code" (resolves with the code). */
  getPairingCode(timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (!this.#receiver) return reject(new Error('Receiver not running'));
      const svc = this.#receiver.getPairingCodeRequestService();
      const done = (fn, v) => { clearTimeout(t); svc.stop(); svc.removeAllListeners(); fn(v); };
      const t = setTimeout(() => done(reject, new Error('Timed out waiting for pairing code')), timeoutMs);
      svc.once('response', (code) => done(resolve, code));
      svc.once('error', (err) => done(reject, err));
      svc.start();
    });
  }

  // ---------------------------------------------------------------- Player impl

  async doPlay(video, position) {
    if (this.#destroyed) return false;
    // A play request from YouTube starts a new listen. Our own reloads of the same track
    // (seek restart, format fallback) go straight to #load and keep counting.
    this.#listen = { videoId: video.id, playedMs: 0, lastTick: 0, counted: false };
    const adv = this.#advanced;
    this.#advanced = null;
    if (adv && adv.video.id === video.id && position < 2) {
      // The renderer is already playing it (gapless); just bring our state in line.
      this.#loadSeq++;
      this.#adopt(adv.item, true);
      this.log.info(`Now playing "${adv.item.info.title}" (continued gaplessly)`);
      return true;
    }
    const ok = await this.#load(video, position);
    if (!ok && this.#trackFailed) this.#skipUnplayable(video);
    return ok;
  }

  /**
   * A track YouTube won't give us (needs sign-in, removed, region-locked) shouldn't stop the
   * playlist: move on to the next one, like the YouTube apps do. Only for failures of the
   * track itself - a device that refuses Play (switched off) would fail the next one too -
   * and only a few in a row, so a dead yt-dlp can't run through the whole queue.
   */
  #skipUnplayable(video) {
    const seq = this.#loadSeq;
    const timer = setTimeout(async () => {
      // Player.play() has reported STOPPED by now. A new cast or skip since then wins.
      if (this.#destroyed || seq !== this.#loadSeq || this.status !== PLAYER_STATUSES.STOPPED
          || this.queue.current?.id !== video.id) return;
      if (++this.#unplayable > MAX_UNPLAYABLE_IN_A_ROW) {
        this.log.error(`${MAX_UNPLAYABLE_IN_A_ROW} tracks in a row could not be played - stopping`
          + ' (check yt-dlp in the log; YouTube may want cookies, see YTDLP_EXTRA_ARGS)');
        this.#unplayable = 0;
        return;
      }
      this.log.warn(`Skipping ${video.id}: it can't be played - on to the next track`);
      await this.next().catch((err) => this.log.error('Skipping to the next track failed:', err.message));
    }, this.cfg.skipUnplayableDelayMs ?? 1000);
    timer.unref?.();
  }

  /**
   * @param {object} video
   * @param {number} position  - start position in seconds
   * @param {string} [format]  - force a format (fallback, seek restart)
   * @param {{offsetStart?:boolean}} [opts] - start the stream itself at `position`
   */
  async #load(video, position, format = null, { offsetStart = false } = {}) {
    const seq = ++this.#loadSeq;
    this.#stopPolling();
    this.#trackFailed = false;
    try {
      // Already prepared in the background while the previous track played?
      const prepared = !format && !offsetStart && position < 2 && this.#queued?.video.id === video.id
        ? this.#queued.item : null;
      this.#queued = null; // the renderer's "next" slot is re-sent after this load
      const item = prepared ?? await this.#prepareItem(video, position, format, offsetStart).catch((err) => {
        this.#trackFailed = true;
        throw err;
      });
      if (seq !== this.#loadSeq) return false; // superseded by a newer play()
      if (prepared) this.log.info(`Using prepared track "${item.info.title}"`);

      this.#expectStop = true;
      await this.#safeCall('AVTransport', 'Stop', { InstanceID: 0 });
      await this.#call('AVTransport', 'SetAVTransportURI', {
        InstanceID: 0, CurrentURI: item.url, CurrentURIMetaData: item.metadata,
      });
      await this.#call('AVTransport', 'Play', { InstanceID: 0, Speed: 1 });
      if (seq !== this.#loadSeq) return false;

      if (position > 1 && !item.current.startAt) {
        await this.#waitForState(['PLAYING'], 8000);
        if (seq !== this.#loadSeq) return false;
        await this.#safeCall('AVTransport', 'Seek', { InstanceID: 0, Unit: 'REL_TIME', Target: hms(position) });
        if (seq !== this.#loadSeq) return false;
      }

      this.#adopt(item, false);
      this.log.info(`Sent "${item.info.title}" to renderer as ${item.format} (${item.mime})`);
      return true;
    } catch (err) {
      this.lastError = err.message;
      this.log.error(`Play ${video.id} failed:`, err.message);
      this.#expectStop = false;
      return false;
    }
  }

  /** Resolve, build (mp4/flac) and register a track; returns everything needed to play it. */
  async #prepareItem(video, position, format = null, offsetStart = false) {
    const info = await this.#trackInfo(video.id, format);
    format ??= this.#chooseFormat(info.mime);
    const mime = mimeOf(format, info.mime);
    // Seekable formats start at 0 and use AVTransport Seek; streams start ffmpeg at the offset.
    const startAt = (offsetStart || !FORMATS[format].seekable) && position > 1 ? Math.floor(position) : 0;
    const current = { video, format, startAt, mime: info.mime, loadedAt: 0, fetched: false, streamPath: null };
    const entry = {
      videoId: video.id, format, ext: info.ext, startAt, info,
      onRequest: () => {
        if (!current.fetched) this.log.info(`Renderer started fetching the stream (${format})`);
        current.fetched = true;
      },
    };
    const prepared = await this.media.prepare(entry); // mp4/flac: build the file before the renderer asks for it
    const quality = streamQuality(format, info, prepared?.sourceAudio, this.cfg);
    const streamPath = this.media.register(entry);
    current.streamPath = streamPath;
    const url = `http://${this.#ip}:${this.cfg.mediaPort}${streamPath}`;
    const protocolInfo = `http-get:*:${mime}:${dlnaFeatures(format)}`;
    // The cover from our own server (plain HTTP, small JPEG); the thumbnail itself if it can't be.
    const artPath = info.thumbnail ? this.media.registerArt?.(info.thumbnail) : null;
    const metadata = buildDidl({
      url, protocolInfo,
      title: info.title, artist: info.artist, album: info.album,
      albumArt: artPath ? `http://${this.#ip}:${this.cfg.mediaPort}${artPath}` : info.thumbnail,
      albumArtProfile: artPath ? 'JPEG_SM' : null,
      duration: Math.max(0, info.duration - startAt),
      isVideo: mime.startsWith('video/'),
    });
    return { current, info, format, mime, url, streamPath, metadata, quality };
  }

  /**
   * The track's details: from the cache when its audio is there and will be played from a
   * file (mp4/flac), which saves a yt-dlp lookup of a few seconds; else from yt-dlp.
   */
  async #trackInfo(videoId, format) {
    const cached = await this.media.cachedInfo?.(videoId).catch(() => null);
    if (cached && FILE_FORMATS.includes(format ?? this.#chooseFormat(cached.mime))) {
      this.log.info(`"${cached.title}" is in the cache - starting it without a lookup`);
      stats.inc('resolve.skippedCached');
      return cached;
    }
    return this.resolver.resolve(videoId);
  }

  /**
   * Is the app's clock off from the renderer's? The app counts on from what it was told, but
   * the renderer can take longer to really start: a Yamaha switched on by the cast needs
   * ~10 s before the position moves, so the app ran ahead by that much on the first track.
   */
  #appDrifted(c) {
    const told = this.#told;
    const p = this.#position;
    if (!told?.playing || !p || this.#isStale(p.uri)) return false;
    if (Date.now() - (c.driftSyncAt ?? 0) < (this.cfg.driftResyncEveryMs ?? DRIFT_RESYNC_EVERY_MS)) return false;
    const now = Date.now();
    const app = told.position + (now - told.at) / 1000;
    const renderer = p.rel + (now - p.at) / 1000;
    return Math.abs(app - renderer) > (this.cfg.driftResyncS ?? DRIFT_RESYNC_S);
  }

  /** Make `item` the current track (after we loaded it, or the renderer switched to it). */
  #adopt(item, alreadyPlaying) {
    // A reload of the same video (seek restart, format change) keeps its skip state.
    if (this.#current?.video.id !== item.current.video.id) this.#resetSkips();
    item.current.loadedAt = Date.now();
    this.#unplayable = 0;
    // The YouTube app takes the position from the state we send when the track starts and
    // counts on by itself. Right after a switch some renderers (Yamaha) still report the
    // previous track's clock, so the app would run ahead by a whole track: send it again.
    item.current.resyncAt = Date.now() + (this.cfg.positionResyncMs ?? 4000);
    this.#current = item.current;
    this.nowPlaying = {
      videoId: item.current.video.id, title: item.info.title, artist: item.info.artist,
      duration: item.info.duration, format: item.format, thumbnail: item.info.thumbnail,
      quality: item.quality ?? null,
    };
    this.#position = { rel: item.current.startAt, dur: item.info.duration, at: Date.now() };
    this.lastError = null;
    this.#sawPlaying = alreadyPlaying;
    this.#expectStop = false;
    this.#startPolling();
  }

  // --------------------------------------------------------------- SponsorBlock

  #resetSkips() {
    clearTimeout(this.#sb.timer);
    this.#sb = { videoId: null, segments: [], skipped: new Set(), loading: false, timer: null };
  }

  /** Current position, extrapolated from the last poll. */
  #livePosition() {
    const p = this.#position;
    if (!p) return null;
    return p.rel + (this.#transport === 'PLAYING' ? (Date.now() - p.at) / 1000 : 0);
  }

  /** Skip if we're inside a segment; arm a timer if the next one starts before the next poll. */
  async #checkSkip() {
    const sb = this.sponsorblock;
    const id = this.#current?.video.id;
    if (!sb?.enabled || !id) return;
    if (this.#sb.videoId !== id) {
      if (this.#sb.loading) return;
      this.#sb.loading = true;
      const segments = await sb.segments(id);
      if (this.#current?.video.id !== id) return;
      Object.assign(this.#sb, { videoId: id, segments, loading: false });
    }
    if (this.#transport !== 'PLAYING' || this.status !== PLAYER_STATUSES.PLAYING) return;
    const pos = this.#livePosition();
    if (pos == null) return;

    const seg = this.#sb.segments.find((s) => !this.#sb.skipped.has(s.start) && pos >= s.start - 0.3 && pos < s.end - 0.75);
    if (seg) return this.#skip(seg);

    clearTimeout(this.#sb.timer);
    const next = this.#sb.segments.find((s) => !this.#sb.skipped.has(s.start) && s.start > pos);
    const wait = next ? (next.start - pos) * 1000 : Infinity;
    if (wait < this.cfg.pollIntervalMs + 500) {
      this.#sb.timer = setTimeout(() => this.#checkSkip().catch(() => {}), Math.max(0, wait));
      this.#sb.timer.unref?.();
    }
  }

  async #skip(seg) {
    this.#sb.skipped.add(seg.start); // once per play: seeking back into it by hand still works
    stats.inc('sponsorblock.skips');
    stats.inc('sponsorblock.skippedSeconds', Math.round(seg.end - seg.start));
    const dur = this.nowPlaying?.duration ?? 0;
    if (dur && seg.end >= dur - 1.5) {
      this.log.info(`SponsorBlock: ${seg.category} from ${fmtSec(seg.start)} runs to the end - skipping to the next track`);
      this.#stopPolling();
      await this.next();
      return;
    }
    this.log.info(`SponsorBlock: skipped ${fmtSec(seg.start)}-${fmtSec(seg.end)} (${seg.category})`);
    if (await this.doSeek(seg.end)) {
      this.#position = { ...this.#position, rel: seg.end, at: Date.now() };
      await this.notifyExternalStateChange(PLAYER_STATUSES.PLAYING); // updates the app's progress bar
    }
  }

  // ----------------------------------------------------------------- history

  /**
   * Add the time since the last PLAYING poll to this listen, and record a play once it
   * reaches HISTORY_MIN_PLAY_S (30 s) or half the track, whichever is shorter, so quick
   * skips don't count.
   */
  #countListen() {
    const l = this.#listen;
    const c = this.#current;
    if (!this.history || !c || l.videoId !== c.video.id) return;
    const now = Date.now();
    // Capped per tick: a poll stuck on a slow renderer must not add minutes at once.
    if (l.lastTick) l.playedMs += Math.min(now - l.lastTick, 2 * this.cfg.pollIntervalMs);
    l.lastTick = now;
    const minS = this.cfg.historyMinPlayS ?? 30;
    const dur = this.nowPlaying?.duration || 0;
    const needS = dur ? Math.min(minS, dur / 2) : minS;
    if (l.counted || l.playedMs / 1000 < needS) return;
    l.counted = true;
    try {
      this.history.record({
        videoId: c.video.id, info: this.nowPlaying ?? {}, udn: this.udn, speakerName: this.name,
        senders: this.connectedSenders.map((s) => s.user?.name ?? s.name).filter(Boolean),
        format: c.format, quality: qualityLabel(this.nowPlaying?.quality), playedS: l.playedMs / 1000,
      });
    } catch (err) {
      this.log.warn('Could not record play history:', err.message);
    }
  }

  // ------------------------------------------------------ next-track prefetch

  /** The video YouTube will play after the current one (queue, then autoplay). */
  getUpcomingVideo() {
    const st = this.queue.getState();
    if (st.next) return st.next;
    if (this.autoplayMode === AUTOPLAY_MODES.ENABLED && st.autoplay) return st.autoplay;
    return null;
  }

  /**
   * Keep the next track prepared, and - if the renderer supports it - queued on the
   * renderer with SetNextAVTransportURI so it plays on without a gap.
   */
  async #maintainNext() {
    if (!this.cfg.prefetch || this.#prefetching || !this.#current) return;
    const up = this.getUpcomingVideo();
    const currentId = this.#current.video.id;

    if (!up || up.id === currentId) {
      // Not only the track queued for this one: loading a new track doesn't empty the "next"
      // slot on every renderer (a Yamaha kept it), so a lone video cast after a YouTube Music
      // queue would play on into that queue's next track.
      if (this.#queued?.sentToRenderer || this.#nextOnRenderer) {
        this.#nextOnRenderer = false;
        await this.#safeCall('AVTransport', 'SetNextAVTransportURI', { InstanceID: 0, NextURI: '', NextURIMetaData: '' });
      }
      this.#queued = null;
      return;
    }
    if (this.#queued?.video.id === up.id) return;
    const failed = this.#prefetchFailures.get(up.id);
    if (failed && failed.until > Date.now()) return;

    this.#prefetching = true;
    try {
      const item = await this.#prepareItem(up, 0);
      this.#prefetchFailures.delete(up.id);
      if (this.#destroyed) return;
      // Queue or current track changed while we were preparing? Try again next poll.
      if (this.getUpcomingVideo()?.id !== up.id || this.#current?.video.id !== currentId) return;
      this.#queued = { video: up, item, sentToRenderer: false };
      this.log.info(`Prepared next track "${item.info.title}" (${item.format})`);
      await this.#sendNextToRenderer();
    } catch (err) {
      const count = (failed?.count ?? 0) + 1;
      const delay = Math.min(PREFETCH_RETRY_MS * 2 ** (count - 1), PREFETCH_RETRY_MAX_MS);
      this.#prefetchFailures.delete(up.id); // re-insert: oldest entries are dropped first
      this.#prefetchFailures.set(up.id, { count, until: Date.now() + delay });
      while (this.#prefetchFailures.size > 50) this.#prefetchFailures.delete(this.#prefetchFailures.keys().next().value);
      this.log.warn(`Preparing next track ${up.id} failed: ${err.message} - next try in ${Math.round(delay / 1000)} s`);
    } finally {
      this.#prefetching = false;
    }
  }

  async #sendNextToRenderer() {
    const q = this.#queued;
    if (!q || !this.cfg.gapless || this.#gaplessSupported === false) return;
    try {
      await this.#call('AVTransport', 'SetNextAVTransportURI', {
        InstanceID: 0, NextURI: q.item.url, NextURIMetaData: q.item.metadata,
      });
      q.sentToRenderer = true;
      this.#nextOnRenderer = true;
      if (this.#gaplessSupported === null) this.log.info('Renderer supports gapless playback (SetNextAVTransportURI)');
      this.#gaplessSupported = true;
    } catch (err) {
      if (err.errorCode === '401' || err.errorCode === '602' || err.code === 'ENOSERVICE') {
        this.#gaplessSupported = false;
        this.log.info('Renderer has no SetNextAVTransportURI - next tracks start right after the current one ends');
      } else {
        this.log.debug('SetNextAVTransportURI failed:', err.message);
      }
    }
  }

  /** Has the renderer moved on to the track we queued with SetNextAVTransportURI? */
  async #rendererAdvanced() {
    const q = this.#queued;
    if (!q?.sentToRenderer) return false;
    let uri = this.#position?.uri;
    if (!uri) uri = (await this.#safeCall('AVTransport', 'GetMediaInfo', { InstanceID: 0 }))?.CurrentURI;
    // Compare by our stream path: renderers sometimes rewrite host or escaping.
    return Boolean(uri && uri.includes(q.item.streamPath));
  }

  /** The renderer accepted the URL but never started playing: try the next format. */
  async #handleStartFailure() {
    const c = this.#current;
    const why = c.fetched ? 'fetched the stream but never started playing' : 'never requested the stream';
    const next = this.formatMode === 'auto' ? this.#nextFormat(c.format) : null;
    // Not even fetching usually means a network problem, not a format problem - but
    // some renderers reject unsupported types without fetching, so still try the next one.
    if (next) {
      this.log.warn(`Renderer ${why} as ${c.format} - trying ${next}`);
      this.#learnedFormat = null;
      await this.#load(c.video, c.startAt, next);
      return;
    }
    this.lastError = `Renderer ${why}`;
    this.log.error(`${this.lastError}.${c.fetched ? '' : ' Check that it can reach '
      + `http://${this.#ip}:${this.cfg.mediaPort} (firewall, ADVERTISE_IP).`}`);
    this.#stopPolling();
    await this.notifyExternalStateChange(PLAYER_STATUSES.STOPPED);
  }

  /** Called once the renderer reaches PLAYING: remember what worked. */
  async #confirmFormat() {
    const f = this.#current?.format;
    if (!f || this.formatMode !== 'auto' || this.#learnedFormat === f) return;
    this.#learnedFormat = f;
    await this.#store?.set('tube2upnp.format', f);
    this.log.info(`Stream format "${f}" works on this renderer - remembered`);
  }

  async doPause() {
    return this.#ok('AVTransport', 'Pause', { InstanceID: 0 });
  }

  /**
   * yt-cast-receiver resets the player, queue included, when the last app disconnects or another
   * one (YouTube / YouTube Music) takes over. The app keeps showing its track though, and when it
   * comes back its play button only sends "play", so remember what there was to play.
   */
  async reset(AID) {
    const { id, videoIds, current } = this.queue.getState();
    if (current?.client?.key) {
      const active = this.status === PLAYER_STATUSES.PLAYING || this.status === PLAYER_STATUSES.PAUSED;
      const position = active ? await this.getPosition().catch(() => 0) : 0;
      this.#lastQueues.set(current.client.key, { id, videoIds: [...videoIds], current, position });
    }
    return super.reset(AID);
  }

  async resume(AID) {
    const idle = this.status === PLAYER_STATUSES.IDLE || this.status === PLAYER_STATUSES.STOPPED;
    if (this.#restoring) return false; // play tapped again while the track loads
    if (!idle || this.queue.current) return super.resume(AID);
    const last = this.#lastQueues.get(this.#activeClient);
    // The app has sent another list in the meantime: the old track isn't what it shows.
    const replaced = this.queue.id && !this.queue.videoIds.includes(last?.current.id);
    if (!last || replaced) {
      this.log.info('The app asked to play, but there is no track to go on with');
      return super.resume(AID);
    }
    this.#restoring = true;
    try {
      this.log.info(`Going on with what the app played before it disconnected, at ${Math.floor(last.position)}s`);
      if (last.id) await this.#restoreQueue(last);
      // The app picked something else while the list was being restored.
      if (this.queue.current && this.queue.current.id !== last.current.id) return false;
      if (this.status !== PLAYER_STATUSES.IDLE && this.status !== PLAYER_STATUSES.STOPPED) return false;
      return await this.play(this.queue.current ?? last.current, Math.floor(last.position), AID);
    } finally {
      this.#restoring = false;
    }
  }

  /** The queue takes a list only as the app's setPlaylist message. */
  async #restoreQueue({ id, videoIds, current }) {
    const ids = this.queue.id ? this.queue.videoIds : videoIds; // the app's own, newer list wins
    const at = current.context?.index;
    const index = ids[at] === current.id ? at : ids.indexOf(current.id);
    if (index < 0) return;
    await this.queue.updateByMessage({
      name: 'setPlaylist',
      payload: {
        listId: this.queue.id ?? id,
        videoIds: ids.join(','),
        videoId: current.id,
        currentIndex: String(index),
        ctt: current.context?.ctt,
        params: current.context?.params,
      },
    }, current.client);
  }

  async doResume() {
    const c = this.#current;
    if (c?.stoppedAt != null) {
      // Stopped on the device (switched off, stop button): Play would start the track over,
      // or fail on a speaker in standby. Load it again where it stopped.
      this.log.info(`Resuming "${this.nowPlaying?.title ?? c.video.id}" at ${Math.floor(c.stoppedAt)}s`);
      const ok = await this.#load(c.video, c.stoppedAt, c.format);
      // Still off: keep the track where it was and keep watching the device.
      if (!ok && this.#current === c && !this.#destroyed) this.#startPolling();
      return ok;
    }
    return this.#ok('AVTransport', 'Play', { InstanceID: 0, Speed: 1 });
  }

  async doStop() {
    // yt-cast-receiver's play() stops a PLAYING player first. If the renderer has already moved on
    // to the queued track by itself (gapless), that stop must not reach the device or forget the
    // switch, or doPlay() could not adopt the track: it would be cut off and reloaded from 0.
    // doPlay() adopts it, or #load stops the renderer itself when something else is to play.
    const switching = this.#advanced;
    this.#loadSeq++; // cancel any pending load
    this.#resetSkips();
    this.#position = null;
    this.#transport = 'STOPPED';
    this.#current = null;
    this.#queued = null;
    this.#advanced = switching;
    this.#stopPolling();
    this.#expectStop = true;
    const ok = switching ? true : await this.#ok('AVTransport', 'Stop', { InstanceID: 0 });
    this.nowPlaying = null;
    return ok;
  }

  async doSeek(position) {
    const c = this.#current;
    if (!c) return false;
    if (c.stoppedAt != null) { // nothing loaded on the device: just where to resume from
      c.stoppedAt = Math.max(0, position);
      return true;
    }
    c.lastRel = position;
    if (!FORMATS[c.format].seekable) {
      // Restart the stream from the new position. Takes a moment longer than a
      // native seek (ffmpeg has to reconnect), but works on every renderer.
      this.log.info(`Seek to ${Math.floor(position)}s by restarting the ${c.format} stream`);
      return this.#load(c.video, position, c.format);
    }
    if (await this.#ok('AVTransport', 'Seek', { InstanceID: 0, Unit: 'REL_TIME', Target: hms(position) })) return true;
    if (!FILE_FORMATS.includes(c.format)) return false;
    // Renderer rejected Seek: build a new file that starts at the position (still lossless).
    this.log.info(`Renderer rejected Seek - restarting ${c.format} at ${Math.floor(position)}s`);
    return this.#load(c.video, position, c.format, { offsetStart: true });
  }

  async doSetVolume(volume) {
    const okLevel = await this.#ok('RenderingControl', 'SetVolume',
      { InstanceID: 0, Channel: 'Master', DesiredVolume: Math.round(volume.level) });
    // SetMute is optional in RenderingControl; don't fail the whole call if absent.
    await this.#safeCall('RenderingControl', 'SetMute',
      { InstanceID: 0, Channel: 'Master', DesiredMute: volume.muted ? 1 : 0 });
    if (okLevel) this.#volume = { raw: Math.round(volume.level), muted: Boolean(volume.muted) };
    return okLevel;
  }

  async doGetVolume() {
    const r = await this.#safeCall('RenderingControl', 'GetVolume', { InstanceID: 0, Channel: 'Master' });
    const m = await this.#safeCall('RenderingControl', 'GetMute', { InstanceID: 0, Channel: 'Master' });
    const v = {
      level: r ? Number.parseInt(r.CurrentVolume, 10) || 0 : 50,
      muted: m ? ['1', 'true'].includes(String(m.CurrentMute).toLowerCase()) : false,
    };
    if (r) this.#volume = { raw: v.level, muted: v.muted };
    return v;
  }

  /** Read the volume for the status page (the device checks call this; so does playback polling). */
  async refreshVolume() {
    await this.#refreshUpnpVolume();
    if (this.#yxc) await this.#refreshVendor({ withPlayInfo: false });
    return this.#volume;
  }

  async #refreshUpnpVolume() {
    await this.doGetVolume();
    if (this.#scpd.rc?.actions.has('GetVolumeDB')) {
      const r = await this.#safeCall('RenderingControl', 'GetVolumeDB', { InstanceID: 0, Channel: 'Master' });
      const v = Number.parseInt(r?.CurrentVolume, 10);
      this.#volumeDb = Number.isFinite(v) ? Math.round((v / this.#volumeDbUnit) * 10) / 10 : null;
    }
  }

  /** Everything the status page shows besides our own playback. Called by the device checks. */
  async refreshStatus() {
    await this.#refreshUpnpVolume();
    if (this.#yxc) await this.#refreshVendor({ withPlayInfo: !this.#current });
    await this.#refreshExternal();
    if (this.#scpd.avt?.actions.has('GetCurrentTransportActions')) {
      const r = await this.#safeCall('AVTransport', 'GetCurrentTransportActions', { InstanceID: 0 });
      if (r) this.#allowedActions = (r.Actions ?? '').split(',').map((a) => a.trim()).filter(Boolean);
    }
  }

  /**
   * A Yamaha MusicCast device announces its YXC API in the description. Some Yamaha
   * descriptions don't, so for those the standard path is tried on the same host: on
   * port 80, where MusicCast serves it (the description is on another port, like 49154),
   * then on the description's port.
   */
  async #findYxc(desc) {
    if (desc.yxcBase) return new YamahaExtendedControl(desc.yxcBase);
    if (!/yamaha/i.test(desc.manufacturer)) return null;
    const loc = new URL(this.location);
    const bases = new Set([`http://${loc.hostname}/YamahaExtendedControl/v1/`,
      new URL('/YamahaExtendedControl/v1/', loc).toString()]);
    for (const base of bases) {
      const guess = new YamahaExtendedControl(base);
      if (await guess.works()) return guess;
    }
    return null;
  }

  /** The cover of what plays on another source, fetched once per URL (Yamaha changes the URL per track). */
  async #refreshArt(url) {
    if (url === (this.art?.url ?? null)) return;
    const img = url ? await fetchIcon(url, { maxBytes: 1024 * 1024 }).catch(() => null) : null;
    // Remember a failed URL too, so it isn't fetched again on every check. The version is
    // the image's hash, so the page's cached cover is never one from before a restart.
    this.art = url ? {
      url, type: img?.type ?? null, data: img?.data ?? null,
      version: img ? createHash('sha256').update(img.data).digest('hex').slice(0, 16) : null,
    } : null;
  }

  async #refreshVendor(opts) {
    try {
      const s = await this.#yxc.status(opts);
      // A volume-only read keeps what the last full read found playing.
      if (!opts.withPlayInfo && this.#vendor?.input === s.input) s.playing = this.#vendor.playing;
      if (!this.#vendor) this.log.debug(`Yamaha Extended Control: ${s.power}, input ${s.input}`);
      this.#vendor = s;
    } catch (err) {
      if (this.#vendor) this.log.debug('Yamaha Extended Control failed:', err.message);
      this.#vendor = null; // the UPnP numbers are shown instead
    }
  }

  /** Is the renderer busy with something else (Spotify, radio, another input)? Only asked while we're idle. */
  async #refreshExternal() {
    if (this.#current) {
      this.#external = null;
      this.art = null;
      return;
    }
    // UPnP only sees the device's own DLNA playback (its "server" input). YXC knows the
    // tuner, net radio, Spotify, HDMI... and that a speaker in standby plays nothing.
    const v = this.#vendor;
    if (v && (v.power !== 'on' || v.input !== 'server')) {
      const p = v.playing;
      const off = v.power !== 'on' || p?.playback === 'stop';
      await this.#refreshArt(off ? null : p?.art ?? null);
      this.#external = off ? null : {
        state: p?.playback === 'pause' ? 'PAUSED_PLAYBACK' : 'PLAYING',
        title: p?.title ?? null, artist: p?.artist ?? null, source: p?.station ?? v.inputText,
        art: this.art?.version ?? null,
      };
      return;
    }
    this.art = null;
    const state = await this.#transportState();
    if (state !== 'PLAYING' && state !== 'PAUSED_PLAYBACK') {
      this.#external = null;
      return;
    }
    const m = await this.#safeCall('AVTransport', 'GetMediaInfo', { InstanceID: 0 });
    const uri = m?.CurrentURI ?? '';
    if (/\/stream\/[0-9a-f]{32}\./.test(uri)) { // still one of ours
      this.#external = null;
      return;
    }
    const p = await this.#safeCall('AVTransport', 'GetPositionInfo', { InstanceID: 0 });
    const meta = didlTitle(p?.TrackMetaData) ?? didlTitle(m?.CurrentURIMetaData);
    this.#external = { state, title: meta?.title ?? null, artist: meta?.artist ?? null, source: sourceOf(uri) };
  }

  /** Volume as a percentage of the device's own range. */
  #volumeInfo() {
    // YXC has the master volume as the display shows it; RenderingControl may not follow it.
    const y = this.#vendor?.volume;
    if (y) {
      return {
        level: Math.round(((Math.min(y.max, Math.max(0, y.raw))) / y.max) * 100), raw: y.raw, min: 0, max: y.max,
        muted: y.muted, rangeKnown: true, db: y.db ?? this.#volumeDb,
      };
    }
    const v = this.#volume;
    if (!v) return null;
    const { min, max } = this.#volumeRange ?? { min: 0, max: 100 };
    const clamped = Math.min(max, Math.max(min, v.raw));
    return {
      level: Math.round(((clamped - min) / (max - min)) * 100), raw: v.raw, min, max, muted: v.muted,
      rangeKnown: Boolean(this.#volumeRange), db: this.#volumeDb,
    };
  }

  /** The volume the status page's slider sets: RenderingControl, the same as the YouTube app's, in percent. */
  #controlVolume() {
    const v = this.#volume;
    if (!v) return null;
    const { min, max } = this.#volumeRange ?? { min: 0, max: 100 };
    return Math.round(((Math.min(max, Math.max(min, v.raw)) - min) / (max - min)) * 100);
  }

  /**
   * Playback controls from the status page. They go through yt-cast-receiver's Player, like
   * the app's own buttons, so connected YouTube apps follow along. Only for our own track.
   * @param {'pause'|'resume'|'next'|'previous'|'seek'|'volume'} action
   * @param {number} [value] - seek: seconds; volume: percent of the device's range
   */
  async control(action, value) {
    const fail = (status, message) => Object.assign(new Error(message), { status });
    if (!this.nowPlaying || ![PLAYER_STATUSES.PLAYING, PLAYER_STATUSES.PAUSED].includes(this.status)) {
      throw fail(409, 'Nothing from YouTube is playing on this speaker');
    }
    const number = () => {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw fail(400, `"${action}" needs a number`);
      return value;
    };
    switch (action) {
      case 'pause': return this.pause();
      case 'resume': return this.resume();
      case 'next': return this.next();
      case 'previous': {
        // Like the YouTube apps: a few seconds in, "previous" goes back to the start of this track.
        // Player.previous() with nothing before it would stop playback instead.
        if ((await this.getPosition()) > PREVIOUS_RESTARTS_AFTER_S || !this.getNavInfo().hasPrevious) return this.seek(0);
        return this.previous();
      }
      case 'seek': return this.seek(Math.max(0, Math.min(number(), Math.max(0, (this.nowPlaying.duration || Infinity) - 1))));
      case 'volume': {
        const pct = Math.max(0, Math.min(100, number()));
        const { min, max } = this.#volumeRange ?? { min: 0, max: 100 };
        const ok = await this.setVolume({ level: Math.round(min + (pct / 100) * (max - min)), muted: false });
        this.refreshVolume().catch(() => {}); // the dB and YXC numbers on the page
        return ok;
      }
      default: throw fail(400, `Unknown action "${action}"`);
    }
  }

  async doGetPosition() {
    const c = this.#current;
    if (c?.stoppedAt != null) return c.stoppedAt;
    const r = await this.#safeCall('AVTransport', 'GetPositionInfo', { InstanceID: 0 });
    // Right after a track change some renderers still report the previous track for a
    // moment. If the renderer names a different stream than ours, its numbers aren't ours.
    if (!r || this.#isStale(r.TrackURI)) return c?.startAt ?? 0;
    // The renderer counts from the start of the stream it got; add our ffmpeg offset.
    return parseHms(r.RelTime) + (c?.startAt ?? 0);
  }

  async doGetDuration() {
    // yt-dlp's duration is the video's real length. The renderer's TrackDuration can be
    // the previous track's (right after a switch), the remaining part of an offset
    // stream, or missing entirely, so it is only a fallback.
    if (this.nowPlaying?.duration) return this.nowPlaying.duration;
    const r = await this.#safeCall('AVTransport', 'GetPositionInfo', { InstanceID: 0 });
    return r && !this.#isStale(r.TrackURI) ? parseHms(r.TrackDuration) : 0;
  }

  /**
   * Did the track stop because it reached its end? Only when the renderer stopped close to
   * it. If its position never moved (some renderers report none), we can't tell: assume so.
   */
  #endedNaturally() {
    const c = this.#current;
    const dur = this.#position?.dur;
    if (!c || !dur || !((c.maxRel ?? 0) > c.startAt + 5)) return true;
    const slack = Math.max(10, (3 * this.cfg.pollIntervalMs) / 1000);
    return dur - (c.lastRel ?? 0) <= slack;
  }

  /**
   * Has the renderer moved from near the end of our track to another stream of ours that we
   * didn't queue? Right after a load it can still name the previous stream, but then our
   * track hasn't played yet (maxRel), so that isn't taken for this.
   */
  #playedPastEnd() {
    const c = this.#current;
    const uri = this.#position?.uri;
    const dur = this.nowPlaying?.duration;
    if (!c || !dur || !this.#isStale(uri) || !uri.includes('/stream/')) return false;
    if (this.#queued?.sentToRenderer && uri.includes(this.#queued.item.streamPath)) return false;
    if (!((c.maxRel ?? 0) > c.startAt + 5)) return false;
    const slack = Math.max(10, (3 * this.cfg.pollIntervalMs) / 1000);
    return dur - (c.lastRel ?? 0) <= slack;
  }

  /** Does the renderer name our current stream? (Not just "not stale": an empty URI says nothing.) */
  #playsOurs(uri) {
    const ours = this.#current?.streamPath;
    return Boolean(uri && ours && uri.includes(ours));
  }

  /** Does the renderer report a stream other than the one we're playing? */
  #isStale(trackUri) {
    const ours = this.#current?.streamPath;
    return Boolean(trackUri && ours && /^https?:/i.test(trackUri) && !trackUri.includes(ours));
  }

  // ------------------------------------------------------------------ internals

  /** Effective format setting: this renderer's override, else the global OUTPUT_FORMAT. */
  get formatMode() {
    return this.#formatOverride ?? this.cfg.outputFormat;
  }

  /**
   * Set this renderer's format ('auto', a format name, or null to follow OUTPUT_FORMAT).
   * Applies immediately: a playing track is reloaded at its current position.
   */
  async setFormatOverride(value) {
    if (value !== null && value !== 'auto' && !FORMATS[value]) throw new Error(`Unknown format "${value}"`);
    this.#formatOverride = value;
    await this.#store?.set('tube2upnp.formatOverride', value);
    this.log.info(value ? `Stream format set to "${value}" for this renderer` : 'Stream format follows the global setting again');
    this.#queued = null; // prepared next track may be in the old format
    const c = this.#current;
    if (c && this.status === PLAYER_STATUSES.PLAYING) {
      const pos = await this.doGetPosition();
      await this.#load(c.video, pos);
    }
  }

  async forgetLearnedFormat() {
    this.#learnedFormat = null;
    await this.#store?.set('tube2upnp.format', null);
    await this.#store?.set('upnptube.format', null); // pre-rename key
    this.log.info('Forgot the detected stream format - it will be detected again on the next track');
  }

  /** Everything the status page shows about this renderer. */
  statusInfo() {
    const p = this.#position;
    const playing = this.#transport === 'PLAYING';
    return {
      id: this.udn,
      name: this.name,
      friendlyName: this.description?.friendlyName ?? null,
      manufacturer: this.description?.manufacturer ?? '',
      model: modelText(this.description),
      address: this.address,
      advertisedIp: this.#ip,
      dialPort: this.port,
      receiver: this.receiverStatus,
      senders: this.connectedSenders.map((s) => s.user?.name ?? s.name),
      playerStatus: this.status,
      transport: this.#transport,
      nowPlaying: this.nowPlaying,
      // Position extrapolated from the last poll so the page's progress bar moves smoothly.
      position: p ? { rel: p.rel + (playing ? (Date.now() - p.at) / 1000 : 0), dur: p.dur, playing } : null,
      upNext: this.upNext,
      sponsorblock: this.#sb.videoId && this.#sb.videoId === this.#current?.video.id
        ? { segments: this.#sb.segments, skipped: this.#sb.skipped.size } : null,
      lastError: this.lastError,
      presentationURL: this.description?.presentationURL ?? null,
      icon: Boolean(this.icon),
      external: this.#external,
      power: this.#vendor?.power ?? null,
      actions: {
        supported: this.#scpd.avt ? [...this.#scpd.avt.actions].sort() : null,
        allowed: this.#allowedActions,
      },
      format: {
        mode: this.formatMode, override: this.#formatOverride, global: this.cfg.outputFormat,
        learned: this.#learnedFormat, current: this.#current?.format ?? null,
      },
      gapless: this.#gaplessSupported,
      sink: (this.#protocols ?? []).map((x) => x.contentFormat).filter(Boolean),
      soap: { ...this.#soap, avgMs: this.#soap.calls ? Math.round(this.#soap.totalMs / this.#soap.calls) : null },
      polls: this.#polls,
      volume: this.#volumeInfo(),
      volumeControl: this.#controlVolume(),
      lastSeenS: Math.round((Date.now() - this.lastSeen) / 1000),
    };
  }

  #chooseFormat(sourceMime) {
    if (this.formatMode !== 'auto') return this.formatMode;
    if (this.#learnedFormat) return this.#learnedFormat;
    // First format in the chain the renderer claims to support (unknown list = try it).
    return FALLBACK_CHAIN.find((f) => f === 'mp3'
      || sinkAccepts(this.#protocols, mimeOf(f, sourceMime)) !== false);
  }

  #nextFormat(format) {
    const i = FALLBACK_CHAIN.indexOf(format);
    return FALLBACK_CHAIN.slice(i + 1).find((f) => f === 'mp3'
      || sinkAccepts(this.#protocols, mimeOf(f, this.#current?.mime)) !== false) ?? null;
  }

  async #ok(service, action, params) {
    try {
      await this.#call(service, action, params);
      return true;
    } catch (err) {
      this.log.warn(`${action} failed:`, err.message);
      return false;
    }
  }

  async #safeCall(service, action, params) {
    try {
      return await this.#call(service, action, params);
    } catch (err) {
      this.log.debug(`${action} failed (ignored):`, err.message);
      return null;
    }
  }

  async #transportState() {
    const r = await this.#safeCall('AVTransport', 'GetTransportInfo', { InstanceID: 0 });
    return r?.CurrentTransportState ?? null;
  }

  async #waitForState(states, timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (states.includes(await this.#transportState())) return true;
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  }

  // Polling instead of GENA eventing: many cheap renderers have broken event
  // subscriptions, and eventing needs an inbound callback port through NAT/firewalls.
  #startPolling() {
    this.#stopPolling();
    if (this.#destroyed) return;
    this.#listen.lastTick = 0;
    this.#pollTimer = setInterval(() => {
      if (this.#polling) return; // a slow renderer must not stack up overlapping polls
      this.#polling = true;
      this.#poll().catch((err) => this.log.debug('Poll failed:', err.message)).finally(() => { this.#polling = false; });
    }, this.cfg.pollIntervalMs);
    this.#pollTimer.unref();
  }

  #stopPolling() {
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    this.#pollTimer = null;
  }

  async #poll() {
    if (this.#expectStop) return;
    this.#polls++;
    const state = await this.#transportState();
    if (!state || this.#destroyed) return;
    this.#transport = state;
    if (state !== 'PLAYING') this.#listen.lastTick = 0; // paused/buffering time doesn't count
    // A knob or remote can change the volume during playback; keep the status page close behind.
    if (state === 'PLAYING' && this.#polls % 3 === 0) this.refreshVolume().catch(() => {});
    if (state === 'PLAYING' || state === 'PAUSED_PLAYBACK') {
      const r = await this.#safeCall('AVTransport', 'GetPositionInfo', { InstanceID: 0 });
      if (r) {
        let uri = r.TrackURI;
        if (!uri && this.#queued?.sentToRenderer) {
          uri = (await this.#safeCall('AVTransport', 'GetMediaInfo', { InstanceID: 0 }))?.CurrentURI;
        }
        const startAt = this.#current?.startAt ?? 0;
        // Keep the URI even when it isn't ours (that's how a gapless switch is noticed),
        // but don't take position/duration from a renderer still on the previous track.
        const stale = this.#isStale(uri);
        this.#position = {
          rel: stale ? (this.#position?.rel ?? startAt) : parseHms(r.RelTime) + startAt,
          dur: this.nowPlaying?.duration || (stale ? 0 : parseHms(r.TrackDuration)),
          uri, at: Date.now(),
        };
        const c = this.#current;
        if (!stale && c) {
          const rel = this.#position.rel;
          c.maxRel = Math.max(c.maxRel ?? 0, rel);
          // Where it really is. A jump back to the start mid-track is a renderer resetting its
          // clock (switching off, stopping), not playback: our own seeks set lastRel themselves.
          if (!(rel <= c.startAt + 1 && (c.lastRel ?? 0) > c.startAt + 5)) c.lastRel = rel;
          // Started again on the device - only if it's our stream (see the PLAYING branch below).
          if (state === 'PLAYING' && rel > c.startAt + 1 && this.#playsOurs(uri)) c.stoppedAt = null;
        }
      }
    }
    if (this.#destroyed) return;

    // If the renderer hasn't reached PLAYING well after Play, assume it can't handle
    // the stream (typically YouTube's fragmented DASH M4A) and retry as MP3.
    if (!this.#sawPlaying && state !== 'PLAYING' && this.#current
        && this.status === PLAYER_STATUSES.PLAYING
        && Date.now() - this.#current.loadedAt > this.cfg.startTimeoutMs) {
      await this.#handleStartFailure();
      return;
    }

    if (state === 'PLAYING') {
      if (this.#current?.stoppedAt != null) {
        // Stopped on the device, and now it plays something else: a Yamaha switched on again
        // resumes whatever it last played from another media server. Not ours: stay paused,
        // count nothing, skip nothing. Play in the app loads our track again.
        return;
      }
      if (!this.#sawPlaying) await this.#confirmFormat();
      this.#sawPlaying = true;
      this.#countListen(); // before a gapless switch below hands over to the next track
      if (this.status === PLAYER_STATUSES.PAUSED) await this.notifyExternalStateChange(PLAYER_STATUSES.PLAYING);

      if (await this.#rendererAdvanced()) {
        // Renderer played on into the queued track. Advance YouTube's queue to match;
        // doPlay() sees #advanced and adopts the track instead of reloading it.
        this.#stopPolling();
        this.#advanced = this.#queued;
        this.#queued = null;
        this.#nextOnRenderer = false;
        this.log.info('Renderer continued into the next track');
        if (!(await this.next())) {
          this.#advanced = null;
          // Queue ended (the stop above skipped the device): stop the track it played on into.
          if (this.status === PLAYER_STATUSES.STOPPED) await this.#ok('AVTransport', 'Stop', { InstanceID: 0 });
        }
        return;
      }
      if (this.#playedPastEnd()) {
        // A "next" left on the renderer that we couldn't clear (see #maintainNext): it played
        // on from our track into one nobody asked for, and the app would count on past the
        // end of ours. Stop it, and go on as if our track had ended.
        this.#stopPolling();
        this.#nextOnRenderer = false;
        this.log.warn('Renderer played on into a track that is no longer queued - stopping it and advancing the queue');
        this.#expectStop = true;
        await this.#safeCall('AVTransport', 'Stop', { InstanceID: 0 });
        await this.next();
        return;
      }
      const c = this.#current;
      if (c?.resyncAt && Date.now() >= c.resyncAt && !this.#isStale(this.#position?.uri)
          && this.status === PLAYER_STATUSES.PLAYING) {
        c.resyncAt = 0;
        await this.notifyExternalStateChange(); // same status, the renderer's position now
      }
      if (c && !c.resyncAt && this.status === PLAYER_STATUSES.PLAYING && this.#appDrifted(c)) {
        c.driftSyncAt = Date.now();
        await this.notifyExternalStateChange();
      }
      this.#maintainNext().catch(() => {}); // background: don't hold up polling
      this.#checkSkip().catch((err) => this.log.debug('SponsorBlock check failed:', err.message));
    } else if (state === 'PAUSED_PLAYBACK') {
      if (this.status === PLAYER_STATUSES.PLAYING) await this.notifyExternalStateChange(PLAYER_STATUSES.PAUSED);
    } else if ((state === 'STOPPED' || state === 'NO_MEDIA_PRESENT') && this.#sawPlaying
               && this.status === PLAYER_STATUSES.PLAYING) {
      if (!this.#endedNaturally()) {
        // Switched off or stopped on the device mid-track: skipping would only send the next
        // track to a speaker in standby. Show it paused here; Play loads it again from here.
        const c = this.#current;
        c.stoppedAt = c.lastRel;
        this.log.info(`Stopped on the renderer at ${fmtSec(c.stoppedAt)} of ${fmtSec(this.#position.dur)}`
          + ' (switched off or stopped on the device) - pausing instead of skipping');
        await this.notifyExternalStateChange(PLAYER_STATUSES.PAUSED);
        return;
      }
      // Track ended on the renderer. Advance the YouTube queue - this is what makes
      // playlists/autoplay work.
      this.#stopPolling();
      this.log.info('Track finished on renderer - advancing queue');
      await this.next();
    }
  }
}

const CODEC_NAMES = { aac: 'AAC', mp4a: 'AAC', opus: 'Opus', vorbis: 'Vorbis', mp3: 'MP3', flac: 'FLAC' };

/**
 * What the speaker gets: the source audio (codec, bitrate, sample rate) and what we turn it
 * into. For mp4/flac it's the file on disk (`probed`), which can predate the current
 * extraction; otherwise yt-dlp's format. 200 kbps and up is YouTube's high (Premium) tier.
 */
export function streamQuality(format, info, probed, cfg = {}) {
  const src = probed ?? { codec: info.acodec, kbps: info.abr, sampleRate: info.asr };
  const codecKey = String(src.codec ?? '').toLowerCase().split('.')[0];
  const codec = CODEC_NAMES[codecKey] ?? (codecKey || null);
  if (!codec && !src.kbps) return null;
  const kbps = src.kbps ? Math.round(src.kbps) : null;
  return {
    codec, kbps, sampleRate: src.sampleRate || null,
    youtubeFormat: probed ? null : info.formatId ?? null, // a cached file may come from another one
    high: (kbps ?? 0) >= 200,
    output: format,
    outputKbps: format === 'mp3' ? Number.parseInt(cfg.mp3Bitrate, 10) || null : null,
  };
}

/** Short form for the history: "AAC 258 kbps", "MP3 192 kbps from AAC 130 kbps". */
export function qualityLabel(q) {
  if (!q) return null;
  const src = [q.codec, q.kbps ? `${q.kbps} kbps` : null].filter(Boolean).join(' ');
  if (q.output === 'mp3') return `MP3${q.outputKbps ? ` ${q.outputKbps} kbps` : ''} from ${src}`;
  if (q.output === 'flac') return `FLAC from ${src}`;
  return src;
}

/** "RX-V4A", not "RX-V4A V4A": some devices repeat the model number in the name. */
function modelText(desc) {
  const name = desc?.modelName ?? '';
  const number = desc?.modelNumber ?? '';
  return number && !name.includes(number) ? [name, number].filter(Boolean).join(' ') : name;
}

/** A short name for where a URI the renderer plays comes from: a host, or a scheme like spotify. */
function sourceOf(uri) {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(uri ?? '')?.[1]?.toLowerCase();
  if (!scheme) return null;
  if (scheme === 'http' || scheme === 'https') {
    try {
      return new URL(uri).hostname;
    } catch {
      return null;
    }
  }
  return scheme.replace(/^x-(sonos-|rincon-)?/, ''); // x-sonos-spotify -> spotify
}

function hms(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function parseHms(t) {
  if (!t || /NOT_IMPLEMENTED/i.test(t)) return 0;
  const parts = t.split(':').map(Number.parseFloat);
  if (parts.some(Number.isNaN)) return 0;
  return parts.reduce((acc, v) => acc * 60 + v, 0);
}
