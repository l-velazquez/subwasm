import '@fontsource-variable/dm-sans/wght.css';
import './style.css';
import { bindPlayer } from './player.js';
import sampleSrt from './sunset.en.srt?raw';
import { SAMPLE } from './sample.js';
import { FFmpeg, FFFSType } from '@ffmpeg/ffmpeg';
import engineWorkerURL from './engine-worker.js?worker&url';
import { DIRECT_OUTPUT, DISK_OUTPUT, FAILURES, failureCode } from './engine-protocol.js';
import { keepForOffline } from './offline.js';
import { DOWNLOAD_GRACE, openSession, removeAbandoned, removeFile } from './storage.js';
import { bindTheme } from './theme.js';
import { MAX_SUBTITLE_SIZE, decodeSubtitle, parseSRT, shiftCues, endsAfterZero, formatTime, serializeSRT } from './subtitles.js';
import { getTranscriptPage } from './transcript.js';
import { LANGUAGES, guessLanguage, validOffset, buildMuxArgs, convertsAudio, describeTracks, probeStreams } from './media-export.js';
import { createAudioPreview } from './audio-preview.js';
import { createProgress, expectedBytes, formatTimeLeft } from './progress.js';
import { spliceSubtitles } from './splice.js';

const sampleURL = `${import.meta.env.BASE_URL}demo/sunset.mp4`;
const sampleCues = parseSRT(sampleSrt);
const SAMPLE_ERROR = 'The sample couldn’t load. Check your connection and try again, or add your own files.';
const CORE_VERSION = '0.12.10';
const AUDIO_EXTENSIONS = ['.mp3', '.m4a', '.aac', '.wav', '.flac', '.ac3', '.eac3', '.ec3', '.dts', '.opus', '.ogg', '.oga', '.mka', '.aif', '.aiff', '.wma'];
const MEMORY_FALLBACK_LIMIT = 512 * 1024 * 1024;
const SAVE_BLOCK = 8 * 1024 * 1024;
const elements = Object.fromEntries([
  'video-input', 'track-input', 'video-dropzone', 'track-dropzone', 'video-file-state', 'track-file-state',
  'video-preview', 'audio-preview', 'audio-options', 'audio-default', 'audio-listen', 'audio-note', 'preview-stage', 'player', 'cc', 'video-details', 'preview-badge', 'preview-error',
  'caption-layer', 'caption-text', 'caption-offset', 'export-format', 'format-help', 'save-field', 'save-to', 'save-help',
  'cue-summary', 'cue-list', 'output-name', 'process-button', 'process-button-label', 'process-hint',
  'runtime-summary', 'workspace-status',
  'processing-overlay', 'processing-title', 'processing-detail', 'progress-track', 'progress-fill', 'progress-label', 'log-label', 'cancel-button',
  'result-card', 'result-title', 'completed-detail', 'download-link', 'clear-button', 'demo-button', 'demo-label', 'toast', 'toast-message', 'toast-close',
  'transcript',
  'caption-search', 'transcript-pagination', 'caption-page-status', 'caption-page-prev', 'caption-page-next',
  'offset-earlier', 'offset-later', 'offset-reset', 'offset-error',
  'track-editor', 'track-select', 'track-language', 'track-title', 'remove-track', 'existing-track-summary', 'existing-track-list',
].map((id) => [id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), document.getElementById(id)]));

const state = {
  // `selected` is the track being edited. `subtitle` supplies preview captions.
  video: null, selected: null, subtitle: null, tracks: [], sourceStreams: null, cues: [], shiftedCues: [], activeCues: '',
  settings: { format: 'mkv' },
  ffmpeg: null, engineCandidate: null, ffmpegLoading: null, ffmpegMode: null,
  storageReady: null, session: null,
  validationToken: { video: 0, track: 0 }, validating: { video: false, track: false }, previewURL: null, outputURL: null, outputBlob: null, outputName: null, outputFile: null, outputReadsSource: false, downloadedAt: 0,
  processing: false, controller: null, saving: false, demoLoading: false, demoToken: 0,
  duration: null, progress: 0, trackBytes: null, encoding: false, logLines: [], toastTimer: null,
  transcriptPage: 0, transcriptPageCount: 1,
};
const engineAssets = new WeakMap();
let player;
let audioPreview;

const subtitleTracks = () => state.tracks.filter((track) => track.kind === 'subtitle');
const audioTracks = () => state.tracks.filter((track) => track.kind === 'audio');
// Only Chromium can write to a file the person picks before it is finished.
const canSaveDirectly = () => Boolean(state.session) && typeof window.showSaveFilePicker === 'function';
const savesDirectly = () => canSaveDirectly() && elements.saveTo.value === 'direct';
const addedCounts = () => ({ subtitles: subtitleTracks().length, audio: audioTracks().length });

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** index;
  return `${value.toFixed(index === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[index]}`;
}

function extensionOf(name) { return String(name).toLowerCase().match(/(\.[a-z0-9]+)$/)?.[1] || ''; }
function basenameOf(name) { return String(name).replace(/\.[^/.]+$/, '').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'video'; }
function isAudioFile(file) { return AUDIO_EXTENSIONS.includes(extensionOf(file.name)) || file.type.startsWith('audio/'); }
function isVideoFile(file) { return file.type.startsWith('video/') || ['.mp4', '.mkv', '.mov', '.webm', '.avi', '.m4v', '.mpeg', '.mpg', '.ts'].includes(extensionOf(file.name)); }

function setStatus(message, kind = '') {
  elements.workspaceStatus.textContent = message;
  elements.workspaceStatus.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
}

function showToast(message) {
  elements.toastMessage.textContent = message;
  elements.toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { elements.toast.hidden = true; }, 9000);
}

function setSignal(id, kind, label) {
  const signal = document.getElementById(id);
  signal.className = `signal ${kind ? `is-${kind}` : ''}`;
  signal.querySelector('strong').textContent = label;
}

async function prepareStorage() {
  const hasJSPI = typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
  setSignal('signal-jspi', '', hasJSPI ? 'available · unused' : 'not required');
  setSignal('signal-worker', typeof Worker === 'function' ? '' : 'error', typeof Worker === 'function' ? 'loads on export' : 'unavailable');
  try {
    state.session = await openSession(navigator.storage, navigator.locks);
    setSignal('signal-opfs', 'ready', 'saves to disk');
    elements.runtimeSummary.textContent = 'Your video is read directly from your device. If FFmpeg is needed, the finished file is written to this browser’s private storage until you download it. Otherwise it is put together from the original as you save it. If you choose a location first, it is written straight there.';
    void clearAbandoned();
  } catch {
    state.session = null;
    setSignal('signal-opfs', 'warning', 'memory only');
    elements.runtimeSummary.textContent = 'This browser can’t write to its private storage, so exports are held in memory. Videos up to 512 MB are supported.';
  }
  elements.saveField.hidden = !canSaveDirectly();
}

async function clearAbandoned() {
  try {
    if (await removeAbandoned(state.session, navigator.locks)) setTimeout(() => { void clearAbandoned(); }, DOWNLOAD_GRACE);
  } catch { /* Try again on the next visit. */ }
}

function updateDropzone(slot) {
  const zone = elements[`${slot}Dropzone`];
  const label = zone.querySelector('strong');
  const detail = zone.querySelector('small');
  const action = zone.querySelector('.choose-link');
  if (slot === 'track') {
    const count = state.tracks.length;
    zone.classList.toggle('has-file', count > 0);
    label.textContent = count ? `${count} ${count === 1 ? 'track' : 'tracks'} added` : 'Drop tracks here or';
    detail.textContent = count ? 'All will be exported' : 'SRT subtitles or audio files';
    action.textContent = count ? 'Add more' : 'browse';
    elements.trackFileState.textContent = state.validating.track ? 'Checking files…' : '';
    return;
  }
  const record = state.video;
  zone.classList.toggle('has-file', Boolean(record));
  label.textContent = record?.originalName || 'Drop video here or';
  label.title = record?.originalName || '';
  action.textContent = record ? 'Replace' : 'browse';
  detail.textContent = record ? formatBytes(record.size) : 'MP4, MOV, MKV, WebM & more';
}

// A plain browser download keeps reading the finished file after the click.
function downloadMayBeRunning() { return Date.now() - state.downloadedAt < DOWNLOAD_GRACE; }

function discardOutputFile(name) {
  if (!name || !state.session) return;
  const { directory } = state.session;
  if (downloadMayBeRunning()) setTimeout(() => { void removeFile(directory, name); }, DOWNLOAD_GRACE);
  else void removeFile(directory, name);
}

function invalidateOutput() {
  discardOutputFile(state.outputFile);
  state.outputFile = null;
  if (state.outputURL) URL.revokeObjectURL(state.outputURL);
  state.outputURL = null;
  state.outputName = null;
  state.outputBlob = null;
  state.outputReadsSource = false;
  elements.resultCard.hidden = true;
  elements.downloadLink.removeAttribute('href');
}

function loadSourcePreview() {
  const video = elements.videoPreview;
  elements.previewError.hidden = true;
  elements.previewBadge.hidden = Boolean(state.video);
  elements.videoDetails.hidden = !state.video;
  elements.videoDetails.textContent = '';
  if (state.previewURL) URL.revokeObjectURL(state.previewURL);
  state.previewURL = state.video ? URL.createObjectURL(state.video.file) : null;
  video.poster = state.video ? '' : `${import.meta.env.BASE_URL}demo/sunset.webp`;
  video.src = state.previewURL || sampleURL;
  // Most visitors bring their own video, so the sample waits until it is played.
  // Set this after the source, or choosing a video would first load the sample.
  video.preload = state.video ? 'metadata' : 'none';
  // Before a video loads, this sets where it will start.
  video.currentTime = state.video ? 0 : SAMPLE.start;
  state.activeCues = null;
  updateCaption();
}

function updateOutputName() {
  const suffix = audioTracks().length ? 'with-audio' : 'subtitled';
  const name = `${basenameOf(state.video?.originalName || 'video')}-${suffix}.${state.settings.format}`;
  elements.outputName.hidden = !state.video;
  elements.outputName.textContent = name;
  elements.outputName.title = name;
  return name;
}

function syncControls() {
  const videoReady = Boolean(state.video);
  const tracksReady = state.tracks.length > 0;
  const editingAudio = state.selected?.kind === 'audio';
  const validTiming = elements.captionOffset.validity.valid;
  const tracksValid = state.tracks.every((track) => validOffset(track.offsetInput) && (track.kind === 'audio' || endsAfterZero(track, track.offset)));
  const ready = videoReady && tracksReady && validTiming && tracksValid && typeof Worker === 'function';
  const validating = state.validating.video || state.validating.track;
  const locked = state.processing || state.saving;
  elements.offsetError.hidden = validTiming;
  elements.captionOffset.setAttribute('aria-invalid', String(!validTiming));
  elements.offsetEarlier.disabled = locked || !tracksReady || !validTiming || Number(elements.captionOffset.value) <= -600;
  elements.offsetLater.disabled = locked || !tracksReady || !validTiming || Number(elements.captionOffset.value) >= 600;
  elements.offsetReset.disabled = locked || !tracksReady || (validTiming && Number(elements.captionOffset.value) === 0);
  for (const field of [elements.trackSelect, elements.trackLanguage, elements.trackTitle, elements.removeTrack]) field.disabled = locked || !tracksReady;
  elements.cc.disabled = locked || (Boolean(state.video) && !state.subtitle);
  elements.trackEditor.hidden = !tracksReady;
  elements.transcript.hidden = state.selected?.kind !== 'subtitle';
  elements.audioOptions.hidden = !editingAudio;
  elements.audioDefault.disabled = locked;
  elements.audioListen.disabled = locked || Boolean(state.selected?.unplayable);
  elements.audioNote.hidden = !state.selected?.unplayable;
  elements.captionSearch.disabled = state.processing;
  elements.player.hidden = state.processing || !elements.previewError.hidden;
  elements.processButton.hidden = Boolean(state.outputURL);
  elements.processButton.disabled = !ready || state.processing || state.demoLoading || state.saving || validating;
  elements.processButtonLabel.textContent = state.processing ? 'Exporting…' : validating ? 'Checking files…' : 'Export video';
  elements.processHint.textContent = state.processing ? 'Keep this tab open while your video exports.'
    : state.demoLoading ? 'You can export when the sample video finishes loading.'
    : !videoReady || !tracksReady ? 'Add a video and at least one subtitle or audio file to export.'
    : !validTiming || !tracksValid ? 'Check the timing of each track. At least one caption per subtitle track must end after time zero.'
    : 'Export all added tracks with the original video and audio.';
  elements.processHint.classList.toggle('sr-only', !videoReady || !tracksReady || (validTiming && tracksValid));
  elements.processButton.title = elements.processHint.textContent;
  elements.clearButton.hidden = state.demoLoading || (!state.video && !tracksReady && !validating);
  elements.clearButton.disabled = locked;
  elements.demoButton.hidden = !elements.clearButton.hidden;
  elements.demoButton.disabled = state.processing || state.demoLoading || state.saving;
  elements.videoInput.disabled = state.processing || state.demoLoading || state.saving;
  elements.trackInput.disabled = state.processing || state.demoLoading || state.saving || state.validating.track;
  elements.videoDropzone.setAttribute('aria-disabled', String(state.processing || state.demoLoading || state.saving));
  elements.trackDropzone.setAttribute('aria-disabled', String(elements.trackInput.disabled));
  elements.captionOffset.disabled = locked || !tracksReady;
  elements.exportFormat.disabled = locked;
  elements.saveTo.disabled = locked;
  elements.saveHelp.textContent = savesDirectly()
    ? 'The video is written straight to the file you choose, such as one on an external drive. It needs room for one copy.'
    : 'The video is ready to download when the export finishes. Adding audio or changing the format needs room for two copies on the way. For a large movie, choose a location instead.';
  elements.formatHelp.textContent = state.settings.format === 'mkv' ? 'MKV keeps every audio and subtitle format as it is. Play it in VLC or another player that lets you choose tracks.' : 'MP4 converts text subtitles to selectable timed text. Added audio such as WAV, FLAC, and Opus becomes AAC, which takes longer. Image-based subtitles need MKV. Source video and audio must be MP4-compatible.';
  elements.downloadLink.setAttribute('aria-disabled', String(state.saving));
  for (const button of elements.cueList.querySelectorAll('button')) button.disabled = state.processing || !state.video;
  elements.captionPagePrev.disabled = state.processing || state.transcriptPage === 0;
  elements.captionPageNext.disabled = state.processing || state.transcriptPage >= state.transcriptPageCount - 1;
  updateOutputName();
}

function renderTranscript() {
  state.shiftedCues = shiftCues(state.cues, state.subtitle?.offset || 0);
  let lastEnd = 0;
  state.cueEndPrefix = state.shiftedCues.map((cue) => { lastEnd = Math.max(lastEnd, cue.end); return lastEnd; });
  renderCaptionRows();
  positionCaption();
}

function renderCaptionRows() {
  state.activeCues = null;
  elements.cueList.replaceChildren();
  const result = getTranscriptPage(state.shiftedCues, elements.captionSearch.value, state.transcriptPage);
  elements.transcriptPagination.hidden = result.pageCount <= 1;
  state.transcriptPage = result.page;
  state.transcriptPageCount = result.pageCount;
  const first = result.start + 1;
  const last = result.start + result.entries.length;
  const range = first === last ? String(first) : `${first}–${last}`;
  const noun = elements.captionSearch.value.trim() ? result.total === 1 ? 'match' : 'matches' : result.total === 1 ? 'caption' : 'captions';
  elements.captionPageStatus.textContent = result.total ? `${range} of ${result.total} ${noun}` : 'No matching captions';
  if (state.cues.length) {
    elements.cueSummary.textContent = `${state.shiftedCues.length} captions · ${formatTime(state.cueEndPrefix.at(-1) || 0)}`;
    for (const { index, cue } of result.entries) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cue-button';
      button.dataset.index = index;
      button.setAttribute('aria-label', `Seek to ${formatTime(cue.start)}: ${cue.text}`);
      const time = document.createElement('time');
      time.textContent = formatTime(cue.start);
      const text = document.createElement('span');
      text.textContent = cue.text;
      button.append(time, text);
      button.addEventListener('click', () => {
        if (!state.video || state.processing) return;
        const duration = elements.videoPreview.duration;
        elements.videoPreview.currentTime = Number.isFinite(duration) ? Math.min(cue.start + .001, Math.max(0, duration - .001)) : cue.start + .001;
        updateCaption();
        elements.videoPreview.focus();
      });
      elements.cueList.append(button);
    }
    if (!result.entries.length) {
      const note = document.createElement('p');
      note.className = 'transcript-empty';
      note.textContent = !state.shiftedCues.length ? 'This adjustment moves every caption before the video starts. Try a later time.' : 'No captions match your search. Try another word or clear the search.';
      elements.cueList.append(note);
    }
  }
  updateCaption();
  syncControls();
}

function positionCaption() {
  const video = elements.videoPreview;
  const stage = elements.previewStage;
  const source = state.video ? { width: video.videoWidth, height: video.videoHeight } : SAMPLE;
  if (!source.width || !source.height) return;
  const ratio = Math.min(stage.clientWidth / source.width, stage.clientHeight / source.height);
  const width = source.width * ratio;
  const height = source.height * ratio;
  Object.assign(elements.captionLayer.style, {
    left: `${(stage.clientWidth - width) / 2}px`, top: `${(stage.clientHeight - height) / 2}px`,
    width: `${width}px`, height: `${height}px`,
    fontSize: `${Math.max(13, Math.min(height * .059, width * .065))}px`,
  });
}

function updateCaption() {
  const captionsOn = elements.cc.getAttribute('aria-pressed') === 'true';
  if (!state.video) {
    const time = elements.videoPreview.currentTime;
    const cue = sampleCues.find((cue) => cue.start <= time && cue.end > time);
    if (elements.captionText.textContent !== (cue?.text || '')) elements.captionText.textContent = cue?.text || '';
    elements.captionLayer.hidden = !cue || !captionsOn || !elements.previewError.hidden;
    return;
  }
  const time = elements.videoPreview.currentTime || 0;
  let low = 0;
  let high = state.shiftedCues.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (state.shiftedCues[mid].start <= time) low = mid + 1;
    else high = mid;
  }
  const active = [];
  for (let index = low - 1; index >= 0 && state.cueEndPrefix[index] > time; index -= 1) {
    const cue = state.shiftedCues[index];
    if (time < cue.end) active.push({ cue, index });
  }
  active.reverse();
  const key = active.map(({ index }) => index).join(',');
  if (key !== state.activeCues) {
    state.activeCues = key;
    elements.captionText.textContent = active.map(({ cue }) => cue.text).join('\n');
    for (const button of elements.cueList.querySelectorAll('.cue-button')) {
      const selected = active.some(({ index }) => String(index) === button.dataset.index);
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-current', String(selected));
    }
  }
  elements.captionLayer.hidden = !active.length || !captionsOn || !elements.previewError.hidden;
}

function markExportChanged() {
  if (elements.resultCard.hidden) return;
  invalidateOutput();
  setStatus('Tracks changed. Export again to save the updated video.');
}

function renderTrackOptions() {
  elements.trackSelect.replaceChildren(...state.tracks.map((track) => new Option(`${track.title} · ${track.kind === 'audio' ? 'audio' : `${track.cues.length} captions`}`, track.id)));
  elements.trackSelect.value = state.selected?.id || '';
  updateDropzone('track');
}

function selectTrack(track) {
  state.selected = track || null;
  if (track?.kind !== 'audio') state.subtitle = track || null;
  if (!state.tracks.includes(state.subtitle)) state.subtitle = subtitleTracks()[0] || null;
  state.cues = state.subtitle?.cues || [];
  elements.trackSelect.value = track?.id || '';
  elements.trackLanguage.value = track?.language || 'und';
  elements.trackTitle.value = track?.title || '';
  elements.captionOffset.value = track?.offsetInput ?? '0';
  elements.audioDefault.checked = Boolean(track?.isDefault);
  elements.audioListen.checked = Boolean(track) && audioPreview.track === track;
  state.transcriptPage = 0; elements.captionSearch.value = '';
  renderTranscript();
}

function listenTo(track) {
  audioPreview.set(track);
  player.replaceAudio(Boolean(track));
  elements.audioListen.checked = Boolean(track) && track === state.selected;
}

function audioUnplayable(track) {
  track.unplayable = true;
  listenTo(null);
  syncControls();
}

async function readSubtitle(file) {
  if (!file.size || file.size > MAX_SUBTITLE_SIZE) throw new Error('Choose a nonempty .srt file up to 5 MB.');
  const cues = parseSRT(decodeSubtitle(await file.arrayBuffer()));
  return { kind: 'subtitle', cues, lastEnd: cues.reduce((end, cue) => Math.max(end, cue.end), 0) };
}

async function readAudio(file) {
  if (!file.size) throw new Error('This audio file is empty.');
  await assertReadable(file);
  return { kind: 'audio', file, isDefault: false, unplayable: false };
}

async function addTracks(files) {
  if (!files.length || state.processing || state.saving || state.validating.track) return;
  const token = ++state.validationToken.track;
  state.validating.track = true;
  updateDropzone('track'); syncControls();
  let lastTrack;
  const errors = [];
  try {
    for (const file of files) {
      try {
        const subtitle = extensionOf(file.name) === '.srt';
        if (!subtitle && !isAudioFile(file)) throw new Error('Choose an .srt subtitle or an audio file such as MP3, M4A, or WAV.');
        const content = await (subtitle ? readSubtitle(file) : readAudio(file));
        if (state.validationToken.track !== token) return;
        const track = { id: crypto.randomUUID(), originalName: file.name, offset: 0, offsetInput: '0', language: guessLanguage(file.name), title: basenameOf(file.name).slice(0, 80), ...content };
        state.tracks.push(track);
        lastTrack = track;
      } catch (error) { errors.push(`${file.name}: ${error.message}`); }
    }
    if (state.validationToken.track !== token) return;
    if (lastTrack) {
      markExportChanged();
      if (lastTrack.kind === 'audio') listenTo(lastTrack);
      renderTrackOptions(); selectTrack(lastTrack);
    }
    if (errors.length) { showToast(errors.join(' ')); setStatus(errors.join(' '), 'error'); }
    else setStatus(`${describeTracks(addedCounts())} ready. Choose a language for each track.`);
  } finally {
    if (state.validationToken.track === token) { state.validating.track = false; updateDropzone('track'); syncControls(); }
  }
}

// Browsers refuse to read a file that changed on disk after it was chosen.
async function isReadable(file) {
  try { await file.slice(0, 1).arrayBuffer(); return true; }
  catch { return false; }
}

async function assertReadable(file) {
  if (!await isReadable(file)) throw new Error(`Could not read ${file.name}. It may have been moved, renamed, or changed. Choose it again.`);
}

async function selectFile(slot, file) {
  if (slot === 'track') return addTracks(file ? [file] : []);
  if (!file || state.processing || state.saving) return;
  if (!file.size || !isVideoFile(file)) {
    const message = !file.size ? 'This file is empty. Choose a file with content.' : 'Choose an MP4, MOV, MKV, WebM, AVI, M4V, MPEG, or TS video.';
    showToast(message); setStatus(message, 'error'); return;
  }
  const validationToken = ++state.validationToken[slot];
  state.validating[slot] = true;
  syncControls();
  try {
    await state.storageReady;
    if (state.validationToken[slot] !== validationToken || state.processing || state.saving) return;
    if (!state.session && file.size > MEMORY_FALLBACK_LIMIT) throw new Error('This browser can’t save large exports to disk. Choose a video smaller than 512 MB, or leave private browsing and try again.');
    // Dropped folders and files that cannot be opened fail here, not mid-export.
    await assertReadable(file);
    if (state.validationToken[slot] !== validationToken || state.processing || state.saving) return;
  } catch (error) {
    if (state.validationToken[slot] !== validationToken) return;
    showToast(error.message); setStatus(error.message, 'error'); return;
  } finally {
    if (state.validationToken[slot] === validationToken) { state.validating[slot] = false; syncControls(); }
  }
  // FFmpeg reads the chosen file in place, so the video is never copied.
  state.video = { file, originalName: file.name, size: file.size, storageName: `video${extensionOf(file.name)}` };
  invalidateOutput();
  state.sourceStreams = null;
  renderExistingTracks();
  loadSourcePreview();
  updateDropzone('video');
  syncControls();
  setStatus(state.tracks.length ? 'Files are ready. Check each track, then export.' : `${file.name} is ready. Add subtitles or audio to continue.`);
}

function bindDropzone(slot) {
  const zone = elements[`${slot}Dropzone`];
  const input = elements[`${slot}Input`];
  input.addEventListener('change', () => { const files = Array.from(input.files || []); input.value = ''; void (slot === 'track' ? addTracks(files) : selectFile(slot, files[0])); });
  for (const name of ['dragenter', 'dragover', 'dragleave', 'drop']) {
    zone.addEventListener(name, (event) => {
      event.preventDefault(); event.stopPropagation();
      zone.classList.toggle('is-dragover', !state.processing && !state.demoLoading && !state.saving && ['dragenter', 'dragover'].includes(name));
      if (name === 'drop' && !input.disabled) {
        const files = Array.from(event.dataTransfer?.files || []);
        void (slot === 'track' ? addTracks(files) : selectFile(slot, files[0]));
      }
    });
  }
}

function terminateEngine(ffmpeg) {
  if (!ffmpeg) return;
  ffmpeg.terminate();
  for (const url of engineAssets.get(ffmpeg) || []) URL.revokeObjectURL(url);
  engineAssets.delete(ffmpeg);
}

async function createEngine(useThreads, signal) {
  const ffmpeg = new FFmpeg();
  const urls = [];
  engineAssets.set(ffmpeg, urls);
  state.engineCandidate = ffmpeg;
  const base = `https://cdn.jsdelivr.net/npm/${useThreads ? '@ffmpeg/core-mt' : '@ffmpeg/core'}@${CORE_VERSION}/dist/esm`;
  const config = { classWorkerURL: engineWorkerURL, coreURL: `${base}/ffmpeg-core.js`, wasmURL: `${base}/ffmpeg-core.wasm` };
  let timer;
  try {
    if (useThreads) {
      const response = await fetch(`${base}/ffmpeg-core.worker.js`, { signal });
      if (!response.ok) throw new Error('Could not download the FFmpeg worker.');
      config.workerURL = URL.createObjectURL(new Blob([await response.text()], { type: 'text/javascript' }));
      urls.push(config.workerURL);
    }
    signal.throwIfAborted();
    ffmpeg.on('log', ({ message }) => {
      if (!state.processing || signal.aborted || !state.encoding) return;
      state.logLines.push(message);
      if (state.logLines.length > 80) state.logLines.shift();
      const match = message.match(/time=(\d+):(\d+):(\d+(?:[.,]\d+)?)/);
      if (match && state.duration && !state.trackBytes) setProgress(Math.min(.95, (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3].replace(',', '.'))) / state.duration * .95));
    });
    ffmpeg.on('progress', ({ progress, time, written }) => {
      if (!state.processing || !state.encoding) return;
      // FFmpeg's own time follows whichever track is furthest ahead, and a
      // sparse subtitle track runs far ahead of the video. Count bytes instead.
      if (state.trackBytes) { if (written) state.trackBytes(written); }
      else if (state.duration && Number.isFinite(time)) setProgress(Math.min(.95, time / 1_000_000 / state.duration * .95));
      else if (Number.isFinite(progress)) setProgress(Math.min(.95, Math.max(0, progress) * .95));
    });
    await Promise.race([
      ffmpeg.load(config, { signal }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The engine download timed out. Check your connection and try again.')), 120_000); }),
    ]);
    signal.throwIfAborted();
    // Some embedded browsers can initialize the pthread core but fail when
    // the first command actually starts. Exercise it before choosing a core.
    // Not with -version: it leaves the engine sending every log line, whatever
    // the level, until the worker ends. -L only prints the license.
    if (await ffmpeg.exec(['-L']) !== 0) throw new Error('The FFmpeg engine did not pass its startup check.');
    signal.throwIfAborted();
    return ffmpeg;
  } catch (error) {
    terminateEngine(ffmpeg);
    throw error;
  } finally {
    clearTimeout(timer);
    if (state.engineCandidate === ffmpeg) state.engineCandidate = null;
  }
}

async function ensureEngine(signal) {
  if (state.ffmpeg?.loaded) return state.ffmpeg;
  const canThread = window.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined';
  state.ffmpegLoading = (async () => {
    setSignal('signal-worker', '', 'downloading');
    try {
      state.ffmpeg = await createEngine(canThread, signal);
      state.ffmpegMode = canThread ? 'multi-thread' : 'single-thread';
    } catch (error) {
      if (!canThread || signal.aborted) throw error;
      elements.processingDetail.textContent = 'Starting the compatible single-thread engine…';
      state.ffmpeg = await createEngine(false, signal);
      state.ffmpegMode = 'single-thread';
    }
    setSignal('signal-worker', 'ready', state.ffmpegMode);
    return state.ffmpeg;
  })();
  try { return await state.ffmpegLoading; }
  finally { state.ffmpegLoading = null; }
}

async function mountSources(ffmpeg) {
  const video = state.video;
  const videoPath = `/media/${video.storageName}`;
  const sources = [{ name: video.storageName, data: video.file }];
  const audio = audioTracks().map((track, index) => {
    const name = `audio-${index}${extensionOf(track.originalName)}`;
    sources.push({ name, data: track.file });
    return { ...track, path: `/media/${name}` };
  });
  try { await ffmpeg.createDir('/media'); } catch { /* Directory exists. */ }
  let mounted = false;
  try {
    // WORKERFS reads the original files in chunks under these virtual names.
    mounted = await ffmpeg.mount(FFFSType.WORKERFS, { blobs: sources }, '/media');
  } catch { /* Use the bounded memory fallback below. */ }
  try {
    if (!mounted) {
      if (exportSize() > MEMORY_FALLBACK_LIMIT) throw new Error('The engine could not read this large video from disk. Try a smaller source or another Chromium browser.');
      for (const { name, data } of sources) await ffmpeg.writeFile(`/media/${name}`, new Uint8Array(await data.arrayBuffer()));
    }
    for (const [index, track] of subtitleTracks().entries()) {
      await ffmpeg.writeFile(`/subtitle-${index}.srt`, new TextEncoder().encode(serializeSRT(track.cues, track.offset)));
    }
    return { videoPath, audio, mounted, paths: sources.map(({ name }) => `/media/${name}`) };
  } catch (error) {
    await cleanupEngineFiles(ffmpeg, { mounted, paths: sources.map(({ name }) => `/media/${name}`) });
    throw error;
  }
}

function exportSize() { return audioTracks().reduce((total, track) => total + track.file.size, state.video.size); }

// Prefer writing to disk. Small exports can fall back to browser memory.
async function openOutput(ffmpeg, path, destination) {
  if (destination) return openDestination(ffmpeg, path, destination);
  const size = exportSize();
  let roomy = true;
  if (state.session) {
    const { directory } = state.session;
    const name = `output-${crypto.randomUUID()}`;
    try {
      const handle = await directory.getFileHandle(name, { create: true });
      await ffmpeg.mount(DISK_OUTPUT, { handle, size }, path);
      return { path, name, handle };
    } catch (error) {
      roomy = !String(error).includes('QuotaExceededError');
      await removeFile(directory, name);
    }
  }
  if (size > MEMORY_FALLBACK_LIMIT) {
    throw new Error(roomy ? 'This browser can’t save large exports to disk. Try a video smaller than 512 MB or another browser.'
      : `There isn’t enough browser storage for this export. Free about ${formatBytes(size)} of disk space${canSaveDirectly() ? ', or set “Save to” to a location you choose' : ''}, then try again.`);
  }
  return { path };
}

async function openDestination(ffmpeg, path, destination) {
  const { directory } = state.session;
  const name = `control-${crypto.randomUUID()}`;
  try {
    const control = await directory.getFileHandle(name, { create: true });
    await ffmpeg.mount(DIRECT_OUTPUT, { destination: destination.handle, control }, path);
    return { path, name, destination };
  } catch (cause) {
    await removeFile(directory, name);
    throw new Error('This browser can’t save straight to that location. Choose another, or set “Save to” to “Download when ready”.', { cause });
  }
}

// Asks where to save before the export starts, while the click still counts.
async function pickDestination(outputName) {
  const { format } = state.settings;
  state.saving = true;
  syncControls();
  try {
    const handle = await window.showSaveFilePicker({ suggestedName: outputName, types: [{ description: 'Video', accept: { [mediaType(format)]: [`.${format}`] } }] });
    const { size, lastModified } = await handle.getFile();
    return { handle, size, lastModified };
  } finally { state.saving = false; syncControls(); }
}

// Remove an unfinished file, but never one this export has not changed.
async function discardDestination({ handle, size, lastModified }) {
  try {
    const file = await handle.getFile();
    if (file.size && file.size === size && file.lastModified === lastModified) return;
    await removeFile({ removeEntry: () => handle.remove() }, handle.name);
  } catch { /* It was moved, or its drive was disconnected. */ }
}

function mediaType(format) { return format === 'mkv' ? 'video/x-matroska' : 'video/mp4'; }

// A directly saved file has to be closed before anything can read it back.
async function verifySaved(ffmpeg, output, format) {
  await ffmpeg.unmount(output.path);
  const file = await output.destination.handle.getFile();
  const name = `saved.${format}`;
  try { await ffmpeg.createDir('/saved'); } catch { /* Directory exists. */ }
  if (!await ffmpeg.mount(FFFSType.WORKERFS, { blobs: [{ name, data: file }] }, '/saved')) throw new Error('The saved file could not be checked.');
  try {
    const { streams } = await probeStreams(ffmpeg, `/saved/${name}`, ['-show_entries', 'stream=index,codec_type']);
    return { file, counts: verifyTracks(streams) };
  }
  finally { await ffmpeg.unmount('/saved'); }
}

async function readOutput(ffmpeg, output, type) {
  if (!output.handle) return new Blob([await ffmpeg.readFile(output.path)], { type });
  await ffmpeg.unmount(output.path);
  const file = await output.handle.getFile();
  return file.slice(0, file.size, type);
}

function explainExportError(error) {
  const message = error?.message || String(error || '');
  if (/chosen location/.test(message)) return message.includes('ran out of space')
    ? 'The location you chose ran out of space. Free some space or choose another location, then export again.'
    : 'The location you chose stopped accepting data. Check that the drive is connected, then export again.';
  if (message.includes('QuotaExceededError')) return 'The browser ran out of storage while saving your video. Free some disk space, then export again.';
  if (/Disk(Write|Read)Error/.test(message)) return 'The browser could not save your video to its storage. Check your free disk space, then export again.';
  if (/NotReadableError|NotFoundError/.test(message)) return 'One of your files can no longer be read. It may have been moved, renamed, or changed. Choose it again.';
  return message || 'The export stopped. Try again.';
}

async function inspectSource(ffmpeg, videoPath) {
  const info = await probeStreams(ffmpeg, videoPath, ['-show_streams', '-show_format']);
  if (!info.streams.some((stream) => stream.codec_type === 'video')) throw new Error('This file has no readable video stream.');
  state.sourceStreams = info.streams;
  renderExistingTracks();
  const duration = Number(info.format?.duration);
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

// Read what each added audio file contains before copying or converting it.
async function inspectAudio(ffmpeg, audio) {
  for (const track of audio) {
    let info;
    try { info = await probeStreams(ffmpeg, track.path, ['-select_streams', 'a:0', '-show_streams', '-show_format']); }
    catch (cause) { throw new Error(`Could not read audio from ${track.originalName}. Try another file.`, { cause }); }
    const [stream] = info.streams;
    if (!stream) throw new Error(`${track.originalName} has no audio in it. Choose another file.`);
    const duration = Number(info.format?.duration);
    if (duration > 0 && track.offset <= -duration) throw new Error(`The sync offset moves all of ${track.title} before the video starts. Choose a later time.`);
    track.codec = stream.codec_name;
    track.channels = stream.channels;
    track.duration = duration;
  }
}

function countStreams(streams) {
  const count = (type) => streams.filter((stream) => stream.codec_type === type).length;
  return { subtitles: count('subtitle'), audio: count('audio') };
}

function verifyTracks(streams) {
  const [actual, original, added] = [countStreams(streams), countStreams(state.sourceStreams), addedCounts()];
  const expected = { subtitles: original.subtitles + added.subtitles, audio: original.audio + added.audio };
  if (actual.subtitles !== expected.subtitles || actual.audio !== expected.audio) throw new Error('The finished file did not contain every expected track. Export stopped to avoid losing one.');
  return actual;
}

function renderExistingTracks() {
  const existing = state.sourceStreams?.filter((stream) => ['audio', 'subtitle'].includes(stream.codec_type));
  elements.existingTrackSummary.textContent = !existing ? 'Existing tracks are checked and kept on export.'
    : existing.length ? `Kept from the original: ${describeTracks(countStreams(existing))}.`
    : 'No audio or subtitle tracks found in the original video.';
  elements.existingTrackList.hidden = !existing?.length;
  elements.existingTrackList.replaceChildren(...(existing || []).map((stream) => {
    const row = document.createElement('li');
    row.textContent = `${stream.tags?.title || (stream.codec_type === 'audio' ? 'Audio' : 'Subtitles')} · ${stream.tags?.language || 'unspecified'} · ${stream.codec_name}`;
    return row;
  }));
}

function setProgress(value, reset = false) {
  state.progress = reset ? 0 : Math.max(state.progress, Math.min(1, value));
  const percent = Math.floor(state.progress * 100);
  elements.progressFill.style.width = `${percent}%`;
  elements.progressLabel.textContent = `${percent}%`;
  elements.progressTrack.setAttribute('aria-valuenow', percent);
}

// Fill the bar from bytes written, and show the speed and time left.
function countBytes(total) {
  const measure = createProgress(total);
  return (written) => {
    const { fraction, speed, secondsLeft } = measure(written, performance.now());
    setProgress(fraction * .95);
    if (speed) elements.logLabel.textContent = `${formatBytes(speed)}/s${secondsLeft === null ? '' : ` · ${formatTimeLeft(secondsLeft)}`}`;
  };
}

async function cleanupEngineFiles(ffmpeg, mount) {
  if (!ffmpeg?.loaded) return;
  if (mount?.mounted) { try { await ffmpeg.unmount('/media'); } catch { /* Mount was removed. */ } }
  for (const path of ['/output.mp4', '/output.mkv', ...subtitleTracks().map((_, index) => `/subtitle-${index}.srt`), ...(mount && !mount.mounted ? mount.paths : [])]) {
    try { await ffmpeg.deleteFile(path); } catch { /* File was not created. */ }
  }
}

function showResult(blob, outputName, counts) {
  state.outputBlob = blob;
  state.outputURL = URL.createObjectURL(blob);
  state.outputName = outputName;
  elements.downloadLink.href = state.outputURL;
  elements.downloadLink.download = outputName;
  elements.downloadLink.textContent = 'Download ↓';
  elements.downloadLink.hidden = false;
  elements.resultTitle.textContent = 'Your video is ready';
  elements.completedDetail.textContent = `${formatBytes(blob.size)} with ${describeTracks(counts)}.`;
  elements.resultCard.hidden = false;
  setProgress(1);
  setStatus(`${outputName} is ready. Download it, then choose audio and subtitles in your player.`, 'success');
}

function showSaved(size, outputName, counts) {
  elements.downloadLink.hidden = true;
  elements.resultTitle.textContent = 'Your video is saved';
  elements.completedDetail.textContent = `${outputName} · ${formatBytes(size)} with ${describeTracks(counts)}.`;
  elements.resultCard.hidden = false;
  setProgress(1);
  setStatus(`${outputName} is saved. Choose audio and subtitles in your player.`, 'success');
}

// Copies a result made without FFmpeg to the chosen file.
async function saveBlob(blob, { handle }, signal) {
  let writable;
  try {
    writable = await handle.createWritable();
    state.trackBytes = countBytes(blob.size);
    for (let at = 0; at < blob.size; at += SAVE_BLOCK) {
      signal.throwIfAborted();
      await writable.write(blob.slice(at, at + SAVE_BLOCK));
      state.trackBytes(Math.min(blob.size, at + SAVE_BLOCK));
    }
    signal.throwIfAborted();
    elements.processingTitle.textContent = 'Finishing your video';
    elements.logLabel.textContent = 'Saving';
    await writable.close();
  } catch (error) {
    if (writable) { try { await writable.abort(); } catch { /* Stream is already closed. */ } }
    signal.throwIfAborted();
    // The original is read while saving, so it may be the one that failed.
    if (!await isReadable(state.video.file)) throw error;
    const [name, message] = FAILURES[failureCode(error)];
    throw new DOMException(message, name);
  }
}

// Subtitles alone can often be added without FFmpeg. Returns false when they
// can’t, so the export continues the usual way.
async function exportWithoutEngine(outputName, signal, destination) {
  if (audioTracks().length) return false;
  const tracks = subtitleTracks().map(({ cues, offset, language, title }) => ({ cues: shiftCues(cues, offset), language, title }));
  const result = await spliceSubtitles({ file: state.video.file, tracks, format: state.settings.format, signal, onProgress: (value) => { if (!destination) setProgress(value * .95); } });
  signal.throwIfAborted();
  if (!result) { setProgress(0, true); return false; }
  state.sourceStreams = result.sourceStreams;
  const counts = verifyTracks(result.streams);
  renderExistingTracks();
  if (destination) {
    elements.processingTitle.textContent = 'Saving your video';
    elements.processingDetail.textContent = 'Copying your video and audio without re-encoding.';
    setStatus('Saving to the location you chose. Keep this tab open.');
    await saveBlob(result.blob, destination, signal);
    signal.throwIfAborted();
    showSaved(result.blob.size, outputName, counts);
    return true;
  }
  showResult(result.blob, outputName, counts);
  state.outputReadsSource = true;
  return true;
}

async function processVideo() {
  if (elements.processButton.disabled || state.processing) return;
  let outputName = updateOutputName();
  let destination = null;
  if (savesDirectly()) {
    try { destination = await pickDestination(outputName); }
    catch (error) {
      if (error.name !== 'AbortError') showToast('That location can’t be used. Choose another one.');
      return;
    }
    outputName = destination.handle.name;
  }
  state.controller = new AbortController();
  const { signal } = state.controller;
  state.processing = true; state.encoding = false; state.duration = null; state.logLines = [];
  elements.videoPreview.pause();
  invalidateOutput();
  elements.processingOverlay.hidden = false;
  elements.cancelButton.focus();
  elements.processingTitle.textContent = 'Preparing your tracks';
  elements.processingDetail.textContent = 'Checking what is in your video.';
  elements.logLabel.textContent = 'Preparing';
  elements.cancelButton.disabled = false;
  setProgress(0, true); syncControls();
  setStatus('Preparing your export. Keep this tab open.');
  let ffmpeg;
  let mount;
  let output;
  let succeeded = false;
  try {
    for (const { file } of [state.video, ...audioTracks()]) await assertReadable(file);
    succeeded = await exportWithoutEngine(outputName, signal, destination);
    if (succeeded) return;
    elements.processingTitle.textContent = 'Starting your local engine';
    elements.processingDetail.textContent = 'The engine is downloaded once per visit. Your files stay on your device.';
    setStatus('Loading the engine on your device…');
    ffmpeg = await ensureEngine(signal);
    signal.throwIfAborted();
    elements.processingTitle.textContent = 'Preparing your tracks';
    elements.processingDetail.textContent = 'Checking existing tracks and applying each new track’s timing.';
    mount = await mountSources(ffmpeg);
    signal.throwIfAborted();
    state.duration = await inspectSource(ffmpeg, mount.videoPath);
    signal.throwIfAborted();
    await inspectAudio(ffmpeg, mount.audio);
    signal.throwIfAborted();
    elements.processingTitle.textContent = 'Adding your tracks';
    const { format } = state.settings;
    elements.processingDetail.textContent = mount.audio.some((track) => convertsAudio(track.codec, format))
      ? 'Converting added audio to AAC for MP4. A full movie can take a few minutes.'
      : 'Copying your video and audio without re-encoding.';
    elements.logLabel.textContent = state.ffmpegMode;
    output = await openOutput(ffmpeg, `/output.${format}`, destination);
    signal.throwIfAborted();
    // Files saved directly cannot be read back, which `faststart` has to do.
    const faststart = !destination;
    state.trackBytes = output.name ? countBytes(expectedBytes({ videoSize: state.video.size, audio: mount.audio, format, faststart: faststart && format === 'mp4' })) : null;
    state.encoding = true;
    setStatus('Adding your tracks on your device. Keep this tab open.');
    const code = await ffmpeg.exec(buildMuxArgs({ videoPath: mount.videoPath, tracks: subtitleTracks(), audio: mount.audio, sourceStreams: state.sourceStreams, format, faststart }));
    state.encoding = false;
    signal.throwIfAborted();
    if (code !== 0) throw new Error('The container could not keep these source codecs. Try MKV for broader compatibility, or another source video. No tracks were deliberately dropped.');
    elements.processingTitle.textContent = 'Finishing your video';
    elements.processingDetail.textContent = 'Checking that every track is in the finished video.';
    elements.logLabel.textContent = `Finalizing ${state.settings.format.toUpperCase()}`;
    setProgress(.97);
    if (destination) {
      const { file, counts } = await verifySaved(ffmpeg, output, format);
      signal.throwIfAborted();
      showSaved(file.size, outputName, counts);
      succeeded = true;
      return;
    }
    const { streams } = await probeStreams(ffmpeg, output.path, ['-show_entries', 'stream=index,codec_type']);
    signal.throwIfAborted();
    const counts = verifyTracks(streams);
    const blob = await readOutput(ffmpeg, output, mediaType(format));
    signal.throwIfAborted();
    if (!blob.size) throw new Error('The export was empty. Try another source video.');
    showResult(blob, outputName, counts);
    state.outputFile = output.name || null;
    succeeded = true;
  } catch (error) {
    if (signal.aborted) setStatus('Export cancelled. Your files and track settings are ready to try again.');
    else {
      const message = explainExportError(error);
      showToast(message); setStatus(message, 'error');
      setSignal('signal-worker', 'error', 'retry available');
      console.error('Local export failed:', error, state.logLines.slice(-8));
    }
    terminateEngine(state.ffmpeg);
    state.ffmpeg = null;
  } finally {
    state.encoding = false;
    state.trackBytes = null;
    await cleanupEngineFiles(ffmpeg, mount);
    if (!succeeded && destination) await discardDestination(destination);
    if ((!succeeded || destination) && output?.name) void removeFile(state.session.directory, output.name);
    state.processing = false;
    state.controller = null;
    elements.processingOverlay.hidden = true;
    syncControls();
    updateCaption();
    if (succeeded && !destination) elements.downloadLink.focus();
    else elements.processButton.focus();
  }
}

function cancelExport() {
  if (!state.processing || state.saving) return;
  elements.cancelButton.disabled = true;
  state.controller?.abort();
  terminateEngine(state.engineCandidate);
  terminateEngine(state.ffmpeg);
  state.ffmpeg = null;
  setSignal('signal-worker', '', 'loads on export');
}

// Some results read the original video while they are saved, so it must still
// be there. Says what happened and returns false when it is not.
async function resultIsReadable() {
  if (!state.outputReadsSource || await isReadable(state.video.file)) return true;
  const message = `Could not save the video, because ${state.video.originalName} was moved, renamed, or changed after the export. Choose it again, then export.`;
  invalidateOutput();
  showToast(message); setStatus(message, 'error');
  return false;
}

function requestDownload(url, name) {
  const link = document.createElement('a');
  link.href = url; link.download = name; link.click();
  state.downloadedAt = Date.now();
}

async function saveOutput(event) {
  if (!state.outputURL || state.saving) { event.preventDefault(); return; }
  const canPick = typeof window.showSaveFilePicker === 'function';
  if (!canPick && !state.outputReadsSource) { state.downloadedAt = Date.now(); return; }
  event.preventDefault();
  state.saving = true;
  syncControls();
  const url = state.outputURL;
  const blob = state.outputBlob;
  const outputName = state.outputName;
  let writable;
  try {
    if (!await resultIsReadable()) return;
    if (!canPick) { requestDownload(url, outputName); return; }
    const destination = await window.showSaveFilePicker({ suggestedName: outputName, types: [{ description: 'Video', accept: { [blob.type]: [`.${state.settings.format}`] } }] });
    if (!await resultIsReadable()) return;
    writable = await destination.createWritable();
    await writable.write(blob);
    await writable.close();
    if (state.outputReadsSource && !await isReadable(state.video.file)) {
      // They saved over the original, so this result has nothing left to read.
      invalidateOutput();
      setStatus(`Saved ${outputName} over the original video. Choose the video again to make another export.`, 'success');
    } else setStatus(`Saved ${outputName} to your chosen location.`, 'success');
  } catch (error) {
    // Aborting leaves the destination as it was.
    if (writable) { try { await writable.abort(); } catch { /* Stream is already closed. */ } }
    if (error.name !== 'AbortError' && await resultIsReadable()) {
      // Keep the finished artifact available if a direct save is denied.
      requestDownload(url, outputName);
      setStatus('Direct save was unavailable. A browser download was requested; your export remains available.', 'success');
    }
  } finally { state.saving = false; syncControls(); }
}

function clearFiles() {
  if (state.processing || state.saving) return;
  state.demoToken += 1;
  state.demoLoading = false;
  elements.demoLabel.textContent = 'Try a sample';
  state.validationToken.video += 1;
  state.validationToken.track += 1;
  state.validating.video = false; state.validating.track = false;
  listenTo(null);
  state.video = null; state.selected = null; state.subtitle = null; state.cues = []; state.tracks = []; state.sourceStreams = null;
  state.transcriptPage = 0; elements.captionSearch.value = '';
  terminateEngine(state.ffmpeg); state.ffmpeg = null;
  setSignal('signal-worker', '', 'loads on export');
  elements.captionOffset.value = '0'; elements.exportFormat.value = 'mkv'; elements.cc.setAttribute('aria-pressed', 'true');
  state.settings = { format: 'mkv' };
  renderTrackOptions(); selectTrack(null); renderExistingTracks();
  invalidateOutput();
  updateDropzone('video'); updateDropzone('track');
  loadSourcePreview(); renderTranscript();
  elements.toast.hidden = true;
  setStatus('Everything happens on your device. Add your files when you’re ready.');
}

async function loadDemo() {
  if (state.processing || state.demoLoading || state.saving) return;
  const keyboard = elements.demoButton.matches(':focus-visible');
  const token = ++state.demoToken;
  state.demoLoading = true;
  elements.demoLabel.textContent = 'Loading sample…';
  elements.toast.hidden = true;
  syncControls();
  try {
    // The captions come with the page, so they can be explored while the video downloads.
    await selectFile('track', new File([sampleSrt], 'English.srt', { type: 'application/x-subrip' }));
    if (state.demoToken !== token) return;
    setStatus('The captions are ready. The sample video is still loading.');
    if (keyboard) elements.trackSelect.focus({ preventScroll: true });
    document.getElementById('workbench').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    const blob = await downloadSample();
    if (state.demoToken !== token) return;
    const start = elements.videoPreview.currentTime;
    await selectFile('video', new File([blob], 'sunset.mp4', { type: 'video/mp4' }));
    if (state.demoToken !== token) return;
    elements.videoPreview.currentTime = start;
    setStatus('Sample loaded. Select a caption to preview it, or export the eight-second video.');
  } catch (error) {
    if (state.demoToken !== token) return;
    // Without its video the sample is no use. Remove it so it can be tried again.
    state.tracks = [];
    renderTrackOptions(); selectTrack(null);
    showToast(error.message); setStatus(error.message, 'error');
  } finally {
    if (state.demoToken === token) {
      state.demoLoading = false;
      elements.demoLabel.textContent = 'Try a sample';
      syncControls();
      // Keyboard focus may have been in the editor that just closed.
      if (keyboard && !state.video && !document.activeElement?.offsetParent) elements.demoButton.focus({ preventScroll: true });
    }
  }
}

async function downloadSample() {
  try {
    const response = await fetch(sampleURL);
    if (response.ok) {
      const blob = await response.blob();
      // Some servers end a broken download as if it were complete.
      if (blob.size === SAMPLE.size) return blob;
    }
  } catch { /* The connection failed before or during the download. */ }
  throw new Error(SAMPLE_ERROR);
}

function updateSettings() {
  if (state.processing || state.saving) return;
  markExportChanged();
  state.settings.format = elements.exportFormat.value;
  const track = state.selected;
  const previewOffset = state.subtitle?.offset;
  if (track) {
    track.language = elements.trackLanguage.value;
    track.title = elements.trackTitle.value.trim() || basenameOf(track.originalName);
    track.offsetInput = elements.captionOffset.value;
    if (elements.captionOffset.validity.valid) track.offset = Number(elements.captionOffset.value);
    if (track.kind === 'audio') {
      // A video starts with one audio track, so only one can be the default.
      if (elements.audioDefault.checked) for (const other of audioTracks()) other.isDefault = false;
      track.isDefault = elements.audioDefault.checked;
      audioPreview.sync(true);
    }
    renderTrackOptions();
  }
  // Only a new offset changes the captions; other settings leave the list as it is.
  if (state.subtitle?.offset !== previewOffset) renderTranscript();
  else syncControls();
}

function bindEvents() {
  player = bindPlayer(elements, () => state.video ? elements.videoPreview.duration : SAMPLE.duration,
    () => showToast(state.video ? 'This browser can’t play the preview.' : SAMPLE_ERROR));
  audioPreview = createAudioPreview(elements.videoPreview, elements.audioPreview, audioUnplayable);
  bindTheme();
  document.getElementById('how-button').addEventListener('click', () => document.getElementById('help-dialog').showModal());
  document.getElementById('runtime-button').addEventListener('click', () => document.getElementById('runtime-dialog').showModal());
  bindDropzone('video'); bindDropzone('track');
  elements.processButton.addEventListener('click', () => { void processVideo(); });
  elements.clearButton.addEventListener('click', () => {
    clearFiles();
    elements.demoButton.focus({ preventScroll: true });
  });
  elements.demoButton.addEventListener('click', () => { void loadDemo(); });
  elements.saveTo.addEventListener('change', syncControls);
  elements.captionSearch.addEventListener('input', () => { state.transcriptPage = 0; renderCaptionRows(); });
  for (const [button, direction] of [[elements.captionPagePrev, -1], [elements.captionPageNext, 1]]) {
    button.addEventListener('click', () => {
      state.transcriptPage += direction;
      renderCaptionRows();
      elements.cueList.scrollTop = 0;
      // A disabled pagination button should not strand keyboard focus.
      if (button.disabled) (direction > 0 ? elements.captionPagePrev : elements.captionPageNext).focus();
    });
  }
  for (const [button, delta] of [[elements.offsetEarlier, -.5], [elements.offsetLater, .5], [elements.offsetReset, 0]]) {
    button.addEventListener('click', () => {
      const value = delta === 0 ? 0 : Number(elements.captionOffset.value) + delta;
      elements.captionOffset.value = String(Math.round(Math.max(-600, Math.min(600, value)) * 10) / 10);
      updateSettings();
    });
  }
  elements.cancelButton.addEventListener('click', cancelExport);
  elements.downloadLink.addEventListener('click', saveOutput);
  elements.toastClose.addEventListener('click', () => { elements.toast.hidden = true; });
  for (const field of [elements.trackLanguage, elements.trackTitle, elements.captionOffset, elements.exportFormat, elements.audioDefault]) field.addEventListener('input', updateSettings);
  elements.audioListen.addEventListener('input', () => listenTo(elements.audioListen.checked ? state.selected : null));
  elements.trackSelect.addEventListener('change', () => selectTrack(state.tracks.find((track) => track.id === elements.trackSelect.value)));
  elements.cc.addEventListener('click', () => {
    elements.cc.setAttribute('aria-pressed', String(elements.cc.getAttribute('aria-pressed') !== 'true'));
    updateCaption();
  });
  elements.removeTrack.addEventListener('click', () => {
    if (state.processing || state.saving) return;
    const index = state.tracks.indexOf(state.selected);
    const [removed] = state.tracks.splice(index, 1);
    if (audioPreview.track === removed) listenTo(null);
    markExportChanged();
    state.selected = state.tracks[Math.min(index, state.tracks.length - 1)] || null;
    renderTrackOptions(); selectTrack(state.selected);
  });
  elements.videoPreview.addEventListener('timeupdate', updateCaption);
  elements.videoPreview.addEventListener('seeked', updateCaption);
  elements.videoPreview.addEventListener('loadedmetadata', () => {
    elements.previewError.hidden = true;
    const video = elements.videoPreview;
    elements.videoDetails.textContent = `${video.videoWidth} × ${video.videoHeight} · ${formatTime(video.duration)}`;
    updateCaption();
    positionCaption();
  });
  elements.videoPreview.addEventListener('error', () => {
    // A failed sample goes back to its poster, ready to be played again.
    if (!state.video) { loadSourcePreview(); showToast(SAMPLE_ERROR); return; }
    elements.previewError.hidden = false;
    elements.player.hidden = true;
    updateCaption();
  });
  new ResizeObserver(positionCaption).observe(elements.previewStage);
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => event.preventDefault());
  window.addEventListener('beforeunload', (event) => {
    if (state.processing || state.saving) { event.preventDefault(); event.returnValue = ''; }
  });
  window.addEventListener('pagehide', () => {
    cancelExport();
    // A download may still be running; the next visit clears that directory.
    if (state.session && !downloadMayBeRunning()) void state.session.root.removeEntry(state.session.id, { recursive: true }).catch(() => {});
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    // The back/forward cache restored a page whose storage was already cleared.
    invalidateOutput();
    state.storageReady = prepareStorage();
    syncControls();
  });
  // Keep the selected language synchronized while the player is running.
  if ('requestVideoFrameCallback' in elements.videoPreview) {
    const onFrame = () => { updateCaption(); elements.videoPreview.requestVideoFrameCallback(onFrame); };
    elements.videoPreview.requestVideoFrameCallback(onFrame);
  }
}

elements.trackLanguage.replaceChildren(...LANGUAGES.map(([code, label]) => new Option(label, code)));
state.storageReady = prepareStorage();
bindEvents();
loadSourcePreview();
updateDropzone('video'); updateDropzone('track');
renderTranscript();
keepForOffline();
