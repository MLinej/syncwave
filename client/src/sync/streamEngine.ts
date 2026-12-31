import { clock } from "./clock";
import { decodeSegment, OVERLAP_S, SAMPLE_RATE, SEGMENT_S } from "./pcm";
import type { EngineTarget, WebAudioEngine } from "./webAudioEngine";
import { syncStore } from "@/state/store";

// Synced playback of a shared video's sound, which arrives as short segments.
//
// Each segment is started at its own instant on the server clock and crossfaded
// into the next, so timing is corrected at every join and never needs the
// playback speed nudged. Only a small window is decoded at a time, so a
// feature-length video uses no more memory than a clip.

const TICK_MS = 200;
const SCHEDULE_AHEAD_S = 1.2;
const PREFETCH = 8; // segments
const MAX_PARALLEL = 3;
const RETRY_MS = 400;
const RETRY_MAX_MS = 2000;
const MIN_LEAD_S = 0.06;
const FADE_S = 0.012;
const HARD_RESYNC_S = 0.04;

/** Resolves to null while the segment isn't available yet. */
export type SegmentSource = (index: number) => Promise<Uint8Array | null>;

interface Voice {
  index: number;
  src: AudioBufferSourceNode;
  gain: GainNode;
  at: number; // context time at which `pos` plays
  pos: number;
}

export class StreamEngine {
  /** Only the engine for the current track may write the shared sync status. */
  active = false;

  private source: SegmentSource | null = null;
  private duration = 0;
  private position = 0;
  private target: EngineTarget | null = null;
  private buffers = new Map<number, AudioBuffer>();
  private loading = new Set<number>();
  private retryAt = new Map<number, number>();
  private misses = 0; // in a row; slows down retries while the host is away
  private voices: Voice[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private onReady: (() => void) | null = null;
  private onAbandon: (() => void) | null = null;
  private calibrationMs = 0;
  private lastRestart = 0;
  private listening = false;

  constructor(private readonly audio: WebAudioEngine) {}

  private publish(patch: Parameters<typeof syncStore.set>[0]) {
    if (this.active) syncStore.set(patch);
  }

  /** Resolves once there is enough sound to start from `position`. */
  load(source: SegmentSource, duration: number, position: number): Promise<void> {
    this.unload();
    this.source = source;
    this.duration = duration;
    this.position = position;
    const { ctx } = this.audio.output();
    if (!this.listening) {
      this.listening = true;
      ctx.addEventListener("statechange", () => {
        this.publishLock();
        if (ctx.state === "running") this.resync();
      });
    }
    this.timer = setInterval(() => this.tick(), TICK_MS);
    return new Promise((resolve, reject) => {
      this.onReady = resolve;
      this.onAbandon = () => reject(new Error("superseded"));
      this.tick();
    });
  }

  unload() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopVoices();
    this.onAbandon?.();
    this.onAbandon = this.onReady = null;
    this.source = null;
    this.target = null;
    this.buffers.clear();
    this.loading.clear();
    this.retryAt.clear();
    this.misses = 0;
  }

  setTarget(target: EngineTarget) {
    this.target = target;
    if (!this.source) return;
    if (target.status === "playing" && target.scheduleAt !== null) {
      this.resync();
    } else {
      // Stop at exactly the shared instant, not on receipt.
      this.position = target.position;
      const at = target.scheduleAt !== null ? this.audio.ctxTimeAt(clock.toLocal(target.scheduleAt) - this.calibrationMs) : 0;
      this.stopVoices(at);
      this.publish({ status: this.onReady ? "loading" : "ready", driftMs: null });
      this.tick();
    }
    this.publishLock();
  }

  setCalibration(ms: number) {
    if (ms === this.calibrationMs) return;
    this.calibrationMs = ms;
    this.resync();
  }

  /** Force a fresh start at the correct position. */
  resync() {
    if (!this.source || !this.playing) return;
    this.stopVoices();
    this.publish({ status: "syncing" });
    this.tick();
  }

  private get playing() {
    return this.target?.status === "playing" && this.target.scheduleAt !== null;
  }

  private get lastIndex() {
    return Math.max(0, Math.ceil(this.duration / SEGMENT_S) - 1);
  }

  private publishLock() {
    const { ctx } = this.audio.output();
    this.publish({
      needsUnlock: ctx.state !== "running" && this.playing,
      outputLatencyMs: Math.round(((ctx.outputLatency || ctx.baseLatency) ?? 0) * 1000),
    });
  }

  // --- clock mapping ---------------------------------------------------------

  /** Video position that should be audible at local time `perfMs`. */
  private expectedPosition(perfMs: number): number {
    const t = this.target!;
    return t.position + (perfMs + this.calibrationMs - clock.toLocal(t.scheduleAt!)) / 1000;
  }

  /** Context time at which `position` has to play. */
  private ctxTimeFor(position: number): number {
    const t = this.target!;
    return this.audio.ctxTimeAt(clock.toLocal(t.scheduleAt!) - this.calibrationMs + (position - t.position) * 1000);
  }

  // --- segments ---------------------------------------------------------------

  private fetchAround(position: number) {
    const first = Math.min(this.lastIndex, Math.floor(position / SEGMENT_S));
    const last = Math.min(this.lastIndex, first + PREFETCH);
    for (const i of this.buffers.keys()) if (i < first - 2 || i > last) this.buffers.delete(i);

    const now = performance.now();
    for (let i = first; i <= last && this.loading.size < MAX_PARALLEL; i++) {
      if (this.buffers.has(i) || this.loading.has(i) || (this.retryAt.get(i) ?? 0) > now) continue;
      void this.fetchSegment(i);
    }
    if (this.onReady && this.buffers.has(first) && (first === this.lastIndex || this.buffers.has(first + 1))) {
      const ready = this.onReady;
      this.onReady = this.onAbandon = null;
      if (!this.playing) this.publish({ status: "ready" });
      ready();
    }
  }

  private async fetchSegment(index: number) {
    const source = this.source!;
    this.loading.add(index);
    let data: Uint8Array | null = null;
    try {
      data = await source(index);
    } catch {
      /* network hiccup: retried below */
    }
    if (source !== this.source) return; // moved on to something else
    this.loading.delete(index);
    if (!data) {
      this.retryAt.set(index, performance.now() + Math.min(RETRY_MAX_MS, RETRY_MS * (1 + this.misses++ / 5)));
      return;
    }
    this.misses = 0;
    const pcm = decodeSegment(data);
    const buffer = this.audio.output().ctx.createBuffer(1, pcm.length, SAMPLE_RATE);
    buffer.copyToChannel(pcm, 0);
    this.buffers.set(index, buffer);
    this.tick();
  }

  // --- playback ----------------------------------------------------------------

  private tick() {
    if (!this.source) return;
    if (!this.playing) {
      this.fetchAround(this.position);
      return;
    }
    const now = performance.now();
    this.fetchAround(Math.max(this.target!.position, this.expectedPosition(now)));

    const { ctx } = this.audio.output();
    if (ctx.state !== "running") return;
    this.checkDrift(now);

    const ended = (v: Voice) => v.at + (v.index + 1) * SEGMENT_S + OVERLAP_S - v.pos < ctx.currentTime;
    this.voices = this.voices.filter((v) => !ended(v));

    if (!this.voices.length && !this.startFresh(ctx)) return;
    for (;;) {
      const prev = this.voices[this.voices.length - 1];
      const index = prev.index + 1;
      const buffer = this.buffers.get(index);
      if (index > this.lastIndex || !buffer) return;
      const at = this.ctxTimeFor(index * SEGMENT_S);
      if (at > ctx.currentTime + SCHEDULE_AHEAD_S) return;
      if (at < ctx.currentTime + 0.01) return; // arrived too late to join: restart once the old one ends
      this.addVoice(buffer, index, at, index * SEGMENT_S, OVERLAP_S);
      prev.gain.gain.setValueAtTime(1, at);
      prev.gain.gain.linearRampToValueAtTime(0, at + OVERLAP_S);
    }
  }

  /** Begin playing at whatever position is due next. */
  private startFresh(ctx: AudioContext): boolean {
    let position = this.target!.position;
    let at = this.ctxTimeFor(position);
    const earliest = ctx.currentTime + MIN_LEAD_S;
    if (at < earliest) {
      position += earliest - at;
      at = earliest;
    }
    const index = Math.floor(position / SEGMENT_S);
    if (index > this.lastIndex) return false;
    const buffer = this.buffers.get(index);
    if (!buffer) {
      this.publish({ status: "syncing", driftMs: null });
      return false;
    }
    this.addVoice(buffer, index, at, position, FADE_S);
    return true;
  }

  private addVoice(buffer: AudioBuffer, index: number, at: number, pos: number, fade: number) {
    const { ctx, master } = this.audio.output();
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(1, at + fade);
    src.connect(gain).connect(master);
    src.start(at, pos - index * SEGMENT_S);
    this.voices.push({ index, src, gain, at, pos });
  }

  private stopVoices(at = 0) {
    if (!this.voices.length) return;
    const t = Math.max(at, this.audio.output().ctx.currentTime);
    for (const v of this.voices) {
      try {
        if (v.at < t) {
          // A separate node for the fade leaves any crossfade in progress alone.
          const out = this.audio.output();
          const fade = out.ctx.createGain();
          fade.gain.setValueAtTime(1, t);
          fade.gain.linearRampToValueAtTime(0, t + FADE_S);
          v.gain.disconnect();
          v.gain.connect(fade).connect(out.master);
          v.src.stop(t + FADE_S);
        } else {
          v.src.stop();
          v.gain.disconnect();
        }
      } catch {
        /* already stopped */
      }
    }
    this.voices = [];
  }

  private checkDrift(now: number) {
    const heard = this.audio.ctxTimeAt(now);
    const voice = [...this.voices].reverse().find((v) => v.at <= heard);
    if (!voice) return;
    const err = voice.pos + (heard - voice.at) - this.expectedPosition(now); // + = ahead
    if (Math.abs(err) >= HARD_RESYNC_S && now - this.lastRestart > 2000) {
      this.lastRestart = now;
      this.stopVoices();
      return;
    }
    this.publish({ driftMs: Math.round(err * 10000) / 10, status: Math.abs(err) < 0.015 ? "locked" : "syncing" });
  }
}
