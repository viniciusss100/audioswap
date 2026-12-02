import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { displayFilename, filenameFromUrl, formatBytes, parseSizeLabel, shortenFilename } from '../src/format.js';
import { buildStreamsForPairs } from '../src/stremio.js';
import { extractStreamMetadata } from '../src/upstreamAddon.js';
import type { StreamPairConfig } from '../src/types.js';

describe('format helpers', () => {
  it('formats byte sizes', () => {
    assert.equal(formatBytes(26306674688), '24.50 GB');
    assert.equal(formatBytes(1536), '2 KB');
    assert.equal(formatBytes(0), '');
  });

  it('parses size labels but ignores bit-rate units', () => {
    assert.equal(parseSizeLabel('📦 65.7 GB (64 Mbps)'), '65.7 GB');
    assert.equal(parseSizeLabel('850 MB'), '850 MB');
    assert.equal(parseSizeLabel('64 Mbps'), undefined);
  });

  it('extracts filenames from resolver URLs', () => {
    assert.equal(
      filenameFromUrl('https://debrid.example/play/123:0?file=The.Matrix.1999.mkv&h=abc'),
      'The.Matrix.1999.mkv'
    );
    assert.equal(filenameFromUrl('https://x.example/a/b/Movie.mkv'), 'Movie.mkv');
  });

  it('shortens long filenames keeping the extension', () => {
    const long = `${'a'.repeat(120)}.mkv`;
    const short = shortenFilename(long, 60);
    assert.ok(short.length <= 60);
    assert.ok(short.endsWith('.mkv'));
    assert.ok(short.includes('…'));
  });

  it('falls back to a readable filename', () => {
    assert.equal(displayFilename(undefined, 'https://x.example/Movie.mkv'), 'Movie.mkv');
    assert.equal(displayFilename(undefined, 'not-a-url'), 'arquivo sem nome');
  });
});

describe('upstream metadata extraction', () => {
  it('prefers behaviorHints filename and videoSize', () => {
    const meta = extractStreamMetadata({
      name: '[TB] 2160p',
      description: '🎥 BluRay REMUX 📦 65.7 GB (64 Mbps)\nThe.Matrix.1999-FGT.mkv',
      url: 'https://x.example/stream',
      behaviorHints: { filename: 'The.Matrix.1999-FGT.mkv', videoSize: 65695950412 },
    });
    assert.equal(meta.filename, 'The.Matrix.1999-FGT.mkv');
    assert.equal(meta.size, '61.18 GB');
  });

  it('finds the filename on the last description line and the size in the text', () => {
    const meta = extractStreamMetadata({
      name: 'AIOStreams',
      description: '🎥 WEB-DL 🎧 Dublado\n📦 2.1 GB\nMovie.1080p.DUBLADO.PT-BR.mp4',
      url: 'https://x.example/stream',
    });
    assert.equal(meta.filename, 'Movie.1080p.DUBLADO.PT-BR.mp4');
    assert.equal(meta.size, '2.1 GB');
  });

  it('reads the size from the stream name when DMM omits videoSize', () => {
    const meta = extractStreamMetadata({
      name: '4K • HEVC • 8.29 GB',
      title: 'Blade.Runner.2099.S01E08.2160p.AMZN.WEB-DL.DV.HDR.H.265.mkv\nDD 2.0 • 🇷🇺 🇬🇧\n🎬 DMM Cast TB',
      url: 'https://debridmediamanager.com/api/stremio-tb/x/play/1?file=Blade.Runner.2099.S01E08.2160p.AMZN.WEB-DL.DV.HDR.H.265.mkv',
      behaviorHints: { audioLanguages: ['rus', 'eng'] },
    });
    assert.equal(meta.filename, 'Blade.Runner.2099.S01E08.2160p.AMZN.WEB-DL.DV.HDR.H.265.mkv');
    assert.equal(meta.size, '8.29 GB');
  });

  it('recovers the full filename from the URL when the add-on truncates it', () => {
    const meta = extractStreamMetadata({
      name: '[TB] DMM 2160p',
      description: '🎥 BluRay REMUX\n📦 73.4 GB (72 Mbps)\nThe.Matrix.1999.Lic.BDRemux.2160p.4K.UltraH-',
      url: 'https://debrid.example/api/play/154450613:0?h=abc&file=The.Matrix.1999.Lic.BDRemux.2160p.4K.UltraHD.HEVC.HDR.IVA.mkv',
      behaviorHints: { filename: 'The.Matrix.1999.Lic.BDRemux.2160p.4K.UltraH-' },
    });
    assert.equal(meta.filename, 'The.Matrix.1999.Lic.BDRemux.2160p.4K.UltraHD.HEVC.HDR.IVA.mkv');
    assert.equal(meta.size, '73.4 GB');
  });
});

describe('stream title formatting', () => {
  it('shows size and filename for both sources', () => {
    const pair: StreamPairConfig = {
      videoUrl: 'https://x.example/Movie.2160p.mkv',
      audioUrl: 'https://x.example/Movie.DUBLADO.mkv',
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      videoFilename: 'Movie.2160p.mkv',
      videoSize: '24.50 GB',
      audioFilename: 'Movie.DUBLADO.mkv',
      audioSize: '2.1 GB',
    };

    const streams = buildStreamsForPairs([pair], 'https://addon.example');
    assert.equal(streams.length, 1);
    assert.ok(streams[0].name.startsWith('🔄 Dublado PT-BR · 24.50 GB + 2.1 GB'));
    assert.ok(streams[0].title.includes('🎬 24.50 GB · Movie.2160p.mkv'));
    assert.ok(streams[0].title.includes('🔊 2.1 GB · Movie.DUBLADO.mkv'));
    assert.ok(streams[0].title.includes('HLS (seek nativo)'));
    assert.equal(streams[0].behaviorHints?.bingeGroup, 'audioswap-hls-dub-replace');
  });

  it('labels original-audio options and only offers HLS', () => {
    const pair: StreamPairConfig = {
      videoUrl: 'https://x.example/Movie.2160p.mkv',
      audioUrl: 'https://x.example/Movie.2160p.mkv',
      audioMode: 'original',
      format: 'fmp4',
      audioOffsetMs: 0,
      videoFilename: 'Movie.2160p.mkv',
      videoSize: '24.50 GB',
    };

    const streams = buildStreamsForPairs([pair], 'https://addon.example');
    assert.equal(streams.length, 1);
    assert.ok(streams[0].name.startsWith('🎬 Original (idioma da fonte) · 24.50 GB'));
    assert.ok(streams[0].title.includes('Áudio original'));
    assert.equal(streams[0].behaviorHints?.bingeGroup, 'audioswap-hls-original');
    assert.ok(streams[0].url.includes('/hls/'));
  });

  it('caps the list at 2 originals and 3 dubbed options', () => {
    const originals: StreamPairConfig[] = [0, 1, 2].map((index) => ({
      videoUrl: `https://x.example/original-${index}.mkv`,
      audioUrl: `https://x.example/original-${index}.mkv`,
      audioMode: 'original',
      format: 'fmp4',
      audioOffsetMs: 0,
    }));
    const dubs: StreamPairConfig[] = [0, 1, 2, 3].map((index) => ({
      videoUrl: `https://x.example/video-${index}.mkv`,
      audioUrl: `https://x.example/dub-${index}.mkv`,
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    }));

    const streams = buildStreamsForPairs([...originals, ...dubs], 'https://addon.example');
    assert.equal(streams.length, 5);
    assert.equal(streams.filter((stream) => stream.name.startsWith('🎬 Original')).length, 2);
    assert.equal(streams.filter((stream) => stream.name.startsWith('🔄 Dublado PT-BR')).length, 3);
  });

  it('deduplicates identical pairs', () => {
    const pair: StreamPairConfig = {
      videoUrl: 'https://x.example/v.mkv',
      audioUrl: 'https://x.example/a.mkv',
      audioMode: 'add',
      format: 'mkv',
      audioOffsetMs: 0,
    };
    const streams = buildStreamsForPairs([pair, { ...pair }], 'https://addon.example');
    assert.equal(streams.length, 1);
    assert.equal(streams[0].behaviorHints?.notWebReady, false);
    assert.ok(streams[0].title.includes('Novo áudio principal + original'));
  });
});
