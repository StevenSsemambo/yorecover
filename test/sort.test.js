import test from 'node:test';
import assert from 'node:assert/strict';
import { sortItems, itemDate } from '../public/js/sort.js';

const d = (s) => new Date(s);
const mk = (name, mtime, extra = {}) => ({ name, size: 1, mtime: mtime ? d(mtime) : null, ...extra });
const names = (l) => l.map((i) => i.name);

test('sort: newest and oldest first, files without a date always last', () => {
  const l = [mk('b', '2026-01-02'), mk('none', null), mk('a', '2026-03-01'), mk('c', '2025-12-31')];
  assert.deepEqual(names(sortItems(l, 'newest')), ['a', 'b', 'c', 'none']);
  assert.deepEqual(names(sortItems(l, 'oldest')), ['c', 'b', 'a', 'none']);
});

test('sort: a Recycle Bin file is dated by when it was deleted, not when it was last modified', () => {
  const binned = mk('binned', '2020-01-01', { ent: { recycle: { deletedAt: d('2026-12-08T11:00:00Z') } } });
  const plain = mk('plain', '2026-06-01');
  assert.deepEqual(names(sortItems([plain, binned], 'newest')), ['binned', 'plain']);
  assert.equal(itemDate(binned).kind, 'deleted');
  assert.equal(itemDate(plain).kind, 'modified');
  assert.equal(itemDate(mk('x', null)), null);
});

test('sort: name (ignoring case, numbers in order), size, and "found" keeps the original order', () => {
  const l = [mk('b10.txt', null, { size: 5 }), mk('A.txt', null, { size: 50 }), mk('b2.txt', null, { size: 9 })];
  assert.deepEqual(names(sortItems(l, 'name')), ['A.txt', 'b2.txt', 'b10.txt']);
  assert.deepEqual(names(sortItems(l, 'size')), ['A.txt', 'b2.txt', 'b10.txt']);
  assert.equal(sortItems(l, 'found'), l);
});

test('sort: does not change the list it is given, and equal dates keep their order', () => {
  const l = [mk('x', '2026-01-01'), mk('y', '2026-01-01'), mk('z', '2026-01-01')];
  const copy = l.slice();
  assert.deepEqual(names(sortItems(l, 'newest')), ['x', 'y', 'z']);
  assert.deepEqual(l, copy);
});
