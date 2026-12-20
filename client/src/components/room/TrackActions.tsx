import { useState } from "react";
import type { Track } from "@/types";
import { useIsHost, useRoom } from "@/state/selectors";
import * as room from "@/services/room";
import { CheckIcon, PlusIcon, SpinnerIcon } from "@/components/ui/Icons";

/** One-tap "+" that becomes a check once the song is queued (host) or suggested (guest). */
export function AddButton({ track }: { track: Track }) {
  const isHost = useIsHost();
  const r = useRoom();
  const [busy, setBusy] = useState(false);
  const done =
    r.current?.track.id === track.id || r.queue.some((q) => q.track.id === track.id) || (!isHost && r.suggestions.some((s) => s.track.id === track.id));

  const add = async () => {
    setBusy(true);
    try {
      if (isHost) await room.addToQueue(track, "last");
      else await room.suggest(track);
    } catch {
      /* toast already shown */
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      className={`grid size-10 place-items-center rounded-full transition active:scale-90 ${
        done ? "bg-ok/15 text-ok" : "border border-line bg-white/[0.06] text-ink hover:bg-white/[0.12]"
      }`}
      onClick={add}
      disabled={busy || done}
      aria-label={done ? (isHost ? "Added" : "Suggested") : isHost ? `Add ${track.title} to queue` : `Suggest ${track.title}`}
    >
      {busy ? <SpinnerIcon size={16} className="animate-spin" /> : done ? <CheckIcon size={18} strokeWidth={2.25} /> : <PlusIcon size={18} strokeWidth={2.25} />}
    </button>
  );
}

export function Skeleton() {
  return (
    <div className="space-y-1">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="flex items-center gap-3 px-2 py-2">
          <div className="shimmer size-12 rounded-[12px]" />
          <div className="flex-1 space-y-2">
            <div className="shimmer h-3 w-3/4 rounded-full" />
            <div className="shimmer h-2.5 w-1/3 rounded-full" />
          </div>
          <div className="shimmer size-10 rounded-full" />
        </div>
      ))}
    </div>
  );
}

