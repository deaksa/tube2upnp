// The YouTube account behind the cookies in YTDLP_EXTRA_ARGS (--cookies), as lookups show it,
// so the status page can tell when they stopped working. YouTube "rotates" exported cookies
// once the same login is used in a browser; from then on lookups quietly run signed out:
// no Premium audio (256 kbps), and sign-in-only tracks fail. Only the log said so before.

import fsp from 'node:fs/promises';

const MAX_COOKIE_FILE = 1024 * 1024; // a cookies.txt is a few KB
const BOT_CHECK = /Sign in to confirm you.?re not a bot/i;
const ROTATED = /account cookies are no longer valid/i;
// Cookies that make a youtube.com session signed in. yt-dlp counts it signed in with
// LOGIN_INFO and one of the SAPISIDs; the SIDs matter for when they expire.
const SAPISIDS = ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID'];
const SIGN_IN = ['LOGIN_INFO', ...SAPISIDS, 'SID', '__Secure-1PSID', '__Secure-3PSID'];

/** The cookie file given to yt-dlp with --cookies, or null. */
export function cookieFileFrom(args = []) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--cookies') return args[i + 1] ?? null;
    if (args[i].startsWith('--cookies=')) return args[i].slice('--cookies='.length) || null;
  }
  return null;
}

/**
 * What a Netscape cookies.txt holds, without any values: how many cookies, whether the
 * YouTube sign-in ones are there, and when the first of those expires.
 */
export function summarizeCookies(text, now = Date.now()) {
  let count = 0;
  let youtube = 0;
  const signIn = new Map(); // name -> expiry (ms; 0 = session cookie)
  for (let line of text.split(/\r?\n/)) {
    if (line.startsWith('#HttpOnly_')) line = line.slice('#HttpOnly_'.length);
    else if (!line.trim() || line.startsWith('#')) continue;
    const f = line.split('\t');
    if (f.length < 7) continue;
    count++;
    const domain = f[0].replace(/^\./, '').toLowerCase();
    if (domain !== 'youtube.com' && !domain.endsWith('.youtube.com')) continue;
    youtube++;
    if (SIGN_IN.includes(f[5])) signIn.set(f[5], Number(f[4]) * 1000 || 0);
  }
  const signedIn = signIn.has('LOGIN_INFO') && SAPISIDS.some((n) => signIn.has(n));
  const expiries = [...signIn.values()].filter((t) => t > 0);
  const expires = expiries.length ? Math.min(...expiries) : null;
  return { count, youtube, signedIn, expires, expired: expires != null && expires <= now };
}

export class YoutubeAccount {
  #state = 'unknown';    // unknown | ok | expired (only with a cookie file)
  #reason = null;
  #since = null;
  #lastOkAt = null;
  #premium = null;       // the last lookup's answer: true, false, or null (not known)
  #premiumSeenAt = null; // when a lookup last confirmed Premium
  #botCheck = null;      // { since, message } while lookups fail with YouTube's bot check

  constructor(config, logger, { now = () => Date.now() } = {}) {
    this.cookieFile = cookieFileFrom(config.ytdlpExtraArgs);
    this.log = logger;
    this.now = now;
  }

  /** What a lookup showed (from the yt-dlp worker): { authCookies, premium, rotated }. */
  observe({ authCookies = null, premium = null, rotated = false } = {}) {
    if (!this.cookieFile) return;
    if (rotated) this.#set('expired', 'YouTube no longer accepts these cookies (they were rotated)');
    else if (authCookies === false) this.#set('expired', 'The cookies have no YouTube sign-in');
    else if (authCookies) {
      this.#set('ok');
      this.#lastOkAt = this.now();
    }
    if (premium != null && this.#state !== 'expired') {
      if (premium) this.#premiumSeenAt = this.now();
      else if (this.#premium) this.log.warn('YouTube Premium no longer detected for the account in the cookies');
      this.#premium = premium;
    }
  }

  /** yt-dlp's text from a lookup run on the command line (no worker), or a failed lookup's error. */
  observeText(text = '') {
    if (ROTATED.test(text)) this.observe({ rotated: true });
  }

  lookupFailed(message = '') {
    this.observeText(message);
    if (!BOT_CHECK.test(message) || this.#botCheck) return;
    this.#botCheck = { since: this.now() };
    this.log.warn(`YouTube asks to sign in ("confirm you're not a bot"): lookups fail${this.cookieFile
      ? ' - the cookies may have expired' : ' - set up cookies (README: yt-dlp errors)'}`);
  }

  lookupOk() {
    if (!this.#botCheck) return;
    this.#botCheck = null;
    this.log.info('YouTube lookups work again');
  }

  #set(state, reason = null) {
    if (state === this.#state) return; // the first reason stands: one warning per problem
    const was = this.#state;
    this.#state = state;
    this.#reason = reason;
    this.#since = this.now();
    if (state === 'expired') {
      this.#premium = null;
      this.log.warn(`YouTube cookies stopped working: ${reason}. Export new ones to ${this.cookieFile}; no restart needed.`);
    } else if (state === 'ok' && was === 'expired') {
      this.log.info('YouTube cookies work again');
    }
  }

  /** For every page: what the banner needs. */
  status() {
    const cookies = this.cookieFile ? this.#state : 'none';
    const alert = this.#botCheck ? 'botcheck' : cookies === 'expired' ? 'expired' : null;
    return {
      alert,
      alertSince: alert === 'botcheck' ? this.#botCheck.since : alert ? this.#since : null,
      cookies, reason: this.#reason, since: this.#since, lastOkAt: this.#lastOkAt,
      premium: this.#premium, premiumSeenAt: this.#premiumSeenAt,
      cookieFile: this.cookieFile,
    };
  }

  /** For Stats for nerds: the above, and what the cookie file holds (never its values). */
  async details() {
    const s = this.status();
    if (!this.cookieFile) return s;
    // One open file for both its date and its contents: the file may be swapped meanwhile
    // (a new cookies.txt copied in), and the two must describe the same one.
    let fh;
    try {
      fh = await fsp.open(this.cookieFile, 'r');
      const st = await fh.stat();
      const buf = Buffer.alloc(MAX_COOKIE_FILE + 1);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      s.file = bytesRead > MAX_COOKIE_FILE ? { error: 'Too big for a cookies.txt' }
        : { ...summarizeCookies(buf.toString('utf8', 0, bytesRead), this.now()), modified: st.mtimeMs };
    } catch (err) {
      s.file = { error: err.code === 'ENOENT' ? 'Not found' : err.code === 'EACCES' ? 'Not readable' : err.message };
    } finally {
      await fh?.close();
    }
    return s;
  }
}
