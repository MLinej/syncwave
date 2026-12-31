import type { AudioSampleSink, Input } from "mediabunny";
import { BACKEND_URL } from "@/config";
import * as room from "@/services/room";
import { appStore, createStore, toast } from "@/state/store";
import { encodeSegment, OVERLAP_S, resample, SEGMENT_S, SEGMENT_SAMPLES } from "./pcm";
import { positionNow } from "./hooks";
import type { SegmentSource } from "./streamEngine";

// The video file someone opened on this device. It is never uploaded: the
// picture plays from disk, and only the sound around the current position is
// decoded, compressed and sent on for the other devices.

const SEND_AHEAD = 15; // segments (one minute)
const PAD_S = 0.15; // decoders need a short run-up before their output is right
const CACHE_MAX = 60;

export const localVideoStore = createStore({
  opening: false,
  streamId: null as string | null,
  url: null as string | null,
  /** The picture fills the screen, or is about to. */
  fullscreen: false,
});

interface Shared {
  streamId: string;
  url: string;
  input: Input;
  sink: AudioSampleSink;
  count: number;
  cache: Map<number, Promise<Uint8Array>>;
  sent: Set<number>;
}

let shared: Shared | null = null;

/** Where this device gets a shared video's sound: its own file, or the server. */
export function segmentSource(streamId: string): SegmentSource {
  return async (index) => {
    if (shared?.streamId === streamId) return segment(shared, index);
    const res = await fetch(`${BACKEND_URL}/api/stream/${streamId}/${index}`);
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  };
}

function titleOf(file: File): string {
  return file.name.replace(/\.[^.]+$/, "").replace(/[._]+/g, " ").trim();
}

/** Open a file and make it the room's current item, paused at the start. */
export async function openVideo(file: File) {
  if (localVideoStore.get().opening) return;
  localVideoStore.set({ opening: true });
  let input: Input | null = null;
  try {
    // Loaded on demand: guests never need the file parser.
    const mb = await import("mediabunny");
    input = new mb.Input({ formats: mb.ALL_FORMATS, source: new mb.BlobSource(file) });
    if (!(await input.canRead())) throw new Error("This file type can't be opened. Try an MP4.");
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error("This video has no sound to share");
    if (typeof AudioDecoder === "undefined") throw new Error("This browser can't read video files. Try Chrome or Edge.");
    if (!(await track.canDecode())) throw new Error("This video's sound format isn't supported. Try an MP4 with AAC sound.");
    const duration = await input.computeDuration();
    const { streamId } = await room.shareVideo(titleOf(file), duration);

    closeShared();
    shared = {
      streamId,
      url: URL.createObjectURL(file),
      input,
      sink: new mb.AudioSampleSink(track),
      count: Math.ceil(duration / SEGMENT_S),
      cache: new Map(),
      sent: new Set(),
    };
    input = null;
    localVideoStore.set({ streamId, url: shared.url });
    void sendLoop(shared);
  } catch (err) {
    toast(err instanceof Error ? err.message : "Couldn't open that video", "error");
  } finally {
    input?.dispose();
    localVideoStore.set({ opening: false });
  }
}

function closeShared() {
  if (!shared) return;
  URL.revokeObjectURL(shared.url);
  shared.input.dispose();
  shared = null;
  localVideoStore.set({ streamId: null, url: null });
}

/** Seek for everyone, sending the sound for the new spot first so nobody waits for it. */
export async function seekVideo(position: number) {
  const s = shared;
  if (s) {
    const index = Math.min(s.count - 1, Math.floor(position / SEGMENT_S));
    const send = Promise.all([index, index + 1].filter((i) => i < s.count && !s.sent.has(i)).map((i) => sendSegment(s, i)));
    await Promise.race([send.catch(() => {}), new Promise((r) => setTimeout(r, 2500))]);
  }
  room.seek(position);
}

// --- sending -----------------------------------------------------------------

async function sendSegment(s: Shared, index: number) {
  const { have } = await room.sendVideoSegment(s.streamId, index, await segment(s, index));
  s.sent = new Set(have);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sendLoop(s: Shared) {
  while (shared === s) {
    const { room: r, session } = appStore.get();
    if (!session || (r && r.current?.track.streamId !== s.streamId && r.current)) {
      // The share reply can beat the matching room update by a moment.
      await wait(1000);
      const again = appStore.get();
      if (shared === s && (!again.session || again.room?.current?.track.streamId !== s.streamId)) closeShared();
      continue;
    }
    const from = Math.min(s.count - 1, Math.floor(positionNow(r?.playback) / SEGMENT_S));
    let next = -1;
    for (let i = from; i <= from + SEND_AHEAD && i < s.count; i++) {
      if (!s.sent.has(i)) {
        next = i;
        break;
      }
    }
    if (next < 0) {
      await wait(300);
      continue;
    }
    try {
      await sendSegment(s, next);
    } catch {
      await wait(1000); // offline or superseded: the checks above sort it out
    }
  }
}

// --- decoding ----------------------------------------------------------------

function segment(s: Shared, index: number): Promise<Uint8Array> {
  let made = s.cache.get(index);
  if (!made) {
    made = makeSegment(s.sink, index);
    s.cache.set(index, made);
    made.catch(() => s.cache.delete(index));
    if (s.cache.size > CACHE_MAX) s.cache.delete(s.cache.keys().next().value!);
  }
  return made;
}

function mixToMono(buffer: AudioBuffer): Float32Array {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  // Surround order is L, R, centre, LFE, then the rears. Dialogue is in the centre.
  const weights =
    channels.length === 1 ? [1] : channels.length === 2 ? [0.5, 0.5] : channels.map((_, c) => [0.35, 0.35, 0.6, 0][c] ?? 0.2);
  const out = new Float32Array(buffer.length);
  channels.forEach((data, c) => {
    for (let i = 0; i < out.length; i++) out[i] += data[i] * weights[c];
  });
  return out;
}

async function makeSegment(sink: AudioSampleSink, index: number): Promise<Uint8Array> {
  const start = index * SEGMENT_S;
  const from = Math.max(0, start - PAD_S);
  const to = start + SEGMENT_S + OVERLAP_S + PAD_S;
  let pcm: Float32Array | null = null;
  let rate = 0;
  let origin = 0;
  let written = 0;
  for await (const sample of sink.samples(from, to)) {
    const mono = mixToMono(sample.toAudioBuffer());
    if (!pcm) {
      rate = sample.sampleRate;
      origin = sample.timestamp;
      pcm = new Float32Array(Math.ceil((to - origin + 1) * rate));
    }
    // Containers like MKV round timestamps to 1 ms. Treat near-misses as
    // contiguous (placing each block separately would click); keep real gaps.
    const at = Math.round((sample.timestamp - origin) * rate);
    if (Math.abs(at - written) > rate * 0.005) written = Math.max(0, at);
    if (written < pcm.length) pcm.set(mono.subarray(0, pcm.length - written), written);
    written += mono.length;
    sample.close();
  }
  return encodeSegment(pcm ? resample(pcm, rate, origin, start, SEGMENT_SAMPLES) : new Float32Array(SEGMENT_SAMPLES));
}

// Refreshing or closing the tab loses the file, and with it everyone's sound.
window.addEventListener("beforeunload", (e) => {
  if (shared) e.preventDefault();
});
