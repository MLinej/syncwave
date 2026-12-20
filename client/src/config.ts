// Backend URL resolution.
//
// By default the client talks to the same origin it was loaded from:
// - in development Vite proxies /api, /audio and /socket.io to the server
//   (see vite.config.ts), so phones on the LAN only need the Vite address;
// - in production the server serves the built client itself.
// Set VITE_BACKEND_URL only when the server lives on a different origin.
function resolveBackendUrl(): string {
  const envUrl = import.meta.env.VITE_BACKEND_URL as string | undefined;
  if (envUrl && envUrl.trim()) {
    return envUrl.trim().replace(/\/$/, "");
  }
  return window.location.origin;
}

export const BACKEND_URL = resolveBackendUrl();
export const SOCKET_URL = BACKEND_URL;
export const API_BASE_URL = `${BACKEND_URL}/api`;

// Google OAuth client for the optional "Connect YouTube" (personal playlists).
// A client ID is public by design; override per environment if needed.
export const GOOGLE_CLIENT_ID =
  (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim() ||
  "543147735312-2gptrbne7u2fudh99nqogs8ctfm6jl3p.apps.googleusercontent.com";
