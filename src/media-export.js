export const LANGUAGES = [
  ['und', 'Unspecified'], ['eng', 'English'], ['spa', 'Spanish'], ['fra', 'French'],
  ['deu', 'German'], ['ita', 'Italian'], ['por', 'Portuguese'], ['ara', 'Arabic'],
  ['zho', 'Chinese'], ['hin', 'Hindi'], ['jpn', 'Japanese'], ['kor', 'Korean'],
  ['rus', 'Russian'], ['ukr', 'Ukrainian'], ['nld', 'Dutch'], ['pol', 'Polish'],
  ['tur', 'Turkish'], ['vie', 'Vietnamese'], ['tha', 'Thai'], ['ind', 'Indonesian'],
  ['swe', 'Swedish'], ['dan', 'Danish'], ['fin', 'Finnish'], ['nor', 'Norwegian'],
  ['heb', 'Hebrew'], ['ell', 'Greek'], ['ces', 'Czech'], ['ron', 'Romanian'],
  ['hun', 'Hungarian'], ['ben', 'Bengali'], ['tam', 'Tamil'], ['tel', 'Telugu'],
  ['msa', 'Malay'], ['fas', 'Persian'], ['urd', 'Urdu'], ['cat', 'Catalan'],
];

const aliases = { en: 'eng', es: 'spa', fr: 'fra', fre: 'fra', de: 'deu', ger: 'deu', it: 'ita', pt: 'por', ar: 'ara', zh: 'zho', chi: 'zho', hi: 'hin', ja: 'jpn', ko: 'kor', ru: 'rus', uk: 'ukr', nl: 'nld', pl: 'pol', tr: 'tur' };

export function guessLanguage(name) {
  const words = name.toLowerCase().replace(/\.[a-z0-9]+$/, '').split(/[. _-]+/);
  for (const word of [...words].reverse()) {
    const match = LANGUAGES.find(([code, label]) => word === code || word === label.toLowerCase());
    if (match) return match[0];
    if (aliases[word]) return aliases[word];
  }
  return 'und';
}

export function validOffset(value) {
  const number = Number(value);
  return String(value).trim() !== '' && Number.isFinite(number) && Math.abs(number) <= 600 && Math.abs(number * 10 - Math.round(number * 10)) < 1e-7;
}

// MP4 players widely support these codecs. Anything else becomes AAC.
const MP4_AUDIO = ['aac', 'mp3', 'ac3', 'eac3', 'alac'];
export function convertsAudio(codec, format) { return format === 'mp4' && !MP4_AUDIO.includes(codec); }

export function audioKbps(track) { return Math.max(192, 64 * (track.channels || 2)); }

function flagsOf(stream, without) {
  return Object.entries(stream.disposition || {}).filter(([name, enabled]) => enabled && name !== without).map(([name]) => name).join('+') || '0';
}

export function buildMuxArgs({ videoPath, tracks = [], audio = [], sourceStreams, format, faststart = true }) {
  if (!['mkv', 'mp4'].includes(format)) throw new Error('Choose MKV or MP4.');
  if (!tracks.length && !audio.length) throw new Error('Add at least one subtitle or audio track.');
  const existing = sourceStreams.filter((stream) => stream.codec_type === 'subtitle');
  if (format === 'mp4' && existing.some((stream) => ['dvd_subtitle', 'hdmv_pgs_subtitle', 'dvb_subtitle', 'xsub'].includes(stream.codec_name))) {
    throw new Error('This video has image-based subtitles. Choose MKV to keep those existing tracks and add your new languages.');
  }
  const args = ['-nostdin', '-y', '-hide_banner', '-i', videoPath];
  audio.forEach((track) => {
    if (track.offset) args.push('-itsoffset', String(track.offset));
    args.push('-i', track.path);
  });
  tracks.forEach((_, index) => args.push('-i', `/subtitle-${index}.srt`));
  args.push('-map', '0:v?', '-map', '0:a?');
  audio.forEach((_, index) => args.push('-map', `${index + 1}:a:0`));
  args.push('-map', '0:s?');
  if (format === 'mkv') args.push('-map', '0:t?');
  tracks.forEach((_, index) => args.push('-map', `${audio.length + index + 1}:s:0`));
  args.push('-map_metadata', '0', '-map_chapters', '0', '-c', 'copy');
  if (format === 'mkv') args.push('-default_mode', 'passthrough');
  if (format === 'mp4') args.push('-c:s', 'mov_text');
  // This moves the index to the front, which means reading the file back.
  if (format === 'mp4' && faststart) args.push('-movflags', '+faststart');
  const existingAudio = sourceStreams.filter((stream) => stream.codec_type === 'audio');
  // One default at most. A silent source gets its first new track as default.
  let defaultAudio = audio.findIndex((track) => track.isDefault);
  if (defaultAudio >= 0) existingAudio.forEach((stream, index) => args.push(`-disposition:a:${index}`, flagsOf(stream, 'default')));
  else if (!existingAudio.length) defaultAudio = 0;
  audio.forEach((track, index) => {
    const output = `a:${existingAudio.length + index}`;
    if (convertsAudio(track.codec, format)) args.push(`-c:${output}`, 'aac', `-b:${output}`, `${audioKbps(track)}k`);
    // Moving audio earlier leaves packets before time zero, and the muxer would
    // delay the whole movie to fit them. Drop them. Seeking the input instead
    // is off by up to a cluster when copying Matroska, Opus, and Vorbis.
    if (track.offset < 0) args.push(`-bsf:${output}`, 'noise=drop=abs(pts)-pts:amount=0');
    args.push(`-metadata:s:${output}`, `language=${track.language}`, `-metadata:s:${output}`, `title=${track.title}`, `-disposition:${output}`, index === defaultAudio ? 'default' : '0');
    if (format === 'mp4') args.push(`-metadata:s:${output}`, `handler_name=${track.title}`);
  });
  existing.forEach((stream, index) => {
    // Matroska cannot store MP4 timed text directly. Convert its text while
    // retaining language, title, and disposition. Copy other existing codecs.
    if (format === 'mkv' && stream.codec_name === 'mov_text') args.push(`-c:s:${index}`, 'srt');
    args.push(`-disposition:s:${index}`, flagsOf(stream));
  });
  tracks.forEach((track, index) => {
    const outputIndex = existing.length + index;
    if (format === 'mkv') args.push(`-c:s:${outputIndex}`, 'srt');
    args.push(`-metadata:s:s:${outputIndex}`, `language=${track.language}`, `-metadata:s:s:${outputIndex}`, `title=${track.title}`, `-disposition:s:${outputIndex}`, '0');
    if (format === 'mp4') args.push(`-metadata:s:s:${outputIndex}`, `handler_name=${track.title}`);
  });
  return [...args, `/output.${format}`];
}

export function describeTracks({ subtitles = 0, audio = 0 }) {
  const parts = [];
  if (audio) parts.push(`${audio} audio ${audio === 1 ? 'track' : 'tracks'}`);
  if (subtitles) parts.push(`${subtitles} subtitle ${subtitles === 1 ? 'track' : 'tracks'}`);
  return parts.join(' and ');
}

// The 0.12.10 WASM cores can leave FFprobe's exit status at -1 even after
// writing a complete report. Only accept a fresh, validated stream list.
export async function probeStreams(ffmpeg, input, options) {
  const report = `/probe-${crypto.randomUUID()}.json`;
  try {
    const code = await ffmpeg.ffprobe(['-v', 'error', '-show_error', ...options, '-of', 'json', input, '-o', report]);
    if (code !== 0 && code !== -1) throw new Error(`FFprobe exited with code ${code}.`);
    const info = JSON.parse(await ffmpeg.readFile(report, 'utf8'));
    if (info?.error || !Array.isArray(info?.streams) || !info.streams.every((stream) => Number.isInteger(stream?.index))) {
      throw new Error('Missing or incomplete stream data.');
    }
    return info;
  } catch (cause) {
    throw new Error('Could not verify the video tracks. Try another video or a different output format.', { cause });
  } finally {
    try { await ffmpeg.deleteFile(report); } catch { /* No report or the worker was cancelled. */ }
  }
}
