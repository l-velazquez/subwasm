// Where a separate audio file should be while the video is at `videoTime`, or
// null when the file has nothing to play there.
export function audioPosition(videoTime, offset, duration) {
  const position = videoTime - offset;
  return position >= 0 && !(position >= duration) ? position : null;
}

const MAX_DRIFT = .15;
const CORRECTION_INTERVAL = 1000;

// Plays an added audio file alongside the video, standing in for its own sound.
export function createAudioPreview(video, audio, onError) {
  let track = null;
  let url = null;
  let corrected = 0;
  let stalled = false;

  function sync(force = false) {
    if (!track || audio.error) return;
    const position = audioPosition(video.currentTime, track.offset, audio.duration);
    if (position === null) { audio.pause(); return; }
    // Seeking takes time in a long file. Correcting too often would stutter.
    const due = force || audio.paused || performance.now() - corrected > CORRECTION_INTERVAL;
    if (due && !audio.seeking && Math.abs(audio.currentTime - position) > (audio.paused ? .01 : MAX_DRIFT)) {
      audio.currentTime = position;
      corrected = performance.now();
    }
    if (video.paused || video.seeking || video.ended || stalled) audio.pause();
    else if (audio.paused) audio.play().catch(() => { /* Interrupted by a pause, or reported by the error event. */ });
  }

  for (const name of ['play', 'pause', 'seeking', 'ended', 'timeupdate']) video.addEventListener(name, () => sync());
  video.addEventListener('seeked', () => sync(true));
  video.addEventListener('waiting', () => { stalled = true; sync(); });
  video.addEventListener('playing', () => { stalled = false; sync(true); });
  video.addEventListener('emptied', () => { stalled = false; audio.pause(); });
  audio.addEventListener('loadedmetadata', () => sync(true));
  audio.addEventListener('error', () => { if (track) onError(track); });

  return {
    sync,
    get track() { return track; },
    set(next) {
      if (next === track) return;
      track = next;
      audio.pause();
      if (url) URL.revokeObjectURL(url);
      url = track ? URL.createObjectURL(track.file) : null;
      if (url) audio.src = url;
      else { audio.removeAttribute('src'); audio.load(); }
    },
  };
}
