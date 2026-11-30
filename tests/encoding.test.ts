import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  decodeAddonConfig,
  decodeStreamPairToken,
  encodeAddonConfig,
  encodeStreamPairToken,
  isPrivateHostname,
  isValidHttpUrl,
  normalizeOffsetMs,
} from '../src/encoding.js';

describe('encoding & validation', () => {
  it('validates http/https URLs, rejects credentials and invalid ones', () => {
    assert.equal(isValidHttpUrl('https://example.com/video.mkv'), true);
    assert.equal(isValidHttpUrl('http://localhost:8080/audio.mp4'), true);
    assert.equal(isValidHttpUrl('http://user:pass@example.com/video.mkv'), false);
    assert.equal(isValidHttpUrl('file:///etc/passwd'), false);
    assert.equal(isValidHttpUrl('not-a-url'), false);
  });

  it('detects private/loopback hostnames', () => {
    assert.equal(isPrivateHostname('127.0.0.1'), true);
    assert.equal(isPrivateHostname('10.0.0.5'), true);
    assert.equal(isPrivateHostname('192.168.1.20'), true);
    assert.equal(isPrivateHostname('localhost'), true);
    assert.equal(isPrivateHostname('example.com'), false);
    assert.equal(isPrivateHostname('8.8.8.8'), false);
  });

  it('clamps audioOffsetMs within [-60000, 60000]', () => {
    assert.equal(normalizeOffsetMs('250'), 250);
    assert.equal(normalizeOffsetMs(-120000), -60000);
    assert.equal(normalizeOffsetMs(90000), 60000);
    assert.equal(normalizeOffsetMs('invalid'), 0);
  });

  it('roundtrips StreamPairConfig token', () => {
    const token = encodeStreamPairToken({
      videoUrl: 'https://cdn.example.com/v.mkv',
      audioUrl: 'https://cdn.example.com/a.mp4',
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: -150,
      title: 'Teste',
    });

    const decoded = decodeStreamPairToken(token);
    assert.deepEqual(decoded, {
      videoUrl: 'https://cdn.example.com/v.mkv',
      audioUrl: 'https://cdn.example.com/a.mp4',
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: -150,
    });
  });

  it('rejects tampered playback and config tokens', () => {
    const pairToken = encodeStreamPairToken({
      videoUrl: 'https://cdn.example.com/v.mkv',
      audioUrl: 'https://cdn.example.com/a.mp4',
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    });
    const tamperedPair = pairToken.slice(0, -1) + (pairToken.endsWith('A') ? 'B' : 'A');
    assert.equal(decodeStreamPairToken(tamperedPair), null);

    const configToken = encodeAddonConfig({
      upstreamManifestUrl: 'https://example.com/manifest.json',
    });
    const tamperedConfig = configToken.slice(0, -1) + (configToken.endsWith('A') ? 'B' : 'A');
    assert.equal(decodeAddonConfig(tamperedConfig), null);
  });

  it('roundtrips AddonUserConfig and filters invalid pairs', () => {
    const token = encodeAddonConfig({
      pairs: [
        {
          videoUrl: 'https://cdn.example.com/v.mp4',
          audioUrl: 'https://cdn.example.com/a.mp3',
          audioMode: 'add',
          format: 'mkv',
          audioOffsetMs: 0,
        },
        {
          videoUrl: 'ftp://invalid/v.mp4',
          audioUrl: 'https://cdn.example.com/a.mp3',
          audioMode: 'replace',
          format: 'fmp4',
          audioOffsetMs: 0,
        },
      ],
    });

    const decoded = decodeAddonConfig(token);
    assert.ok(decoded);
    assert.ok(decoded.pairs);
    assert.equal(decoded.pairs.length, 1);
    assert.equal(decoded.pairs[0].audioMode, 'add');
    assert.equal(decoded.pairs[0].format, 'mkv');
  });

  it('decodes upstreamManifestUrl and audioKeywords in AddonUserConfig', () => {
    const token = encodeAddonConfig({
      upstreamManifestUrl: 'https://aios.example.com/stremio/abc/manifest.json',
      audioKeywords: ['dub', 'pt-br'],
      defaultAudioMode: 'replace',
      defaultFormat: 'fmp4',
    });

    const decoded = decodeAddonConfig(token);
    assert.ok(decoded);
    assert.equal(decoded.upstreamManifestUrl, 'https://aios.example.com/stremio/abc/manifest.json');
    assert.deepEqual(decoded.audioKeywords, ['dub', 'pt-br']);
  });
});
