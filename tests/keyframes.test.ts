import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { findVideoKeyframeAtOrBefore, pickKeyframeAtOrBefore } from '../src/keyframes.js';
import { createLogger } from '../src/logger.js';

describe('pickKeyframeAtOrBefore', () => {
  it('returns the greatest keyframe timestamp not after the target', () => {
    const output = '0.000000,\n2.021000,\n4.042000,\n6.063000,\n';
    assert.equal(pickKeyframeAtOrBefore(output, 5), 4.042);
    assert.equal(pickKeyframeAtOrBefore(output, 6.5), 6.063);
  });

  it('ignores keyframes after the target and malformed lines', () => {
    const output = 'N/A\n10.000000,\n12.500000,\n';
    assert.equal(pickKeyframeAtOrBefore(output, 11.2), 10);
    assert.equal(pickKeyframeAtOrBefore(output, 9), null);
  });

  it('handles the first segment and empty output', () => {
    assert.equal(pickKeyframeAtOrBefore('0.000000,', 0), 0);
    assert.equal(pickKeyframeAtOrBefore('', 30), null);
  });
});

describe('findVideoKeyframeAtOrBefore guards', () => {
  it('skips probing non-HTTP and HLS URLs', async () => {
    const config = loadConfig({});
    const logger = createLogger('error');
    assert.equal(
      await findVideoKeyframeAtOrBefore('magnet:?xt=urn:btih:abc', 30, config, logger),
      30
    );
    assert.equal(
      await findVideoKeyframeAtOrBefore('https://example.com/movie.m3u8?token=1', 30, config, logger),
      30
    );
  });
});
