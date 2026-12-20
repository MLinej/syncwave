import type { Track } from "@/types";
import { createStore } from "@/state/store";
import { GOOGLE_CLIENT_ID } from "@/config";

// Optional "Connect YouTube" for personal playlists.
//
// Sign-in uses Google Identity Services' token model entirely in the browser:
// the short-lived access token (≈1h, read-only scope) never reaches our
// server, and YouTube is called directly from this tab. Only the songs a user
// picks are sent to the room, exactly like search results.

const SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
const API = "https://www.googleapis.com/youtube/v3";
const SESSION_KEY = "syncwave.ytAccount"; // sessionStorage: this tab only

export interface YouTubeProfile {
  name: string;
  avatar: string | null;
}

export interface UserPlaylist {
  id: string;
  title: string;
  count: number;
  thumbnail: string | null;
}

export interface Page<T> {
  items: T[];
  next: string | null;
}

type Status = "signed-out" | "connecting" | "signed-in" | "expired";

export const accountStore = createStore({
  status: "signed-out" as Status,
  token: null as string | null,
  expiresAt: 0,
  profile: null as YouTubeProfile | null,
  error: null as string | null,
});

// --- Google Identity Services ---------------------------------------------

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
  scope?: string;
}

interface TokenClient {
  requestAccessToken(overrides?: { prompt?: string }): void;
}

interface GoogleOAuth2 {
  initTokenClient(config: {
    client_id: string;
    scope: string;
    callback: (r: TokenResponse) => void;
    error_callback?: (e: { type: string; message?: string }) => void;
  }): TokenClient;
  hasGrantedAllScopes(r: TokenResponse, ...scopes: string[]): boolean;
  revoke(token: string, done?: () => void): void;
}

declare global {
  interface Window {
    google?: { accounts?: { oauth2?: GoogleOAuth2 } };
  }
}

let gisPromise: Promise<GoogleOAuth2> | null = null;
let tokenClient: TokenClient | null = null;

/** Load Google's script ahead of time: the sign-in popup must open straight
 *  from the click, and awaiting a script load first would get it blocked. */
export function preloadGoogle(): Promise<GoogleOAuth2> {
  if (window.google?.accounts?.oauth2) return Promise.resolve(window.google.accounts.oauth2);
  gisPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => (window.google?.accounts?.oauth2 ? resolve(window.google.accounts.oauth2) : reject(new Error("Google sign-in failed to load")));
    s.onerror = () => {
      gisPromise = null;
      reject(new Error("Couldn't reach Google sign-in. Check your connection."));
    };
    document.head.appendChild(s);
  });
  return gisPromise;
}

function save() {
  const { token, expiresAt, profile } = accountStore.get();
  try {
    if (token) sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token, expiresAt, profile }));
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* private mode */
  }
}

// Survive a page refresh within the token's lifetime (same tab only).
try {
  const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null");
  if (saved?.token && saved.expiresAt > Date.now()) {
    accountStore.set({ status: "signed-in", token: saved.token, expiresAt: saved.expiresAt, profile: saved.profile ?? null });
  } else if (saved?.profile) {
    accountStore.set({ status: "expired", profile: saved.profile });
  }
} catch {
  /* ignore */
}

async function onToken(resp: TokenResponse, oauth2: GoogleOAuth2) {
  if (resp.error || !resp.access_token) {
    accountStore.set({ status: accountStore.get().profile ? "expired" : "signed-out", error: resp.error === "access_denied" ? null : "Sign-in didn't finish. Try again." });
    return;
  }
  if (!oauth2.hasGrantedAllScopes(resp, SCOPE)) {
    accountStore.set({ status: "signed-out", error: "SyncWave needs permission to view your YouTube playlists. Please allow it to continue." });
    return;
  }
  accountStore.set({
    status: "signed-in",
    token: resp.access_token,
    expiresAt: Date.now() + (resp.expires_in ?? 3600) * 1000 - 60_000,
    error: null,
  });
  save();
  try {
    accountStore.set({ profile: await fetchProfile() });
    save();
  } catch {
    /* profile is cosmetic */
  }
}

/** Open Google's consent popup. Call directly from a click handler. */
export function connect() {
  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) {
    // Script not ready yet (slow network): load it and ask for another tap.
    accountStore.set({ error: "Loading Google sign-in… tap again in a moment." });
    void preloadGoogle().then(() => accountStore.set({ error: null }));
    return;
  }
  tokenClient ??= oauth2.initTokenClient({
    client_id: GOOGLE_CLIENT_ID,
    scope: SCOPE,
    callback: (r) => void onToken(r, oauth2),
    error_callback: (e) => {
      // Popup closed or blocked.
      accountStore.set({
        status: accountStore.get().profile ? "expired" : "signed-out",
        error: e.type === "popup_failed_to_open" ? "Your browser blocked the Google sign-in popup. Allow popups for this site and try again." : null,
      });
    },
  });
  accountStore.set({ status: "connecting", error: null });
  // A returning user (we know their profile) skips the consent screen.
  tokenClient.requestAccessToken({ prompt: accountStore.get().profile ? "" : "consent" });
}

export function disconnect() {
  const { token } = accountStore.get();
  if (token) window.google?.accounts?.oauth2?.revoke(token, () => {});
  accountStore.set({ status: "signed-out", token: null, expiresAt: 0, profile: null, error: null });
  save();
}

// --- YouTube Data API (as the signed-in user) -------------------------------

class ExpiredError extends Error {}

async function api<T>(path: string, params: Record<string, string>): Promise<T> {
  const { token, expiresAt } = accountStore.get();
  if (!token || Date.now() > expiresAt) {
    accountStore.set({ status: "expired", token: null });
    save();
    throw new ExpiredError("Your YouTube session expired. Reconnect to continue.");
  }
  const url = new URL(`${API}/${path}`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) {
    accountStore.set({ status: "expired", token: null });
    save();
    throw new ExpiredError("Your YouTube session expired. Reconnect to continue.");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = body?.error?.errors?.[0]?.reason;
    if (reason === "quotaExceeded") throw new Error("YouTube's daily limit for this app was reached. Try again tomorrow.");
    if (reason === "channelNotFound") throw new Error("This Google account doesn't have a YouTube channel yet.");
    throw new Error(body?.error?.message || `YouTube request failed (${res.status})`);
  }
  return body as T;
}

export const isExpiredError = (e: unknown) => e instanceof ExpiredError;

interface Thumbs {
  default?: { url: string };
  medium?: { url: string };
  high?: { url: string };
}

async function fetchProfile(): Promise<YouTubeProfile | null> {
  const data = await api<{ items?: { snippet: { title: string; thumbnails: Thumbs } }[] }>("channels", { part: "snippet", mine: "true" });
  const ch = data.items?.[0];
  return ch ? { name: ch.snippet.title, avatar: ch.snippet.thumbnails.default?.url ?? null } : { name: "Your account", avatar: null };
}

// ISO-8601 duration ("PT3M42S") → seconds
function parseDuration(iso = ""): number | null {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!m) return null;
  const [, d = "0", h = "0", min = "0", s = "0"] = m;
  const total = +d * 86400 + +h * 3600 + +min * 60 + +s;
  return total > 0 ? total : null;
}

interface VideoResource {
  id: string;
  snippet?: { title: string; channelTitle: string; liveBroadcastContent?: string };
  contentDetails?: { duration?: string };
  status?: { embeddable?: boolean; privacyStatus?: string };
}

/** Only videos that can actually play in the room. */
function toTracks(videos: VideoResource[]): Track[] {
  return videos
    .filter((v) => v.snippet && v.status?.embeddable !== false && v.status?.privacyStatus !== "private" && v.snippet.liveBroadcastContent !== "live")
    .map((v) => ({
      source: "youtube" as const,
      id: `yt:${v.id}`,
      videoId: v.id,
      title: v.snippet!.title,
      artist: v.snippet!.channelTitle,
      duration: parseDuration(v.contentDetails?.duration),
      thumbnail: `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`,
    }));
}

const VIDEO_PARTS = "snippet,contentDetails,status";

export async function listLiked(pageToken?: string): Promise<Page<Track>> {
  const data = await api<{ items?: VideoResource[]; nextPageToken?: string }>("videos", {
    part: VIDEO_PARTS,
    myRating: "like",
    maxResults: "50",
    ...(pageToken ? { pageToken } : {}),
  });
  return { items: toTracks(data.items ?? []), next: data.nextPageToken ?? null };
}

export async function listPlaylists(pageToken?: string): Promise<Page<UserPlaylist>> {
  const data = await api<{
    items?: { id: string; snippet: { title: string; thumbnails: Thumbs }; contentDetails: { itemCount: number } }[];
    nextPageToken?: string;
  }>("playlists", { part: "snippet,contentDetails", mine: "true", maxResults: "50", ...(pageToken ? { pageToken } : {}) });
  return {
    items: (data.items ?? []).map((p) => ({
      id: p.id,
      title: p.snippet.title,
      count: p.contentDetails.itemCount,
      thumbnail: p.snippet.thumbnails.medium?.url ?? p.snippet.thumbnails.default?.url ?? null,
    })),
    next: data.nextPageToken ?? null,
  };
}

export async function listPlaylistTracks(playlistId: string, pageToken?: string): Promise<Page<Track>> {
  const items = await api<{ items?: { contentDetails: { videoId: string } }[]; nextPageToken?: string }>("playlistItems", {
    part: "contentDetails",
    playlistId,
    maxResults: "50",
    ...(pageToken ? { pageToken } : {}),
  });
  const ids = (items.items ?? []).map((i) => i.contentDetails.videoId).filter(Boolean);
  if (!ids.length) return { items: [], next: items.nextPageToken ?? null };
  // Second call fills in titles, durations and playability, in playlist order.
  const videos = await api<{ items?: VideoResource[] }>("videos", { part: VIDEO_PARTS, id: ids.join(",") });
  const byId = new Map((videos.items ?? []).map((v) => [v.id, v]));
  return { items: toTracks(ids.map((id) => byId.get(id)).filter((v): v is VideoResource => !!v)), next: items.nextPageToken ?? null };
}
