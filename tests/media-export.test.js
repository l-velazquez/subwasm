import test from 'node:test';
import assert from 'node:assert/strict';
import { LANGUAGES, guessLanguage, validOffset, buildMuxArgs, probeStreams } from '../src/media-export.js';

const tracks = [{ language: 'spa', title: 'Spanish' }, { language: 'jpn', title: 'Japanese' }];
const sourceStreams = [
  { codec_type: 'video', codec_name: 'h264' },
  { codec_type: 'subtitle', codec_name: 'ass', disposition: { default: 1, forced: 1 } },
  { codec_type: 'subtitle', codec_name: 'subrip', disposition: { default: 0 } },
];

test('keeps every original subtitle and appends separately labeled languages without burning or re-encoding', () => {
  const args = buildMuxArgs({ videoPath: '/video.mkv', tracks, sourceStreams, format: 'mkv' });
  assert.deepEqual(args.filter((_, index) => args[index - 1] === '-map'), ['0:v?', '0:a?', '0:s?', '0:t?', '1:s:0', '2:s:0']);
  assert.equal(args[args.indexOf('-c') + 1], 'copy');
  assert.ok(!args.includes('-vf'));
  assert.ok(!args.includes('-shortest'));
  assert.equal(args[args.indexOf('-disposition:s:0') + 1], 'default+forced');
  assert.equal(args[args.indexOf('-disposition:s:1') + 1], '0');
  assert.equal(args[args.indexOf('-metadata:s:s:2') + 1], 'language=spa');
  assert.equal(args[args.indexOf('-metadata:s:s:3') + 1], 'language=jpn');
  assert.equal(args[args.indexOf('-disposition:s:2') + 1], '0');
  assert.equal(args.at(-1), '/output.mkv');
});

test('converts MP4 timed text for Matroska while retaining other existing subtitle codecs', () => {
  const args = buildMuxArgs({ videoPath: '/video.mp4', tracks, sourceStreams: [...sourceStreams, { codec_type: 'subtitle', codec_name: 'mov_text' }], format: 'mkv' });
  assert.equal(args[args.indexOf('-c:s:2') + 1], 'srt');
  assert.ok(!args.includes('-c:s:0'));
});

test('supports MP4 text tracks and refuses to discard incompatible image-based subtitles', () => {
  const args = buildMuxArgs({ videoPath: '/video.mkv', tracks, sourceStreams, format: 'mp4' });
  assert.equal(args[args.indexOf('-c:s') + 1], 'mov_text');
  assert.ok(args.includes('handler_name=Japanese'));
  for (const codec_name of ['dvd_subtitle', 'hdmv_pgs_subtitle', 'dvb_subtitle', 'xsub']) {
    assert.throws(() => buildMuxArgs({ videoPath: '/video.mkv', tracks, sourceStreams: [{ codec_type: 'subtitle', codec_name }], format: 'mp4' }), /Choose MKV/);
    assert.doesNotThrow(() => buildMuxArgs({ videoPath: '/video.mkv', tracks, sourceStreams: [{ codec_type: 'subtitle', codec_name }], format: 'mkv' }));
  }
});

test('guesses common filename language tags and uses unspecified for unknown names', () => {
  for (const [file, expected] of [['movie.es.srt', 'spa'], ['movie.EN.srt', 'eng'], ['film.french.srt', 'fra'], ['movie.pt-BR.srt', 'por'], ['quiet-mountains.srt', 'und']]) assert.equal(guessLanguage(file), expected);
  assert.equal(new Set(LANGUAGES.map(([code]) => code)).size, LANGUAGES.length);
});

test('validates timing independently for every language, including inactive tracks', () => {
  for (const value of ['', ' ', 'bad', '600.1', '-600.1', '0.01', Infinity]) assert.equal(validOffset(value), false, String(value));
  for (const value of ['0', '-600', '600', '0.1', '-0.5', '12.3']) assert.equal(validOffset(value), true, value);
});

test('accepts valid WASM probe reports with an unset status and rejects incomplete or failed probes', async () => {
  const valid = { streams: [{ index: 0, codec_type: 'video' }] };
  const engine = (code, text) => ({
    ffprobe: async () => code,
    readFile: async () => text,
    deleteFile: async () => {},
  });
  for (const code of [0, -1]) {
    assert.deepEqual(await probeStreams(engine(code, JSON.stringify(valid)), 'video.mp4', ['-show_streams']), valid);
    for (const report of ['', '{', '{}', '{"streams":[{}]}', '{"streams":[],"error":{"code":1}}']) {
      await assert.rejects(probeStreams(engine(code, report), 'video.mp4', ['-show_streams']), /Could not verify/);
    }
  }
  await assert.rejects(probeStreams(engine(1, JSON.stringify(valid)), 'video.mp4', ['-show_streams']), /Could not verify/);
});

const valueAfter = (args, flag) => args[args.indexOf(flag) + 1];
const dub = { path: '/media/audio-0.m4a', language: 'spa', title: 'Spanish dub', offset: 0, codec: 'aac', channels: 2 };
const withAudio = [...sourceStreams, { codec_type: 'audio', codec_name: 'aac', disposition: { default: 1, original: 1 } }];

test('adds audio after the existing audio and copies it without touching the original default', () => {
  const args = buildMuxArgs({ videoPath: '/video.mkv', tracks, audio: [dub], sourceStreams: withAudio, format: 'mkv' });
  assert.deepEqual(args.filter((_, index) => args[index - 1] === '-map'), ['0:v?', '0:a?', '1:a:0', '0:s?', '0:t?', '2:s:0', '3:s:0']);
  assert.equal(valueAfter(args, '-metadata:s:a:1'), 'language=spa');
  assert.equal(valueAfter(args, '-disposition:a:1'), '0');
  assert.ok(!args.includes('-disposition:a:0'));
  assert.ok(!args.includes('-c:a:1'));
  assert.ok(!args.includes('-itsoffset'));
});

test('exports audio without subtitles, and makes it the default of a silent video', () => {
  const args = buildMuxArgs({ videoPath: '/video.mkv', audio: [dub], sourceStreams, format: 'mkv' });
  assert.equal(valueAfter(args, '-disposition:a:0'), 'default');
  assert.throws(() => buildMuxArgs({ videoPath: '/video.mkv', sourceStreams, format: 'mkv' }), /at least one/);
});

test('moves the default to the chosen track and keeps other flags', () => {
  const args = buildMuxArgs({ videoPath: '/video.mkv', audio: [dub, { ...dub, isDefault: true }], sourceStreams: withAudio, format: 'mkv' });
  assert.equal(valueAfter(args, '-disposition:a:0'), 'original');
  assert.equal(valueAfter(args, '-disposition:a:1'), '0');
  assert.equal(valueAfter(args, '-disposition:a:2'), 'default');
});

test('converts only the audio MP4 players cannot be relied on to play', () => {
  const audio = [dub, { ...dub, codec: 'pcm_s16le' }, { ...dub, codec: 'flac', channels: 6 }];
  const mp4 = buildMuxArgs({ videoPath: '/video.mp4', audio, sourceStreams: withAudio, format: 'mp4' });
  assert.ok(!mp4.includes('-c:a:1'));
  assert.deepEqual([valueAfter(mp4, '-c:a:2'), valueAfter(mp4, '-b:a:2')], ['aac', '192k']);
  assert.equal(valueAfter(mp4, '-b:a:3'), '384k');
  const mkv = buildMuxArgs({ videoPath: '/video.mp4', audio, sourceStreams: withAudio, format: 'mkv' });
  assert.ok(!mkv.includes('aac'));
});

test('reads the language from audio file names', () => {
  assert.equal(guessLanguage('movie.es.m4a'), 'spa');
  assert.equal(guessLanguage('Movie French.mp3'), 'fra');
});
