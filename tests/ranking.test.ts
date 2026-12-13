import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isBrazilianReleaseGroup } from '../src/brazilianGroups.js';
import {
  DEFAULT_AUDIO_KEYWORDS,
  DEFAULT_BAD_KEYWORDS,
  autoPairStreams,
  declaredLanguages,
  matchesRequestedEpisode,
  pairHasBadKeyword,
  parseEpisodeId,
  scoreUpstreamStream,
  syncAffinity,
  type ReleaseMeta,
  type UpstreamStremioStream,
} from '../src/upstreamAddon.js';

const GIB = 1024 ** 3;

function stream(
  slug: string,
  filename: string,
  sizeGb: number,
  description = ''
): UpstreamStremioStream {
  return {
    name: slug,
    description: `${description}\n${filename}`.trim(),
    url: `https://example.test/${slug}.mkv`,
    behaviorHints: {
      filename,
      videoSize: Math.round(sizeGb * GIB),
      videoHash: `hash-${slug}`,
    },
  };
}

const KEYWORDS = ['dub', 'dublado', 'pt-br', 'dual'];

describe('stream ranking', () => {
  it('ranks a 4K remux above a 1080p web-dl for the video role', () => {
    const remux = scoreUpstreamStream(
      stream('v-remux', 'Movie.1999.2160p.BluRay.REMUX.DV.HDR.HEVC.mkv', 60),
      KEYWORDS
    );
    const web = scoreUpstreamStream(
      stream('v-web', 'Movie.1999.1080p.WEB-DL.H.264.mkv', 8),
      KEYWORDS
    );
    assert.ok(remux.videoScore > web.videoScore);
  });

  it('prefers a small 1080p dub over a huge 4K remux for the audio role', () => {
    const smallDub = scoreUpstreamStream(
      stream('a-1080', 'Movie.1999.1080p.WEB-DL.DUAL.PT-BR.mkv', 3, '🗣 Dublado'),
      KEYWORDS
    );
    const bigDub = scoreUpstreamStream(
      stream('a-2160', 'Movie.1999.2160p.REMUX.DUAL.PT-BR.mkv', 55, '🗣 Dublado'),
      KEYWORDS
    );
    assert.ok(smallDub.audioScore > bigDub.audioScore);
  });

  it('prefers Brazilian Portuguese over Portugal Portuguese', () => {
    const br = scoreUpstreamStream(
      stream('a-br', 'Show.S01E08.1080p.WEB-DL.DUAL.mkv', 2, 'Dublado 🇧🇷'),
      KEYWORDS
    );
    const ptStream = stream('a-pt', 'Show.S01E08.2160p.WEB-DL.mkv', 8, 'DD+ 5.1 • 🇵🇹 🇬🇧');
    ptStream.behaviorHints!.audioLanguages = ['por', 'eng'];
    const pt = scoreUpstreamStream(ptStream, KEYWORDS);
    assert.ok(br.audioScore > pt.audioScore);
  });

  it('never pairs a stream with itself', () => {
    const only = stream('only', 'Movie.1999.2160p.REMUX.mkv', 20, 'Dublado');
    const pairs = autoPairStreams([only], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });
    assert.equal(pairs.length, 0);
  });

  it('picks the small dub as the audio source of the best video', () => {
    const video = stream('video', 'Movie.1999.2160p.BluRay.REMUX.HEVC.mkv', 60, '⏱️ 45m');
    const smallDub = stream('dub-1080', 'Movie.1999.1080p.WEB-DL.DUAL.PT-BR.mkv', 3, 'Dublado ⏱️ 45m');
    const bigDub = stream('dub-2160', 'Movie.1999.2160p.REMUX.DUAL.PT-BR.mkv', 55, 'Dublado ⏱️ 45m');
    const other = stream('other', 'Movie.1999.720p.WEBRip.DUBLADO.mkv', 2, 'Dublado ⏱️ 45m');

    const pairs = autoPairStreams([video, smallDub, bigDub, other], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.ok(pairs.length >= 1);
    const videoPair = pairs.find((pair) => pair.videoUrl === video.url);
    assert.ok(videoPair);
    assert.ok(videoPair.audioUrl === smallDub.url || videoPair.audioUrl === other.url);
    // The single-audio video must not be paired with itself; dual dubs may.
    assert.ok(!pairs.some((pair) => pair.videoUrl === pair.audioUrl && pair.videoUrl === video.url));
  });

  it('does not self-pair a dual release with no Portuguese audio', () => {
    const dual = stream('dual-lang', 'Movie.1999.2160p.REMUX.DUAL.ENG.SPA.mkv', 60);
    const pairs = autoPairStreams([dual], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });
    assert.equal(pairs.length, 0);
  });

  it('allows a dual release to serve as both video and PT-BR audio', () => {
    const dual = stream('dual', 'Movie.1999.2160p.REMUX.DUAL.PT-BR.mkv', 60);
    const pairs = autoPairStreams([dual], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0].videoUrl, pairs[0].audioUrl);
    assert.equal(pairs[0].audioSize, undefined);
  });

  it('prefers the same runtime over a smaller different cut', () => {
    const video = stream(
      'video-2160',
      'Show.S01E01.2160p.ATV.WEB-DL.DDP5.1.DV.HDR.H.265-NTb.mkv',
      6,
      '⏱️ 36m'
    );
    const smallWrongCut = stream(
      'dub-1080-wrong-cut',
      'Show.S01E01.1080p.WEB-DL.x264.DUAL.mkv',
      1.8,
      'Dublado ⏱️ 37m:15s'
    );
    const bigSameCut = stream(
      'dub-2160-same-cut',
      'Show.S01E01.2160p.ATV.WEB-DL.DDP5.1.DUAL-BiOMA.mkv',
      6,
      'Dublado ⏱️ 36m'
    );

    const pairs = autoPairStreams([video, smallWrongCut, bigSameCut], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.ok(pairs.length >= 1);
    assert.equal(pairs[0].videoUrl, video.url);
    assert.equal(pairs[0].audioUrl, bigSameCut.url);
  });

  it('uses the secondary add-on as a 1080p video fallback', () => {
    const primary4k = stream('p4k', 'Show.S01E01.2160p.WEB-DL.H.265-AAA.mkv', 20, '⏱️ 45m');
    const secondaryAudio = stream('sec-audio', 'Show.S01E01.1080p.WEB-DL.DUAL-BiOMA.mkv', 3, 'Dublado ⏱️ 45m');
    const secondary1080 = stream('sec-1080', 'Show.S01E01.1080p.WEB-DL.H.264-BBB.mkv', 4, '⏱️ 45m');

    const pairs = autoPairStreams([primary4k], [secondaryAudio, secondary1080], {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.ok(pairs.length >= 1);
    assert.ok(pairs.some((pair) => pair.videoUrl === secondary1080.url));
  });

  it('includes many dubbed options (default 12) when available', () => {
    const streams: UpstreamStremioStream[] = [];
    for (let i = 0; i < 5; i += 1) {
      streams.push(stream(`video-${i}`, `Movie.${2000 + i}.2160p.REMUX.mkv`, 40 + i));
      streams.push(stream(`dub-${i}`, `Movie.${2000 + i}.1080p.DUBLADO.PT-BR.mkv`, 2 + i, 'Dublado'));
    }
    const pairs = autoPairStreams(streams, null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });
    assert.equal(pairs.length, 12);
  });

  it('uses a secondary audio add-on and keeps separate streams', () => {
    const videos = [
      stream('v1', 'Movie.1999.2160p.REMUX.mkv', 60),
      stream('v2', 'Movie.1999.1080p.WEB-DL.mkv', 8),
    ];
    const audios = [
      stream('a1', 'Movie.1999.1080p.DUBLADO.PT-BR.mkv', 2, 'Dublado'),
      stream('a2', 'Movie.1999.720p.DUBLADO.PT-BR.mkv', 1, 'Dublado'),
    ];
    const pairs = autoPairStreams(videos, audios, {
      audioMode: 'add',
      format: 'fmp4',
      audioOffsetMs: 250,
      audioKeywords: KEYWORDS,
      maxPairs: 2,
    });
    assert.equal(pairs.length, 2);
    assert.equal(pairs[0].videoUrl, videos[0].url);
    assert.ok(audios.some((audio) => audio.url === pairs[0].audioUrl));
    assert.equal(pairs[0].audioOffsetMs, 250);
  });
});

describe('Brazilian release groups', () => {
  it('recognizes groups from the Nuvio BR profile', () => {
    assert.equal(isBrazilianReleaseGroup('BiOMA'), true);
    assert.equal(isBrazilianReleaseGroup('BRHD'), true);
    assert.equal(isBrazilianReleaseGroup('Rick.SD'), true);
    assert.equal(isBrazilianReleaseGroup('NTb'), false);
    assert.equal(isBrazilianReleaseGroup('Kitsune'), false);
  });

  it('uses a non-Brazilian video and a Brazilian audio source', () => {
    const brVideo = stream('br-video', 'Show.S01E01.2160p.ATV.WEB-DL.DUAL-BiOMA.mkv', 6.1, '⏱️ 36m');
    const enVideo = stream('en-video', 'Show.S01E01.2160p.ATV.WEB-DL.H.265-NTb.mkv', 5.9, '⏱️ 36m');
    const brAudio = stream('br-audio', 'Show.S01E01.2160p.ATV.WEB-DL.DUAL-BRHD.mkv', 4.1, '⏱️ 36m');

    const pairs = autoPairStreams([brVideo, enVideo, brAudio], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.ok(pairs.length >= 1);
    assert.equal(pairs[0].videoUrl, enVideo.url);
    assert.equal(pairs[0].audioUrl, brAudio.url);
  });

  it('lets a smaller compatible non-BR audio win over a BR group', () => {
    const video = stream('video-en', 'Show.S01E01.2160p.ATV.WEB-DL.H.265-NTb.mkv', 6, '⏱️ 36m');
    const brAudio = stream('audio-br', 'Show.S01E01.2160p.ATV.WEB-DL.DUAL-BiOMA.mkv', 6, 'Dublado ⏱️ 36m');
    const smallAudio = stream('audio-small', 'Show.S01E01.1080p.WEB-DL.DUAL.mkv', 1.8, 'Dublado ⏱️ 36m');

    const pairs = autoPairStreams([video, brAudio, smallAudio], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.ok(pairs.length >= 1);
    assert.equal(pairs[0].videoUrl, video.url);
    assert.equal(pairs[0].audioUrl, smallAudio.url);
  });

  it('falls back to a BR video when there is no other video', () => {
    const brVideo = stream('br-video-1', 'Show.S01E01.2160p.WEB-DL.DUAL-BiOMA.mkv', 6, '⏱️ 36m');
    const brAudio = stream('br-audio-2', 'Show.S01E01.2160p.WEB-DL.DUAL-BRHD.mkv', 4, '⏱️ 36m');

    const pairs = autoPairStreams([brVideo, brAudio], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.ok(pairs.length >= 1);
    assert.ok(pairs.some((pair) => pair.videoUrl === brVideo.url || pair.videoUrl === brAudio.url));
  });
  it('always includes a lighter 1080p video option when the top candidates are 4K', () => {
    const videos = [
      stream('v4k-1', 'Show.S01E01.2160p.WEB-DL.H.265-AAA.mkv', 20, '⏱️ 45m'),
      stream('v4k-2', 'Show.S01E01.2160p.WEB-DL.H.265-BBB.mkv', 19, '⏱️ 45m'),
      stream('v4k-3', 'Show.S01E01.2160p.WEB-DL.H.265-CCC.mkv', 18, '⏱️ 45m'),
      stream('v1080', 'Show.S01E01.1080p.WEB-DL.H.264-DDD.mkv', 4, '⏱️ 45m'),
    ];
    const audio = stream('audio-br', 'Show.S01E01.2160p.WEB-DL.DUAL-BiOMA.mkv', 5, 'Dublado ⏱️ 45m');

    const pairs = autoPairStreams([...videos, audio], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.equal(pairs.length, 4);
    assert.ok(pairs.some((pair) => pair.videoUrl === videos[3].url));
  });

  it('never picks an already-dubbed stream as the first video when a clean higher-quality stream exists', () => {
    const dubbedVideo = stream('dub-v', 'Movie.2024.2160p.WEB-DL.DUBLADO.PT-BR.mkv', 22, 'Dublado ⏱️ 120m');
    const clean1080 = stream('clean-1080', 'Movie.2024.1080p.WEB-DL.H.264-GRP.mkv', 8, '⏱️ 120m');
    const clean4k = stream('clean-4k', 'Movie.2024.2160p.BluRay.REMUX.HEVC-FGT.mkv', 45, '⏱️ 120m');

    const pairs = autoPairStreams([dubbedVideo, clean1080, clean4k], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.ok(pairs.length >= 1);
    assert.equal(pairs[0].videoUrl, clean4k.url);
    assert.equal(pairs[0].audioUrl, dubbedVideo.url);
  });

  it('screenshot scenario: non-BR dubbed 1080p is audio donor, clean 4K DV HDR is the video', () => {
    const dubbed = stream(
      'dub-baixarrapido',
      'BAIXARAPIDO.COM-.WEB-DL.1080P.SEM-COMPACTACAO.MKV.5.1.-DUBLADO-DUAL.2026.1080p.FULL.HD.WEB-DL.DUAL.5.1.mkv',
      6.59,
      'Dublado ⏱️ 120m'
    );
    const dubbedVariant = stream(
      'dub-variant',
      'Resident.Evil.2026.1080p.FULL.HD.WEB-DL.DUAL.5.1.mkv',
      6.59,
      'Dublado ⏱️ 120m'
    );
    const clean4k = stream(
      'clean-4k-dv',
      'Resident.Evil.2026.2160p.WEB-DL.DV.HDR.HEVC.mkv',
      16.31,
      '⏱️ 120m'
    );

    const pairs = autoPairStreams([dubbed, dubbedVariant, clean4k], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.ok(pairs.length >= 1);
    // Desired pairing first: HQ clean video + dubbed audio donor.
    assert.equal(pairs[0].videoUrl, clean4k.url);
    assert.ok(pairs[0].audioUrl === dubbed.url || pairs[0].audioUrl === dubbedVariant.url);
    // No dubbed-video pair ahead of (or anywhere alongside) the clean pairs.
    assert.ok(pairs.every((pair) => pair.videoUrl === clean4k.url));
  });

  it('1080p dubbed never beats a 1080p clean video', () => {
    const dubbed = stream('dub-1080', 'Movie.2026.1080p.WEB-DL.DUBLADO-DUAL.5.1.mkv', 6.59, 'Dublado ⏱️ 120m');
    const clean = stream('clean-1080b', 'Movie.2026.1080p.WEB-DL.H.264-GRP.mkv', 8, '⏱️ 120m');

    const pairs = autoPairStreams([dubbed, clean], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.ok(pairs.length >= 1);
    assert.equal(pairs[0].videoUrl, clean.url);
    assert.equal(pairs[0].audioUrl, dubbed.url);
    assert.ok(pairs.every((pair) => pair.videoUrl === clean.url));
  });

  it('quality threshold: 2160p dual yields to 1080p clean but wins over 720p/360p clean', () => {
    const dual2160 = stream('dual-2160', 'Movie.2026.2160p.WEB-DL.DUAL.PT-BR.mkv', 22, 'Dublado ⏱️ 120m');
    const clean1080 = stream('clean-1080c', 'Movie.2026.1080p.WEB-DL.H.264-GRP.mkv', 8, '⏱️ 120m');
    const clean720 = stream('clean-720', 'Movie.2026.720p.WEB-DL.H.264-GRP.mkv', 3, '⏱️ 120m');
    const clean360 = stream('clean-360', 'Movie.2026.360p.WEB-DL.H.264-GRP.mkv', 1, '⏱️ 120m');
    const options = {
      audioMode: 'replace' as const,
      format: 'fmp4' as const,
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    };

    assert.equal(autoPairStreams([dual2160, clean1080], null, options)[0].videoUrl, clean1080.url);
    assert.equal(autoPairStreams([dual2160, clean720], null, options)[0].videoUrl, dual2160.url);
    assert.equal(autoPairStreams([dual2160, clean360], null, options)[0].videoUrl, dual2160.url);
  });

  it('fallback: with only dubbed releases, the same-release pair is still offered', () => {
    const dubbed = stream('only-dub', 'Movie.2026.1080p.WEB-DL.DUBLADO-DUAL.5.1.mkv', 6.59, 'Dublado ⏱️ 120m');
    const dubbed720 = stream('only-dub-720', 'Movie.2026.720p.WEB-DL.DUBLADO.mkv', 2, 'Dublado ⏱️ 120m');

    const pairs = autoPairStreams([dubbed, dubbed720], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.ok(pairs.length >= 1);
    assert.equal(pairs[0].videoUrl, dubbed.url);
  });

  it('lighter fallback option prefers clean video over a dubbed secondary stream', () => {
    const clean4k = stream('p-clean-4k', 'Movie.2026.2160p.WEB-DL.HEVC-AAA.mkv', 20, '⏱️ 120m');
    const secondaryDubbed1080 = stream(
      'sec-dub-1080',
      'Movie.2026.1080p.WEB-DL.DUBLADO-DUAL.5.1.mkv',
      6.59,
      'Dublado ⏱️ 120m'
    );
    const secondaryClean720 = stream(
      'sec-clean-720',
      'Movie.2026.720p.WEB-DL.H.264-BBB.mkv',
      3,
      '⏱️ 120m'
    );

    const pairs = autoPairStreams([clean4k], [secondaryDubbed1080, secondaryClean720], {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
    });

    assert.ok(pairs.length >= 1);
    assert.equal(pairs[0].videoUrl, clean4k.url);
    assert.ok(pairs.some((pair) => pair.videoUrl === secondaryClean720.url));
    assert.ok(pairs.every((pair) => pair.videoUrl !== secondaryDubbed1080.url));
  });
});

describe('sync affinity', () => {
  const base = (over: Partial<ReleaseMeta>): ReleaseMeta => ({
    resolutionRank: 5,
    sourceLabel: 'atv',
    releaseGroup: 'bioma',
    durationSeconds: 2160,
    durationPrecise: false,
    edition: '',
    ...over,
  });

  it('rewards the same runtime and punishes a 75s different cut', () => {
    const video = base({});
    assert.ok(syncAffinity(video, base({})) >= 100);
    assert.ok(
      syncAffinity(
        video,
        base({
          resolutionRank: 3,
          sourceLabel: 'webdl',
          releaseGroup: '',
          durationSeconds: 2235,
          durationPrecise: true,
        })
      ) < 0
    );
  });

  it('falls back to resolution/source when the duration is unknown', () => {
    const video = base({ durationSeconds: 0 });
    const sameResolution = base({ durationSeconds: 0, releaseGroup: 'other' });
    const lowerResolution = base({
      durationSeconds: 0,
      resolutionRank: 3,
      sourceLabel: 'webdl',
      releaseGroup: '',
    });
    assert.ok(syncAffinity(video, sameResolution) > syncAffinity(video, lowerResolution));
  });
});

describe('episode filtering', () => {
  it('parses season/episode from Stremio series ids', () => {
    assert.deepEqual(parseEpisodeId('tt0903747:1:1'), { season: 1, episode: 1 });
    assert.deepEqual(parseEpisodeId('tt0903747:3:12'), { season: 3, episode: 12 });
    assert.equal(parseEpisodeId('tt0903747'), null);
  });

  it('rejects streams from other episodes but keeps untagged ones', () => {
    const other = stream('other', 'Show.S01E05.1080p.DUBLADO.mkv', 2, 'Dublado');
    const same = stream('same', 'Show.S01E01.1080p.DUBLADO.mkv', 2, 'Dublado');
    const untagged = stream('untagged', 'Show.Pilot.1080p.DUBLADO.mkv', 2, 'Dublado');
    const codec = stream('codec', 'Movie.1999.1080p.x264.DUAL.mkv', 2, 'Dublado');

    assert.equal(matchesRequestedEpisode(other, 'tt0903747:1:1'), false);
    assert.equal(matchesRequestedEpisode(same, 'tt0903747:1:1'), true);
    assert.equal(matchesRequestedEpisode(untagged, 'tt0903747:1:1'), true);
    assert.equal(matchesRequestedEpisode(codec, 'tt0133093'), true);
  });

  it('does not pair the video of one episode with the dub of another', () => {
    const video = stream('video-s01e01', 'Show.S01E01.2160p.REMUX.mkv', 40);
    const wrongDub = stream('dub-s01e05', 'Show.S01E05.1080p.DUBLADO.mkv', 2, 'Dublado');
    const rightDub = stream('dub-s01e01', 'Show.S01E01.1080p.DUBLADO.mkv', 3, 'Dublado');

    const pairs = autoPairStreams([video, wrongDub, rightDub], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
      audioKeywords: KEYWORDS,
      contentId: 'tt0903747:1:1',
    });

    assert.ok(pairs.length >= 1);
    assert.ok(pairs.every((pair) => pair.audioUrl !== wrongDub.url));
    assert.ok(pairs.some((pair) => pair.audioUrl === rightDub.url));
  });
});


describe('default audio keywords', () => {
  it('uses the requested PT-BR keyword set exactly', () => {
    assert.deepEqual(DEFAULT_AUDIO_KEYWORDS, [
      'dublado',
      'pt-br',
      'ptbr',
      'portugues',
      'brazilian',
    ]);
  });

  it('uses the predefined bad uploader keywords', () => {
    assert.deepEqual(DEFAULT_BAD_KEYWORDS, ['luanharper', 'hditunes', 'dual-lat']);
  });
});


describe('bad keyword avoidance', () => {
  it('matches bad uploaders across spaces, dots and dashes', () => {
    for (const filename of [
      'Movie.1080p.Luan Harper.mkv',
      'Movie.1080p.Luan-Harper.mkv',
      'Movie.1080p.LUANHARPER.mkv',
      'Movie.1080p.Dual Lat.mkv',
    ]) {
      const score = scoreUpstreamStream(stream('x', filename, 3), DEFAULT_AUDIO_KEYWORDS);
      assert.ok(score.badKeywordHits > 0, filename);
    }
  });

  it('detects a bad uploader that appears only in the resolver URL', () => {
    const withBadUrl = stream('clean-name', 'Movie.2160p.REMUX.ENG.mkv', 50);
    withBadUrl.url = 'https://debrid.example/luanharper/Movie.2160p.REMUX.ENG.mkv';
    const score = scoreUpstreamStream(withBadUrl, DEFAULT_AUDIO_KEYWORDS);
    assert.ok(score.badKeywordHits > 0);
  });

  it('skips a bad-keyword audio source when a clean one exists', () => {
    const video = stream('v', 'Movie.2160p.REMUX.ENG.mkv', 60);
    const cleanDub = stream('a-clean', 'Movie.1080p.DUBLADO.PT-BR.mkv', 3);
    const badDub = stream('a-bad', 'Movie.1080p.DUBLADO.PT-BR.LUANHARPER.mkv', 2);
    const pairs = autoPairStreams([video, cleanDub, badDub], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    });
    assert.ok(pairs.length > 0);
    assert.ok(!pairs.some((pair) => pair.audioFilename?.includes('LUANHARPER')));
  });
});

describe('audio language detection', () => {
  const keywords = DEFAULT_AUDIO_KEYWORDS;

  it('treats dual-ptbr as PT-BR but bare dual and dual-audio as ambiguous', () => {
    const suffix = scoreUpstreamStream(stream('a', 'Movie.1080p.DUAL-PTBR.mkv', 3), keywords);
    const audio = scoreUpstreamStream(stream('b', 'Movie.1080p.DUAL-AUDIO.mkv', 3), keywords);
    const bare = scoreUpstreamStream(stream('c', 'Movie.1080p.DUAL.mkv', 3), keywords);
    assert.ok(suffix.audioScore > bare.audioScore);
    assert.equal(audio.ptBrAudio, false);
    assert.equal(bare.ptBrAudio, false);
  });

  it('reads Portuguese from the add-on language metadata', () => {
    const withMeta = stream('d', 'Movie.1080p.WEB-DL.mkv', 3);
    withMeta.behaviorHints = { ...withMeta.behaviorHints, audioLanguages: ['pt-BR', 'eng'] };
    const meta = scoreUpstreamStream(withMeta, keywords);
    const plain = scoreUpstreamStream(stream('e', 'Movie.1080p.WEB-DL.mkv', 3), keywords);
    assert.ok(meta.audioScore > plain.audioScore);
  });

  it('detects declared Portuguese without filename tags', () => {
    const withLanguages = stream('f', 'Movie.1080p.WEB-DL.mkv', 3);
    Object.assign(withLanguages, { languages: ['por'] });
    const declared = declaredLanguages(withLanguages);
    assert.equal(declared.explicit, true);
    assert.equal(declared.pt, true);
    assert.equal(declared.ptBr, false);
  });

  it('penalizes bad keywords and avoids them as audio', () => {
    const clean = scoreUpstreamStream(stream('g', 'Movie.1080p.DUBLADO.mkv', 3), keywords);
    const ad = scoreUpstreamStream(
      stream('h', 'Movie.1080p.DUBLADO.LUANHARPER.mkv', 3),
      keywords
    );
    assert.ok(ad.badKeywordHits > 0);
    assert.ok(ad.audioScore < clean.audioScore - 200);
  });
});

describe('PT-BR audio validation', () => {
  it('rejects a dual-audio source with no Portuguese evidence', () => {
    const unknown = stream('unknown', 'Movie.1080p.DUAL-AUDIO.mkv', 3);
    const score = scoreUpstreamStream(unknown, DEFAULT_AUDIO_KEYWORDS);
    assert.equal(score.ptBrAudio, false);
    const video = stream('video', 'Movie.2160p.REMUX.ENG.mkv', 60);
    const pairs = autoPairStreams([video, unknown], null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    });
    assert.equal(pairs.length, 0);
  });

  it('accepts PT-BR evidence from keywords, add-on metadata and BR groups', () => {
    const keyword = scoreUpstreamStream(
      stream('kw', 'Movie.1080p.DUBLADO.PT-BR.mkv', 3),
      DEFAULT_AUDIO_KEYWORDS
    );
    assert.equal(keyword.ptBrAudio, true);

    const meta = stream('meta', 'Movie.1080p.WEB-DL.mkv', 3);
    meta.behaviorHints!.audioLanguages = ['pt-BR', 'eng'];
    assert.equal(scoreUpstreamStream(meta, DEFAULT_AUDIO_KEYWORDS).ptBrAudio, true);

    const brGroup = stream('br', 'Movie.1080p.WEB-DL-bioma.mkv', 3);
    Object.assign(brGroup, { languages: ['por'] });
    assert.equal(scoreUpstreamStream(brGroup, DEFAULT_AUDIO_KEYWORDS).ptBrAudio, true);
  });

  it('includes more than three dubbed options when available', () => {
    const streams = [
      ...[0, 1, 2, 3].map((index) =>
        stream(`v${index}`, `Movie.2160p.REMUX.ENG-${index}.mkv`, 60)
      ),
      ...[0, 1, 2, 3].map((index) =>
        stream(`a${index}`, `Movie.1080p.DUBLADO.PT-BR-${index}.mkv`, 3)
      ),
    ];
    const pairs = autoPairStreams(streams, null, {
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    });
    assert.ok(pairs.length >= 4, `expected at least 4 dubs, got ${pairs.length}`);
  });
});

describe('saved pair bad keywords', () => {
  it('detects bad terms in the URL or filename of a saved pair', () => {
    const base = {
      audioMode: 'replace' as const,
      format: 'fmp4' as const,
      audioOffsetMs: 0,
    };
    assert.equal(
      pairHasBadKeyword(
        { ...base, videoUrl: 'https://x.example/luanharper/movie.mkv', audioUrl: 'https://x.example/a.mkv' },
        ['luanharper']
      ),
      true
    );
    assert.equal(
      pairHasBadKeyword(
        { ...base, videoUrl: 'https://x.example/movie.mkv', audioUrl: 'https://x.example/a.mkv' },
        ['luanharper']
      ),
      false
    );
  });
});
