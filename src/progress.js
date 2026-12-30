import { audioKbps, convertsAudio } from './media-export.js';

const WINDOW = 10_000;
const WARM_UP = 3000;

// How many bytes FFmpeg will write. Copied streams keep their size, and
// `faststart` makes the MP4 muxer write the file a second time.
export function expectedBytes({ videoSize, audio = [], format, faststart = false }) {
  const added = audio.reduce((total, track) => total + (convertsAudio(track.codec, format) && track.duration > 0
    ? track.duration * audioKbps(track) * 1000 / 8 : track.file.size), 0);
  return (videoSize + added) * (faststart ? 2 : 1);
}

export function createProgress(total) {
  const samples = [];
  return (written, now) => {
    samples.push({ written, now });
    // Keep one sample older than the window, so the speed covers all of it.
    while (samples.length > 2 && now - samples[1].now >= WINDOW) samples.shift();
    const [first] = samples;
    const elapsed = now - first.now;
    const speed = elapsed >= WARM_UP ? (written - first.written) / elapsed * 1000 : null;
    return {
      fraction: total > 0 ? Math.min(1, written / total) : 0,
      speed,
      secondsLeft: speed > 0 && written < total ? (total - written) / speed : null,
    };
  };
}

export function formatTimeLeft(seconds) {
  if (seconds < 60) return 'less than a minute left';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} min left`;
  const rest = minutes % 60;
  return `about ${Math.floor(minutes / 60)} hr${rest ? ` ${rest} min` : ''} left`;
}
