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
