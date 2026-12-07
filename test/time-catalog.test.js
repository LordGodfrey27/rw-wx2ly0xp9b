import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeedDate, normalizePublished, formatIST } from '../src/lib/time.js';
import { loadCatalog, validateCatalog, publisherFor } from '../src/pipeline/catalog.js';
import { getConfig } from '../src/lib/env.js';
import fs from 'node:fs';

test('RFC-822 with +0530 offset', () => {
  assert.equal(parseFeedDate('Thu, 03 Dec 2026 12:45:36 +0530').toISOString(), '2026-12-03T07:15:36.000Z');
});
test('named IST zone maps to +05:30', () => {
  assert.equal(parseFeedDate('Thu, 03 Dec 2026 09:00:00 IST').toISOString(), '2026-12-03T03:30:00.000Z');
});
test('GMT and ISO-8601 with Z', () => {
  assert.equal(parseFeedDate('Thu, 03 Dec 2026 04:00:00 GMT').toISOString(), '2026-12-03T04:00:00.000Z');
  assert.equal(parseFeedDate('2026-12-03T04:00:00Z').toISOString(), '2026-12-03T04:00:00.000Z');
});
test('ISO without zone is treated as IST', () => {
  assert.equal(parseFeedDate('2026-12-03 09:30:00').toISOString(), '2026-12-03T04:00:00.000Z');
});
test('garbage and absurd years are unknown', () => {
  assert.equal(parseFeedDate('yesterday'), null);
  assert.equal(parseFeedDate('Thu, 03 Dec 1970 00:00:00 GMT'), null);
  assert.deepEqual(normalizePublished(null).flags, ['published_at_unknown']);
});
test('future-dated publisher timestamps are clamped and flagged', () => {
  const fetched = new Date('2026-12-03T04:25:00Z'); // 09:55 IST
  const r = normalizePublished('Thu, 03 Dec 2026 12:45:36 +0530', fetched);
  assert.equal(r.publishedAt, fetched.toISOString());
  assert.deepEqual(r.flags, ['publisher_timestamp_in_future']);
});
test('display formatting is in IST', () => {
  assert.match(formatIST('2026-12-03T04:25:00Z'), /09:55 IST$/);
  assert.equal(formatIST(null), 'unknown');
});

test('attached catalog validates with no errors', () => {
  const r = loadCatalog(getConfig().catalogPath);
  assert.deepEqual(r.errors, []);
  assert.equal(r.feeds.filter((f) => f.enabled && !f.is_fallback).length, 106);
  assert.ok(r.feeds.find((f) => f.id === 'ndtv-feedburner').is_fallback);
});

test('ownership groups: BBC language services and India Today/Aaj Tak are one source each', () => {
  const r = loadCatalog(getConfig().catalogPath);
  const pub = Object.fromEntries(r.feeds.map((f) => [f.id, f.publisher]));
  assert.equal(pub['bbc-hindi'], pub['bbc-india']);
  assert.equal(pub['bbc-tamil'], pub['bbc-bangla']);
  assert.equal(pub['aajtak-hindi'], pub['indiatoday-india']);
  assert.notEqual(pub['hindu-national'], pub['ht-india']);
  assert.equal(pub['livemint-politics'], pub['ht-india']);
  assert.equal(pub['frontline'], pub['hindu-national']);
  assert.equal(pub['et-politics'], pub['toi-india']);
  assert.equal(pub['timesnow-india'], pub['toi-india']);
  assert.equal(pub['ndtv-india'], pub['ndtv-hindi-india']);
  assert.equal(pub['indiatv-top'], pub['indiatv-hindi']);
  assert.equal(pub['news18-politics'], pub['news18-india']);
  assert.equal(publisherFor({ id: 'ndtv-feedburner', url: 'https://feeds.feedburner.com/x' }), 'ndtv.com');
});

test('catalog validation rejects bad entries and enforces minimum poll interval', () => {
  const cat = JSON.parse(fs.readFileSync(getConfig().catalogPath, 'utf8'));
  cat.feeds[0].url = 'http://insecure.example.com/feed';
  cat.feeds[1].id = cat.feeds[2].id;
  cat.feeds[3].poll_interval_minutes = 1;
  cat.feeds[4].language = 'xx';
  const r = validateCatalog(cat);
  assert.ok(r.errors.some((e) => e.includes('must be https')));
  assert.ok(r.errors.some((e) => e.includes('duplicate id')));
  assert.ok(r.errors.some((e) => e.includes('unsupported')));
  assert.equal(r.feeds.find((f) => f.id === cat.feeds[3].id).poll_interval_minutes, 5);
  cat.policy.allow_full_article_republication = true;
  assert.ok(validateCatalog(cat).errors.some((e) => e.includes('republication')));
});
