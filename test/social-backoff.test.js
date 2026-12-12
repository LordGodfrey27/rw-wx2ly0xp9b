import test from 'node:test';
import assert from 'node:assert/strict';
import { pollMeltwaterSocial } from '../src/pipeline/social-meltwater.js';

test('Meltwater 429 returns a retry time from the day-reset header', async () => {
  const now = new Date('2026-12-06T10:00:00Z');
  const reset = Math.floor(Date.parse('2026-12-07T00:00:00Z') / 1000);
  const fetchImpl = async () => ({ ok: false, status: 429, headers: new Map([['ratelimit-day-reset', String(reset)], ['ratelimit-day-limit', '120']]) });
  const r = await pollMeltwaterSocial({}, { apiKey: 'k', searchId: '1', accounts: [], fetchImpl, now });
  assert.equal(r.status, 'error');
  assert.equal(r.retry_at, '2026-12-07T00:00:00.000Z');
  assert.equal(r.day_limit, '120');
});

test('Meltwater 429 without headers backs off one hour', async () => {
  const now = new Date('2026-12-06T10:00:00Z');
  const r = await pollMeltwaterSocial({}, { apiKey: 'k', searchId: '1', accounts: [], fetchImpl: async () => ({ ok: false, status: 429, headers: new Map() }), now });
  assert.equal(r.retry_at, '2026-12-06T11:00:00.000Z');
});

test('Meltwater daily allowance used up: wait until the next UTC day', async () => {
  const now = new Date('2026-12-07T14:20:00Z');
  const r = await pollMeltwaterSocial({}, { apiKey: 'k', searchId: '1', accounts: [], fetchImpl: async () => ({ ok: false, status: 429, headers: new Map([['ratelimit-day-remaining', '0'], ['ratelimit-day-limit', '50']]) }), now });
  assert.equal(r.retry_at, '2026-12-08T00:05:00.000Z');
});

test('Meltwater reset given in seconds from now is honoured', async () => {
  const now = new Date('2026-12-07T14:20:00Z');
  const r = await pollMeltwaterSocial({}, { apiKey: 'k', searchId: '1', accounts: [], fetchImpl: async () => ({ ok: false, status: 429, headers: new Map([['ratelimit-day-remaining', '0'], ['ratelimit-day-reset', '3600']]) }), now });
  assert.equal(r.retry_at, '2026-12-07T15:20:00.000Z');
});
