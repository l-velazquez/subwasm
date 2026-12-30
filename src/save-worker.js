// Writes finished chunks to the file the person picked. See direct-output.js.
import { CONTROL_BYTES, FAILURE, FAILURES, SAVED, failureCode } from './engine-protocol.js';

const progress = new Float64Array(CONTROL_BYTES / 8);
let control;
let writable;
let queue = Promise.resolve();

async function handle({ destination, control: file, position, data, done }) {
  if (destination) {
    control = await file.createSyncAccessHandle({ mode: 'readwrite-unsafe' });
    // The browser fills a temporary file beside the destination and moves it
    // into place on close. Closing this worker early discards it.
    writable = await destination.createWritable();
    self.postMessage({});
  } else if (done) {
    if (progress[FAILURE]) throw new Error('A chunk was not saved.');
    await writable.close();
    control.close();
    self.postMessage({});
  } else {
    await writable.write({ type: 'write', position, data });
    progress[SAVED] += 1;
    control.write(progress, { at: 0 });
  }
}

self.onmessage = ({ data: message }) => {
  queue = queue.then(() => handle(message)).catch((error) => {
    // FFmpeg's worker may be blocked, so it reads failures from the file.
    if (message.data && !progress[FAILURE]) {
      progress[FAILURE] = failureCode(error);
      control.write(progress, { at: 0 });
      console.error('Saving failed:', error);
    } else if (!message.data) {
      const [name, text] = FAILURES[progress[FAILURE] || failureCode(error)];
      self.postMessage({ error: { name, message: text } });
    }
  });
};
