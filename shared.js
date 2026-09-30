(() => {
  if (window.__wmPriceInstalled) return;
  window.__wmPriceInstalled = true;

  const PAGE = 50;
  const RANK = { L: 0, UR: 1, SR: 2, R: 3, PC: 4, C: 5 };

  const onCollection = () => location.pathname.startsWith("/collection");
  const onGlobalCollection = () => (location.pathname.replace(/\/+$/, "") || "/") === "/global-collection";
  const onMarketplace = () => location.pathname === "/marketplace" || location.pathname.startsWith("/marketplace/");
  const rarityRank = (rarity) => RANK[rarity] ?? 6;
  const originalFetch = window.fetch.bind(window);

  const PRICE_TTL = 12 * 60 * 60 * 1000;
  const priceCache = new Map();
  const pendingWrites = new Map();
  let dbPromise = null;
  let flushTimer = 0;

  const done = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = tx.onabort = () => reject(tx.error);
  });

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open("wm-price-db", 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        for (const name of ["prices", "lists"]) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return dbPromise;
  }

  function idbGet(store, key) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      const request = db.transaction(store).objectStore(store).get(key);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    }));
  }

  async function hydratePrices() {
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const request = db.transaction("prices").objectStore("prices").openCursor();
        const now = Date.now();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const row = cursor.value;
          if (row && now - row.at < PRICE_TTL && "average" in row) priceCache.set(cursor.key, row);
          cursor.continue();
        };
        request.transaction.oncomplete = resolve;
        request.transaction.onerror = () => reject(request.error);
      });
    } catch {
    }
  }

  const dbReady = hydratePrices();

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = 0;
      flushWrites();
    }, 2000);
  }

  async function flushWrites() {
    if (!pendingWrites.size) return;
    const batch = [...pendingWrites];
    pendingWrites.clear();
    try {
      const db = await openDb();
      const tx = db.transaction("prices", "readwrite");
      const store = tx.objectStore("prices");
      for (const [id, row] of batch) store.put(row, id);
      await done(tx);
    } catch {
      for (const [id, row] of batch) if (!pendingWrites.has(id)) pendingWrites.set(id, row);
    }
    if (pendingWrites.size) scheduleFlush();
  }

  function flushPricesNow() {
    clearTimeout(flushTimer);
    flushTimer = 0;
    return flushWrites();
  }

  function rememberCachedPrice(id, average) {
    const previous = priceCache.get(id);
    if (previous && previous.average === average) return previous;
    const row = { average, at: Date.now() };
    priceCache.set(id, row);
    pendingWrites.set(id, row);
    scheduleFlush();
    return row;
  }

  function cachedAverage(id) {
    const row = priceCache.get(id);
    if (!row || !("average" in row)) return undefined;
    return row.average;
  }

  function salesLimited(data) {
    if (!data || typeof data !== "object") return false;
    if (data.code === "automation_limit") return true;
    const error = typeof data.error === "string" ? data.error : "";
    return error.includes("Trop de requêtes automatisées") || error.includes("automatisation n'est pas autorisée");
  }

  function readAverage(data, rarity) {
    const summary = data?.summary;
    const entries = summary && typeof summary === "object" ? Object.entries(summary) : [];
    if (!entries.length) return "retry";
    const wanted = String(rarity || "").replace(/\s+/g, " ").trim().toUpperCase();
    let entry = entries.find(([key]) => String(key || "").replace(/\s+/g, " ").trim().toUpperCase() === wanted)?.[1];
    if (entry == null && entries.length === 1) entry = entries[0][1];
    if (entry == null) return null;
    const raw = typeof entry === "number" || typeof entry === "string" ? entry : entry.average ?? entry.avg;
    const average = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
    return Number.isFinite(average) ? average : null;
  }

  async function fetchSalesSummary(cardId) {
    const response = await originalFetch(`/api/marketplace/cards/${cardId}/sales?scope=summary`, { credentials: "include" });
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    return { response, data };
  }

  function toUrl(input) {
    try {
      const raw = typeof input === "string" ? input : input instanceof Request ? input.url : "";
      return raw ? new URL(raw, location.origin) : null;
    } catch {
      return null;
    }
  }

  function ensureStyle() {
    if (document.getElementById("wm-price-style")) return;
    const style = document.createElement("style");
    style.id = "wm-price-style";
    style.textContent = [
      ".wm-price-badge{position:absolute;z-index:40;display:inline-flex;align-items:center;gap:.25rem;box-sizing:border-box;width:max-content;height:max-content;max-width:calc(100% - 3.25rem);padding:.25rem .5rem;border-radius:.5rem;background:color-mix(in srgb,var(--color-surface) 90%,transparent);color:var(--color-accent);font:600 .75rem/1 ui-sans-serif,system-ui,sans-serif;font-variant-numeric:tabular-nums;white-space:nowrap;pointer-events:none;inset:auto;bottom:auto;right:auto;transform:none}",
      ".wm-price-badge svg{width:var(--wm-icon,1em);height:var(--wm-icon,1em);flex-shrink:0}",
      '.wm-price-badge[data-state="loading"],.wm-price-badge[data-state="empty"],.wm-price-badge[data-state="error"]{color:color-mix(in srgb,var(--color-accent) 65%,white)}',
      "button.wm-price-badge{pointer-events:auto;cursor:pointer;border:0;margin:0;appearance:none;font:600 .75rem/1 ui-sans-serif,system-ui,sans-serif;overflow:hidden}",
      'button.wm-price-badge[data-state="limit"]{color:#f0a8a8}',
      ".wm-wiki-search{display:flex;flex-direction:column;gap:.35rem;width:100%;min-width:0;margin:0 0 14px}",
      "@media (min-width:768px){.wm-wiki-search{width:calc(100% - 10rem - .75rem)}}",
      ".wm-wiki-search form{display:flex;gap:.5rem;width:100%;min-width:0;align-items:stretch}",
      ".wm-wiki-search input{flex:1;min-width:0;box-sizing:border-box;min-height:45px;border:1px solid var(--color-border,#2e3431);background:var(--color-surface-light,#1b1f1d);color:var(--color-foreground,#f2f4f3);border-radius:.5rem;padding:.625rem 1rem;font:inherit;font-size:.875rem;line-height:1.25rem}",
      ".wm-wiki-search input::placeholder{color:color-mix(in srgb,var(--color-foreground,#f2f4f3) 30%,transparent)}",
      ".wm-wiki-search input:focus{outline:2px solid color-mix(in srgb,var(--color-accent,#34d399) 50%,transparent);border-color:transparent}",
      ".wm-wiki-search button{flex-shrink:0;box-sizing:border-box;min-height:45px;border:0;border-radius:.5rem;background:var(--color-accent,#34d399);color:var(--color-accent-foreground,#0f172a);font:600 .875rem/1.25rem ui-sans-serif,system-ui,sans-serif;padding:.625rem 1rem;cursor:pointer;white-space:nowrap}",
      ".wm-wiki-search button:hover:not(:disabled){opacity:.9}",
      ".wm-wiki-search button:disabled{opacity:.4;cursor:default}",
      ".wm-wiki-search p{margin:0;font-size:.75rem;line-height:1.3;color:color-mix(in srgb,var(--color-foreground,#f2f4f3) 62%,transparent)}",
      '.wm-wiki-search p[data-kind="error"]{color:#f0a8a8}',
      ".wm-wiki-search p:empty{display:none}",
      ".wm-auction-diff{display:inline-flex;align-items:center;align-self:flex-start;flex:0 0 auto;gap:.4rem;box-sizing:border-box;width:max-content;max-width:100%;margin:.35rem 0 0 .45rem;padding:0;border:0;background:transparent;font:600 .75rem/1 ui-sans-serif,system-ui,sans-serif;font-variant-numeric:tabular-nums;white-space:nowrap;vertical-align:middle;pointer-events:none;color:color-mix(in srgb,var(--color-foreground,#f2f4f3) 78%,transparent)}",
      ".wm-auction-avg{display:inline-flex;align-items:center;gap:.25rem;box-sizing:border-box;width:max-content;padding:.22rem .5rem;border-radius:.5rem;background:color-mix(in srgb,var(--color-surface,#1b1f1d) 90%,transparent);color:var(--color-accent,#34d399)}",
      ".wm-auction-avg svg{width:1em;height:1em;flex-shrink:0}",
      '.wm-auction-delta[data-tone="good"]{color:var(--color-accent,#34d399)}',
      '.wm-auction-delta[data-tone="bad"]{color:var(--color-red-400,#ff6568)}',
      '.wm-auction-delta[data-tone="even"]{color:color-mix(in srgb,var(--color-foreground,#f2f4f3) 78%,transparent)}',
      '.wm-auction-diff[data-tone="limit"],.wm-auction-diff[data-tone="error"]{color:#f0a8a8}',
    ].join("");
    (document.head || document.documentElement).appendChild(style);
  }

  let observing = false;
  let domFrame = 0;
  let started = false;

  const observer = new MutationObserver(() => {
    if (domFrame) return;
    if (!onCollection() && !onGlobalCollection() && !onMarketplace()) return;
    domFrame = requestAnimationFrame(() => {
      domFrame = 0;
      if (onGlobalCollection()) window.__wm.mountWikiSearch?.();
      if (onMarketplace()) window.__wm.onMarketplaceDom?.();
      if (!onCollection()) return;
      ensureStyle();
      window.__wm.onCollectionDom?.();
    });
  });

  const pushState = history.pushState.bind(history);
  const replaceState = history.replaceState.bind(history);
  history.pushState = function (...args) {
    const result = pushState(...args);
    queueMicrotask(() => {
      window.__wm.onPushPriceBefore?.();
      window.__wm.mountWikiSearch?.();
      window.__wm.onMarketplaceRoute?.();
      window.__wm.onPushPriceAfter?.();
    });
    return result;
  };
  history.replaceState = function (...args) {
    const result = replaceState(...args);
    queueMicrotask(() => {
      window.__wm.onReplacePrice?.();
      window.__wm.onMarketplaceRoute?.();
    });
    return result;
  };

  function startFeatures() {
    if (started) return;
    started = true;
    window.__wm.wikiBoot?.();
    ensureStyle();
    window.__wm.priceBootBeforeObserve?.();
    observing = true;
    observer.observe(document.documentElement, { childList: true, subtree: true });
    window.__wm.priceBootAfterObserve?.();
    window.__wm.marketBoot?.();
    window.__wm.wikiBootAfter?.();
  }

  window.__wm = {
    PAGE,
    rarityRank,
    onCollection,
    onGlobalCollection,
    onMarketplace,
    originalFetch,
    priceCache,
    dbReady,
    openDb,
    idbGet,
    done,
    rememberCachedPrice,
    cachedAverage,
    readAverage,
    salesLimited,
    fetchSalesSummary,
    flushPricesNow,
    toUrl,
    ensureStyle,
    pauseObserver() {
      if (observing) observer.disconnect();
    },
    resumeObserver() {
      if (observing) observer.observe(document.documentElement, { childList: true, subtree: true });
    },
    boot() {
      if (document.documentElement) startFeatures();
      else document.addEventListener("DOMContentLoaded", startFeatures, { once: true });
    },
  };
})();
