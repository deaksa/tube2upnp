import { test } from 'node:test';
import assert from 'node:assert/strict';
import { secretCreatedAt } from '../src/screenSecret.js';
import { makeSecret } from './makeSecret.js';

test('reads when a screen id secret was made', () => {
  assert.equal(secretCreatedAt(makeSecret(1798365747)), 1798365747000);
  assert.equal(new Date(secretCreatedAt(makeSecret(1797178925))).toISOString(), '2026-12-13T16:22:05.000Z');
});

test('an unreadable secret has no age', () => {
  for (const s of [undefined, null, '', 'not base64 at all!', Buffer.from([0x12, 0x05, 0x08]).toString('base64'), Buffer.from([0x0f]).toString('base64')]) {
    assert.equal(secretCreatedAt(s), null, String(s));
  }
});
