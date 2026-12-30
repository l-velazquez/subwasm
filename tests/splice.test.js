import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { openAsBlob } from 'node:fs';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildMuxArgs } from '../src/media-export.js';
import { spliceSubtitles } from '../src/splice.js';
import { timedText } from '../src/splice-mp4.js';
import { captionText, parseSRT, serializeSRT, shiftCues } from '../src/subtitles.js';

const available = ['ffmpeg', 'ffprobe'].every((command) => spawnSync(command, ['-version']).status === 0);
const options = { skip: !available && 'Install FFmpeg and ffprobe to run media integration tests.' };
const execute = promisify(execFile);
const run = async (command, args) => (await execute(command, args, { timeout: 60_000, maxBuffer: 64 * 2 ** 20 })).stdout;
const probe = async (path, ...args) => JSON.parse(await run('ffprobe', ['-v', 'error', ...args, '-of', 'json', path]));
const sample = fileURLToPath(new URL('../public/demo/sunset.mp4', import.meta.url));
const font = fileURLToPath(new URL('../public/fonts/NotoSans-Regular.ttf', import.meta.url));

const spanish = { language: 'spa', title: 'Español & más', offset: -.3, cues: [
  { start: .1, end: 1, text: 'Too early to keep whole' }, { start: 1, end: 3, text: 'Overlap A' }, { start: 2, end: 4, text: 'Overlap B\nsecond line' },
  { start: 2, end: 2.5, text: 'Same start' }, { start: 4.5, end: 5, text: 'a < b & c > d {x} \\N é 日本 😀' }, { start: 7.9, end: 9.5, text: 'Runs past the end' },
  { start: 60, end: 61, text: 'A minute late' }, { start: 100, end: 101, text: 'Later still' }] };
const japanese = { language: 'jpn', title: 'Japanese', offset: 0, cues: [{ start: 0, end: 1.5, text: 'こんにちは' }] };
const tracks = [spanish, japanese];
const shifted = (list) => list.map((track) => ({ ...track, cues: shiftCues(track.cues, track.offset) }));
const splice = (file, format, list = tracks) => spliceSubtitles({ file, format, tracks: shifted(list) });

async function workspace(work) {
  const directory = await mkdtemp(join(tmpdir(), 'subwasm-splice-'));
  try { return await work((name) => join(directory, name)); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

// Every packet of the original streams, with its times and a hash of its data.
async function packets(path, indexes) {
  const list = (await probe(path, '-show_packets', '-show_data_hash', 'md5', '-show_entries', 'packet=stream_index,pts_time,dts_time,flags,data_hash')).packets;
  return indexes.map((index) => list.filter((packet) => packet.stream_index === index).map(({ stream_index: _, ...packet }) => packet));
}

async function captions(path, stream) {
  const list = (await probe(path, '-select_streams', stream, '-show_packets', '-show_data', '-show_entries', 'packet=pts_time,duration_time,data')).packets;
  // The app's FFmpeg writes CRLF in Matroska, newer versions write LF.
  return list.map((packet) => {
    const data = Buffer.from(packet.data.split('\n').filter(Boolean).map((line) => line.slice(10, 50).replaceAll(' ', '')).join(''), 'hex');
    return { start: Number(packet.pts_time), length: Number(packet.duration_time), data: data.toString().replaceAll('\r\n', '\n') };
  }).filter((caption) => caption.length > 0);
}

// Exports the same tracks with the splicer and with FFmpeg, then compares them.
async function compare(source, format, path, expectedDefaults) {
  const before = await probe(source, '-show_streams', '-show_format', '-show_chapters');
  // FFprobe lists attachments after every track.
  const place = (stream) => stream.index + (stream.codec_type === 'attachment' ? tracks.length : 0);
  const result = await splice(await openAsBlob(source), format);
  assert.ok(result, `${source} should not need FFmpeg`);
  const output = path(`spliced-${source.replace(/\W/g, '-').slice(-40)}.${format}`);
  await writeFile(output, result.blob.stream());
  const reference = `${output}-reference.${format}`;
  await Promise.all(tracks.map((track, index) => writeFile(`${output}-${index}.srt`, serializeSRT(track.cues, track.offset))));
  await run('ffmpeg', buildMuxArgs({ videoPath: source, tracks, sourceStreams: before.streams, format })
    .map((value) => (value.startsWith('/subtitle-') ? `${output}-${value.slice(10)}` : value === `/output.${format}` ? reference : value)));
  const [after, expected, oldPackets, newPackets] = await Promise.all([probe(output, '-show_streams', '-show_format', '-show_chapters'), probe(reference, '-show_streams', '-show_format', '-show_chapters'),
    packets(source, before.streams.map((stream) => stream.index)), packets(output, before.streams.map(place))]);
  assert.deepEqual(newPackets, oldPackets, 'original packets and their times must not change');
  assert.equal(after.streams.length, before.streams.length + tracks.length);
  before.streams.forEach((stream) => {
    const copy = after.streams[place(stream)];
    for (const key of ['codec_name', 'codec_type', 'start_time', 'extradata_size', 'time_base', 'width', 'sample_rate']) assert.equal(copy[key], stream[key], key);
    assert.deepEqual(copy.tags, stream.tags);
    if (stream.codec_type !== 'subtitle' || format === 'mkv') assert.deepEqual(copy.disposition, stream.disposition);
  });
  assert.deepEqual(after.chapters.map(({ start_time: start, end_time: end, tags }) => ({ start, end, tags })), before.chapters.map(({ start_time: start, end_time: end, tags }) => ({ start, end, tags })));
  assert.deepEqual(after.format.tags, before.format.tags);
  const subtitles = (info) => info.streams.filter((stream) => stream.codec_type === 'subtitle');
  assert.deepEqual(subtitles(after).map((stream) => [stream.codec_name, stream.tags.language, stream.disposition.default, stream.disposition.forced]),
    subtitles(expected).map((stream) => [stream.codec_name, stream.tags.language, stream.disposition.default, stream.disposition.forced]));
  if (expectedDefaults) assert.deepEqual(subtitles(after).map((stream) => stream.disposition.default), expectedDefaults);
  assert.deepEqual(subtitles(after).slice(-2).map((stream) => stream.tags.title || stream.tags.handler_name), tracks.map((track) => track.title));
  const existing = subtitles(before).length;
  for (const index of [0, 1]) {
    const [actual, wanted] = await Promise.all([output, reference].map((file) => captions(file, `s:${existing + index}`)));
    assert.deepEqual(actual.map(({ data }) => data), wanted.map(({ data }) => data));
    // The reference has microseconds in MP4; the splicer uses milliseconds.
    actual.forEach((caption, at) => { for (const key of ['start', 'length']) assert.ok(Math.abs(caption[key] - wanted[at][key]) < .0021, `${key} ${caption[key]} and ${wanted[at][key]}`); });
  }
  const listed = result.sourceStreams.filter((stream) => ['audio', 'subtitle'].includes(stream.codec_type)).map((stream) => [stream.codec_type, stream.codec_name, stream.tags.language]);
  assert.deepEqual(listed, before.streams.filter((stream) => ['audio', 'subtitle'].includes(stream.codec_type)).map((stream) => [stream.codec_type, stream.codec_name, stream.tags?.language]));
  assert.equal((await execute('ffmpeg', ['-v', 'error', '-xerror', '-i', output, '-map', '0:v', '-map', '0:a?', '-f', 'null', '-'])).stderr, '', 'the whole file must decode');
  // Seeking lands on the same picture, with the captions that follow it.
  const frame = (file) => run('ffmpeg', ['-v', 'error', '-ss', '4.2', '-i', file, '-map', '0:v:0', '-frames:v', '1', '-f', 'md5', '-']);
  assert.equal(await frame(output), await frame(source));
  const sought = await probe(output, '-read_intervals', '4%5', '-select_streams', `s:${existing}`, '-show_entries', 'packet=pts_time');
  assert.ok(sought.packets.some((packet) => Number(packet.pts_time) === 4.2), 'captions after a seek');
  return { output, before, after };
}

const metadata = ';FFMETADATA1\ntitle=Original movie\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=4000\ntitle=One\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=4000\nEND=8000\ntitle=Two\n';
async function inputs(path) {
  await writeFile(path('chapters.txt'), metadata);
  await writeFile(path('old.srt'), '1\n00:00:00,100 --> 00:00:02,000\nOriginal\n\n2\n00:00:04,100 --> 00:00:05,000\nOriginal two\n');
  return ['-i', sample, '-i', path('old.srt'), '-i', path('chapters.txt')];
}
const make = async (output, args) => { await run('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args, output]); return output; };
const everything = ['-map', '0:v', '-map', '0:a', '-map', '1:s', '-map', '1:s', '-map_metadata', '2', '-map_chapters', '2', '-metadata:s:s:0', 'language=eng', '-metadata:s:s:1', 'language=fra'];

test('MP4: adds subtitles without touching the media, like FFmpeg would', options, () => workspace(async (path) => {
  const base = await inputs(path);
  const keep = ['-c', 'copy', '-c:s', 'mov_text'];
  const cases = {
    plain: [['-i', sample, '-c', 'copy'], [1, 0]],
    front: [[...base, ...everything, ...keep, '-movflags', '+faststart', '-disposition:s:0', 'default+forced', '-disposition:s:1', '0'], [1, 0, 0, 0]],
    second: [[...base, ...everything, ...keep, '-disposition:s:0', '0', '-disposition:s:1', 'default'], [0, 1, 0, 0]],
    'no-edits': [['-i', sample, '-map', '0:a', '-map', '0:v', '-c', 'copy', '-use_editlist', '0', '-video_track_timescale', '90000']],
    'late-audio': [['-i', sample, '-itsoffset', '1.5', '-i', sample, '-map', '0:v', '-map', '1:a', '-c', 'copy', '-brand', 'mp42']],
    // Ends up as an ordinary MP4 once it is finished.
    hybrid: [['-i', sample, '-c', 'copy', '-movflags', '+hybrid_fragmented+frag_keyframe']],
    codecs: [['-i', sample, '-map', '0:v', '-map', '0:a', '-map', '0:a', '-map', '0:a', '-map', '0:a', '-c:v', 'copy', '-c:a:0', 'ac3', '-c:a:1', 'alac', '-c:a:2', 'eac3', '-c:a:3', 'flac', '-strict', '-2']],
  };
  await Promise.all(Object.entries(cases).map(async ([name, [args, defaults]]) => compare(await make(path(`${name}.mp4`), args), 'mp4', path, defaults)));
}));

test('MKV: adds subtitles without touching the media, like FFmpeg would', options, () => workspace(async (path) => {
  const base = await inputs(path);
  const cases = {
    'plain.mkv': [['-i', sample, '-c', 'copy'], [0, 0]],
    'full.mkv': [[...base, ...everything, '-c', 'copy', '-c:s:0', 'srt', '-c:s:1', 'ass', '-attach', font, '-metadata:s:t', 'mimetype=font/ttf', '-disposition:s:0', 'default+forced', '-disposition:s:1', '0'], [1, 0, 0, 0]],
    'off.mkv': [[...base, ...everything, '-c', 'copy', '-c:s', 'srt', '-default_mode', 'passthrough', '-disposition:s', '0'], [0, 0, 0, 0]],
    'clusters.mkv': [['-i', sample, '-c', 'copy', '-cluster_time_limit', '300', '-write_crc32', '0']],
    'front-index.mkv': [['-i', sample, '-c', 'copy', '-reserve_index_space', '50000']],
    'codecs.mkv': [['-i', sample, '-map', '0:v', '-map', '0:a', '-map', '0:a', '-map', '0:a', '-map', '0:a', '-c:v', 'copy', '-c:a:0', 'flac', '-c:a:1', 'pcm_s24le', '-c:a:2', 'libmp3lame', '-c:a:3', 'dca', '-strict', '-2']],
    // WebM allows only WebVTT, but the result is always a Matroska file.
    'web.webm': [['-i', sample, '-c:v', 'libvpx', '-b:v', '500k', '-deadline', 'realtime', '-cpu-used', '8', '-vf', 'scale=320:180', '-c:a', 'libopus']],
  };
  await Promise.all(Object.entries(cases).map(async ([name, [args, defaults]]) => {
    const { output, before } = await compare(await make(path(name), args), 'mkv', path, defaults);
    if (name === 'full.mkv') assert.equal(before.streams.filter((stream) => stream.codec_type === 'attachment').length, 1);
    if (name === 'web.webm') assert.ok((await readFile(output)).subarray(0, 64).includes('matroska'));
  }));
}));

test('leaves files it does not fully understand to FFmpeg', options, () => workspace(async (path) => {
  const copy = ['-i', sample, '-c', 'copy'];
  const refused = {
    'fragmented.mp4': [...copy, '-movflags', 'frag_keyframe+empty_moov'],
    'dash.mp4': [...copy, '-movflags', '+dash+global_sidx+frag_keyframe'],
    'quicktime.mov': copy,
    'encrypted.mp4': [...copy, '-encryption_scheme', 'cenc-aes-ctr', '-encryption_key', '76a6c65c5ea762046bd749a2e632ccbb', '-encryption_kid', 'a7e61c373e219033c21091fa607bf3b8'],
    'timecode.mp4': [...copy, '-timecode', '01:00:00:00'],
    'late.mp4': ['-itsoffset', '2', ...copy],
    'audio-only.m4a': [...copy, '-vn'],
    'late.mkv': ['-itsoffset', '2', ...copy, '-avoid_negative_ts', 'disabled'],
    'live.mkv': [...copy, '-live', '1'],
    'audio-only.mka': [...copy, '-vn'],
    'other.avi': ['-i', sample, '-c:v', 'mpeg4', '-c:a', 'mp3'],
    'other.ts': copy,
  };
  await Promise.all(Object.entries(refused).map(async ([name, args]) => {
    const file = await openAsBlob(await make(path(name), args));
    for (const format of ['mp4', 'mkv']) assert.equal(await splice(file, format), null, `${name} to ${format}`);
  }));
  // The first bytes decide, and containers are never converted.
  assert.equal(await splice(await openAsBlob(sample), 'mkv'), null);
  // A pipe cannot be rewound, so these have unknown sizes and no index.
  const { stdout } = await execute('ffmpeg', ['-v', 'error', ...copy, '-f', 'matroska', '-'], { encoding: 'buffer', maxBuffer: 64 * 2 ** 20 });
  assert.equal(await splice(new Blob([stdout]), 'mkv'), null);
  for (const text of ['', 'x', 'just some text, not a movie']) for (const format of ['mp4', 'mkv']) assert.equal(await splice(new Blob([text]), format), null);
}));

// ---- Shapes that FFmpeg does not write, made by editing bytes. ----
const u32 = (value) => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type), body]); };
function boxesOf(data) {
  const list = [];
  for (let at = 0; at < data.length;) { const size = data.readUInt32BE(at); list.push({ type: data.toString('latin1', at + 4, at + 8), data: data.subarray(at, at + size), at }); at += size; }
  return Object.fromEntries(list.map((item) => [item.type, item]));
}
function moveOffsets(moov, move) {
  const copy = Buffer.from(moov);
  for (let at = copy.indexOf('stco'); at >= 0; at = copy.indexOf('stco', at + 4)) {
    for (let index = 0, count = copy.readUInt32BE(at + 8); index < count; index += 1) copy.writeUInt32BE(move(copy.readUInt32BE(at + 12 + 4 * index)), at + 12 + 4 * index);
  }
  return copy;
}
function rename(data, from, to) {
  const copy = Buffer.from(data);
  const at = copy.indexOf(from);
  assert.ok(at > 0, `${from} not found`);
  copy.write(to, at, 'latin1');
  return copy;
}
const blob = (...parts) => new Blob(parts);

test('MP4: handles unusual layouts and refuses unknown boxes', options, () => workspace(async (path) => {
  const source = await readFile(sample);
  const { ftyp, moov, mdat } = boxesOf(source);
  const payload = mdat.data.subarray(8);
  const offsets = [];
  moveOffsets(moov.data, (offset) => { offsets.push(offset); return offset; });
  const cut = offsets.sort((a, b) => a - b)[offsets.length >> 1] - mdat.at - 8;
  const start = ftyp.data.length + 8;
  // Two mdat boxes with others between them, the second open-ended.
  const gap = box('free', Buffer.alloc(20));
  const split = [ftyp.data, moveOffsets(moov.data, (offset) => { const from = offset - mdat.at - 8; return from + start + moov.data.length + (from >= cut ? gap.length + 8 : 0); }),
    box('mdat', payload.subarray(0, cut)), gap, u32(0), Buffer.from('mdat'), payload.subarray(cut)];
  // The movie header last, after an mdat with a 64-bit size.
  const long = Buffer.concat([u32(1), Buffer.from('mdat'), Buffer.alloc(8)]);
  long.writeBigUInt64BE(BigInt(payload.length + 16), 8);
  const back = [ftyp.data, box('wide'), long, payload, moveOffsets(moov.data, (offset) => offset - mdat.at - 8 + ftyp.data.length + 24)];
  await Promise.all(Object.entries({ split, back }).map(async ([name, parts]) => { await writeFile(path(`${name}.mp4`), Buffer.concat(parts)); await compare(path(`${name}.mp4`), 'mp4', path); }));

  const withMoov = (data) => blob(ftyp.data, moveOffsets(data, (offset) => offset - mdat.at + ftyp.data.length + data.length), mdat.data);
  const grow = (...extra) => box('moov', moov.data.subarray(8), ...extra);
  assert.ok(await splice(withMoov(moov.data), 'mp4'));
  const refused = {
    saio: withMoov(rename(moov.data, 'sgpd', 'saio')), senc: withMoov(rename(moov.data, 'sbgp', 'senc')), 'encrypted entry': withMoov(rename(moov.data, 'avc1', 'encv')),
    mvex: withMoov(grow(box('mvex'))), pssh: withMoov(grow(box('pssh'))), iloc: withMoov(grow(box('meta', u32(0), box('iloc', Buffer.alloc(8))))), cmov: withMoov(grow(box('cmov'))),
    'external media': withMoov(rename(moov.data, 'url \0\0\0\u0001', 'url \0\0\0\0')), 'timed metadata': withMoov(rename(moov.data, 'soun', 'meta')), 'image subtitles': withMoov(rename(moov.data, 'soun', 'subp')),
    sidx: blob(ftyp.data, moveOffsets(moov.data, (offset) => offset - mdat.at + ftyp.data.length + moov.data.length + 8), box('sidx'), mdat.data),
    mfra: blob(source, box('mfra')), uuid: blob(source, box('uuid', Buffer.alloc(16))), 'trailing text': blob(source, 'hello'), 'trailing zeros': blob(source, Buffer.alloc(64)),
    'cut short': blob(source.subarray(0, -1000)), 'cut in headers': blob(source.subarray(0, 3000)), 'two headers': blob(source, moov.data),
    // Complete headers and valid chunk starts, but the last samples are gone.
    'cut inside the media': blob(ftyp.data, moveOffsets(moov.data, (offset) => offset - mdat.at + ftyp.data.length + moov.data.length), box('mdat', payload.subarray(0, -1))),
    'compact sizes': withMoov(rename(moov.data, 'stsz', 'stz2')),
    'offset outside': blob(ftyp.data, moveOffsets(moov.data, (offset) => offset + 5_000_000), mdat.data),
  };
  for (const [name, file] of Object.entries(refused)) assert.equal(await splice(file, 'mp4'), null, name);

  // A repeated or too-small next_track_ID must not produce a duplicate ID.
  const badNext = Buffer.from(moov.data);
  const header = badNext.indexOf('mvhd') - 4;
  badNext.writeUInt32BE(1, header + 104);
  const { blob: fixed } = await splice(withMoov(badNext), 'mp4');
  await writeFile(path('ids.mp4'), fixed.stream());
  assert.deepEqual((await probe(path('ids.mp4'), '-show_streams')).streams.map((stream) => Number(stream.id)), [1, 2, 3, 4]);
}));

test('MP4: switches to 64-bit offsets and times when 32 bits are too small', options, () => workspace(async (path) => {
  const { ftyp, moov, mdat } = boxesOf(await readFile(sample));
  // A sparse file just under 4 GiB. Node cannot slice a larger Blob.
  const file = await open(path('large.mp4'), 'w');
  const filler = 2 ** 32 - 500_000 - ftyp.data.length - moov.data.length - mdat.data.length;
  const movie = moveOffsets(moov.data, (offset) => offset - mdat.at + ftyp.data.length + moov.data.length + filler);
  const parts = [ftyp.data, movie, u32(filler), Buffer.from('mdat')];
  await file.write(Buffer.concat(parts));
  await file.write(mdat.data, 0, mdat.data.length, ftyp.data.length + moov.data.length + filler);
  await file.close();
  const result = await splice(await openAsBlob(path('large.mp4')), 'mp4');
  const headers = Buffer.from(await result.blob.slice(0, 100_000).arrayBuffer());
  assert.ok(headers.includes('co64') && !headers.includes('stco'));

  // Ten million ticks a second overflow 32 bits after seven minutes.
  await make(path('fast.mp4'), ['-i', sample, '-c', 'copy', '-movie_timescale', '10000000']);
  const late = { language: 'eng', title: 'Late', offset: 0, cues: [{ start: 5000, end: 5001, text: 'Late' }] };
  await writeFile(path('late.mp4'), (await splice(await openAsBlob(path('fast.mp4')), 'mp4', [late])).blob.stream());
  assert.equal(Number((await probe(path('late.mp4'), '-show_streams')).streams[2].duration), 5001);
  assert.deepEqual(await packets(path('late.mp4'), [0, 1]), await packets(path('fast.mp4'), [0, 1]));
}));

// ---- Matroska ----
const size8 = (value) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(BigInt(value)); bytes[0] = 1; return bytes; };
const el = (id, ...parts) => { const body = Buffer.concat(parts.map((part) => Buffer.from(part))); return Buffer.concat([Buffer.from(id, 'hex'), size8(body.length), body]); };
function element(data, at) {
  const idLength = Math.clz32(data[at]) - 23;
  const sizeLength = Math.clz32(data[at + idLength]) - 23;
  let size = BigInt(data[at + idLength] & (0xff >> sizeLength));
  for (let index = 1; index < sizeLength; index += 1) size = size * 256n + BigInt(data[at + idLength + index]);
  const body = at + idLength + sizeLength;
  return { id: data.toString('hex', at, at + idLength), at, body, end: body + Number(size) };
}
function children(data) {
  const list = [];
  for (let at = element(data, 0).body; at < data.length;) { const item = element(data, at); list.push({ id: item.id, data: data.subarray(at, item.end), body: data.subarray(item.body, item.end) }); at = item.end; }
  return list;
}

test('MKV: handles unusual layouts and refuses unknown elements', options, () => workspace(async (path) => {
  await make(path('source.mkv'), ['-i', sample, '-c', 'copy', '-cluster_time_limit', '1000']);
  const data = await readFile(path('source.mkv'));
  const header = data.subarray(0, element(data, 0).end);
  const segment = children(data.subarray(header.length));
  const get = (id) => segment.find((item) => item.id === id);
  const [info, tracks, cues] = ['1549a966', '1654ae6b', '1c53bb6b'].map(get);
  const clusters = segment.filter((item) => item.id === '1f43b675');
  assert.ok(clusters.length > 5);
  const originalAt = (cluster) => cluster.data.byteOffset - data.byteOffset - element(data, header.length).body;

  // Writes a segment from its parts, with an index that matches the layout.
  function build({ head = header, infos = info.data, trackList = tracks.data, before = [], after = [], body = clusters.map((item) => item.data), relative = true, indexFirst = false, noIndex = false, edit = (parts) => parts }) {
    const index = (places) => el('1c53bb6b', ...children(cues.data).filter((item) => item.id === 'bb').map((point) => el('bb', ...children(point.data).map((field) => (field.id !== 'b7' ? field.data : el('b7', ...children(field.data)
      .filter((item) => relative || item.id !== 'f0').map((item) => (item.id === 'f1' ? el('f1', size8(places[clusters.findIndex((cluster) => originalAt(cluster) === parseInt(item.body.toString('hex'), 16))]).fill(0, 0, 1)) : item.data))))))));
    const measure = (front) => { let at = front.reduce((sum, part) => sum + part.length, 0); return body.map((part) => { const place = at; at += part.length; return place; }); };
    const front = [infos, trackList, ...before];
    const empty = index(body.map(() => 0));
    const lead = indexFirst ? [empty, ...front] : front;
    const real = index(measure(lead));
    const parts = edit([...(indexFirst ? [real, ...front] : front), ...body, ...(indexFirst || noIndex ? [] : [real]), ...after]);
    return Buffer.concat([head, el('18538067', ...parts)]);
  }
  const rebuild = (cluster, change) => el('1f43b675', ...change(children(cluster.data)));
  const padding = el('ec', Buffer.alloc(40));
  const checksum = el('bf', Buffer.alloc(4));
  const isTime = (item) => item.id === 'e7';
  const accepted = {
    // Position and PrevSize describe the old layout, so they must go.
    positions: { relative: false, body: clusters.map((cluster) => rebuild(cluster, (list) => [checksum, list.find(isTime).data, el('a7', [1, 2, 3]), el('ab', [4, 5]), ...list.filter((item) => !isTime(item) && item.id !== 'bf').map((item) => item.data)])) },
    padded: { before: [padding, el('1254c367'), padding], after: [padding, el('1254c367')], infos: el('1549a966', checksum, padding, ...children(info.data).filter((item) => item.id !== 'bf').map((item) => item.data)) },
    'index-first': { indexFirst: true },
  };
  const files = await Promise.all(Object.entries(accepted).map(async ([name, change]) => {
    await writeFile(path(`${name}.mkv`), build(change));
    return (await compare(path(`${name}.mkv`), 'mkv', path)).output;
  }));
  const cleaned = await readFile(files[0]);
  for (const cluster of children(cleaned.subarray(element(cleaned, 0).end)).filter((item) => item.id === '1f43b675')) {
    assert.ok(!children(cluster.data).some((item) => ['a7', 'ab', 'bf'].includes(item.id)));
  }

  const addTo = (part, id, ...extra) => el(id, ...children(part.data).filter((item) => item.id !== 'bf').map((item) => item.data), ...extra);
  const entries = children(tracks.data).filter((item) => item.id === 'ae');
  const editEntry = (...extra) => el('1654ae6b', el('ae', entries[0].body, ...extra), entries[1].data);
  const editInfo = (change) => el('1549a966', ...children(info.data).filter((item) => item.id !== 'bf').map((item) => change(item) || item.data));
  const chapter = (...parts) => el('1043a770', el('45b9', ...parts));
  const atom = (...extra) => el('b6', el('73c4', [1]), el('91', [0]), ...extra);
  const extraTracks = Array.from({ length: 124 }, (_, index) => el('ae', el('d7', [index + 3]), el('73c5', [index + 9]), el('83', [17]), el('86', 'S_TEXT/UTF8')));
  assert.ok(await splice(blob(build({ before: [chapter(el('45dd', [0]), atom())] })), 'mkv'), 'plain chapters');
  assert.ok(await splice(blob(build({ trackList: addTo(tracks, '1654ae6b', ...extraTracks.slice(0, 122)) })), 'mkv'), '126 tracks');
  const pictures = await splice(blob(build({ trackList: addTo(tracks, '1654ae6b', el('ae', el('d7', [3]), el('73c5', [3]), el('83', [17]), el('86', 'S_HDMV/PGS'))) })), 'mkv');
  assert.deepEqual(pictures.streams.map((stream) => stream.codec_name).slice(2), ['hdmv_pgs_subtitle', 'subrip', 'subrip']);
  const refused = {
    'not milliseconds': build({ infos: editInfo((item) => item.id === '2ad7b1' && el('2ad7b1', [1, 0x86, 0xa0])) }),
    'linked segment': build({ infos: addTo(info, '1549a966', el('3eb923', Buffer.alloc(16, 1))) }), 'no duration': build({ infos: editInfo((item) => item.id === '4489' && Buffer.alloc(0)) }),
    'ordered chapters': build({ before: [chapter(el('45dd', [1]), atom())] }), 'linked chapters': build({ before: [chapter(atom(el('6e67', Buffer.alloc(16, 1))))] }),
    'no index': build({ noIndex: true }), 'too many tracks': build({ trackList: addTo(tracks, '1654ae6b', ...extraTracks) }),
    'encrypted track': build({ trackList: editEntry(el('6d80', el('6240', el('5033', [1]), el('5035', el('47e1', [5]))))) }), 'track clock': build({ trackList: editEntry(el('23314f', Buffer.from('3ff8000000000000', 'hex'))) }),
    'unknown codec': build({ trackList: addTo(tracks, '1654ae6b', el('ae', el('d7', [9]), el('73c5', [9]), el('83', [17]), el('86', 'S_KATE'))) }),
    // Reading a number this long byte by byte would freeze the page.
    'huge track ID': build({ trackList: addTo(tracks, '1654ae6b', el('ae', el('d7', [9]), el('73c5', Buffer.alloc(4_000_000, 1)), el('83', [17]), el('86', 'S_TEXT/UTF8'))) }),
    'unknown element': build({ before: [el('1f43b676')] }), 'reordered clusters': build({ body: clusters.map((item) => item.data).reverse() }), 'two track lists': build({ before: [tracks.data] }),
    'cut short': data.subarray(0, -1000), 'cut in headers': data.subarray(0, 600), 'trailing data': Buffer.concat([data, Buffer.from('extra')]), 'second segment': Buffer.concat([data, data.subarray(header.length)]),
    'unknown cluster size': build({ edit: (parts) => parts.map((part) => { if (part !== clusters.at(-1).data) return part; const copy = Buffer.from(el('1f43b675', clusters.at(-1).body)); copy.fill(0xff, 5, 12); return copy; }) }),
    'unknown document': build({ head: el('1a45dfa3', el('4282', 'other')) }), 'newer version': build({ head: el('1a45dfa3', el('4282', 'matroska'), el('4285', [5])) }),
  };
  for (const [name, file] of Object.entries(refused)) assert.equal(await splice(blob(file), 'mkv'), null, name);
}));

test('MP4 timed text ends each caption when the next one starts', () => {
  const list = timedText([{ start: 0, end: 10, text: 'a' }, { start: 5, end: 30, text: 'b' }, { start: 5, end: 8, text: 'c' }, { start: 5, end: 9, text: 'd' }, { start: 20, end: 21, text: 'e' }]);
  assert.deepEqual(list.map(({ start, text }) => [start, text]), [[0, 'a'], [5, 'b'], [6, 'c'], [7, 'd'], [11, ''], [20, 'e'], [21, '']]);
});

test('captions keep the text FFmpeg would store', () => {
  assert.equal(captionText('a < b\n  c \n\nd\\Ne {x}'), 'a &lt; b\nc\nd\ne &#123;x&#125;');
});

test('many and huge caption tracks fit', options, async () => {
  const cues = parseSRT(Array.from({ length: 62_000 }, (_, index) => serializeSRT([{ start: index / 2, end: index / 2 + .4, text: `Caption ${index}` }])).join('\n'));
  const small = Array.from({ length: 30 }, (_, index) => ({ language: 'eng', title: `Track ${index}`, cues: cues.slice(0, 500), offset: index / 10 }));
  await workspace(async (path) => {
    await make(path('source.mkv'), ['-i', sample, '-c', 'copy']);
    for (const [source, format] of [[sample, 'mp4'], [path('source.mkv'), 'mkv']]) for (const list of [small, [{ language: 'eng', title: 'Huge', cues, offset: 0 }]]) {
      const result = await splice(await openAsBlob(source), format, list);
      assert.equal(result.streams.filter((stream) => stream.codec_type === 'subtitle').length, list.length);
    }
  });
});

test('stops when cancelled, and reports a source that disappeared', async () => {
  const controller = new AbortController();
  const file = await openAsBlob(sample);
  const promise = spliceSubtitles({ file, format: 'mp4', tracks: shifted(tracks), signal: controller.signal });
  controller.abort();
  await assert.rejects(promise, { name: 'AbortError' });
  await workspace(async (path) => {
    await writeFile(path('gone.mp4'), await readFile(sample));
    const gone = await openAsBlob(path('gone.mp4'));
    await rm(path('gone.mp4'));
    await assert.rejects(splice(gone, 'mp4'), { name: 'NotReadableError' });
  });
});
