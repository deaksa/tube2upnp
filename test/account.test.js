import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cookieFileFrom, summarizeCookies, YoutubeAccount } from '../src/account.js';

const DAY = 86400;
const cookie = (name, expiresS, value = 'SECRETVALUE', domain = '.youtube.com') =>
  [domain, 'TRUE', '/', 'TRUE', String(expiresS), name, value].join('\t');

test('the cookie file comes from YTDLP_EXTRA_ARGS', () => {
  assert.equal(cookieFileFrom(['--cookies', '/data/cookies.txt']), '/data/cookies.txt');
  assert.equal(cookieFileFrom(['-x', '--cookies=/data/c.txt']), '/data/c.txt');
  assert.equal(cookieFileFrom(['--cookies-from-browser', 'firefox']), null);
  assert.equal(cookieFileFrom([]), null);
});

test('a cookies.txt is summed up without its values', () => {
  const now = Date.UTC(2026, 11, 1);
  const t = now / 1000;
  const text = ['# Netscape HTTP Cookie File', '',
    cookie('LOGIN_INFO', t + 400 * DAY), '#HttpOnly_' + cookie('__Secure-3PAPISID', t + 30 * DAY),
    cookie('PREF', t + 600 * DAY), cookie('NID', t + 100 * DAY, 'x', '.google.com'), 'garbage line'].join('\n');
  const s = summarizeCookies(text, now);
  assert.deepEqual(s, { count: 4, youtube: 3, signedIn: true, expires: now + 30 * DAY * 1000, expired: false });
  assert.ok(!JSON.stringify(s).includes('SECRETVALUE'));
  assert.equal(summarizeCookies(cookie('PREF', t + DAY), now).signedIn, false, 'no sign-in cookies');
  assert.equal(summarizeCookies([cookie('LOGIN_INFO', t - DAY), cookie('SAPISID', t - DAY)].join('\n'), now).expired, true);
});

function account(extra = {}) {
  const lines = [];
  const log = { info: (...m) => lines.push(['info', m.join(' ')]), warn: (...m) => lines.push(['warn', m.join(' ')]) };
  let now = 1000;
  const a = new YoutubeAccount({ ytdlpExtraArgs: ['--cookies', '/data/cookies.txt'], ...extra }, log, { now: () => now });
  return { a, lines, tick: (ms) => { now += ms; } };
}

test('rotated cookies raise the alert until a signed-in lookup', () => {
  const { a, lines, tick } = account();
  assert.equal(a.status().cookies, 'unknown');
  a.observe({ authCookies: true, premium: true, rotated: false });
  assert.deepEqual([a.status().cookies, a.status().alert, a.status().premium], ['ok', null, true]);
  tick(5000);
  a.observe({ authCookies: false, premium: false, rotated: true });
  const s = a.status();
  assert.deepEqual([s.cookies, s.alert, s.alertSince, s.premium, s.premiumSeenAt], ['expired', 'expired', 6000, null, 1000]);
  assert.match(lines.at(-1)[1], /cookies stopped working.*rotated.*\/data\/cookies\.txt; no restart needed/);
  a.observe({ authCookies: false, premium: false, rotated: false });
  assert.equal(lines.filter(([l]) => l === 'warn').length, 1, 'logged once, not per lookup');
  a.observe({ authCookies: true, premium: true, rotated: false }); // new cookies.txt copied in
  assert.deepEqual([a.status().cookies, a.status().alert], ['ok', null]);
  assert.match(lines.at(-1)[1], /work again/);
});

test('Premium lost is noticed; no cookie file means no cookie alerts', () => {
  const { a, lines } = account();
  a.observe({ authCookies: true, premium: true });
  a.observe({ authCookies: true, premium: false });
  assert.deepEqual([a.status().premium, a.status().alert], [false, null]);
  assert.match(lines.at(-1)[1], /Premium no longer detected/);

  const none = account({ ytdlpExtraArgs: [] }).a;
  none.observe({ authCookies: false, rotated: true });
  assert.deepEqual([none.status().cookies, none.status().alert], ['none', null]);
});

test("YouTube's bot check raises the alert, with or without cookies, until a lookup works", () => {
  const { a, lines, tick } = account({ ytdlpExtraArgs: [] });
  a.lookupFailed('ERROR: [youtube] x: Video unavailable');
  assert.equal(a.status().alert, null);
  tick(10);
  a.lookupFailed('ERROR: [youtube] x: Sign in to confirm you’re not a bot. Use --cookies');
  a.lookupFailed("Sign in to confirm you're not a bot");
  assert.deepEqual([a.status().alert, a.status().alertSince], ['botcheck', 1010]);
  assert.equal(lines.length, 1);
  assert.match(lines[0][1], /set up cookies/);
  a.lookupOk();
  assert.equal(a.status().alert, null);
});

test('details read the cookie file, never its values', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'acct-'));
  const file = path.join(dir, 'cookies.txt');
  writeFileSync(file, [cookie('LOGIN_INFO', 2e9), cookie('SAPISID', 2e9)].join('\n'));
  const a = new YoutubeAccount({ ytdlpExtraArgs: ['--cookies', file] }, { info() {}, warn() {} });
  const d = await a.details();
  assert.equal(d.file.count, 2);
  assert.equal(d.file.signedIn, true);
  assert.ok(!JSON.stringify(d).includes('SECRETVALUE'));
  const missing = new YoutubeAccount({ ytdlpExtraArgs: ['--cookies', path.join(dir, 'nope.txt')] }, { info() {}, warn() {} });
  assert.equal((await missing.details()).file.error, 'Not found');
});

test('an oversized cookie file is reported, not read into the summary', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'acct-'));
  const file = path.join(dir, 'cookies.txt');
  writeFileSync(file, 'x'.repeat(1024 * 1024 + 10));
  const a = new YoutubeAccount({ ytdlpExtraArgs: ['--cookies', file] }, { info() {}, warn() {} });
  assert.equal((await a.details()).file.error, 'Too big for a cookies.txt');
});
