import { concat, decode, encode, need, read, readUint, sameBytes, u16, u32, u64 } from './splice-bytes.js';

// Every box that may hold a file offset must be known, or the result would
// point at the wrong bytes. These lists name what is understood; anything else
// (fragments, saio, iloc, sidx, encryption...) is left to FFmpeg.
const TOP = ['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide'];
const MOOV = ['mvhd', 'iods', 'trak', 'udta', 'meta', 'free', 'skip'];
const TRAK = ['tkhd', 'edts', 'tref', 'mdia', 'udta', 'meta', 'free', 'skip'];
const MDIA = ['mdhd', 'hdlr', 'elng', 'minf'];
const MINF = ['vmhd', 'smhd', 'nmhd', 'gmhd', 'sthd', 'dinf', 'stbl'];
const STBL = ['stsd', 'stts', 'ctts', 'cslg', 'stsc', 'stsz', 'stco', 'co64', 'stss', 'sdtp', 'sbgp', 'sgpd', 'stps', 'stdp', 'padb', 'subs', 'free'];
const META = ['hdlr', 'ilst', 'keys', 'mhdr', 'free', 'skip'];
const PARENTS = { trak: TRAK, mdia: MDIA, minf: MINF, stbl: STBL };

const VIDEO = ['avc1', 'avc2', 'avc3', 'avc4', 'hvc1', 'hev1', 'dvh1', 'dvhe', 'dvav', 'dva1', 'av01', 'dav1', 'vp08', 'vp09', 'vvc1', 'mp4v', 's263', 'H263', 'jpeg', 'mjpg', 'png '];
const AUDIO = { 'ac-3': 'ac3', 'ec-3': 'eac3', alac: 'alac', fLaC: 'flac', Opus: 'opus', '.mp3': 'mp3', dtsc: 'dts', dtsh: 'dts', dtsl: 'dts', dtse: 'dts', mlpa: 'truehd', samr: 'amr_nb', sawb: 'amr_wb' };
const MPEG4_AUDIO = { 0x40: 'aac', 0x66: 'aac', 0x67: 'aac', 0x68: 'aac', 0x69: 'mp3', 0x6b: 'mp3' };

const typeAt = (d, at) => String.fromCharCode(d[at], d[at + 1], d[at + 2], d[at + 3]);
const box = (type, ...parts) => { const body = concat(parts); return concat([u32(body.length + 8), encode(type), body]); };
const VERSION_1 = 2 ** 24;
const full = (type, flags, ...parts) => box(type, u32(flags), ...parts);

function boxes(d, start, end, allowed) {
  const list = [];
  let at = start;
  while (at + 8 <= end) {
    const size = readUint(d, at, at + 4);
    const type = typeAt(d, at + 4);
    need(size >= 8 && at + size <= end, `Bad size for ${type}`);
    need(!allowed || allowed.includes(type), `Unknown box ${type}`);
    list.push({ type, a: at, b: at + 8, e: at + size });
    at += size;
  }
  // QuickTime ends some lists with four zero bytes.
  need(at === end || (end - at === 4 && readUint(d, at, end) === 0), 'Stray bytes between boxes');
  return list;
}
function one(list, type) {
  const found = list.filter((item) => item.type === type);
  need(found.length === 1, `Expected one ${type}`);
  return found[0];
}

function checkMeta(d, meta) {
  // A QuickTime meta box has no version field.
  boxes(d, typeAt(d, meta.b + 4) === 'hdlr' ? meta.b : meta.b + 4, meta.e, META);
}
function checkUserData(d, list) {
  for (const item of list) {
    if (item.type === 'meta') checkMeta(d, item);
    if (item.type === 'udta') for (const child of boxes(d, item.b, item.e)) if (child.type === 'meta') checkMeta(d, child);
  }
}

function readTable(d, item, width) {
  const count = readUint(d, item.b + 4, item.b + 8);
  need(item.b + 8 + count * width <= item.e, `${item.type} is cut short`);
  return { count, at: item.b + 8 };
}

// The version 1 fields that hold times are twice as wide.
function readTimes(d, item) {
  const long = d[item.b] === 1;
  need(d[item.b] <= 1, `Unknown ${item.type} version`);
  const width = long ? 8 : 4;
  return { long, width, at: item.b + 4 + 2 * width, read: (at) => readUint(d, at, at + width) };
}

function mpeg4Audio(d, entry) {
  need(readUint(d, entry.b + 8, entry.b + 10) === 0, 'QuickTime audio description');
  let at = one(boxes(d, entry.b + 28, entry.e), 'esds').b + 4;
  const descriptor = (tag) => {
    need(d[at] === tag, 'Unknown audio description');
    at += 1;
    while (d[at] & 0x80) at += 1;
    at += 1;
  };
  descriptor(3);
  need((d[at + 2] & 0xe0) === 0, 'Unknown audio description');
  at += 3;
  descriptor(4);
  return MPEG4_AUDIO[d[at]];
}

function codecOf(d, handler, entry) {
  if (handler === 'vide') return VIDEO.includes(entry.type) ? entry.type : null;
  if (handler === 'soun') return entry.type === 'mp4a' ? mpeg4Audio(d, entry) : AUDIO[entry.type];
  if (['sbtl', 'text'].includes(handler)) return { tx3g: 'mov_text', text: 'text' }[entry.type];
  return null;
}

function languageOf(code) {
  if (code >= 0x400 && code !== 0x7fff) return String.fromCharCode(...[10, 5, 0].map((shift) => ((code >> shift) & 31) + 96));
  need(code === 0 || code === 0x7fff, 'QuickTime language code');
  return code === 0 ? 'eng' : undefined;
}

// When the first sample is shown, in milliseconds.
function startOf(d, kids, table, scale, movieScale) {
  const composition = table.find((item) => item.type === 'ctts');
  let first = 0;
  if (composition) { const { count, at } = readTable(d, composition, 8); if (count) first = readUint(d, at + 4, at + 8) | 0; }
  const edits = kids.find((item) => item.type === 'edts');
  if (!edits) return first / scale * 1000;
  const list = one(boxes(d, edits.b, edits.e, ['elst']), 'elst');
  const long = d[list.b] === 1;
  const width = long ? 8 : 4;
  const { count, at } = readTable(d, list, 2 * width + 4);
  let empty = 0;
  let start = null;
  for (let index = 0; index < count; index += 1) {
    const entry = at + index * (2 * width + 4);
    const isEmpty = readUint(d, entry + width, entry + width + 4) === 0xffffffff;
    need(isEmpty || readUint(d, entry + 2 * width, entry + 2 * width + 4) === 0x10000, 'Edit changes the speed');
    if (start !== null) continue;
    if (isEmpty) empty += readUint(d, entry, entry + width);
    else start = empty / movieScale * 1000 + Math.max(0, first - readUint(d, entry + width, entry + 2 * width)) / scale * 1000;
  }
  return start ?? first / scale * 1000;
}

// Every sample must end inside the media data that its chunk starts in. A file
// that was cut short can still have a complete header.
function checkSamples(d, table, chunks, mediaEnd) {
  const sizes = one(table, 'stsz');
  const same = readUint(d, sizes.b + 4, sizes.b + 8);
  const { count, at } = readTable(d, { ...sizes, b: sizes.b + 4 }, same ? 0 : 4);
  const layout = one(table, 'stsc');
  const runs = readTable(d, layout, 12);
  const field = (run, index) => readUint(d, runs.at + 12 * run + 4 * index, runs.at + 12 * run + 4 * index + 4);
  need(!chunks.length || (runs.count && field(0, 0) === 1), 'Unknown chunk layout');
  let run = 0;
  let sample = 0;
  chunks.forEach((start, chunk) => {
    while (run + 1 < runs.count && field(run + 1, 0) <= chunk + 1) run += 1;
    const last = sample + field(run, 1);
    need(last <= count, 'A sample is missing');
    let end = start;
    if (same) end += same * (last - sample);
    else for (let index = sample; index < last; index += 1) end += readUint(d, at + 4 * index, at + 4 * index + 4);
    need(end <= mediaEnd(start), 'Sample outside the media data');
    sample = last;
  });
  need(sample === count, 'A sample is missing');
}

function readTrack(d, trak, movieScale, mediaEnd) {
  const kids = boxes(d, trak.b, trak.e, TRAK);
  checkUserData(d, kids);
  const mdia = boxes(d, one(kids, 'mdia').b, one(kids, 'mdia').e, MDIA);
  const minf = boxes(d, one(mdia, 'minf').b, one(mdia, 'minf').e, MINF);
  const table = boxes(d, one(minf, 'stbl').b, one(minf, 'stbl').e, STBL);
  const dinf = one(minf, 'dinf');
  const dref = one(boxes(d, dinf.b, dinf.e, ['dref']), 'dref');
  for (const reference of boxes(d, dref.b + 8, dref.e, ['url '])) need(d[reference.b + 3] === 1, 'Media in another file');

  const tkhd = one(kids, 'tkhd');
  const header = readTimes(d, tkhd);
  const mdhd = one(mdia, 'mdhd');
  const media = readTimes(d, mdhd);
  const scale = readUint(d, media.at, media.at + 4);
  need(scale > 0, 'No timescale');
  const handler = typeAt(d, one(mdia, 'hdlr').b + 8);

  const stsd = one(table, 'stsd');
  const entries = boxes(d, stsd.b + 8, stsd.e);
  const codecs = entries.map((entry) => codecOf(d, handler, entry));
  need(codecs.length && codecs.every(Boolean), `Unknown codec ${handler} ${entries.map((entry) => entry.type)}`);

  const chunkBoxes = table.filter((item) => ['stco', 'co64'].includes(item.type));
  need(chunkBoxes.length === 1, 'Expected one chunk table');
  const width = chunkBoxes[0].type === 'co64' ? 8 : 4;
  const { count, at } = readTable(d, chunkBoxes[0], width);
  const chunks = new Array(count);
  for (let index = 0; index < count; index += 1) {
    chunks[index] = readUint(d, at + index * width, at + (index + 1) * width);
  }
  checkSamples(d, table, chunks, mediaEnd);
  const references = kids.filter((item) => item.type === 'tref').flatMap((item) => boxes(d, item.b, item.e));
  const chapters = references.filter((item) => item.type === 'chap')
    .flatMap((item) => Array.from({ length: (item.e - item.b) / 4 }, (_, index) => readUint(d, item.b + 4 * index, item.b + 4 * index + 4)));
  return {
    id: readUint(d, header.at, header.at + 4), handler, codec: codecs[0], chapters, chunks, table, entries,
    enabledAt: tkhd.b + 3, enabled: Boolean(d[tkhd.b + 3] & 1), group: readUint(d, header.at + 8 + header.width + 10, header.at + 8 + header.width + 12),
    language: languageOf(readUint(d, media.at + 4 + media.width, media.at + 6 + media.width)), start: startOf(d, kids, table, scale, movieScale),
  };
}

async function readMP4(blob, signal) {
  const top = [];
  for (let at = 0; at < blob.size;) {
    signal?.throwIfAborted();
    const d = await read(blob, at, Math.min(at + 16, blob.size));
    let size = readUint(d, 0, 4);
    let header = 8;
    const type = typeAt(d, 4);
    need(TOP.includes(type), `Unknown box ${type}`);
    if (size === 1) { size = readUint(d, 8, 16); header = 16; }
    else if (size === 0) { need(type === 'mdat', 'Open-ended box'); size = blob.size - at; }
    need(size >= header && at + size <= blob.size, 'The file is cut short');
    top.push({ type, a: at, b: at + header, e: at + size });
    at += size;
  }
  const ftypBox = one(top, 'ftyp');
  const moovBox = one(top, 'moov');
  need(ftypBox.b - ftypBox.a === 8 && moovBox.b - moovBox.a === 8 && moovBox.e - moovBox.a < 2 ** 28, 'Unusual header size');
  const ftyp = await read(blob, ftypBox.a, ftypBox.e);
  for (let at = 8; at + 4 <= ftyp.length; at += 4) need(typeAt(ftyp, at) !== 'qt  ', 'QuickTime movie');
  const media = top.filter((item) => item.type === 'mdat');
  const mediaEnd = (offset) => media.find((item) => offset >= item.b && offset <= item.e)?.e;
  const moov = await read(blob, moovBox.a, moovBox.e);
  const kids = boxes(moov, 8, moov.length, MOOV);
  checkUserData(moov, kids);
  const mvhd = one(kids, 'mvhd');
  const header = readTimes(moov, mvhd);
  need(mvhd.e - mvhd.a === (header.long ? 120 : 108), 'Unusual movie header');
  const scale = readUint(moov, header.at, header.at + 4);
  need(scale > 0, 'No timescale');
  const tracks = kids.filter((item) => item.type === 'trak').map((item) => readTrack(moov, item, scale, mediaEnd));
  need(new Set(tracks.map((track) => track.id)).size === tracks.length && tracks.every((track) => track.id > 0), 'Repeated track number');
  // A text track that lists chapters is not a subtitle.
  const chapters = new Set(tracks.flatMap((track) => track.chapters));
  for (const track of tracks) {
    track.type = chapters.has(track.id) && track.handler !== 'vide' ? 'data' : { vide: 'video', soun: 'audio' }[track.handler] || 'subtitle';
    need(track.type !== 'subtitle' || track.codec === 'mov_text', 'Unknown text track');
  }
  const streams = tracks.map((track, index) => ({ index, codec_type: track.type, codec_name: track.codec, tags: { language: track.language } }));
  return { ftyp, moov, kids, mvhd, header, scale, media, tracks, streams };
}

// Timed text has no overlaps: each caption ends when the next one starts, and
// empty samples fill the gaps. This matches FFmpeg's MP4 writer.
export function timedText(captions) {
  const samples = [{ start: 0, text: '' }];
  let end = 0;
  for (const caption of captions) {
    const last = samples.at(-1);
    if (caption.start > end && last.text) samples.push({ start: end, text: '' });
    // Captions that start together keep their order, a millisecond apart.
    const start = Math.max(caption.start, samples.at(-1).text ? samples.at(-1).start + 1 : samples.at(-1).start);
    if (samples.at(-1).start === start) samples.pop();
    samples.push({ start, text: caption.text });
    end = start + caption.end - caption.start;
  }
  samples.push({ start: end, text: '' });
  return samples;
}

function subtitleTrack(track, { id, group, enabled, scale, offset, wide }) {
  const samples = timedText(track.captions);
  const duration = samples.at(-1).start;
  const data = samples.map(({ text }) => { const bytes = encode(text); return concat([u16(bytes.length), bytes]); });
  const runs = [];
  samples.forEach((sample, index) => {
    const length = (samples[index + 1]?.start ?? duration) - sample.start;
    if (runs.at(-1)?.[1] === length) runs.at(-1)[0] += 1;
    else runs.push([1, length]);
  });
  const movieDuration = Math.ceil(duration / 1000 * scale);
  // Fast clocks overflow 32 bits after about an hour.
  const long = movieDuration >= 2 ** 32;
  const time = long ? u64 : u32;
  const language = [...track.language].reduce((code, letter) => (code << 5) | (letter.charCodeAt(0) - 96), 0);
  const matrix = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32);
  const style = [u32(0), Uint8Array.of(1, 255, 0, 0, 0, 255), new Uint8Array(8), u16(0), u16(0), u16(1), Uint8Array.of(0, 16, 255, 255, 255, 255)];
  const entry = box('tx3g', new Uint8Array(6), u16(1), ...style, box('ftab', u16(1), u16(1), Uint8Array.of(5), encode('Arial')));
  const name = encode(track.title);
  const trak = box('trak',
    full('tkhd', (long ? VERSION_1 : 0) + (enabled ? 3 : 2), time(0), time(0), u32(id), u32(0), time(movieDuration), u64(0), u16(0), u16(group), u16(0), u16(0), ...matrix, u32(0), u32(0)),
    box('edts', full('elst', long ? VERSION_1 : 0, u32(1), time(movieDuration), time(0), u32(0x10000))),
    box('mdia',
      full('mdhd', 0, u32(0), u32(0), u32(1000), u32(duration), u16(language), u16(0)),
      full('hdlr', 0, u32(0), encode('sbtl'), new Uint8Array(12), name, Uint8Array.of(0)),
      box('minf', full('nmhd', 0), box('dinf', full('dref', 0, u32(1), full('url ', 1))), box('stbl',
        full('stsd', 0, u32(1), entry),
        full('stts', 0, u32(runs.length), concat(runs.flat().map(u32))),
        full('stsc', 0, u32(1), u32(1), u32(samples.length), u32(1)),
        full('stsz', 0, u32(0), u32(samples.length), concat(data.map((sample) => u32(sample.length)))),
        full(wide ? 'co64' : 'stco', 0, u32(1), wide ? u64(offset) : u32(offset))))),
    box('udta', box('name', name)));
  return { trak, data: concat(data), movieDuration };
}

// Copies a trak, moving its chunk offsets.
function moveTrack(d, item, move, wide) {
  if (PARENTS[item.type]) return box(item.type, ...boxes(d, item.b, item.e, PARENTS[item.type]).map((child) => moveTrack(d, child, move, wide)));
  if (item.type !== 'stco' && item.type !== 'co64') return d.subarray(item.a, item.e);
  const from = item.type === 'co64' ? 8 : 4;
  const { count, at } = readTable(d, item, from);
  const table = new Uint8Array(count * (wide ? 8 : 4));
  const view = new DataView(table.buffer);
  for (let index = 0; index < count; index += 1) {
    const offset = move(readUint(d, at + index * from, at + (index + 1) * from));
    if (wide) view.setBigUint64(index * 8, BigInt(offset));
    else { need(offset < 2 ** 32, 'Offset needs 64 bits'); view.setUint32(index * 4, offset); }
  }
  return full(wide ? 'co64' : 'stco', 0, u32(count), table);
}

export async function spliceMP4(file, added, { signal, onProgress = () => {}, maxStart }) {
  const source = await readMP4(file, signal);
  const { ftyp, moov, kids, mvhd, header, scale, media, tracks } = source;
  need(tracks.some((track) => track.type === 'video'), 'No video');
  const start = Math.min(...tracks.filter((track) => ['video', 'audio'].includes(track.type)).map((track) => track.start));
  need(Math.abs(start) <= maxStart, 'The video starts late');
  onProgress(.4);

  const subtitles = tracks.filter((track) => track.type === 'subtitle');
  // Like FFmpeg, turn on the first subtitle when none is marked as default.
  const noDefault = !subtitles.some((track) => track.enabled);
  if (noDefault && subtitles.length) moov[subtitles[0].enabledAt] |= 1;
  // Players show one track per group, so new subtitles must not join the audio's.
  const group = subtitles.find((track) => track.group)?.group || Math.max(...tracks.map((track) => track.group)) + 1;
  const firstId = Math.max(...tracks.map((track) => track.id)) + 1;
  const captionBytes = added.reduce((total, track) => total + track.captions.reduce((sum, cue) => sum + 256 + 3 * cue.text.length, 0), 0);
  const wide = file.size + 2 * moov.length + captionBytes + 2 ** 20 > 2 ** 32;

  // Offsets have a fixed width, so a first pass with any offsets gives the sizes.
  const build = (mediaAt, captionsAt) => {
    let offset = captionsAt;
    const extra = added.map((track, index) => {
      const result = subtitleTrack(track, { id: firstId + index, group, enabled: noDefault && !subtitles.length && index === 0, scale, offset, wide });
      offset += result.data.length;
      return result;
    });
    const known = header.read(header.at + 4);
    need(header.long || known !== 0xffffffff, 'Unknown duration');
    const duration = Math.max(known, ...extra.map((track) => track.movieDuration));
    const long = header.long || duration >= 2 ** 32;
    const [time, dates] = [long ? u64 : u32, [0, 1].map((index) => header.read(mvhd.b + 4 + index * header.width))];
    const movie = full('mvhd', long ? VERSION_1 : 0, ...dates.map(time), u32(scale), time(duration),
      moov.subarray(header.at + 4 + header.width, mvhd.e - 4), u32(Math.max(firstId + added.length, readUint(moov, mvhd.e - 4, mvhd.e))));
    const move = (from) => {
      const index = media.findIndex((item) => from >= item.b && from <= item.e);
      return from - media[index].a + mediaAt[index];
    };
    const last = kids.findLast((item) => item.type === 'trak');
    const parts = kids.flatMap((item) => {
      if (item === mvhd) return [movie];
      const copy = item.type === 'trak' ? moveTrack(moov, item, move, wide) : moov.subarray(item.a, item.e);
      return item === last ? [copy, ...extra.map((track) => track.trak)] : [copy];
    });
    return { moov: box('moov', ...parts), captions: concat(extra.map((track) => track.data)) };
  };
  const draft = build(media.map((item) => item.a), 0);
  // The movie header goes first so the result can start playing early.
  const captionsAt = ftyp.length + draft.moov.length + 8;
  let at = captionsAt + draft.captions.length;
  const mediaAt = media.map((item) => { const place = at; at += item.e - item.a; return place; });
  const final = build(mediaAt, captionsAt);
  need(final.moov.length === draft.moov.length, 'Header size changed');
  const blob = new Blob([ftyp, final.moov, u32(final.captions.length + 8), encode('mdat'), final.captions, ...media.map((item) => file.slice(item.a, item.e))], { type: 'video/mp4' });
  onProgress(.7);
  signal?.throwIfAborted();

  const result = await readMP4(blob, signal);
  await verify(file, source, blob, result, added);
  return { blob, sourceStreams: source.streams, streams: result.streams };
}

// Reads the finished file back as a player would.
async function verify(file, source, blob, result, added) {
  need(result.tracks.length === source.tracks.length + added.length, 'A track is missing');
  for (const [index, track] of source.tracks.entries()) {
    const copy = result.tracks[index];
    need(copy.id === track.id && copy.type === track.type && copy.codec === track.codec && copy.chunks.length === track.chunks.length, 'A track changed');
    for (const chunk of new Set([0, track.chunks.length >> 1, track.chunks.length - 1])) {
      if (!track.chunks.length) continue;
      const [from, to] = [track.chunks[chunk], copy.chunks[chunk]];
      const length = Math.min(32, file.size - from, blob.size - to);
      need(sameBytes(await read(file, from, from + length), await read(blob, to, to + length)), 'A sample moved');
    }
  }
  for (const [index, { captions, language }] of added.entries()) {
    const track = result.tracks[source.tracks.length + index];
    const expected = timedText(captions);
    const sizes = one(track.table, 'stsz');
    const { count, at } = readTable(result.moov, { ...sizes, b: sizes.b + 4 }, 4);
    need(track.type === 'subtitle' && track.language === language && count === expected.length, 'A new track is incomplete');
    const lengths = Array.from({ length: count }, (_, sample) => readUint(result.moov, at + 4 * sample, at + 4 * sample + 4));
    const data = await read(blob, track.chunks[0], track.chunks[0] + lengths.reduce((sum, length) => sum + length, 0));
    let place = 0;
    lengths.forEach((length, sample) => {
      need(readUint(data, place, place + 2) === length - 2 && decode(data.subarray(place + 2, place + length)) === expected[sample].text, 'A caption changed');
      place += length;
    });
  }
}
