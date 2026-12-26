/* BibleWay service worker, shared by the server build and the static export.
 * Keep v2's public chapters readable across upgrades. Never clear other apps'
 * caches on a shared origin such as GitHub Pages. */
const STATIC = "bw-v2-static";
const PAGES = "bw-v2-pages";
const SHELL = new Set(["/", "/offline", "/manifest.webmanifest", "/icon.svg"]);
const STUDY_API = /^\/api\/(?:words?|xrefs|context|passage|dictionary|learn)\//;
const PRIVATE_PAGE = /^\/(?:account|compare|groups|learn|library|notes|plans|privacy|prophecy|saved|search|tools)(?:\/|$)/;
const PUBLIC_PAGE = /^\/(?:bible|dictionary|map|names|passage|people|places|themes|timeline|words)(?:\/|$)/;

function cacheable(response) {
  const policy = response.headers.get("Cache-Control") || "";
  const vary = response.headers.get("Vary") || "";
  return response.status === 200 && !response.redirected
    && !policy.split(",").some((item) => /^(?:private|no-store)(?:\s*=|$)/i.test(item.trim()))
    && !vary.split(",").some((item) => /^(?:cookie|authorization|\*)$/i.test(item.trim()));
}

async function read(name, request) {
  try {
    const cache = await caches.open(name);
    const hit = await cache.match(request);
    if (hit && cacheable(hit)) return hit;
    // Older workers saved private pages and some preference-dependent API results.
    if (hit) await cache.delete(request);
  } catch {
    // Storage may be unavailable, including on devices with private browsing.
  }
}

async function remember(name, request, response, pendingRead) {
  // Clone synchronously, before the caller starts consuming the body.
  const copy = cacheable(response) ? response.clone() : null;
  // A prior private entry may still be in the process of being evicted.
  if (pendingRead) await pendingRead;
  const cache = await caches.open(name);
  if (copy) await cache.put(request, copy);
  else if (response.status < 500) await cache.delete(request);
}

self.addEventListener("install", (event) => {
  // One missing icon or a private homepage must not discard the offline page.
  event.waitUntil(Promise.allSettled([...SHELL].map(async (path) => {
    const request = new Request(new URL(path, self.location.origin), { cache: "reload" });
    const response = await fetch(request).catch(() => null);
    if (path === "/offline" && (!response || response.redirected || response.status === 404)) {
      // Some static hosts serve only the exported offline.html file. Store it
      // at the same key as the extensionless route used by the server build.
      const exported = new Request(new URL("/offline.html", self.location.origin), { cache: "reload" });
      await remember(STATIC, request, await fetch(exported));
    } else if (response) {
      await remember(STATIC, request, response);
    }
  })).then(() => self.skipWaiting()));
});

// Older versions cached every navigation. Retire personal pages without
// discarding chapters that the reader downloaded before this upgrade.
async function retirePrivatePages() {
  const cache = await caches.open(PAGES);
  for (const request of await cache.keys()) {
    const { pathname, search } = new URL(request.url);
    const queryPage = search && (pathname === "/" || PUBLIC_PAGE.test(pathname));
    if (queryPage || PRIVATE_PAGE.test(pathname) || (pathname.startsWith("/api/") && !STUDY_API.test(pathname))) {
      await cache.delete(request);
    }
  }
}

self.addEventListener("activate", (event) => {
  event.waitUntil(Promise.allSettled([
    retirePrivatePages(),
    ...["bw-v1-static", "bw-v1-pages"].map(async (name) => caches.delete(name)),
  ]).then(() => self.clients.claim()));
});

async function offlinePage() {
  const fallback = await read(STATIC, new Request(new URL("/offline", self.location.origin)));
  return fallback || new Response("You are offline. Reconnect to open this page.", {
    status: 503,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const { origin, pathname, search } = new URL(request.url);
  if (origin !== self.location.origin || request.method !== "GET") return;
  if (request.headers.has("Authorization") || request.headers.has("Range") || request.cache === "no-store") return;

  const study = STUDY_API.test(pathname);
  const shell = SHELL.has(pathname) && !search;
  const asset = pathname.startsWith("/_next/static/") || shell;
  const data = pathname.startsWith("/search-index/") || pathname.startsWith("/api-data/");
  const navigation = request.mode === "navigate";
  // Keep accounts, sync, search queries and unrelated projects out of the cache.
  const queryPage = search && (pathname === "/" || PUBLIC_PAGE.test(pathname));
  if (navigation && (queryPage || PRIVATE_PAGE.test(pathname))) {
    event.respondWith(fetch(request).catch(offlinePage));
    return;
  }
  if (!study && !asset && !data && !(navigation && PUBLIC_PAGE.test(pathname))) return;

  const name = asset ? STATIC : PAGES;
  const cached = study ? read(name, request) : undefined;
  const network = fetch(request);
  // The browser may end a worker as soon as its response resolves. Hold it
  // open for the write without delaying the response or relying on storage.
  event.waitUntil(network.then((response) => remember(name, request, response, cached)).catch(() => {}));

  if (cached) {
    // Serve existing public study data while refreshing it in the background.
    event.respondWith(cached.then((hit) => hit || network.catch(() => Response.error())));
    return;
  }

  // Use current HTML and assets online. Offline, look in the cache that owns
  // this resource. Never substitute an HTML page for a script or JSON file.
  event.respondWith(network.catch(async () =>
    (await read(name, request)) || (navigation && !data ? offlinePage() : Response.error()),
  ));
});
