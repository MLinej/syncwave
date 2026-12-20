import { useCallback, useEffect, useState, type ReactNode } from "react";
import { motion } from "framer-motion";
import type { Track } from "@/types";
import { useStore } from "@/state/store";
import {
  accountStore,
  connect,
  disconnect,
  isExpiredError,
  listLiked,
  listPlaylistTracks,
  listPlaylists,
  preloadGoogle,
  type Page,
  type UserPlaylist,
} from "@/services/youtubeAccount";
import TrackRow from "./TrackRow";
import { AddButton, Skeleton } from "./TrackActions";
import { CheckIcon, ChevronUpIcon, QueueIcon, SpinnerIcon, YouTubeIcon } from "@/components/ui/Icons";

const EASE = [0.22, 1, 0.36, 1] as const;
const LIKED = "__liked__";

/** Paged loader with "Load more"; resets when `key` changes. */
function usePaged<T>(key: string, load: (page?: string) => Promise<Page<T>>) {
  const [items, setItems] = useState<T[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchPage = useCallback(
    async (page?: string) => {
      setBusy(true);
      setError(null);
      try {
        const res = await load(page);
        setItems((prev) => (page && prev ? [...prev, ...res.items] : res.items));
        setNext(res.next);
      } catch (err) {
        if (!isExpiredError(err)) setError(err instanceof Error ? err.message : "Couldn't load from YouTube");
      } finally {
        setBusy(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );

  useEffect(() => {
    setItems(null);
    setNext(null);
    void fetchPage();
  }, [fetchPage]);

  return { items, next, busy, error, more: () => next && void fetchPage(next), retry: () => void fetchPage() };
}

function LoadMore({ next, busy, onMore }: { next: string | null; busy: boolean; onMore: () => void }) {
  if (!next) return null;
  return (
    <button className="btn btn-secondary mt-2 w-full" onClick={onMore} disabled={busy}>
      {busy ? <SpinnerIcon size={16} className="animate-spin" /> : null} Load more
    </button>
  );
}

function ErrorBox({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="rounded-[16px] bg-danger/10 p-4 text-sm font-semibold text-danger">
      {message}
      <button className="mt-2 block text-ink underline underline-offset-4" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

function ConnectCard({ reconnect }: { reconnect: boolean }) {
  const { status, error } = useStore(accountStore, (s) => s);
  const connecting = status === "connecting";
  return (
    <div className="flex flex-col items-center px-4 py-8 text-center">
      <span className="grid size-14 place-items-center rounded-full bg-white/[0.06] text-ink">
        <YouTubeIcon size={26} />
      </span>
      <h3 className="mt-4 text-base font-semibold">{reconnect ? "Reconnect YouTube" : "Play from your YouTube"}</h3>
      <p className="mt-1 max-w-xs text-sm text-muted">
        {reconnect
          ? "Your YouTube session ended. Reconnect to keep browsing your playlists."
          : "Connect your account to add songs from your playlists and liked videos. Only you see your playlists."}
      </p>
      <button className="btn btn-primary mt-5 px-6" onClick={connect} disabled={connecting}>
        {connecting ? <SpinnerIcon size={18} className="animate-spin" /> : <YouTubeIcon size={18} />}
        {connecting ? "Waiting for Google…" : reconnect ? "Reconnect" : "Connect YouTube"}
      </button>
      {error && <p className="mt-3 max-w-xs text-sm font-semibold text-danger">{error}</p>}
      <p className="mt-4 max-w-xs text-sm text-faint">Read-only access. SyncWave never posts, likes or changes anything on your account.</p>
    </div>
  );
}

function TrackList({ items, next, busy, error, more, retry }: ReturnType<typeof usePaged<Track>>) {
  if (error && !items) return <ErrorBox message={error} onRetry={retry} />;
  if (!items) return <Skeleton />;
  if (!items.length) return <p className="py-8 text-center text-base text-muted">No playable songs here.</p>;
  return (
    <>
      <ul>
        {items.map((t, i) => (
          <motion.li
            key={`${t.id}-${i}`}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.24, ease: EASE, delay: Math.min(i % 50, 8) * 0.025 }}
          >
            <TrackRow track={t} actions={<AddButton track={t} />} />
          </motion.li>
        ))}
      </ul>
      {error && <p className="mt-2 text-sm text-danger">{error}</p>}
      <LoadMore next={next} busy={busy} onMore={more} />
    </>
  );
}

function PlaylistView({ playlist, onBack }: { playlist: { id: string; title: string }; onBack: () => void }) {
  const paged = usePaged<Track>(playlist.id, (page) => (playlist.id === LIKED ? listLiked(page) : listPlaylistTracks(playlist.id, page)));
  return (
    <div>
      <button className="row mb-2 w-full text-left" onClick={onBack} aria-label="Back to your playlists">
        <span className="grid size-10 shrink-0 -rotate-90 place-items-center rounded-full bg-white/[0.06]">
          <ChevronUpIcon size={18} />
        </span>
        <span className="min-w-0">
          <span className="block text-sm text-muted">Your playlists</span>
          <span className="block truncate text-base font-semibold">{playlist.title}</span>
        </span>
      </button>
      <TrackList {...paged} />
    </div>
  );
}

function PlaylistRow({ title, subtitle, thumbnail, icon, onClick }: { title: string; subtitle: string; thumbnail?: string | null; icon?: ReactNode; onClick: () => void }) {
  return (
    <button className="row w-full text-left" onClick={onClick}>
      {thumbnail ? (
        <img src={thumbnail} alt="" loading="lazy" className="size-12 shrink-0 rounded-[12px] object-cover" />
      ) : (
        <span className="grid size-12 shrink-0 place-items-center rounded-[12px] bg-accent/15 text-accent">{icon}</span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-base font-semibold">{title}</span>
        <span className="block truncate text-sm text-muted">{subtitle}</span>
      </span>
    </button>
  );
}

function Library() {
  const profile = useStore(accountStore, (s) => s.profile);
  const [open, setOpen] = useState<{ id: string; title: string } | null>(null);
  const lists = usePaged<UserPlaylist>("playlists", listPlaylists);

  if (open) return <PlaylistView playlist={open} onBack={() => setOpen(null)} />;

  return (
    <div>
      <div className="mb-2 flex items-center gap-3 px-2">
        {profile?.avatar ? (
          <img src={profile.avatar} alt="" className="size-9 rounded-full" referrerPolicy="no-referrer" />
        ) : (
          <span className="grid size-9 place-items-center rounded-full bg-white/[0.08]">
            <YouTubeIcon size={16} />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-base font-semibold">{profile?.name ?? "Your YouTube"}</div>
          <div className="flex items-center gap-1 text-sm text-ok">
            <CheckIcon size={13} strokeWidth={2.5} /> Connected
          </div>
        </div>
        <button className="btn btn-ghost min-h-10 px-3 text-sm" onClick={disconnect}>
          Disconnect
        </button>
      </div>

      <PlaylistRow
        title="Liked videos"
        subtitle="Songs you've liked on YouTube"
        icon={<CheckIcon size={20} strokeWidth={2.25} />}
        onClick={() => setOpen({ id: LIKED, title: "Liked videos" })}
      />

      {lists.error && !lists.items ? (
        <div className="mt-2">
          <ErrorBox message={lists.error} onRetry={lists.retry} />
        </div>
      ) : !lists.items ? (
        <Skeleton />
      ) : (
        <>
          {lists.items.map((p) => (
            <PlaylistRow
              key={p.id}
              title={p.title}
              subtitle={`${p.count} ${p.count === 1 ? "video" : "videos"}`}
              thumbnail={p.thumbnail}
              icon={<QueueIcon size={20} />}
              onClick={() => setOpen({ id: p.id, title: p.title })}
            />
          ))}
          {lists.items.length === 0 && <p className="px-2 py-4 text-sm text-muted">You don't have any playlists yet. Your liked videos are above.</p>}
          <LoadMore next={lists.next} busy={lists.busy} onMore={lists.more} />
        </>
      )}
    </div>
  );
}

/** "My YouTube": optional sign-in for personal playlists; guests and hosts alike. */
export default function MyYouTube() {
  const status = useStore(accountStore, (s) => s.status);

  // Have Google's script ready before the user taps Connect (popup-blocker safe).
  useEffect(() => {
    void preloadGoogle().catch(() => {});
  }, []);

  if (status === "signed-in") return <Library />;
  return <ConnectCard reconnect={status === "expired"} />;
}
