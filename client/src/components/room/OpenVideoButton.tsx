import type { ReactNode } from "react";
import { openVideo, localVideoStore } from "@/sync/localVideo";
import { useStore } from "@/state/store";
import { SpinnerIcon, VideoIcon } from "@/components/ui/Icons";

/** Opens the file picker and shares the chosen video's sound with the room. */
export default function OpenVideoButton({ className = "btn-primary", children }: { className?: string; children: ReactNode }) {
  const opening = useStore(localVideoStore, (s) => s.opening);
  return (
    <label className={`btn cursor-pointer focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent ${opening ? "pointer-events-none opacity-60" : ""} ${className}`}>
      <input
        type="file"
        className="sr-only"
        accept="video/*,.mkv"
        disabled={opening}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = ""; // allow picking the same file again
          if (file) void openVideo(file);
        }}
      />
      {opening ? <SpinnerIcon size={18} className="animate-spin" /> : <VideoIcon size={18} />}
      {opening ? "Opening…" : children}
    </label>
  );
}
