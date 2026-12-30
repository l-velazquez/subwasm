import { captionText } from './subtitles.js';
import { spliceMP4 } from './splice-mp4.js';
import { spliceMKV } from './splice-mkv.js';
import { need, read, readUint } from './splice-bytes.js';

// How far from zero a video may start. FFmpeg moves a late start back to zero,
// so captions would land differently here. Those videos go through FFmpeg.
const MAX_START = 50;

function isUnreadable(error) { return ['NotReadableError', 'NotFoundError'].includes(error?.name); }

// The same milliseconds and text that the FFmpeg path gets from serializeSRT.
function captionsOf({ cues }) {
  const captions = cues.map((cue) => ({ start: Math.round(cue.start * 1000), end: Math.round(cue.end * 1000), text: captionText(cue.text) }))
    .filter((cue) => cue.end > cue.start).sort((a, b) => a.start - b.start);
  need(captions.length && captions.every((cue) => cue.start >= 0 && cue.text), 'No usable captions');
  return captions;
}

// Adding subtitles does not change the video or audio, so when the container
// stays the same only its headers need rewriting. The result is a Blob of new
// headers and slices of the user's own file: nothing is copied or loaded.
// Resolves to null when FFmpeg should do the export instead.
export async function spliceSubtitles({ file, tracks, format, signal, onProgress = () => {} }) {
  try {
    // File names lie; the first bytes do not.
    const head = await read(file, 0, 8);
    const container = readUint(head, 0, 4) === 0x1A45DFA3 ? 'mkv' : readUint(head, 4, 8) === 0x66747970 ? 'mp4' : null;
    if (container !== format) return null;
    const added = tracks.map((track) => ({ language: track.language, title: track.title, captions: captionsOf(track) }));
    need(added.length && added.every(({ language }) => /^[a-z]{3}$/.test(language)), 'Unexpected track');
    return await (container === 'mkv' ? spliceMKV : spliceMP4)(file, added, { signal, onProgress, maxStart: MAX_START });
  } catch (error) {
    signal?.throwIfAborted();
    // FFmpeg could not read it either, and would download its engine first.
    if (isUnreadable(error)) throw error;
    return null;
  }
}
