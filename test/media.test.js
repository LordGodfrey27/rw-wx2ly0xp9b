import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { namedJournalist, mediaRecord, writeMedia } from '../src/worker/media.js';

test('bylines: named journalists kept, desks, agencies and outlet names dropped', () => {
  assert.equal(namedJournalist('Rakesh Ranjan Kumar', 'News18 Hindi — Nation'), 'Rakesh Ranjan Kumar');
  assert.equal(namedJournalist('Navneet.Singh', 'CNBC-TV18'), 'Navneet Singh');
  for (const a of ['PTI', 'India Today Video Desk', 'The Hindu Bureau', 'aajtak.in', 'Telangana Today', 'Staff Reporter', 'GK NEWS SERVICE', 'Ankit.Kumar5', 'தினத்தந்தி', 'Press Trust of India'])
    assert.equal(namedJournalist(a, a === 'Telangana Today' ? 'Telangana Today' : 'X'), null, a);
});

test('media record: tone codes, parties from tags and headline, international flag', () => {
  const f = { event_key: 'k1', headline_en: 'Congress attacks BJP over delimitation', published_at: '2026-12-08T05:00:00Z', sentiment: 'negative', scope: 'international',
    source: { id: 'nyt-asia', name: 'NYT', tier: 'high', author: 'Jane Roe' }, related_sources: [{ id: 'dw-asia', name: 'DW', tier: 'high' }],
    entities: { parties: ['Indian National Congress'], people: ['Rahul Gandhi'] }, ministries: [], states: [], ai_generated: true, summary_en: 'Summary.' };
  const r = mediaRecord(f);
  assert.equal(r.s, 'g');
  assert.deepEqual(r.o, ['nyt-asia', 'dw-asia']);
  assert.ok(r.p.includes('INC') && r.p.includes('BJP'));
  assert.equal(r.x, 1); assert.equal(r.a, 1); assert.equal(r.sm, 'Summary.');
  assert.deepEqual(r.j, [['nyt-asia', 'Jane Roe']]);
  assert.equal(mediaRecord({ ...f, sentiment: 'neutral' }).s, 'n');
});

test('writeMedia: one file per archive day plus an index with outlet types', () => {
  const site = fs.mkdtempSync(path.join(os.tmpdir(), 'mi-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mi-root-'));
  fs.mkdirSync(path.join(root, 'config')); fs.writeFileSync(path.join(root, 'config', 'outlet-types.json'), JSON.stringify({ types: { a: 'broadcast' } }));
  fs.mkdirSync(path.join(site, 'archive'));
  fs.writeFileSync(path.join(site, 'archive', '2026-12-08.json'), JSON.stringify({ flashes: [{ event_key: 'x', headline_en: 'h', source: { id: 'a', name: 'A', tier: 'high' }, related_sources: [], entities: {} }] }));
  fs.writeFileSync(path.join(site, 'media', '2026-01-01.json').replace('/media/', '/'), '');
  assert.equal(writeMedia(site, root), 1);
  const idx = JSON.parse(fs.readFileSync(path.join(site, 'media', 'index.json'), 'utf8'));
  assert.deepEqual(idx.days, { '2026-12-08': 1 });
  assert.deepEqual(idx.outlets.a, { n: 'A', t1: 1, type: 'broadcast' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(site, 'media', '2026-12-08.json'), 'utf8')).stories[0].k, 'x');
});
