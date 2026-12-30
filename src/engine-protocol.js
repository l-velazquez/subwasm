// Passed as filesystem types to FFmpeg.mount(). DISK_OUTPUT takes { handle, size }
// and writes to browser storage. DIRECT_OUTPUT takes { destination, control } and
// writes to a file the person picked.
export const DISK_OUTPUT = 'DISK_OUTPUT';
export const DIRECT_OUTPUT = 'DIRECT_OUTPUT';

// The control file shared by both sides of a direct save holds two numbers:
// how many chunks were saved, and a failure code or zero.
export const SAVED = 0;
export const FAILURE = 1;
export const CONTROL_BYTES = 16;
export const FAILURES = {
  1: ['QuotaExceededError', 'The chosen location ran out of space.'],
  2: ['DestinationError', 'The chosen location stopped accepting data.'],
};
export function failureCode(error) { return error?.name === 'QuotaExceededError' ? 1 : 2; }
