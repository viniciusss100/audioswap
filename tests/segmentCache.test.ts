import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SegmentCache } from '../src/segmentCache.js';

describe('SegmentCache', () => {
  it('stores and retrieves buffers', () => {
    const cache = new SegmentCache(1024, 60_000);
    const buffer = Buffer.from('segment');
    cache.set('a|1', buffer);
    assert.equal(cache.get('a|1'), buffer);
    assert.equal(cache.size, 1);
  });

  it('evicts the oldest entry when over the byte limit', () => {
    const cache = new SegmentCache(10, 60_000);
    cache.set('a', Buffer.alloc(6, 1));
    cache.set('b', Buffer.alloc(6, 2));
    assert.equal(cache.get('a'), undefined);
    assert.deepEqual(cache.get('b'), Buffer.alloc(6, 2));
    assert.equal(cache.bytes, 6);
  });

  it('expires entries after the TTL', async () => {
    const cache = new SegmentCache(1024, 1);
    cache.set('a', Buffer.from('x'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(cache.get('a'), undefined);
  });

  it('does not cache a segment bigger than the whole cache', () => {
    const cache = new SegmentCache(4, 60_000);
    cache.set('a', Buffer.alloc(5));
    assert.equal(cache.get('a'), undefined);
  });
});
