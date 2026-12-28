const CACHE_NAME = "smart-finance-shell-v6";
const SHELL_ASSETS = [
  "/static/manifest.json",
  "/static/icon.svg",
  "/static/app.js?v=6.0",
];

const OFFLINE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="theme-color" content="#090D16" />
  <title>Offline — Smart Finance</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
      background: radial-gradient(circle at top right, #112238 0%, #090D16 55%, #070A12 100%);
      color: #F1F5F9;
    }
    .card {
      width: 100%;
      max-width: 360px;
      padding: 28px 24px;
      border-radius: 24px;
      text-align: center;
      background: rgba(15, 23, 42, 0.92);
      border: 1px solid rgba(148, 163, 184, 0.18);
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    }
    .badge {
      width: 60px;
      height: 60px;
      margin: 0 auto 14px;
      border-radius: 18px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 28px;
      background: rgba(245, 158, 11, 0.15);
      border: 1px solid rgba(245, 158, 11, 0.35);
    }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 800; }
    p { margin: 0 0 20px; font-size: 13px; line-height: 1.6; color: #94A3B8; }
    button {
      width: 100%;
      padding: 12px 16px;
      border: 0;
      border-radius: 14px;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      color: #020617;
      background: linear-gradient(90deg, #10B981, #14B8A6);
    }
    button:hover { opacity: 0.92; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">📡</div>
    <h1>You're Offline</h1>
    <p>Smart Finance needs a connection to sync your wallets and transactions safely. Reconnect and try again.</p>
    <button type="button" onclick="window.location.reload()">Try Again</button>
  </div>
</body>
</html>`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(SHELL_ASSETS.map((url) => cache.add(url)))
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache financial API responses; return clean JSON error if offline
  if (url.pathname.startsWith("/api/")) {
    event.respondWith(
      fetch(req).catch(
        () =>
          new Response(
            JSON.stringify({ error: "You are offline. Reconnect and try again." }),
            { status: 503, headers: { "Content-Type": "application/json" } }
          )
      )
    );
    return;
  }

  // Page navigations: network-first, fallback to styled offline page
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).catch(
        () =>
          new Response(OFFLINE_HTML, {
            status: 503,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          })
      )
    );
    return;
  }

  // Same-origin static assets: network-first with cache fallback
  if (url.pathname.startsWith("/static/")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
  }
});