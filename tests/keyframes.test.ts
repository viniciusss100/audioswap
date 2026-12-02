import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pickKeyframeAtOrBefore } from '../src/keyframes.js';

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
