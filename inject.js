"use strict";

(() => {
  const AD_FIELDS = ["adPlacements", "adSlots", "playerAds"];
  const ISOLATED_SOURCE = "yt-ad-blocker";
  let enabled = true;

  function isPlayerRequest(input) {
    try {
      const url = new URL(input?.url ?? input, window.location.href);
      if (url.hostname !== "youtube.com" && !url.hostname.endsWith(".youtube.com")) {
        return false;
      }
      return /^\/youtubei\/v1\/(player|get_watch|next)\/?$/.test(url.pathname) ||
        (url.pathname === "/watch" && url.searchParams.get("pbj") === "1");
    } catch (_) {
      return false;
    }
  }

  function stripPlayerAds(payload) {
    let changed = false;
    // get_watch and PBJ can wrap the playerResponse in an array.
    for (const entry of Array.isArray(payload) ? payload : [payload]) {
      for (const player of [entry, entry?.playerResponse, entry?.response?.playerResponse]) {
        if (!player || typeof player !== "object") continue;
        for (const field of AD_FIELDS) {
          if (Object.hasOwn(player, field) && Reflect.deleteProperty(player, field)) {
            changed = true;
          }
        }
      }
    }
    return changed;
  }

  function hookInitialPlayerResponse() {
    let stored = window.ytInitialPlayerResponse;
    if (enabled) stripPlayerAds(stored);
    Object.defineProperty(window, "ytInitialPlayerResponse", {
      configurable: true,
      get() { return stored; },
      set(value) {
        if (enabled) stripPlayerAds(value);
        stored = value;
      }
    });
  }

  function preserveResponseMetadata(replacement, metadata) {
    const clone = replacement.clone;
    Object.defineProperties(replacement, {
      url: { configurable: true, value: metadata.url },
      type: { configurable: true, value: metadata.type },
      redirected: { configurable: true, value: metadata.redirected },
      clone: {
        configurable: true,
        writable: true,
        value() { return preserveResponseMetadata(clone.call(this), metadata); }
      }
    });
    return replacement;
  }

  async function rewritePlayerResponse(response) {
    if (!enabled || !response.ok) return response;
    try {
      const data = await response.clone().json();
      if (!enabled || !stripPlayerAds(data)) return response;

      const headers = new Headers(response.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      const replacement = new Response(JSON.stringify(data), {
        status: response.status,
        statusText: response.statusText,
        headers
      });
      const { url, type, redirected } = response;
      return preserveResponseMetadata(replacement, { url, type, redirected });
    } catch (_) {
      return response;
    }
  }

  function hookFetch() {
    const fetch = window.fetch;
    if (typeof fetch !== "function") return;

    window.fetch = function(input) {
      const request = fetch.apply(this, arguments);
      return enabled && isPlayerRequest(input) ? request.then(rewritePlayerResponse) : request;
    };
  }

  function hookXhr() {
    if (typeof XMLHttpRequest !== "function") return;

    const prototype = XMLHttpRequest.prototype;
    const open = prototype.open;
    const playerRequests = new WeakMap();

    prototype.open = function(method, url) {
      // Reset the cache on reuse and track the request before a synchronous event can read it.
      playerRequests.delete(this);
      if (isPlayerRequest(url)) playerRequests.set(this, {});
      return open.apply(this, arguments);
    };

    // Filtering in the getters also covers listeners installed before open() or send().
    for (const property of ["response", "responseText"]) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
      Object.defineProperty(prototype, property, {
        ...descriptor,
        get() {
          const raw = descriptor.get.call(this);
          const request = playerRequests.get(this);
          if (!enabled || !request || this.readyState !== 4 || this.status < 200 || this.status >= 300) {
            return raw;
          }
          if (this.responseType === "json") {
            if (!("body" in request)) {
              stripPlayerAds(raw);
              request.body = raw;
            }
            return request.body;
          }
          if (typeof raw !== "string") return raw;
          if (!("body" in request)) {
            request.body = raw;
            try {
              const data = JSON.parse(raw);
              if (stripPlayerAds(data)) request.body = JSON.stringify(data);
            } catch (_) { /* Preserve non-JSON responses. */ }
          }
          return request.body;
        }
      });
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    if (event.data?.source === ISOLATED_SOURCE && typeof event.data.enabled === "boolean") {
      enabled = event.data.enabled;
    }
  });

  try { hookInitialPlayerResponse(); } catch (_) {}
  try { hookFetch(); } catch (_) {}
  try { hookXhr(); } catch (_) {}
})();
