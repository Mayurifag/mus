/// <reference types="@sveltejs/kit" />
/// <reference lib="webworker" />

import { version } from "$app/env";
import { immutable, assets, prerendered } from "$app/manifest";
import { isStaticAsset, shouldSkipCache } from "$lib/utils/serviceWorkerCache";

declare const self: ServiceWorkerGlobalScope;

const CACHE_PREFIX = "mus-cache-";
const CACHE_NAME = `${CACHE_PREFIX}${version}`;
const ASSETS_TO_CACHE = [...immutable, ...assets, ...prerendered].map(
  (asset) => new URL(asset.path, self.location.href).pathname,
);

self.addEventListener("install", (event) => {
  async function addAllToCache() {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(ASSETS_TO_CACHE).catch((reason) => {
      console.error(`[SW] Failed to cache assets:`, reason);
    });
  }

  event.waitUntil(addAllToCache().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  async function deleteOldCaches() {
    const keys = await caches.keys();
    for (const key of keys) {
      if (key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME) {
        await caches.delete(key);
      }
    }
  }

  event.waitUntil(deleteOldCaches().then(() => self.clients.claim()));
});

async function fetchAsset(request: Request) {
  let cache: Cache;
  try {
    cache = await caches.open(CACHE_NAME);
    const cachedResponse = await cache.match(request);
    if (cachedResponse) return cachedResponse;
  } catch (error) {
    console.error("[SW] Failed to read cached asset:", error);
    return fetch(request);
  }

  const response = await fetch(request);
  if (response.ok) {
    try {
      await cache.put(request, response.clone());
    } catch (error) {
      console.error("[SW] Failed to cache asset:", error);
    }
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;

  if (
    request.method !== "GET" ||
    request.url.startsWith("chrome-extension://")
  ) {
    return;
  }

  const url = new URL(request.url);

  if (isStaticAsset(url.pathname)) {
    event.respondWith(fetchAsset(request));
    return;
  }

  if (shouldSkipCache(url.pathname)) {
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(CACHE_NAME);
        const rootResponse = await cache.match("/");
        return (
          rootResponse ??
          new Response("You are currently offline.", {
            status: 503,
            headers: { "Content-Type": "text/plain" },
          })
        );
      }),
    );
  }
});
