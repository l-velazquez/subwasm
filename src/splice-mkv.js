import { concat, decode, encode, need, read, readUint, sameBytes, u32, u64 } from './splice-bytes.js';

const EBML = 0x1A45DFA3, SEGMENT = 0x18538067, SEEK_HEAD = 0x114D9B74, INFO = 0x1549A966, TRACKS = 0x1654AE6B;
const CLUSTER = 0x1F43B675, CUES = 0x1C53BB6B, CHAPTERS = 0x1043A770, TAGS = 0x1254C367, ATTACHMENTS = 0x1941A469;
const VOID = 0xEC, CRC = 0xBF;
const TIMESTAMP = 0xE7, POSITION = 0xA7, PREVIOUS_SIZE = 0xAB, SIMPLE_BLOCK = 0xA3, BLOCK_GROUP = 0xA0, BLOCK = 0xA1;
const CUE_POINT = 0xBB, CUE_TIME = 0xB3, CUE_TRACK = 0xB7, CUE_CLUSTER = 0xF1, CUE_OFFSET = 0xF0;

// Enough for a cluster's own fields and the start of its first block.
const HEAD = 96;
const MAX_HEADER = 64 * 2 ** 20;
// Block times are 16-bit distances from their cluster, in milliseconds.
const MAX_DISTANCE = 32_767;
// A one-byte track number leaves out 127.
const MAX_TRACK = 126;

const VIDEO = /^V_(MPEG4\/ISO\/(AVC|SP|ASP|AP)|MPEGH\/ISO\/HEVC|MPEGI\/ISO\/VVC|MPEG[12]|VP[89]|AV1|THEORA|MJPEG|PRORES|FFV1|MS\/VFW\/FOURCC)$/;
const AUDIO = [[/^A_AAC(\/|$)/, 'aac'], [/^A_AC3(\/|$)/, 'ac3'], [/^A_EAC3$/, 'eac3'], [/^A_DTS(\/|$)/, 'dts'], [/^A_TRUEHD$/, 'truehd'], [/^A_MLP$/, 'mlp'],
  [/^A_FLAC$/, 'flac'], [/^A_OPUS$/, 'opus'], [/^A_VORBIS$/, 'vorbis'], [/^A_MPEG\/L3$/, 'mp3'], [/^A_MPEG\/L2$/, 'mp2'], [/^A_ALAC$/, 'alac'], [/^A_TTA1$/, 'tta'], [/^A_WAVPACK4$/, 'wavpack']];
const SUBTITLE = { 'S_TEXT/UTF8': 'subrip', 'S_TEXT/ASCII': 'subrip', 'S_TEXT/ASS': 'ass', 'S_TEXT/SSA': 'ass', 'S_ASS': 'ass', 'S_SSA': 'ass', 'S_TEXT/WEBVTT': 'webvtt', S_VOBSUB: 'dvd_subtitle', 'S_HDMV/PGS': 'hdmv_pgs_subtitle', 'S_HDMV/TEXTST': 'hdmv_text_subtitle', S_DVBSUB: 'dvb_subtitle' };

// The first bits of a number say how many bytes it takes.
function lengthAt(d, at) {
  need(at < d.length && d[at] > 0, 'Bad element');
  return Math.clz32(d[at]) - 23;
}
function element(d, at) {
  const idLength = lengthAt(d, at);
  need(idLength <= 4, 'Bad element');
  const sizeAt = at + idLength;
  const sizeLength = lengthAt(d, sizeAt);
  const b = sizeAt + sizeLength;
  const id = readUint(d, at, sizeAt);
  const bytes = d.slice(sizeAt, b);
  bytes[0] &= 0xff >> sizeLength;
  // All ones means "unknown size", as in live recordings.
  need(!(bytes[0] === 0xff >> sizeLength && bytes.subarray(1).every((value) => value === 0xff)), 'Unknown size');
  return { id, a: at, b, e: b + readUint(bytes, 0, bytes.length) };
}
function elements(d, start, end, allowed) {
  const list = [];
  for (let at = start; at < end;) {
    const item = element(d, at);
    need(item.e <= end, 'Element is cut short');
    need(!allowed || allowed.includes(item.id), `Unknown element ${item.id.toString(16)}`);
    list.push(item);
    at = item.e;
  }
  return list;
}
const inside = (d) => { const { b, e } = element(d, 0); return elements(d, b, e); };
// Matroska integers take at most 8 bytes. A longer one is damage, and could
// take minutes to read.
const integer = (item) => { need(item.e - item.b <= 8, 'Number is too long'); return item; };
const value = (d, item) => readUint(d, integer(item).b, item.e);
const text = (d, item) => decode(d.subarray(item.b, item.e)).replace(/\0.*$/s, '');
const pick = (list, id) => { const found = list.filter((item) => item.id === id); need(found.length <= 1, 'Repeated element'); return found[0]; };

function number(n) {
  need(Number.isSafeInteger(n) && n >= 0, 'Number out of range');
  let length = 1;
  while (n >= 256 ** length) length += 1;
  const bytes = new Uint8Array(length);
  for (let at = length - 1, rest = n; at >= 0; at -= 1, rest = Math.floor(rest / 256)) bytes[at] = rest % 256;
  return bytes;
}
const longSize = (n) => { need(n < 2 ** 53, 'Too large'); const bytes = u64(n); bytes[0] = 1; return bytes; };
const size = (n) => (n < 127 ? Uint8Array.of(0x80 | n) : n < 16_383 ? Uint8Array.of(0x40 | (n >> 8), n) : longSize(n));
const wrap = (id, body) => concat([number(id), size(body.length), body]);
const make = (id, ...parts) => wrap(id, concat(parts));
const float = (n) => { const bytes = new Uint8Array(8); new DataView(bytes.buffer).setFloat64(0, n); return bytes; };

function readHeader(d) {
  const header = element(d, 0);
  need(header.id === EBML && header.e < d.length, 'Not Matroska');
  const list = elements(d, header.b, header.e, [0x4286, 0x42F7, 0x42F2, 0x42F3, 0x4282, 0x4287, 0x4285, VOID, CRC]);
  const get = (id, fallback) => { const item = pick(list, id); return item ? value(d, item) : fallback; };
  const type = pick(list, 0x4282);
  need(type && ['matroska', 'webm'].includes(text(d, type)), 'Unknown document type');
  need(get(0x42F7, 1) === 1 && get(0x42F2, 4) <= 4 && get(0x42F3, 8) <= 8 && get(0x4285, 1) <= 4, 'Newer Matroska version');
  // WebM is a subset of Matroska, and only Matroska may hold SubRip.
  return { end: header.e, bytes: make(EBML, make(0x4286, number(1)), make(0x42F7, number(1)), make(0x42F2, number(4)), make(0x42F3, number(8)),
    make(0x4282, encode('matroska')), make(0x4287, number(Math.max(4, get(0x4287, 1)))), make(0x4285, number(Math.max(2, get(0x4285, 1))))) };
}

// A cluster's own fields come before its first block.
function readCluster(d, at) {
  const cluster = element(d, 0);
  const end = cluster.e;
  const info = { a: at, b: at + cluster.b, e: at + end, time: null, stale: false };
  let place = cluster.b;
  while (place < end) {
    const item = element(d, place);
    if (item.id === SIMPLE_BLOCK || item.id === BLOCK_GROUP) break;
    need([TIMESTAMP, POSITION, PREVIOUS_SIZE, VOID, CRC].includes(item.id) && item.e <= end, 'Unknown cluster field');
    if (item.id === TIMESTAMP) info.time = value(d, item);
    // These describe where the cluster used to be.
    if (item.id === POSITION || item.id === PREVIOUS_SIZE) info.stale = true;
    place = item.e;
  }
  need(info.time !== null, 'Cluster without a time');
  return { ...info, body: at + place };
}

function readTracks(d) {
  return inside(d).filter((item) => item.id !== CRC && item.id !== VOID).map((entry) => {
    need(entry.id === 0xAE, 'Unknown track list');
    const list = elements(d, entry.b, entry.e);
    const get = (id) => pick(list, id);
    const [track, uid, type, codec] = [0xD7, 0x73C5, 0x83, 0x86].map((id) => { const item = get(id); need(item, 'Incomplete track'); return item; });
    need(!get(0x23314F), 'Track with its own clock');
    const encodings = get(0x6D80);
    if (encodings) for (const encoding of elements(d, encodings.b, encodings.e)) {
      for (const item of elements(d, encoding.b, encoding.e)) need(item.id !== 0x5035 && !(item.id === 0x5033 && value(d, item) !== 0), 'Encrypted track');
    }
    const codecId = text(d, codec);
    const kind = { 1: 'video', 2: 'audio', 17: 'subtitle' }[value(d, type)];
    let name;
    if (kind === 'video' && VIDEO.test(codecId)) name = codecId;
    else if (kind === 'subtitle') name = SUBTITLE[codecId];
    else if (kind === 'audio') {
      name = AUDIO.find(([pattern]) => pattern.test(codecId))?.[1];
      if (codecId === 'A_PCM/INT/LIT') {
        const audio = get(0xE1);
        const bits = audio && pick(elements(d, audio.b, audio.e), 0x6264);
        if (bits) name = value(d, bits) === 8 ? 'pcm_u8' : `pcm_s${value(d, bits)}le`;
      }
    }
    need(name, `Unknown codec ${codecId}`);
    const language = get(0x22B59C) ? text(d, get(0x22B59C)) : 'eng';
    const title = get(0x536E) && text(d, get(0x536E));
    return { number: value(d, track), uid: value64(d, uid), kind, codec: name, tags: { ...(language !== 'und' && { language }), ...(title && { title }) } };
  });
}
// Track UIDs use all 64 bits, more than a number can hold.
const value64 = (d, item) => [...d.subarray(integer(item).b, item.e)].reduce((total, byte) => total * 256n + BigInt(byte), 0n);

// Linked files and ordered chapters give the movie another timeline.
function checkChapters(d, list) {
  for (const item of list) {
    need(![0x6E67, 0x6EBC].includes(item.id) && !(item.id === 0x45DD && value(d, item)), 'Ordered or linked chapters');
    if (item.id === 0x45B9 || item.id === 0xB6) checkChapters(d, elements(d, item.b, item.e));
  }
}

function readInfo(d) {
  const list = inside(d).filter((item) => item.id !== CRC && item.id !== VOID);
  const known = [0x2AD7B1, 0x4489, 0x7BA9, 0x4D80, 0x5741, 0x4461, 0x73A4, 0x7384];
  need(list.every((item) => known.includes(item.id)), 'Unknown or linked segment information');
  const scale = pick(list, 0x2AD7B1);
  need(!scale || value(d, scale) === 1_000_000, 'Clock is not in milliseconds');
  const item = pick(list, 0x4489);
  need(item && [4, 8].includes(item.e - item.b), 'No duration');
  const view = new DataView(d.buffer, d.byteOffset + item.b);
  const duration = item.e - item.b === 4 ? view.getFloat32(0) : view.getFloat64(0);
  need(duration > 0 && Number.isFinite(duration), 'No duration');
  return { list, duration };
}

function readCues(d) {
  return inside(d).filter((item) => item.id !== CRC && item.id !== VOID).map((point) => {
    need(point.id === CUE_POINT, 'Unknown index');
    const fields = elements(d, point.b, point.e, [CUE_TIME, CUE_TRACK, CRC, VOID]);
    const time = pick(fields, CUE_TIME);
    const targets = fields.filter((item) => item.id === CUE_TRACK).map((item) => {
      // Any other field could hold a position this code does not move.
      const list = elements(d, item.b, item.e, [0xF7, CUE_CLUSTER, CUE_OFFSET, 0xB2, 0x5378]);
      const cluster = pick(list, CUE_CLUSTER);
      need(cluster, 'Index without a position');
      return { list, cluster: value(d, cluster) };
    });
    need(time && targets.length, 'Incomplete index');
    return { time: value(d, time), targets };
  });
}

// Reading a few hundred cluster headers one by one is slow, so headers whose
// positions are already known are fetched together. The walk still checks each.
async function fetchHeads(blob, positions, signal, onProgress) {
  const heads = new Map();
  const list = [...new Set(positions)].filter((at) => at < blob.size);
  for (let index = 0; index < list.length; index += 256) {
    signal?.throwIfAborted();
    await Promise.all(list.slice(index, index + 256).map(async (at) => heads.set(at, await read(blob, at, Math.min(at + HEAD, blob.size)))));
    onProgress(Math.min(index + 256, list.length) / list.length * .9);
  }
  return heads;
}

async function findClusters(blob, start, base) {
  const list = elements(start, base, element(start, base).e);
  if (list[0].id !== SEEK_HEAD) return [];
  for (const seek of elements(start, list[0].b, list[0].e)) {
    if (seek.id !== 0x4DBB) continue;
    const [id, position] = [0x53AB, 0x53AC].map((name) => pick(elements(start, seek.b, seek.e), name));
    if (value(start, id) !== CUES) continue;
    const at = base + value(start, position);
    const cues = element(await read(blob, at, Math.min(at + 16, blob.size)), 0);
    need(cues.id === CUES && cues.e < MAX_HEADER, 'Not an index');
    return readCues(await read(blob, at, at + cues.e)).flatMap((point) => point.targets.map((target) => base + target.cluster));
  }
  return [];
}

async function readMKV(blob, { signal, known, onProgress = () => {} }) {
  const start = await read(blob, 0, Math.min(65_536, blob.size));
  const header = readHeader(start);
  const segment = element(start, header.end);
  need(segment.id === SEGMENT && segment.e === blob.size, 'Cut short, or followed by other data');
  const base = segment.b;
  let positions = known;
  if (!positions) { try { positions = await findClusters(blob, start, base); } catch { positions = []; } }
  const heads = await fetchHeads(blob, positions, signal, onProgress);
  const parts = [];
  const clusters = [];
  for (let at = base; at < blob.size;) {
    signal?.throwIfAborted();
    const d = heads.get(at) || await read(blob, at, Math.min(at + HEAD, blob.size));
    const item = element(d, 0);
    const end = at + item.e;
    need(end <= blob.size, 'The file is cut short');
    if (item.id === CLUSTER) {
      const cluster = readCluster(d, at);
      need(!clusters.length || cluster.time >= clusters.at(-1).time, 'Clusters are out of order');
      clusters.push(cluster);
    } else if (item.id !== VOID && item.id !== SEEK_HEAD) {
      need([INFO, TRACKS, CUES, CHAPTERS, TAGS, ATTACHMENTS].includes(item.id), `Unknown element ${item.id.toString(16)}`);
      need(item.id === TAGS || !parts.some((part) => part.id === item.id), 'Repeated header');
      // Fonts can be large and are copied as they are, so they are not loaded.
      const load = item.id !== ATTACHMENTS && item.id !== TAGS;
      need(!load || item.e < MAX_HEADER, 'Header is too large');
      parts.push({ id: item.id, a: at, e: end, d: load ? await read(blob, at, end) : null });
    }
    onProgress(end / blob.size);
    at = end;
  }
  const [info, tracks, cues, chapters] = [INFO, TRACKS, CUES, CHAPTERS].map((id) => parts.find((part) => part.id === id)?.d);
  need(info && tracks && clusters.length, 'Missing headers');
  // Without an index players cannot seek. FFmpeg builds one.
  need(cues, 'No index');
  if (chapters) checkChapters(chapters, inside(chapters));
  const byPosition = new Map(clusters.map((cluster) => [cluster.a - base, cluster]));
  const points = readCues(cues);
  need(points.length && points.every((point) => point.targets.every((target) => byPosition.has(target.cluster))), 'Index points nowhere');
  const list = readTracks(tracks);
  need(new Set(list.map((track) => track.number)).size === list.length, 'Repeated track number');
  return { header, base, parts, clusters, byPosition, info: readInfo(info), infoBytes: info, trackBytes: tracks, cueBytes: cues, points, tracks: list,
    streams: list.map((track, index) => ({ index, codec_type: track.kind, codec_name: track.codec, tags: track.tags })) };
}

// When the first video or audio block is shown.
async function startOf(file, { clusters: [cluster], tracks }) {
  for (let at = cluster.body, count = 0; at < cluster.e && count < 500; count += 1) {
    const d = await read(file, at, Math.min(at + HEAD, file.size));
    const item = element(d, 0);
    let block = item;
    if (item.id === BLOCK_GROUP) { block = element(d, item.b); need(block.id === BLOCK, 'Unusual block'); }
    if (item.id === BLOCK_GROUP || item.id === SIMPLE_BLOCK) {
      const length = lengthAt(d, block.b);
      const id = readUint(d, block.b, block.b + length) - 2 ** (7 * length);
      if (['video', 'audio'].includes(tracks.find((track) => track.number === id)?.kind)) {
        return cluster.time + (readUint(d, block.b + length, block.b + length + 2) << 16 >> 16);
      }
    }
    at += item.e;
  }
  need(false, 'No video or audio at the start');
}

function newTrack(track, id, taken) {
  let uid;
  do { uid = crypto.getRandomValues(new Uint8Array(8)); uid[0] |= 1; } while (taken.has(new DataView(uid.buffer).getBigUint64(0)));
  return make(0xAE, make(0xD7, number(id)), make(0x73C5, uid), make(0x9C, number(0)), make(0x536E, encode(track.title)),
    make(0x22B59C, encode(track.language)), make(0x88, number(0)), make(0x86, encode('S_TEXT/UTF8')), make(0x83, number(17)));
}

const captionBytes = (caption) => encode(caption.text.replaceAll('\n', '\r\n'));
function captionBlock(caption, clusterTime) {
  const distance = caption.start - clusterTime;
  need(distance >= -32_768 && distance <= MAX_DISTANCE, 'Caption is too far from its cluster');
  return make(BLOCK_GROUP, make(BLOCK, Uint8Array.of(0x80 | caption.track, distance >> 8, distance, 0), captionBytes(caption)), make(0x9B, number(caption.end - caption.start)));
}

const clusterHead = (time, length) => {
  const stamp = make(TIMESTAMP, number(time));
  return concat([u32(CLUSTER), longSize(stamp.length + length), stamp]);
};

export async function spliceMKV(file, added, { signal, onProgress = () => {}, maxStart }) {
  const source = await readMKV(file, { signal, onProgress: (part) => onProgress(part * .6) });
  const { base, clusters, tracks, byPosition } = source;
  need(tracks.some((track) => track.kind === 'video'), 'No video');
  need(Math.abs(await startOf(file, source)) <= maxStart, 'The video starts late');
  const top = Math.max(...tracks.map((track) => track.number));
  need(top + added.length <= MAX_TRACK, 'Too many tracks');
  const captions = added.flatMap((track, index) => track.captions.map((caption) => ({ ...caption, track: top + 1 + index }))).sort((a, b) => a.start - b.start);

  // Headers first: a fresh list of contents, then the source's own headers.
  const taken = new Set(tracks.map((track) => track.uid));
  const keep = (d, list) => list.map((item) => d.subarray(item.a, item.e));
  const lastEnd = captions.reduce((end, caption) => Math.max(end, caption.end), source.info.duration);
  const info = make(INFO, ...source.info.list.map((item) => {
    // The new file is not the original, so it needs its own identity.
    if (item.id === 0x73A4) return make(0x73A4, crypto.getRandomValues(new Uint8Array(16)));
    if (item.id === 0x4489 && lastEnd > source.info.duration) return make(0x4489, float(lastEnd));
    return source.infoBytes.subarray(item.a, item.e);
  }));
  const trackList = make(TRACKS, ...keep(source.trackBytes, inside(source.trackBytes).filter((item) => item.id !== CRC && item.id !== VOID)),
    ...added.map((track, index) => newTrack(track, top + 1 + index, taken)));
  const headers = source.parts.filter((part) => part.id !== CUES).map((part) => {
    const data = part.id === INFO ? info : part.id === TRACKS ? trackList : part.d || file.slice(part.a, part.e);
    return { id: part.id, data, length: data.length ?? data.size };
  });
  const contents = (list) => make(SEEK_HEAD, ...list.map(([id, position]) => make(0x4DBB, make(0x53AB, u32(id)), make(0x53AC, u64(position)))));
  // Every entry has the same size, so the list can be measured before it is known.
  let at = contents([...headers, null].map(() => [CUES, 0])).length;
  const places = headers.map(({ id, length }) => { const place = at; at += length; return [id, place]; });

  // Each caption goes into the cluster that covers its time. A player that
  // seeks lands at the start of a cluster and must find its captions there.
  const parts = [];
  const moved = new Map();
  const newPoints = [];
  const add = (...items) => { for (const item of items) { parts.push(item); at += item.length ?? item.size; } };
  const addCluster = (time, list, rest) => {
    const place = at;
    const stamp = make(TIMESTAMP, number(time)).length;
    let offset = stamp;
    const blocks = list.map((caption) => {
      const block = captionBlock(caption, time);
      newPoints.push({ time: caption.start, bytes: make(CUE_POINT, make(CUE_TIME, number(caption.start)),
        make(CUE_TRACK, make(0xF7, number(caption.track)), make(CUE_CLUSTER, number(place)), make(CUE_OFFSET, number(offset)), make(0xB2, number(caption.end - caption.start)))) });
      offset += block.length;
      return block;
    });
    const length = offset - stamp + (rest?.size || 0);
    add(clusterHead(time, length), concat(blocks), ...(rest ? [rest] : []));
    return offset;
  };
  let next = 0;
  const takeUntil = (limit) => { const from = next; while (next < captions.length && captions[next].start < limit) next += 1; return captions.slice(from, next); };
  clusters.forEach((cluster, index) => {
    const until = clusters[index + 1]?.time ?? Infinity;
    const list = takeUntil(Math.min(until, cluster.time + MAX_DISTANCE + 1));
    const place = at;
    let shift = 0;
    if (list.length || cluster.stale) shift = addCluster(cluster.time, list, file.slice(cluster.body, cluster.e)) - (cluster.body - cluster.b);
    else add(file.slice(cluster.a, cluster.e));
    moved.set(cluster.a - base, { place, shift });
    // Captions past the end of the video get clusters of their own.
    while (next < captions.length && captions[next].start < until) {
      const time = captions[next].start;
      addCluster(time, takeUntil(Math.min(until, time + MAX_DISTANCE + 1)));
    }
  });

  const oldPoints = source.points.map((point) => ({ time: point.time, bytes: make(CUE_POINT, make(CUE_TIME, number(point.time)), ...point.targets.map(({ list, cluster }) => make(CUE_TRACK, ...list.map((item) => {
    const { place, shift } = moved.get(cluster);
    if (item.id === CUE_CLUSTER) return make(CUE_CLUSTER, number(place));
    if (item.id !== CUE_OFFSET || !shift) return source.cueBytes.subarray(item.a, item.e);
    const from = byPosition.get(cluster);
    need(value(source.cueBytes, item) >= from.body - from.b, 'Index points inside a header');
    return make(CUE_OFFSET, number(value(source.cueBytes, item) + shift));
  })))) }));
  const cuesAt = at;
  // There can be more entries than a call takes arguments.
  const cues = wrap(CUES, concat([...oldPoints, ...newPoints].sort((a, b) => a.time - b.time).map((point) => point.bytes)));
  const seekHead = contents([...places, [CUES, cuesAt]]);
  need(places.length === 0 || seekHead.length === places[0][1], 'Header size changed');
  const blob = new Blob([source.header.bytes, u32(SEGMENT), longSize(at + cues.length), seekHead, ...headers.map((part) => part.data), ...parts, cues], { type: 'video/x-matroska' });
  onProgress(.65);
  signal?.throwIfAborted();

  const newBase = source.header.bytes.length + 12;
  const result = await readMKV(blob, { signal, known: [...moved.values()].map(({ place }) => newBase + place), onProgress: (part) => onProgress(.65 + part * .3) });
  await verify(file, source, blob, result, added, moved);
  return { blob, sourceStreams: source.streams, streams: result.streams };
}

// Reads the finished file back as a player would.
async function verify(file, source, blob, result, added, moved) {
  const { tracks, clusters } = source;
  need(result.tracks.length === tracks.length + added.length, 'A track is missing');
  tracks.forEach((track, index) => need(result.tracks[index].number === track.number && result.tracks[index].uid === track.uid && result.tracks[index].codec === track.codec, 'A track changed'));
  need(new Set(result.tracks.map((track) => track.uid)).size === result.tracks.length, 'Repeated track');
  for (const cluster of clusters) {
    const copy = result.byPosition.get(moved.get(cluster.a - source.base).place);
    need(copy && copy.time === cluster.time && copy.e - copy.body >= cluster.e - cluster.body, 'A cluster changed');
  }
  for (const cluster of new Set([clusters[0], clusters[clusters.length >> 1], clusters.at(-1)])) {
    const copy = result.byPosition.get(moved.get(cluster.a - source.base).place);
    const length = Math.min(64, cluster.e - cluster.body);
    // Added captions come first, so compare from the end.
    need(sameBytes(await read(file, cluster.e - length, cluster.e), await read(blob, copy.e - length, copy.e)), 'A block moved');
  }
  for (const [index, { captions, language }] of added.entries()) {
    const track = result.tracks[tracks.length + index];
    need(track.kind === 'subtitle' && (track.tags.language || 'und') === language, 'A new track is incomplete');
    const own = result.points.filter((point) => point.targets.some(({ list }) => value(result.cueBytes, pick(list, 0xF7)) === track.number));
    need(own.length === captions.length, 'A caption is missing');
    for (const place of new Set([0, captions.length >> 1, captions.length - 1])) {
      const [{ list, cluster }] = own[place].targets;
      const holder = result.byPosition.get(cluster);
      const expected = captionBlock({ ...captions[place], track: track.number }, holder.time);
      const from = holder.b + value(result.cueBytes, pick(list, CUE_OFFSET));
      need(own[place].time === captions[place].start && sameBytes(await read(blob, from, from + expected.length), expected), 'A caption changed');
    }
  }
}
