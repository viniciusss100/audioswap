import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { audioTrackPriority, pickBestAudioTrack } from '../src/audioTrack.js';

describe('audio track selection', () => {
  it('prefers Brazilian Portuguese over Portugal Portuguese and English', () => {
    const best = pickBestAudioTrack([
      { index: 1, language: 'eng', title: 'English' },
      { index: 2, language: 'pt-pt', title: 'Portuguese (Portugal)' },
      { index: 3, language: 'por', title: 'Portuguese (Brazil)' },
    ]);
    assert.equal(best?.index, 3);
  });

  it('ignores commentary and audio description tracks', () => {
    const best = pickBestAudioTrack([
      { index: 1, language: 'por', title: 'Commentary' },
      { index: 2, language: 'por', title: 'Audiodescrição' },
      { index: 3, language: 'eng', title: 'English' },
    ]);
    assert.equal(best?.index, 3);
  });

  it('returns zero priority for commentary and five for PT-BR', () => {
    assert.equal(audioTrackPriority({ index: 1, language: 'eng', title: 'Commentary' }), 0);
    assert.equal(audioTrackPriority({ index: 2, language: 'pt-br', title: '' }), 5);
    assert.equal(audioTrackPriority({ index: 3, language: 'por', title: '' }), 4);
  });
});
