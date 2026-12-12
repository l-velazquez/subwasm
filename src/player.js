import { formatTime } from './subtitles.js';

export function bindPlayer({ videoPreview: video, previewStage: stage, player, cc }, onError) {
  const play = document.getElementById('play');
  const mute = document.getElementById('mute');
  const volume = document.getElementById('volume');
  const seek = document.getElementById('seek');
  const time = document.getElementById('play-time');
  const duration = document.getElementById('duration');
  const fullscreen = document.getElementById('fullscreen');

  function togglePlayback() {
    if (video.paused) {
      video.play().catch((error) => {
        if (error.name !== 'AbortError') onError('This browser can’t play the preview.');
      });
    } else video.pause();
  }

  function updateTime() {
    const length = Number.isFinite(video.duration) ? video.duration : 0;
    seek.disabled = !length;
    seek.max = length;
    seek.value = video.currentTime;
    seek.style.setProperty('--played', length ? (100 * video.currentTime / length) + '%' : '0%');
    time.textContent = formatTime(Math.floor(video.currentTime));
    duration.textContent = formatTime(length);
    seek.setAttribute('aria-valuetext', time.textContent + ' of ' + duration.textContent);
  }

  function updatePlayButton() {
    play.setAttribute('aria-label', video.paused ? 'Play' : 'Pause');
    play.classList.toggle('playing', !video.paused);
  }

  play.addEventListener('click', togglePlayback);
  video.addEventListener('click', togglePlayback);
  video.addEventListener('play', updatePlayButton);
  video.addEventListener('pause', updatePlayButton);
  video.addEventListener('emptied', updatePlayButton);
  video.addEventListener('timeupdate', updateTime);
  video.addEventListener('durationchange', updateTime);
  seek.addEventListener('input', () => { video.currentTime = Number(seek.value); updateTime(); });
  mute.addEventListener('click', () => {
    video.muted = video.volume > 0 && !video.muted;
    if (!video.volume) video.volume = 1;
  });
  volume.addEventListener('input', () => {
    video.volume = Number(volume.value);
    video.muted = false;
  });
  video.addEventListener('volumechange', () => {
    volume.value = video.muted ? 0 : video.volume;
    const silent = video.muted || !video.volume;
    mute.classList.toggle('muted', silent);
    mute.setAttribute('aria-label', silent ? 'Unmute' : 'Mute');
  });

  stage.addEventListener('keydown', (event) => {
    if (player.hidden || event.target instanceof HTMLInputElement) return;
    if (event.code === 'Space' && event.target === video) {
      event.preventDefault();
      togglePlayback();
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      video.currentTime = Math.max(0, video.currentTime + (event.key === 'ArrowLeft' ? -5 : 5));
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
}
