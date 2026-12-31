import { useEffect, useRef, useState } from "react";
import { useIsHost, useRoom } from "@/state/selectors";
import { syncStore, useStore } from "@/state/store";
import { clock } from "@/sync/clock";
import { positionNow, usePlaybackPosition } from "@/sync/hooks";
import { localVideoStore, seekVideo } from "@/sync/localVideo";
import * as room from "@/services/room";
import { formatDuration } from "@/utils/format";
import Slider from "@/components/ui/Slider";
import { CollapseIcon, ExpandIcon, PauseIcon, PlayIcon } from "@/components/ui/Icons";

const CHECK_MS = 200;
const SEEK_BEYOND_S = 0.3;

/**
 * The picture of a shared video, on the device that opened it. It is always
 * muted: this device's sound comes from the same synced engine as everyone
 * else's, and the picture follows the shared clock.
 */
export default function VideoStage({ url }: { url: string }) {
  const r = useRoom();
  const isHost = useIsHost();
  const position = usePlaybackPosition();
  const needsUnlock = useStore(syncStore, (s) => s.needsUnlock);
  const boxRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [full, setFull] = useState(false);
  const [failed, setFailed] = useState(false);
  const [awake, setAwake] = useState(true); // controls visible
  const hideTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const pb = r.playback;
  const playing = pb.status === "playing";
  const duration = r.current?.track.duration ?? 0;

  // Keep the picture on the shared clock. It's silent, so nudging its speed is free.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let seekLead = 0.05;
    let justSought = false;
    const check = () => {
      if (video.readyState < 1 || video.seeking) return;
      const want = Math.min(positionNow(pb), video.duration || Infinity);
      const moving = pb.status === "playing" && positionNow(pb) > pb.position;
      if (!moving) {
        if (!video.paused) video.pause();
        if (Math.abs(video.currentTime - want) > 0.03) video.currentTime = want;
        return;
      }
      if (video.ended) return;
      if (video.paused) void video.play().catch(() => {});
      const err = video.currentTime - want;
      if (justSought) {
        // Learn how long a seek takes here, and aim that much further ahead.
        justSought = false;
        seekLead = Math.max(0, Math.min(1, seekLead - err * 0.6));
      }
      if (Math.abs(err) > SEEK_BEYOND_S) {
        video.playbackRate = 1;
        video.currentTime = want + seekLead;
        justSought = true;
      } else {
        video.playbackRate = Math.abs(err) < 0.015 ? 1 : 1 - Math.max(-0.15, Math.min(0.15, err));
      }
    };
    check();
    const id = setInterval(check, CHECK_MS);
    // Start on the scheduled instant rather than up to one check later.
    const lead = playing ? setTimeout(check, Math.max(0, startsIn(pb))) : undefined;
    video.addEventListener("loadedmetadata", check);
    return () => {
      clearInterval(id);
      clearTimeout(lead);
      video.removeEventListener("loadedmetadata", check);
    };
  }, [pb, playing, url]);

  useEffect(() => {
    let release: ReturnType<typeof setTimeout>;
    const onChange = () => {
      const on = !!boxRef.current && document.fullscreenElement === boxRef.current;
      setFull(on);
      clearTimeout(release);
      // Let the window settle back to its normal size first.
      if (!on) release = setTimeout(() => localVideoStore.set({ fullscreen: false }), 400);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      clearTimeout(release);
      localVideoStore.set({ fullscreen: false });
    };
  }, []);

  const wake = () => {
    setAwake(true);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setAwake(false), 2500);
  };
  useEffect(() => () => clearTimeout(hideTimer.current), []);

  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (boxRef.current?.requestFullscreen) {
      localVideoStore.set({ fullscreen: true });
      boxRef.current.requestFullscreen().catch(() => localVideoStore.set({ fullscreen: false }));
    }
    wake();
  };
  const togglePlay = () => {
    if (isHost) (playing || pb.pendingStart ? room.pause : room.play)();
  };

  // Presentation-style keys while the video fills the screen.
  useEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isHost || (e.target as HTMLElement).closest("button, [role=slider], input")) return;
      if (e.key === " ") togglePlay();
      else if (e.key === "ArrowLeft") void seekVideo(Math.max(0, positionNow(pb) - 10));
      else if (e.key === "ArrowRight") void seekVideo(Math.min(duration, positionNow(pb) + 10));
      else return;
      e.preventDefault();
      wake();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const show = awake || !playing;
  return (
    <div
      ref={boxRef}
      className={`group relative w-full overflow-hidden bg-black ${full ? `h-full ${show ? "" : "cursor-none"}` : "aspect-video rounded-[24px] shadow-[0_24px_60px_rgb(0_0_0/0.5)]"}`}
      onPointerMove={wake}
    >
      <video ref={videoRef} src={url} muted playsInline preload="auto" disablePictureInPicture className="size-full object-contain" onClick={togglePlay} onDoubleClick={toggleFull} onError={() => setFailed(true)} />
      {failed && (
        <p className="absolute inset-0 grid place-items-center px-8 text-center text-sm text-muted">
          This browser can't show this video's picture, but the sound still plays. An MP4 (H.264) copy will show both.
        </p>
      )}
      {needsUnlock && full && <p className="absolute inset-x-0 top-6 text-center text-base font-semibold">Click once to turn on this computer's sound</p>}
      <div
        className={`absolute inset-x-0 bottom-0 flex items-center gap-3 bg-gradient-to-t from-black/70 to-transparent p-3 transition-opacity duration-200 focus-within:opacity-100 ${full ? "px-6 pt-16 pb-5" : "justify-end pt-10"} ${show ? "opacity-100" : "opacity-0"}`}
      >
        {full && (
          <>
            {isHost && (
              <button className="icon-btn size-11 text-white" onClick={togglePlay} aria-label={playing ? "Pause for everyone" : "Play for everyone"}>
                {playing ? <PauseIcon size={24} /> : <PlayIcon size={24} />}
              </button>
            )}
            <span className="text-sm tabular-nums">{formatDuration(Math.min(position, duration))}</span>
            <Slider
              className="flex-1"
              value={Math.min(position, duration)}
              max={duration}
              step={5}
              disabled={!isHost}
              onCommit={(v) => void seekVideo(v)}
              format={formatDuration}
              ariaLabel="Seek"
              ariaValueText={`${formatDuration(position)} of ${formatDuration(duration)}`}
            />
            <span className="text-sm tabular-nums">{formatDuration(duration)}</span>
          </>
        )}
        <button className="icon-btn size-11 text-white" onClick={toggleFull} aria-label={full ? "Exit full screen" : "Full screen"}>
          {full ? <CollapseIcon size={20} /> : <ExpandIcon size={20} />}
        </button>
      </div>
    </div>
  );
}

function startsIn(pb: { position: number; scheduleAt: number | null }): number {
  return pb.scheduleAt === null ? 0 : clock.toLocal(pb.scheduleAt) - performance.now() + 5;
}
