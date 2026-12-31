// Compact sound format for shared videos: 32 kHz mono, 4-bit IMA ADPCM
// (128 kbps). Unlike AAC or Opus it decodes to exactly the same samples in
// every browser, with no codec padding to guess at, so segments line up to the
// sample on every device.

export const SAMPLE_RATE = 32000;
export const SEGMENT_S = 4; // must match SEGMENT_S in server.js
/** Extra sound at the end of each segment, crossfaded into the next one. */
export const OVERLAP_S = 0.02;
export const SEGMENT_SAMPLES = Math.round((SEGMENT_S + OVERLAP_S) * SAMPLE_RATE);

const STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173,
  190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272,
  2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350,
  22385, 24623, 27086, 29794, 32767,
];
const INDEX_SHIFT = [-1, -1, -1, -1, 2, 4, 6, 8];
const HEADER_BYTES = 4; // int16 predictor, uint8 step index, padding

const clampIndex = (i: number) => (i < 0 ? 0 : i > 88 ? 88 : i);
const clamp16 = (v: number) => (v < -32768 ? -32768 : v > 32767 ? 32767 : v);

function step(code: number, predictor: number, index: number): number {
  const s = STEPS[index];
  let diff = s >> 3;
  if (code & 4) diff += s;
  if (code & 2) diff += s >> 1;
  if (code & 1) diff += s >> 2;
  return clamp16(code & 8 ? predictor - diff : predictor + diff);
}

function encodeFrom(pcm: Float32Array, count: number, startIndex: number, out: Uint8Array | null): number {
  let predictor = clamp16(Math.round(pcm[0] * 32767));
  let index = startIndex;
  let error = 0;
  for (let i = 0; i < count; i++) {
    const sample = clamp16(Math.round(pcm[i] * 32767));
    let delta = sample - predictor;
    let code = 0;
    if (delta < 0) {
      code = 8;
      delta = -delta;
    }
    code |= Math.min(7, Math.floor((delta * 4) / STEPS[index]));
    predictor = step(code, predictor, index);
    index = clampIndex(index + INDEX_SHIFT[code & 7]);
    error += (sample - predictor) ** 2;
    if (out) out[HEADER_BYTES + (i >> 1)] |= i & 1 ? code << 4 : code;
  }
  return error;
}

export function encodeSegment(pcm: Float32Array): Uint8Array {
  // Each segment stands alone, so find the starting step size that suits its
  // opening instead of letting the first few milliseconds sound rough.
  let best = 0;
  let bestError = Infinity;
  for (let index = 0; index <= 88; index += 4) {
    const error = encodeFrom(pcm, Math.min(256, pcm.length), index, null);
    if (error < bestError) {
      best = index;
      bestError = error;
    }
  }
  const out = new Uint8Array(HEADER_BYTES + Math.ceil(pcm.length / 2));
  new DataView(out.buffer).setInt16(0, clamp16(Math.round(pcm[0] * 32767)), true);
  out[2] = best;
  encodeFrom(pcm, pcm.length, best, out);
  return out;
}

export function decodeSegment(data: Uint8Array): Float32Array<ArrayBuffer> {
  let predictor = new DataView(data.buffer, data.byteOffset).getInt16(0, true);
  let index = clampIndex(data[2]);
  const out = new Float32Array((data.length - HEADER_BYTES) * 2);
  for (let i = 0; i < out.length; i++) {
    const byte = data[HEADER_BYTES + (i >> 1)];
    const code = i & 1 ? byte >> 4 : byte & 15;
    predictor = step(code, predictor, index);
    index = clampIndex(index + INDEX_SHIFT[code & 7]);
    out[i] = predictor / 32768;
  }
  return out;
}

// --- resampling ------------------------------------------------------------
const ZEROS = 12; // sinc zero crossings each side
const TABLE_RES = 512;
const KERNEL = (() => {
  const t = new Float32Array(ZEROS * TABLE_RES + 2);
  for (let i = 0; i <= ZEROS * TABLE_RES; i++) {
    const x = i / TABLE_RES;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    t[i] = sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / ZEROS));
  }
  return t;
})();

/**
 * Band-limited resample to SAMPLE_RATE. Output sample k is the input at exactly
 * `start + k / SAMPLE_RATE` seconds, so separately made segments join cleanly.
 */
export function resample(input: Float32Array, inputRate: number, inputStart: number, start: number, count: number): Float32Array {
  const out = new Float32Array(count);
  const scale = Math.min(1, SAMPLE_RATE / inputRate) * 0.95;
  const reach = ZEROS / scale;
  for (let k = 0; k < count; k++) {
    const p = (start - inputStart + k / SAMPLE_RATE) * inputRate;
    const from = Math.max(0, Math.ceil(p - reach));
    const to = Math.min(input.length - 1, Math.floor(p + reach));
    let sum = 0;
    for (let i = from; i <= to; i++) {
      const x = Math.abs(p - i) * scale * TABLE_RES;
      const j = x | 0;
      sum += input[i] * (KERNEL[j] + (KERNEL[j + 1] - KERNEL[j]) * (x - j));
    }
    out[k] = sum * scale;
  }
  return out;
}
