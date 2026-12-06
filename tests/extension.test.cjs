const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");

function loadScript(name, context) {
  vm.runInNewContext(fs.readFileSync(path.join(root, name), "utf8"), context, {
    filename: name
  });
}

test("popup setting updates network rules and storage together", async () => {
  let messageListener;
  const calls = [];
  const chrome = {
    tabs: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
    declarativeNetRequest: {
      updateEnabledRulesets: async (options) => calls.push(options)
    },
    storage: {
      local: {
        get: async () => ({ enabled: false }),
        set: async (value) => calls.push(value)
      }
    },
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener(listener) { messageListener = listener; } }
    }
  };
  loadScript("background.js", { chrome });

  const response = await new Promise((resolve) => {
    assert.equal(messageListener({ type: "SET_ENABLED", enabled: false }, {}, resolve), true);
  });
  assert.equal(response.enabled, false);
  assert.deepEqual([...calls[0].disableRulesetIds], ["youtube_ads"]);
  assert.equal(calls[1].enabled, false);
});

function createPlayerFixture({ active = false, duration = 15 } = {}) {
  const listeners = new Map();
  const observers = new Map();
  const postedStates = [];
  let storageListener;
  let interval;
  let buttons = [];
  let overlay = null;
  let now = 10000;
  const video = {
    tagName: "VIDEO",
    currentSrc: active ? "https://video.example/ad" : "https://video.example/outgoing-content",
    currentTime: 2,
    duration,
    readyState: 2,
    muted: false,
    playbackRate: 1.25,
    paused: true,
    closest: () => player,
    play() { assert.fail("the extension should not resume a user-paused video"); }
  };
  const player = {
    isConnected: true,
    adClass: active ? "ad-showing" : "",
    matches: (selector) => selector.split(", ").includes(`.${player.adClass}`),
    querySelector(selector) {
      if (selector === "video") return video;
      if (selector === ".ytp-ad-player-overlay-layout") return overlay;
      return null;
    },
    querySelectorAll: (selector) => selector.includes(".ytp-ad-skip-button-modern") ? buttons : []
  };
  const document = {
    documentElement: { appendChild() {} },
    body: {},
    createElement: () => ({}),
    getElementById: (id) => id === "movie_player" ? player : null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (event, listener) => listeners.set(event, listener)
  };
  const chrome = {
    runtime: {
      sendMessage: async () => ({ active: true }),
      onMessage: { addListener() {} }
    },
    storage: {
      local: { get: (_key, callback) => callback({ enabled: true }) },
      onChanged: { addListener(listener) { storageListener = listener; } }
    }
  };

  loadScript("content.js", {
    chrome, document, URL, Date: { now: () => now },
    window: {
      setInterval(callback) { interval = callback; },
      postMessage(message) { postedStates.push(message.enabled); },
      addEventListener() {},
      location: { origin: "https://www.youtube.com", href: "https://www.youtube.com/watch?v=abcdefghijk", pathname: "/watch" }
    },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe(target) { observers.set(target, this.callback); }
      disconnect() {}
    }
  });

  return {
    player, video, postedStates, interval,
    setButtons(elements) { buttons = elements; },
    setOverlay(element) { overlay = element; },
    advance(ms) { now += ms; },
    notifyPlayer() { observers.get(player)(); },
    dispatch(event) { return listeners.get(event)({ target: video }); },
    disable() { storageListener({ enabled: { newValue: false } }, "local"); }
  };
}

test("an ad seeks as soon as media data is available and restores playback after the ad", () => {
  const fixture = createPlayerFixture({ active: true, duration: NaN });
  const { player, video } = fixture;
  assert.equal(video.currentTime, 2);
  assert.equal(video.muted, true);
  assert.equal(video.playbackRate, 16);

  video.readyState = 1;
  video.duration = 15;
  fixture.dispatch("durationchange");
  assert.equal(video.currentTime, 2, "metadata alone is too early to seek a MediaSource ad");
  video.readyState = 2;
  fixture.dispatch("loadeddata");
  assert.equal(video.currentTime, 15);

  player.adClass = "";
  fixture.notifyPlayer();
  assert.equal(video.muted, false);
  assert.equal(video.playbackRate, 1.25);

  video.currentTime = 42;
  fixture.interval();
  assert.equal(video.currentTime, 42, "a user-paused main video stays put");
});

test("ad-interrupting never seeks the outgoing content source or a source returned by the skip button", async () => {
  const fixture = createPlayerFixture();
  const { player, video } = fixture;
  player.adClass = "ad-interrupting";
  fixture.notifyPlayer();
  assert.equal(video.currentTime, 2);
  assert.equal(video.playbackRate, 1.25);

  video.currentSrc = "https://video.example/preroll";
  video.currentTime = 0;
  await fixture.dispatch("yt-navigate-finish");
  assert.equal(video.currentTime, 15);
  assert.equal(video.playbackRate, 16);

  let clicks = 0;
  const button = {
    disabled: true,
    getAttribute: () => null,
    getClientRects: () => [1],
    click() {
      clicks++;
      video.currentSrc = "https://video.example/main";
      video.duration = 200;
      video.currentTime = 34;
    }
  };
  fixture.setButtons([button]);
  fixture.notifyPlayer();
  assert.equal(clicks, 0);

  button.disabled = false;
  fixture.notifyPlayer();
  fixture.dispatch("timeupdate");
  assert.equal(clicks, 1);
  assert.equal(video.currentTime, 34);
  assert.equal(video.muted, false);
  assert.equal(video.playbackRate, 1.25);
});

test("a new source is protected even if the player leaves the ad class in place", () => {
  const fixture = createPlayerFixture({ active: true });
  const { video } = fixture;
  assert.equal(video.currentTime, 15);
  video.currentSrc = "https://video.example/main";
  video.currentTime = 8;
  video.duration = 210;
  fixture.dispatch("loadedmetadata");
  assert.equal(video.currentTime, 8);
  assert.equal(video.muted, false);
  assert.equal(video.playbackRate, 1.25);
});

test("a skip button that leaves the same ad playing falls back to seeking", () => {
  const fixture = createPlayerFixture();
  const { player, video } = fixture;
  let clicks = 0;
  fixture.setButtons([{ getAttribute: () => null, getClientRects: () => [1], click: () => clicks++ }]);
  video.currentSrc = "https://video.example/ad";
  player.adClass = "ad-showing";
  fixture.notifyPlayer();
  assert.equal(clicks, 1);
  assert.equal(video.currentTime, 2);
  fixture.advance(400);
  fixture.dispatch("timeupdate");
  assert.equal(video.currentTime, 15);
  assert.equal(video.muted, true);
});

test("a new visible ad overlay confirms a second creative in a continuous ad break", () => {
  const fixture = createPlayerFixture({ active: true });
  const { video } = fixture;
  const firstOverlay = { getClientRects: () => [1] };
  fixture.setOverlay(firstOverlay);
  fixture.notifyPlayer();

  video.currentSrc = "https://video.example/second-ad";
  video.currentTime = 0;
  video.duration = 20;
  fixture.dispatch("loadeddata");
  assert.equal(video.currentTime, 0, "a lingering overlay does not identify new media");

  fixture.setOverlay({ getClientRects: () => [1] });
  fixture.notifyPlayer();
  assert.equal(video.currentTime, 20);
  assert.equal(video.muted, true);
  assert.equal(video.playbackRate, 16);
});

test("DOM mutation bursts schedule at most one content scan per 100ms", () => {
  let mutationCallback;
  let timerId = 0;
  const timers = new Map();
  const document = {
    documentElement: { appendChild() {} },
    body: { nodeType: 1 },
    createElement: () => ({ id: "", textContent: "" }),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {}
  };
  const chrome = {
    runtime: {
      sendMessage: async () => ({ active: true }),
      onMessage: { addListener() {} }
    },
    storage: {
      local: { get: (_key, callback) => callback({ enabled: true }) },
      onChanged: { addListener() {} }
    }
  };
  loadScript("content.js", {
    chrome,
    document,
    URL,
    window: {
      setTimeout(callback) {
        const id = ++timerId;
        timers.set(id, callback);
        return id;
      },
      clearTimeout(id) { timers.delete(id); },
      setInterval() { return 1; },
      postMessage() {},
      addEventListener() {},
      location: { origin: "https://www.youtube.com", href: "https://www.youtube.com/", pathname: "/" }
    },
    MutationObserver: class {
      constructor(callback) { mutationCallback = callback; }
      observe() {}
      disconnect() {}
    }
  });

  for (let i = 0; i < 100; i++) mutationCallback();
  assert.equal(timers.size, 1, "a mutation burst should queue only one scan");

  const [runScheduledTick] = timers.values();
  timers.clear();
  runScheduledTick();
  for (let i = 0; i < 100; i++) mutationCallback();
  assert.equal(timers.size, 1, "a later burst should schedule one new scan");
});

test("video state is restored when extension is disabled mid-ad", () => {
  const fixture = createPlayerFixture({ active: true });
  assert.equal(fixture.video.muted, true);
  fixture.disable();
  assert.equal(fixture.video.muted, false);
  assert.equal(fixture.video.playbackRate, 1.25);
  assert.deepEqual(fixture.postedStates, [true, false]);
});

test("main-world script strips ad fields and follows the popup state", async () => {
  let messageListener;
  let attestationRequests = 0;
  const window = {
    location: { href: "https://www.youtube.com/watch?v=abcdefghijk", origin: "https://www.youtube.com" },
    addEventListener(type, listener) {
      if (type === "message") messageListener = listener;
    },
    fetch: async (input) => {
      if (String(input).includes("/youtubei/v1/att")) {
        attestationRequests++;
        return new Response('{"attestation":"ok"}', {
          headers: { "content-type": "application/json" }
        });
      }
      return new Response(JSON.stringify({
        playabilityStatus: { status: "OK" },
        streamingData: { formats: [{ url: "https://video.example/stream" }] },
        adPlacements: [{}],
        adSlots: [{}],
        playerAds: [{}],
        auxiliaryUi: { message: "preserved player UI data" }
      }), { headers: { "content-type": "application/json" } });
    }
  };

  loadScript("inject.js", { window, Response, Headers, URL });

  window.ytInitialPlayerResponse = { playabilityStatus: { status: "OK" }, adPlacements: [{}] };
  assert.equal(window.ytInitialPlayerResponse.adPlacements, undefined);

  const filtered = await window.fetch("https://www.youtube.com/youtubei/v1/player");
  const filteredBody = await filtered.json();
  assert.equal(filteredBody.adSlots, undefined);
  assert.equal(filteredBody.playerAds, undefined);
  assert.equal(filteredBody.streamingData.formats[0].url, "https://video.example/stream");
  assert.equal(filteredBody.auxiliaryUi.message, "preserved player UI data");
  assert.equal(filteredBody.playabilityStatus.status, "OK");

  messageListener({ source: window, origin: window.location.origin,
    data: { source: "yt-ad-blocker", enabled: false } });
  window.ytInitialPlayerResponse = { adPlacements: [{}] };
  assert.equal(window.ytInitialPlayerResponse.adPlacements.length, 1);

  const unfiltered = await window.fetch("https://www.youtube.com/youtubei/v1/player");
  assert.equal((await unfiltered.json()).adSlots.length, 1);

  const attestation = await window.fetch("https://www.youtube.com/youtubei/v1/att");
  assert.deepEqual(await attestation.json(), { attestation: "ok" });
  assert.equal(attestationRequests, 1, "attestation request should reach YouTube");
});

test("SPA player payloads are filtered without modifying unrelated fetch responses", async () => {
  const body = [{ playerResponse: { adPlacements: [{}], videoDetails: { videoId: "abcdefghijk" } } }];
  const window = {
    location: { href: "https://www.youtube.com/watch?v=abcdefghijk" },
    addEventListener() {},
    fetch: async () => new Response(JSON.stringify(body))
  };
  loadScript("inject.js", { window, Response, Headers, URL });

  const getWatch = await window.fetch(new Request("https://www.youtube.com/youtubei/v1/get_watch?key=test"));
  const next = await window.fetch("/youtubei/v1/next");
  const watch = await window.fetch(new URL("/watch?v=abcdefghijk&pbj=1", window.location.href));
  for (const response of [getWatch, next, watch]) {
    const copy = response.clone();
    const expected = [{ playerResponse: { videoDetails: { videoId: "abcdefghijk" } } }];
    assert.deepEqual(await response.json(), expected);
    assert.deepEqual(await copy.json(), expected);
  }

  const external = await window.fetch("https://example.com/youtubei/v1/player");
  assert.deepEqual(await external.json(), body);
});

test("player bootstrap and nested page data filter companion ads and ad scheduling", () => {
  const window = { addEventListener() {} };
  loadScript("inject.js", { window, URL });

  window.ytplayer = {};
  window.ytplayer.bootstrapPlayerResponse = { adBreakHeartbeatParams: {}, streamingData: { formats: [1] } };
  window.ytplayer.config = { args: { raw_player_response: { adSlots: [1] } } };
  window.ytplayer.config.args.player_response = JSON.stringify({ adPlacements: [1], videoDetails: { id: "main" } });
  assert.deepEqual(window.ytplayer.bootstrapPlayerResponse, { streamingData: { formats: [1] } });
  assert.deepEqual(window.ytplayer.config.args.raw_player_response, {});
  assert.deepEqual(JSON.parse(window.ytplayer.config.args.player_response), { videoDetails: { id: "main" } });

  window.ytInitialData = { contents: [{ aboveFeedAdLayoutRenderer: {} }, { videoRenderer: { id: "main" } }] };
  assert.deepEqual(window.ytInitialData.contents, [{ videoRenderer: { id: "main" } }]);
});

test("XHR filters text and native JSON before earlier listeners can read them and resets on reuse", () => {
  const original = { playerAds: [{}], videoDetails: { videoId: "abcdefghijk" } };
  class XMLHttpRequest {
    responseType = "";
    readyState = 0;
    status = 200;
    open() {
      this.data = structuredClone(original);
      this.readyState = 1;
    }
    send() {
      this.readyState = 4;
      this.onreadystatechange();
    }
    get response() { return this.responseType === "json" ? this.data : this.responseText; }
    get responseText() {
      if (this.responseType === "json") throw new Error("InvalidStateError");
      return JSON.stringify(this.data);
    }
  }
  const window = { location: { href: "https://www.youtube.com/" }, addEventListener() {} };
  loadScript("inject.js", { window, XMLHttpRequest, URL });

  const xhr = new XMLHttpRequest();
  let body;
  xhr.onreadystatechange = () => { body = xhr.response; };
  xhr.open("POST", "/youtubei/v1/player?test=1");
  xhr.responseType = "json";
  xhr.send();
  assert.deepEqual(body, { videoDetails: original.videoDetails });
  assert.equal(xhr.response, body);
  assert.throws(() => xhr.responseText, /InvalidStateError/);

  xhr.open("GET", new URL("https://www.youtube.com/watch?pbj=1"));
  xhr.responseType = "text";
  xhr.send();
  assert.deepEqual(JSON.parse(body), { videoDetails: original.videoDetails });
  assert.equal(xhr.responseText, body);

  xhr.open("POST", "/youtubei/v1/att");
  xhr.send();
  assert.deepEqual(JSON.parse(body), original);
});

test("manifest loads the player hook before the isolated content script", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  const [injected, isolated] = manifest.content_scripts;
  assert.deepEqual(injected.js, ["inject.js"]);
  assert.equal(injected.world, "MAIN");
  assert.equal(injected.run_at, "document_start");
  assert.deepEqual(isolated.js, ["content.js"]);
  const rules = JSON.parse(fs.readFileSync(path.join(root, "rules.json"), "utf8"));
  const blockRules = rules.filter(({ action }) => action.type === "block");
  assert.ok(blockRules.every(({ condition }) =>
    condition.initiatorDomains.includes("youtube.com") &&
    condition.resourceTypes.every((type) => ["image", "ping", "stylesheet", "font", "object"].includes(type)) &&
    !/\/youtubei\/|\/qoe/.test(condition.urlFilter ?? "")
  ), "the network rules should allow player control and media requests");
});

test("global switch restores the previous ruleset when storage fails", async () => {
  let messageListener;
  const updates = [];
  const chrome = {
    tabs: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
    declarativeNetRequest: {
      updateEnabledRulesets: async (options) => updates.push(options)
    },
    storage: { local: {
      get: async () => ({ enabled: true }),
      set: async () => { throw new Error("Storage unavailable"); }
    } },
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener(listener) { messageListener = listener; } }
    }
  };
  loadScript("background.js", { chrome, URL });

  const response = await new Promise((resolve) => {
    messageListener({ type: "SET_ENABLED", enabled: false }, {}, resolve);
  });
  assert.match(response.error, /Storage unavailable/);
  assert.deepEqual([...updates[0].disableRulesetIds], ["youtube_ads"]);
  assert.deepEqual([...updates[1].enableRulesetIds], ["youtube_ads"]);
});

test("video exceptions and tab pause allow requests only in that tab", async () => {
  let messageListener;
  const local = { enabled: true, excludedVideos: [], excludedChannels: [] };
  const session = {};
  let rules = [];
  function read(store, keys) {
    return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, store[key]]));
  }
  const chrome = {
    tabs: {
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
      sendMessage: async () => {}
    },
    declarativeNetRequest: {
      getSessionRules: async () => rules,
      getEnabledRulesets: async () => ["youtube_ads"],
      updateSessionRules: async ({ removeRuleIds = [], addRules = [] }) => {
        rules = rules.filter((rule) => !removeRuleIds.includes(rule.id)).concat(addRules);
      }
    },
    storage: {
      local: {
        get: async (keys) => read(local, keys),
        set: async (values) => Object.assign(local, values)
      },
      session: {
        get: async (keys) => read(session, keys),
        set: async (values) => Object.assign(session, values)
      }
    },
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener(listener) { messageListener = listener; } }
    }
  };
  loadScript("background.js", { chrome, URL });
  const send = (message, sender = {}) => new Promise((resolve) => {
    assert.equal(messageListener(message, sender, resolve), true);
  });
  const sender = { tab: { id: 7 }, url: "https://www.youtube.com/watch?v=abcdefghijk" };
  const channelId = `UC${"a".repeat(22)}`;
  await send({ type: "SYNC_TAB_CONTEXT", context: { videoId: "abcdefghijk", channelId } }, sender);
  const excluded = await send({ type: "TOGGLE_EXCEPTION", tabId: 7, kind: "video" });
  assert.equal(excluded.active, false);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].action.type, "allow");
  assert.deepEqual([...rules[0].condition.tabIds], [7]);

  const restored = await send({ type: "TOGGLE_EXCEPTION", tabId: 7, kind: "video" });
  assert.equal(restored.active, true);
  assert.equal(rules.length, 0);

  const paused = await send({ type: "SET_TAB_PAUSED", tabId: 7, paused: true });
  assert.equal(paused.active, false);
  assert.equal(rules.length, 1);
  const resumed = await send({ type: "SET_TAB_PAUSED", tabId: 7, paused: false });
  assert.equal(resumed.active, true);
  assert.equal(rules.length, 0);

  const channel = await send({ type: "TOGGLE_EXCEPTION", tabId: 7, kind: "channel" });
  assert.equal(channel.excludedChannel, true);
  assert.equal(rules.length, 1);
  await send({ type: "REPORT_STATS", hidden: 3, skipped: 1 }, sender);
  const state = await send({ type: "GET_STATE", tabId: 7 });
  assert.equal(state.rulesEnabled, true);
  assert.equal(state.stats.hidden, 3);
  assert.equal(state.stats.skipped, 1);
  assert.equal(state.excludedChannelCount, 1);
});
