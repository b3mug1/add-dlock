"use strict";

(() => {
  const STYLE_ID = "yt-ad-blocker-style";
  const AD_STATE = ".ad-showing, .ad-interrupting";
  const AD_OVERLAY = ".ytp-ad-player-overlay-layout";
  const HAVE_CURRENT_DATA = 2;
  const SKIP_RETRY_MS = 400;

  const AD_SELECTORS = [
    "ytd-ad-slot-renderer",
    "ytd-display-ad-renderer",
    "ytd-above-feed-ad-layout-renderer",
    "yt-above-feed-ad-layout-renderer",
    "yt-above-feed-ad-layout-view-model",
    "ytd-in-feed-ad-layout-renderer",
    "yt-in-feed-ad-layout-view-model",
    "yt-action-companion-ad-view-model",
    "#secondary :is(yt-lockup-view-model, yt-top-banner-image-text-icon-buttoned-layout-view-model):has(yt-ad-avatar-lockup-view-model)",
    "ytd-promoted-video-renderer",
    "ytd-promoted-sparkles-web-renderer",
    "ytd-search-pyv-renderer",
    "ytd-banner-promo-renderer",
    "ytd-statement-banner-renderer",
    "ytd-rich-item-renderer[is-ad]",
    "#player-ads",
    "#masthead-ad",
    ".ytp-ad-overlay-container",
    ".ytp-ad-text-overlay",
    ".ytp-ad-image-overlay",
    ".ytp-ad-module",
    ".ytp-ad-player-overlay",
    ".ytp-ad-player-overlay-layout",
    ".video-ads",
    "ytd-action-companion-ad-renderer",
    "ytd-watch-next-secondary-results-renderer ytd-compact-promoted-video-renderer"
  ];

  // ── Селекторы диалога "Блокировщик рекламы обнаружен" ─────────────────────
  const ENFORCEMENT_SELECTORS = [
    // Основной диалог-оверлей (enforcement message)
    "yt-mealmaker-dialog-host",
    "ytd-enforcement-message-view-model",
    // Попап с предупреждением
    ".yt-mealmaker-dialog-host",
    // Оверлей который перекрывает плеер
    ".ytd-enforcement-message-view-model"
  ];

  const SKIP_SELECTORS = [
    ".ytp-ad-skip-button-modern",
    ".ytp-skip-ad-button",
    ".ytp-ad-skip-button",
    ".ytp-ad-skip-button-slot button"
  ].join(",");

  let enabled = true;
  let globallyEnabled = true;
  let contextKey = "";
  let lastContextCheck = 0;
  let lastScan = 0;
  const seenAds = new WeakSet();
  const contentSources = new WeakMap();
  let player = null;
  let playerObserver = null;
  let ad = null;
  let observer = null;
  let observerTickTimer = null;

  // ── CSS-скрытие рекламных блоков ──────────────────────────────────────────
  function updateStyle() {
    const existing = document.getElementById(STYLE_ID);
    if (!enabled) {
      existing?.remove();
      return;
    }
    if (existing || !document.documentElement) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    // Keep the active player's ad controls visible so the skip button can be used.
    const adSelectors = AD_SELECTORS.map((selector) =>
      `${selector}:not(#movie_player.ad-showing *, #movie_player.ad-interrupting *)`
    );
    const allSelectors = [...adSelectors, ...ENFORCEMENT_SELECTORS];
    style.textContent = `
      ${allSelectors.join(",\n")} { display: none !important; }

      /* Разблокировать скролл страницы если диалог его заблокировал */
      body.yt-ad-blocker-active { overflow: auto !important; }

    `;
    document.documentElement.appendChild(style);
  }

  // ── Удалить enforcement-диалог "Блокировщик рекламы обнаружен" ───────────
  function removeEnforcementDialog() {
    if (!enabled) return;
    if (!ENFORCEMENT_SELECTORS.some(selector => document.querySelector(selector))) return;

    // Удалить все элементы диалога из DOM
    for (const selector of ENFORCEMENT_SELECTORS) {
      try {
        document.querySelectorAll(selector).forEach(el => el.remove());
      } catch (_) {}
    }
    document.querySelectorAll("tp-yt-iron-overlay-backdrop").forEach(el => el.remove());

    // Убрать блокировку скролла которую YouTube вешает при диалоге
    document.documentElement?.style?.removeProperty("overflow");
    document.body?.style?.removeProperty("overflow");

    // Восстановить плеер — убрать класс "unplayable" если YouTube его поставил
    const player = document.querySelector(".html5-video-player");
    if (player) {
      player.classList.remove("unplayable-reason");
      player.classList.remove("ytp-error");
    }

    // Если видео на паузе из-за диалога — возобновить воспроизведение
    const video = document.querySelector(".html5-video-player video");
    if (video && video.paused && !video.ended) {
      video.play().catch(() => {});
    }
  }


  function restoreAdPlayback() {
    if (!ad?.playback) return;
    const { video, muted, playbackRate } = ad.playback;
    ad.playback = null;
    video.muted = muted;
    video.playbackRate = playbackRate;
  }

  function resetAd() {
    restoreAdPlayback();
    ad = null;
  }

  function observePlayer(nextPlayer) {
    if (nextPlayer === player) return;
    resetAd();
    playerObserver?.disconnect();
    playerObserver = null;
    player = nextPlayer;
    if (!player) return;
    playerObserver = new MutationObserver(handlePlayerAd);
    playerObserver.observe(player, {
      childList: true,
      subtree: true,
      attributeFilter: ["aria-disabled", "class", "disabled", "hidden", "style"]
    });
  }

  function tryClickSkip(video) {
    const button = [...player.querySelectorAll(SKIP_SELECTORS)].find((element) =>
      !element.disabled && element.getAttribute("aria-disabled") !== "true" &&
      element.getClientRects().length > 0
    );
    if (!button) {
      ad.skipButton = null;
      return false;
    }
    const now = Date.now();
    if (button === ad.skipButton && now - ad.lastClick < SKIP_RETRY_MS) return false;

    ad.skipButton = button;
    ad.lastClick = now;
    ad.skipAttempt = { media: ad.media, duration: video?.duration };
    restoreAdPlayback();
    button.click();
    return true;
  }

  function handlePlayerAd() {
    if (!enabled) return;
    observePlayer(document.getElementById("movie_player"));
    const video = player?.querySelector("video.html5-main-video") ?? player?.querySelector("video");
    if (!player?.matches(AD_STATE)) {
      resetAd();
      if (video?.currentSrc) contentSources.set(video, video.currentSrc);
      return;
    }

    if (!ad) {
      ad = { skipButton: null, lastClick: 0, skipAttempt: null, media: null, playback: null };
      void chrome.runtime.sendMessage({ type: "REPORT_STATS", skipped: 1 }).catch(() => {});
    }

    // The ad class can appear before the content source has been replaced.
    const source = video?.currentSrc;
    const canAdjust = Boolean(source && contentSources.get(video) !== source);
    const overlay = player.querySelector(AD_OVERLAY);
    const visibleOverlay = overlay?.getClientRects().length ? overlay : null;
    const previous = ad.media;
    if (previous && (previous.video !== video || previous.source !== source)) {
      restoreAdPlayback();
      // An ad pod can keep the ad classes between creatives. A new visible ad overlay
      // confirms that the next source is another ad while the player switches media.
      if (canAdjust && visibleOverlay && visibleOverlay !== previous.overlay && player.matches(".ad-showing")) {
        ad.media = null;
        ad.skipAttempt = null;
        ad.skipButton = null;
      }
    }
    if (canAdjust) ad.media ??= { video, source, overlay: null, seekDuration: null };
    const media = ad.media;
    if (media && media.video === video && media.source === source) media.overlay ??= visibleOverlay;
    const duration = video?.duration;
    const attempt = ad.skipAttempt;
    // If the button did not finish the slot, seek only the same identified ad media.
    const canSeekAfterClick = attempt && media && attempt.media === media &&
      media.video === video && media.source === source && attempt.duration === duration &&
      Date.now() - ad.lastClick >= SKIP_RETRY_MS && media.seekDuration === null;
    if ((!canSeekAfterClick && tryClickSkip(video)) || !canAdjust || (attempt && !canSeekAfterClick)) return;

    if (media.video !== video || media.source !== source ||
        (media.seekDuration !== null && media.seekDuration !== duration)) {
      restoreAdPlayback();
      return;
    }
    ad.playback ??= { video, muted: video.muted, playbackRate: video.playbackRate };
    if (!video.muted) video.muted = true;
    if (video.playbackRate !== 16) {
      try { video.playbackRate = 16; } catch (_) { /* Some media engines limit the rate. */ }
    }
    // Seeking on metadata alone can leave a MediaSource ad at the end without an ended event.
    if (media.seekDuration === null && video.readyState >= HAVE_CURRENT_DATA && !video.seeking &&
        Number.isFinite(duration) && duration > 0 && video.currentTime < duration) {
      try {
        video.currentTime = duration;
        media.seekDuration = duration;
      } catch (_) { /* Retry after the next media event. */ }
    }
  }

  function tick() {
    refreshContext();
    if (!enabled) return;
    updateStyle();
    removeEnforcementDialog();
    handlePlayerAd();
    if (Date.now() - lastScan >= 1000) {
      lastScan = Date.now();
      let hidden = 0;
      for (const element of document.querySelectorAll(AD_SELECTORS.join(","))) {
        if (seenAds.has(element)) continue;
        seenAds.add(element);
        hidden++;
      }
      if (hidden) {
        void chrome.runtime.sendMessage({ type: "REPORT_STATS", hidden }).catch(() => {});
      }
    }
  }

  function getContext() {
    const url = new URL(window.location.href);
    const videoId = url.pathname === "/watch"
      ? url.searchParams.get("v")
      : url.pathname.startsWith("/shorts/") ? url.pathname.split("/")[2] : null;
    const channelLink = document.querySelector(
      "ytd-watch-metadata ytd-channel-name a[href], ytd-reel-player-header-renderer a[href]"
    );
    const channelPath = channelLink?.getAttribute("href") || url.pathname;
    const channelId = channelPath.match(/^\/(UC[\w-]{22}|@[\w.-]{3,30}|channel\/UC[\w-]{22})/);
    return {
      videoId: videoId && /^[\w-]{11}$/.test(videoId) ? videoId : null,
      channelId: channelId ? channelId[1].replace(/^channel\//, "") : null
    };
  }

  function refreshContext(force = false) {
    if (!force && Date.now() - lastContextCheck < 500) return Promise.resolve();
    lastContextCheck = Date.now();
    const context = getContext();
    const nextKey = `${window.location.pathname}|${context.videoId}|${context.channelId}`;
    if (!force && nextKey === contextKey) return Promise.resolve();
    contextKey = nextKey;
    return chrome.runtime.sendMessage({ type: "SYNC_TAB_CONTEXT", context })
      .then((state) => {
        if (nextKey === contextKey && state && typeof state.active === "boolean") {
          setActive(state.active);
        }
      })
      .catch(() => {});
  }

  // ── MutationObserver: мгновенная реакция при появлении рекламы ───────────
  function scheduleObserverTick() {
    if (!enabled || observerTickTimer !== null) return;
    observerTickTimer = window.setTimeout(() => {
      observerTickTimer = null;
      if (enabled) tick();
    }, 100);
  }

  function setupObserver() {
    if (observer) return;
    const target = document.body || document.documentElement;
    if (!target) return;
    observer = new MutationObserver(() => {
      if (!player?.isConnected) handlePlayerAd();
      scheduleObserverTick();
    });
    observer.observe(target, {
      childList: true,
      subtree: true,
      attributeFilter: ["class"]
    });
  }

  function teardownObserver() {
    observer?.disconnect();
    observer = null;
    observePlayer(null);
    if (observerTickTimer !== null) {
      window.clearTimeout(observerTickTimer);
      observerTickTimer = null;
    }
  }

  function init() {
    updateStyle();
    if (enabled) setupObserver();
    tick();
  }

  function setActive(active) {
    if (enabled === active) return;
    enabled = active;
    syncInjectedState();
    if (enabled) init();
    else {
      teardownObserver();
      updateStyle();
    }
  }

  function syncInjectedState() {
    window.postMessage({ source: "yt-ad-blocker", enabled }, window.location.origin);
  }

  // ── Загрузить сохранённое состояние ──────────────────────────────────────
  chrome.storage.local.get("enabled", ({ enabled: stored }) => {
    globallyEnabled = stored !== false;
    enabled = globallyEnabled;
    syncInjectedState();
    init();
    refreshContext(true);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if ("enabled" in changes) {
      globallyEnabled = changes.enabled.newValue !== false;
      setActive(globallyEnabled);
    }
    if ("enabled" in changes || "excludedVideos" in changes || "excludedChannels" in changes) {
      refreshContext(true);
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "REFRESH_STATE") return false;
    refreshContext(true).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  });

  document.addEventListener("DOMContentLoaded", () => {
    if (enabled) init();
    refreshContext(true);
  }, { once: true });

  document.addEventListener("yt-navigate-finish", () => refreshContext(true).then(handlePlayerAd));
  window.addEventListener("popstate", () => refreshContext(true));

  for (const event of ["loadedmetadata", "loadeddata", "playing", "durationchange", "timeupdate", "emptied"]) {
    document.addEventListener(event, ({ target }) => {
      if (target.tagName === "VIDEO" && target.closest("#movie_player")) handlePlayerAd();
    }, true);
  }

  // Fallback-интервал на случай динамического обновления страницы
  window.setInterval(() => {
    tick();
  }, 1500);
})();
