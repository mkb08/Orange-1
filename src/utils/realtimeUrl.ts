/**
 * Where browsers must open WebSockets to reach the backend.
 *
 * Production runs the UI on Vercel and the API on Render; Vercel proxies `/api/*` to Render but cannot
 * proxy WebSocket upgrades, so `/api/health` reports the backend's public WebSocket base URL
 * (`wss://<render-host>`). When it reports none (local dev, single host) the page origin is used.
 */
let cached: Promise<string | null> | null = null;

export function getRealtimeWsBase(): Promise<string | null> {
  if (!cached) {
    cached = fetch('/api/health')
      .then((res) => (res.ok ? (res.json() as Promise<{ realtimeBaseUrl?: unknown }>) : Promise.reject(new Error(String(res.status)))))
      .then((data) => (typeof data.realtimeBaseUrl === 'string' && /^wss?:\/\//i.test(data.realtimeBaseUrl) ? data.realtimeBaseUrl : null))
      .catch(() => {
        cached = null; // retry on the next call
        return null;
      });
  }
  return cached;
}

/** Same-origin WebSocket base (`wss://page.host`) — used when the backend reports no separate host. */
export function sameOriginWsBase(): string {
  return `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`;
}
