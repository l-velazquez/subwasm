import { formatTime } from './subtitles.js';

export function bindPlayer({ videoPreview: video, audioPreview: audio, previewStage: stage, player, cc }, previewDuration, onError) {
  const play = document.getElementById('play');
  const mute = document.getElementById('mute');
  const volume = document.getElementById('volume');
  const seek = document.getElementById('seek');
  const time = document.getElementById('play-time');
  const duration = document.getElementById('duration');
  const fullscreen = document.getElementById('fullscreen');

  let level = 1;
  let muted = false;
  let replaced = false;

  function togglePlayback() {
    if (video.paused) {
      video.play().catch((error) => {
        if (error.name !== 'AbortError') onError();
      });
    } else video.pause();
  }

  function updateTime() {
    const known = previewDuration();
    const length = Number.isFinite(known) ? known : 0;
    seek.disabled = !length;
    seek.max = length;
    seek.value = video.currentTime;
    seek.style.setProperty('--played', length ? (100 * video.currentTime / length) + '%' : '0%');
    time.textContent = formatTime(Math.floor(video.currentTime));
    duration.textContent = formatTime(length);
    seek.setAttribute('aria-valuetext', time.textContent + ' of ' + duration.textContent);
  }

  function seekTo(position) {
    video.currentTime = Math.max(0, Math.min(position, previewDuration() || Infinity));
    if (video.readyState) return;
    // Nothing is loaded yet. Start loading, and announce the new position
    // because the browser reports none until the video arrives.
    video.preload = 'auto';
    video.dispatchEvent(new Event('timeupdate'));
  }

  function updatePlayButton() {
    play.setAttribute('aria-label', video.paused ? 'Play' : 'Pause');
    play.classList.toggle('playing', !video.paused);
    const wanted = !video.paused || video.preload === 'auto';
    const loading = wanted && !video.error && !video.ended && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
    play.classList.toggle('loading', loading);
    play.setAttribute('aria-busy', String(loading));
  }

  play.addEventListener('click', togglePlayback);
  video.addEventListener('click', togglePlayback);
  for (const name of ['play', 'pause', 'emptied', 'loadstart', 'waiting', 'playing', 'canplay', 'seeked', 'ended', 'error']) video.addEventListener(name, updatePlayButton);
  for (const name of ['loadstart', 'timeupdate', 'durationchange']) video.addEventListener(name, updateTime);
  seek.addEventListener('input', () => { seekTo(Number(seek.value)); updateTime(); updatePlayButton(); });
  // The video goes silent while an added audio track plays in its place.
  function updateVolume() {
    const silent = muted || !level;
    for (const media of [video, audio]) media.volume = level;
    video.muted = silent || replaced;
    audio.muted = silent;
    volume.value = silent ? 0 : level;
    mute.classList.toggle('muted', silent);
    mute.setAttribute('aria-label', silent ? 'Unmute' : 'Mute');
  }
  mute.addEventListener('click', () => {
    muted = level > 0 && !muted;
    if (!level) level = 1;
    updateVolume();
  });
  volume.addEventListener('input', () => {
    level = Number(volume.value);
    muted = false;
    updateVolume();
  });

  stage.addEventListener('keydown', (event) => {
    if (player.hidden || event.target instanceof HTMLInputElement) return;
    if (event.code === 'Space' && event.target === video) {
      event.preventDefault();
      togglePlayback();
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      seekTo(video.currentTime + (event.key === 'ArrowLeft' ? -5 : 5));
      updatePlayButton();
    }
    if (!event.ctrlKey && !event.metaKey && event.key === 'c' && !cc.disabled) cc.click();
  });
  // Keep captions inside the fullscreen element, including on mobile browsers
  // that only support native fullscreen for the video itself.
  function syncFullscreen() {
    const expanded = document.fullscreenElement === stage || stage.classList.contains('expanded');
    fullscreen.setAttribute('aria-label', expanded ? 'Exit fullscreen' : 'Enter fullscreen');
  }
  fullscreen.addEventListener('click', async () => {
    if (document.fullscreenElement === stage) await document.exitFullscreen();
    else if (stage.classList.contains('expanded')) stage.classList.remove('expanded');
    else {
      try { await stage.requestFullscreen(); }
      catch { stage.classList.add('expanded'); }
    }
    syncFullscreen();
  });
  document.addEventListener('fullscreenchange', syncFullscreen);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && stage.classList.contains('expanded')) fullscreen.click();
  });

  return { replaceAudio(value) { replaced = value; updateVolume(); } };
}
