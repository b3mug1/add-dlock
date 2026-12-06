"use strict";

(() => {
  const AD_FIELDS = new Set([
    "adPlacements", "adSlots", "playerAds", "adBreakHeartbeatParams"
  ]);
  const AD_RENDERERS = new Set([
    "adBreakServiceRenderer",
    "adSlotRenderer", "actionCompanionAdRenderer", "aboveFeedAdLayoutRenderer",
    "inFeedAdLayoutRenderer", "displayAdRenderer"
  ]);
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
    const pending = [payload];
    const seen = new WeakSet();
    while (pending.length) {
      const value = pending.pop();
      if (!value || typeof value !== "object" || seen.has(value)) continue;
      seen.add(value);
      if (Array.isArray(value)) {
        for (let index = value.length - 1; index >= 0; index--) {
          const child = value[index];
          const fields = child && typeof child === "object" ? Object.keys(child) : [];
          if (fields.length === 1 && AD_RENDERERS.has(fields[0]) && !Object.isSealed(value)) {
            value.splice(index, 1);
            changed = true;
          } else {
            pending.push(child);
          }
        }
        continue;
      }
      for (const [key, child] of Object.entries(value)) {
        if (AD_FIELDS.has(key) || AD_RENDERERS.has(key)) {
          changed = Reflect.deleteProperty(value, key) || changed;
        } else if (child && typeof child === "object") {
          pending.push(child);
        }
      }
    }
    return changed;
  }

  function watchAssignment(object, key, transform) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor && (!descriptor.configurable || !("value" in descriptor) || !descriptor.writable)) return;
    if (!descriptor && !Object.isExtensible(object)) return;
    let stored = transform(object[key]);
    Object.defineProperty(object, key, {
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
      get() { return stored; },
      set(value) { stored = transform(value); }
    });
  }

  function filterBootstrap(value) {
    if (enabled) stripPlayerAds(value);
    return value;
  }

  function filterSerializedPlayerResponse(response) {
    if (typeof response !== "string") return filterBootstrap(response);
    if (!enabled) return response;
    try {
      const data = JSON.parse(response);
      if (stripPlayerAds(data)) return JSON.stringify(data);
    } catch (_) { /* Preserve non-JSON player arguments. */ }
    return response;
  }

  function hookPlayerBootstrap() {
    const observed = new WeakSet();
    function watch(object, setup) {
      if (object && typeof object === "object" && !observed.has(object)) {
        observed.add(object);
        setup(object);
      }
      return object;
    }
    function setupArgs(args) {
      watchAssignment(args, "raw_player_response", filterBootstrap);
      watchAssignment(args, "player_response", filterSerializedPlayerResponse);
    }
    function setupConfig(config) {
      watchAssignment(config, "args", (args) => watch(args, setupArgs));
    }
    watchAssignment(window, "ytplayer", (player) => watch(player, (value) => {
      watchAssignment(value, "bootstrapPlayerResponse", filterBootstrap);
      watchAssignment(value, "config", (config) => watch(config, setupConfig));
    }));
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

  try { watchAssignment(window, "ytInitialPlayerResponse", filterBootstrap); } catch (_) {}
  try { watchAssignment(window, "ytInitialData", filterBootstrap); } catch (_) {}
  try { hookPlayerBootstrap(); } catch (_) {}
  try { hookFetch(); } catch (_) {}
  try { hookXhr(); } catch (_) {}
})();
