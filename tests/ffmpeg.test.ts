import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { buildFfmpegArgs } from '../src/ffmpeg.js';

describe('buildFfmpegArgs', () => {
  const config = loadConfig({});

  it('builds replace-audio fMP4 args with -c:v copy and seekable HTTP inputs', () => {
    const args = buildFfmpegArgs({
      pair: {
        videoUrl: 'https://example.com/movie.mkv',
        audioUrl: 'https://example.com/dub.mp4',
        audioMode: 'replace',
        format: 'fmp4',
        audioOffsetMs: 0,
      },
      config,
    });

    assert.ok(args.includes('-seekable'));
    assert.ok(args.includes('-c:v'));
    assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
    assert.ok(args.includes('0:v:0'));
    assert.ok(args.includes('1:a:0'));
    assert.equal(args.includes('0:a?'), false);
    assert.equal(args[args.indexOf('-f') + 1], 'mp4');
    assert.equal(args[args.length - 1], 'pipe:1');
  });

  it('places -ss before both inputs and -itsoffset before audio input when seeking + offsetting', () => {
    const args = buildFfmpegArgs({
      pair: {
        videoUrl: 'https://example.com/movie.mkv',
        audioUrl: 'https://example.com/dub.mp4',
        audioMode: 'add',
        format: 'ts',
        audioOffsetMs: 500,
      },
      config,
      startSeconds: 120,
      durationSeconds: 6,
      hlsTimestampOffset: 120,
    });

    const ssIndices = args.reduce<number[]>((acc, val, idx) => (val === '-ss' ? [...acc, idx] : acc), []);
    assert.equal(ssIndices.length, 2);
    assert.equal(args[ssIndices[0] + 1], '120.000');
    assert.equal(args[ssIndices[1] + 1], '120.000');

    const itsoffsetIdx = args.indexOf('-itsoffset');
    assert.ok(itsoffsetIdx !== -1);
    assert.equal(args[itsoffsetIdx + 1], '0.500');
    assert.ok(args.includes('0:a?'));
    assert.equal(args[args.indexOf('-output_ts_offset') + 1], '120.000');
  });

  it('uses the keyframe seek for both inputs while keeping the playlist offset', () => {
    const args = buildFfmpegArgs({
      pair: {
        videoUrl: 'https://example.com/movie.mkv',
        audioUrl: 'https://example.com/dub.mp4',
        audioMode: 'replace',
        format: 'ts',
        audioOffsetMs: 0,
      },
      config,
      startSeconds: 120,
      seekSeconds: 118.021,
      durationSeconds: 20,
      hlsTimestampOffset: 120,
    });

    const ssIndices = args.reduce<number[]>((acc, val, idx) => (val === '-ss' ? [...acc, idx] : acc), []);
    assert.equal(ssIndices.length, 2);
    assert.equal(args[ssIndices[0] + 1], '118.021');
    assert.equal(args[ssIndices[1] + 1], '118.021');
    assert.equal(args[args.indexOf('-output_ts_offset') + 1], '120.000');
  });
  it('re-applies the dubbed track relative start only for local extracted audio', () => {
    const pair = {
      videoUrl: 'https://example.com/movie.mkv',
      audioUrl: 'https://example.com/dub.mkv',
      audioMode: 'replace' as const,
      format: 'fmp4' as const,
      audioOffsetMs: 0,
    };
    const local = buildFfmpegArgs({
      pair,
      config,
      localAudioPath: '/tmp/extracted.mka',
      localAudioStartOffsetSeconds: 1.5,
    });
    assert.equal(local[local.indexOf('-itsoffset') + 1], '1.500');

    // Remote input preserves the relative offset already; applying it again
    // would delay the audio.
    const remote = buildFfmpegArgs({ pair, config, localAudioStartOffsetSeconds: 1.5 });
    assert.equal(remote.includes('-itsoffset'), false);
  });
});
