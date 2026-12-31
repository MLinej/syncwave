import { useEffect, useRef, useState, type FormEvent } from "react";
import { AnimatePresence, motion } from "framer-motion";
import type { Track } from "@/types";
import { appStore, readLocal, toast, useStore, writeLocal } from "@/state/store";
import { fetchLibrary, isCompleteYouTubeLink, looksLikeYouTubeLink, resolveYouTube, searchYouTube } from "@/services/api";
import TrackRow from "./TrackRow";
import Segmented from "@/components/ui/Segmented";
import { ClockIcon, CloseIcon, LinkIcon, SearchIcon, VideoIcon, YouTubeIcon } from "@/components/ui/Icons";
import OpenVideoButton from "./OpenVideoButton";
import { useIsHost } from "@/state/selectors";
import { AddButton, Skeleton } from "./TrackActions";

type Source = "youtube" | "library" | "video";
const RECENT_KEY = "syncwave.recentSearches";
const EASE = [0.22, 1, 0.36, 1] as const;

function ResultList({ items }: { items: Track[] }) {
  return (
    <ul>
      {items.map((t, i) => (
        <motion.li key={t.id} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.24, ease: EASE, delay: Math.min(i, 8) * 0.025 }}>
          <TrackRow track={t} actions={<AddButton track={t} />} />
        </motion.li>
      ))}
    </ul>
  );
}

function YouTubeSearch() {
  const searchEnabled = useStore(appStore, (s) => s.youtubeSearch);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Track[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>(() => readLocal<string[]>(RECENT_KEY, []));
  const reqId = useRef(0);
  const isLink = looksLikeYouTubeLink(query);

  const remember = (text: string) => {
    const next = [text, ...recent.filter((q) => q !== text)].slice(0, 6);
    setRecent(next);
    writeLocal(RECENT_KEY, next);
  };

  const run = async (q: string) => {
    const text = q.trim();
    if (!text) return;
    const id = ++reqId.current;
    setLoading(true);
    setError(null);
    try {
      const items = looksLikeYouTubeLink(text) ? [await resolveYouTube(text)] : await searchYouTube(text);
      if (id !== reqId.current) return;
      setResults(items);
      if (!looksLikeYouTubeLink(text)) remember(text);
    } catch (err) {
      if (id === reqId.current) {
        setResults(null);
        setError(err instanceof Error ? err.message : "Search failed");
      }
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!isLink && !searchEnabled) {
      toast("Paste a YouTube link — search isn't enabled on this server", "error");
      return;
    }
    (document.activeElement as HTMLElement | null)?.blur(); // close the phone keyboard
    void run(query);
  };

  const clear = () => {
    setQuery("");
    setResults(null);
    setError(null);
  };

  return (
    <div>
      <form onSubmit={onSubmit} className="relative">
        <span className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-muted">
          {isLink ? <LinkIcon size={20} /> : <SearchIcon size={20} />}
        </span>
        <input
          className="field h-14 rounded-[20px] pr-12 pl-12"
          type="search"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            // Pasted links resolve instantly — no need to hit search.
            if (isCompleteYouTubeLink(e.target.value)) void run(e.target.value);
          }}
          placeholder={searchEnabled ? "Search songs or paste a YouTube link" : "Paste a YouTube link"}
          enterKeyHint="search"
          autoCorrect="off"
          aria-label="Search YouTube"
        />
        {query && (
          <button type="button" className="icon-btn absolute top-1/2 right-1.5 -translate-y-1/2 text-muted" onClick={clear} aria-label="Clear search">
            <CloseIcon size={18} />
          </button>
        )}
      </form>

      <div className="mt-4">
        {loading ? (
          <Skeleton />
        ) : error ? (
          <p className="rounded-[16px] bg-danger/10 p-4 text-sm font-semibold text-danger">{error}</p>
        ) : results ? (
          results.length ? (
            <ResultList items={results} />
          ) : (
            <p className="py-8 text-center text-base text-muted">No results. Try different words.</p>
          )
        ) : searchEnabled && recent.length > 0 ? (
          <div>
            <div className="flex items-center justify-between px-2 pb-2">
              <h3 className="text-sm font-semibold text-muted">Recent searches</h3>
              <button
                className="text-sm text-faint hover:text-ink"
                onClick={() => {
                  setRecent([]);
                  writeLocal(RECENT_KEY, null);
                }}
              >
                Clear
              </button>
            </div>
            <ul>
              <AnimatePresence initial={false}>
                {recent.map((q) => (
                  <motion.li key={q} exit={{ opacity: 0 }}>
                    <button
                      className="row w-full text-left"
                      onClick={() => {
                        setQuery(q);
                        void run(q);
                      }}
                    >
                      <span className="grid size-10 shrink-0 place-items-center rounded-full bg-white/[0.06] text-muted">
                        <ClockIcon size={18} />
                      </span>
                      <span className="truncate text-base">{q}</span>
                    </button>
                  </motion.li>
                ))}
              </AnimatePresence>
            </ul>
          </div>
        ) : (
          <div className="flex flex-col items-center px-4 py-10 text-center">
            <span className="grid size-12 place-items-center rounded-full bg-white/[0.06] text-ink">
              <YouTubeIcon size={22} />
            </span>
            <p className="mt-4 text-base font-semibold">{searchEnabled ? "Search YouTube" : "Paste a YouTube link"}</p>
            <p className="mt-1 max-w-xs text-sm text-muted">
              {searchEnabled ? "Find any song, or paste a link from the YouTube app." : "In the YouTube app tap Share → Copy link, then paste it above."}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function LibraryList() {
  const [items, setItems] = useState<Track[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchLibrary()
      .then(setItems)
      .catch((err: Error) => setError(err.message));
  }, []);

  if (error) return <p className="rounded-[16px] bg-danger/10 p-4 text-sm font-semibold text-danger">{error}</p>;
  if (!items) return <Skeleton />;
  if (!items.length) return <p className="py-8 text-center text-base text-muted">No songs in the library yet.</p>;
  return <ResultList items={items} />;
}

function VideoPicker() {
  return (
    <div className="flex flex-col items-center px-4 py-10 text-center">
      <span className="grid size-12 place-items-center rounded-full bg-white/[0.06] text-ink">
        <VideoIcon size={22} />
      </span>
      <p className="mt-4 text-base font-semibold">Play a video from this device</p>
      <p className="mt-1 max-w-xs text-sm text-muted">
        The picture stays on your screen and the sound plays on every phone in the room. MP4 files work best.
      </p>
      <OpenVideoButton className="btn-primary mt-6 px-6">Choose a video</OpenVideoButton>
      <p className="mt-4 max-w-xs text-sm text-faint">It replaces what's playing now. Keep this tab open while it plays.</p>
    </div>
  );
}

export default function SearchPanel() {
  const isHost = useIsHost();
  const [picked, setSource] = useState<Source>("youtube");
  const source = picked === "video" && !isHost ? "youtube" : picked;

  return (
    <div className="px-4 pt-2 pb-6">
      <Segmented
        layoutId="search-source"
        className="mb-4"
        value={source}
        onChange={setSource}
        options={[
          { id: "youtube", label: "YouTube" },
          { id: "library", label: "Library" },
          ...(isHost ? [{ id: "video" as const, label: "Video" }] : []),
        ]}
      />
      {source === "youtube" ? <YouTubeSearch /> : source === "video" ? <VideoPicker /> : <LibraryList />}
    </div>
  );
}
