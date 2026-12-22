import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';

describe('bad keyword configuration', () => {
  it('defaults to the predefined unsafe uploaders', () => {
    assert.deepEqual(loadConfig({}).badKeywords, ['luanharper', 'hditunes', 'dual-lat']);
  });

  it('reads BAD_KEYWORDS from the environment', () => {
    assert.deepEqual(loadConfig({ BAD_KEYWORDS: 'Foo, bar ; baz' }).badKeywords, [
      'foo',
      'bar',
      'baz',
    ]);
  });
});


describe('dubbed option limit', () => {
  it('defaults to 12 and reads MAX_DUB_PAIRS', () => {
    assert.equal(loadConfig({}).maxDubPairs, 12);
    assert.equal(loadConfig({ MAX_DUB_PAIRS: '5' }).maxDubPairs, 5);
  });
});

describe('port configuration', () => {
  it('defaults to 7004, not the Stremio-common 7000', () => {
    assert.equal(loadConfig({}).port, 7004);
    assert.equal(loadConfig({}).publicUrl, 'http://localhost:7004');
  });

  it('respects the defined PORT', () => {
    const config = loadConfig({ PORT: '7004' });
    assert.equal(config.port, 7004);
    assert.equal(config.publicUrl, 'http://localhost:7004');
    assert.equal(loadConfig({ PORT: '7011' }).port, 7011);
  });

  it('AUDIOSWAP_PORT wins over a generic PORT owned by another add-on', () => {
    assert.equal(loadConfig({ PORT: '7000', AUDIOSWAP_PORT: '7004' }).port, 7004);
  });

  it('falls back to 7004 for invalid or out-of-range ports', () => {
    assert.equal(loadConfig({ PORT: 'abc' }).port, 7004);
    assert.equal(loadConfig({ PORT: '70000' }).port, 7004);
    assert.equal(loadConfig({ AUDIOSWAP_PORT: '0', PORT: '7000' }).port, 7004);
  });
});
