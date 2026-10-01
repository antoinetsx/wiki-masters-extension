(() => {
  const wm = window.__wm;
  if (!wm || wm.pricesInstalled) return;
  wm.pricesInstalled = true;

  const onCollection = wm.onCollection;
  const originalFetch = wm.originalFetch;
  const toUrl = wm.toUrl;
  const PAGE = wm.PAGE;
  const rarityRank = wm.rarityRank;

  const SORT_KEY = "wm-price-sort";
  const APPLIED_KEY = "wm-price-sort-applied";
  const LIST_TTL = 10 * 60 * 1000;
  const money = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 0 });

  const priceCache = wm.priceCache;
  const failed = new Set();
  const queued = new Set();
  const inFlight = new Set();
  const frontQueue = [];
  const backQueue = [];
  const badgeState = new Map();
  const metaById = new Map();
  const metaByKey = new Map();
  const pageLoads = new Map();
  const catalogIds = new Set();
  const attempts = new Map();

  let active = 0;
  let priceConcurrency = 1;
  let paintTimer = 0;
  let applying = false;
  let liveTimer = 0;
  let liveAgain = false;
  let pumpTimer = 0;
  let nextStartAt = 0;
  let pausedUntil = 0;
  let limitBackoff = 20000;
  let lastPushed = "";
  let backHead = 0;
  let catalogTotal = 0;
  let catalogMissing = 0;
  let priceStamp = 0;
  let visiblePage = 0;
  let sortedCache = null;
  let cachedGrid = null;
  let cachedDispatch = null;
  let currentSignature = "";
  let currentLoaded = null;
  let ownedWiki = null;
  const ownedWaiters = [];

  const SALES_GAP = 500;
  try { sessionStorage.removeItem("wm-prices-halted-until"); } catch {  }

  const sortMode = () => ["1", "desc", "asc"].includes(sessionStorage.getItem(SORT_KEY));
  const applied = () => sessionStorage.getItem(APPLIED_KEY) === "1";
  const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const keyOf = (title, rarity) => `${normalize(title)}\n${normalize(rarity)}`;
  function itemPrice(item) {
    const row = priceCache.get(item?.card?.id);
    return row && typeof row.average === "number" ? row.average : null;
  }

  function copyCount(item) {
    // Le code ne lit que item.card. quantity, count et qty n'apparaissent pas dans le repo :
    // une ligne vaut 1 copie, sauf si l'un de ces champs arrive avec un nombre > 0.
    const raw = item?.quantity ?? item?.count ?? item?.qty;
    const count = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
    return Number.isFinite(count) && count > 0 ? count : 1;
  }

  function collectionStats() {
    const items = currentLoaded?.items;
    if (!items) return null;
    let sum = 0;
    let missing = 0;
    let never = 0;
    let nosale = 0;
    for (const item of items) {
      const copies = copyCount(item);
      const row = priceCache.get(item?.card?.id);
      if (row && typeof row.average === "number") {
        sum += row.average * copies;
        continue;
      }
      missing += copies;
      if (row && "average" in row && row.average == null) nosale += copies;
      else never += copies;
    }
    return { sum, missing, never, nosale };
  }

  function collectionValueTitle(stats) {
    const parts = [];
    if (stats.never === 1) parts.push("1 jamais chargée");
    else if (stats.never > 1) parts.push(`${stats.never} jamais chargées`);
    if (stats.nosale === 1) parts.push("1 sans vente");
    else if (stats.nosale > 1) parts.push(`${stats.nosale} sans vente`);
    return parts.length ? parts.join(" · ") : "Toutes les cartes ont un prix moyen";
  }

  function collectionZone() {
    const grid = document.querySelector(".flex.flex-wrap.justify-center");
    const parent = grid?.parentElement || document.querySelector("main");
    if (!parent) return null;
    return { parent, before: grid && grid.parentElement === parent ? grid : parent.firstChild };
  }

  function collectionTools() {
    if (!onCollection()) return null;
    const zone = collectionZone();
    if (!zone) return null;
    let host = document.getElementById("wm-collection-tools");
    if (!host) {
      host = document.createElement("div");
      host.id = "wm-collection-tools";
      host.className = "wm-collection-tools";
    }
    if (host.parentElement !== zone.parent) zone.parent.insertBefore(host, zone.before);
    return host;
  }

  function refreshCollectionValue() {
    const node = document.getElementById("wm-collection-value");
    if (!node) return;
    const stats = collectionStats();
    if (!stats) {
      if (node.textContent !== "Estimation …") node.textContent = "Estimation …";
      node.removeAttribute("title");
      return;
    }
    const text = `Estimation ${money.format(Math.round(stats.sum))} · ${stats.missing} sans prix`;
    if (node.textContent !== text) node.textContent = text;
    const title = collectionValueTitle(stats);
    if (node.title !== title) node.title = title;
  }

  function mountCollectionValue() {
    if (!onCollection()) {
      document.getElementById("wm-collection-tools")?.remove();
      return;
    }
    const host = collectionTools();
    if (!host) return;
    let node = document.getElementById("wm-collection-value");
    if (!node) {
      node = document.createElement("p");
      node.id = "wm-collection-value";
      node.className = "wm-collection-value";
    }
    if (node.parentElement !== host) host.appendChild(node);
    wm.mountDealControl(host);
    refreshCollectionValue();
  }

  function listSignature(url) {
    const params = new URLSearchParams(url.searchParams);
    for (const key of ["page", "stats", "sort"]) params.delete(key);
    return params.toString();
  }

  const dbReady = wm.dbReady;

  function publish(card, average, state) {
    const key = keyOf(card.wikipedia_title, card.rarity);
    const prev = badgeState.get(key);
    if (prev && prev.state === state && prev.average === average) return;
    badgeState.set(key, { state, average });
    schedulePaint();
  }

  async function rememberPrice(id, average) {
    const previous = priceCache.get(id);
    const card = metaById.get(id);
    if (previous && previous.average === average) {
      if (card) publish(card, average, "ready");
      return;
    }
    const row = await Promise.resolve(wm.rememberCachedPrice(id, average));
    const stored = row && "average" in row ? row.average : average;
    if (card) publish(card, stored, "ready");
    if (!previous && catalogIds.has(id) && catalogMissing > 0) catalogMissing -= 1;
    if (typeof stored === "number") {
      priceStamp += 1;
      scheduleLiveUpdate();
    }
    patchLabel();
  }

  function watchCard(card) {
    if (!card?.id || catalogIds.has(card.id)) return;
    catalogIds.add(card.id);
    catalogTotal += 1;
    if (!priceCache.has(card.id)) catalogMissing += 1;
  }

  function trackItems(items) {
    for (const item of items || []) {
      const card = item?.card;
      if (!card?.id || !card.wikipedia_title || !card.rarity) continue;
      metaById.set(card.id, card);
      metaByKey.set(keyOf(card.wikipedia_title, card.rarity), card);
      watchCard(card);
      const row = priceCache.get(card.id);
      publish(card, row ? row.average : null, row ? "ready" : "loading");
    }
  }

  function uniqueCards(items) {
    const seen = new Set();
    const cards = [];
    for (const item of items || []) {
      const card = item?.card;
      if (!card?.id || seen.has(card.id)) continue;
      seen.add(card.id);
      cards.push(card);
    }
    return cards;
  }

  function resetCatalog() {
    catalogIds.clear();
    catalogTotal = 0;
    catalogMissing = 0;
    sortedCache = null;
  }

  function dequeue() {
    const urgent = frontQueue.pop();
    if (urgent) return urgent;
    if (backHead >= backQueue.length) return null;
    const next = backQueue[backHead];
    backQueue[backHead++] = undefined;
    if (backHead > 512) {
      backQueue.splice(0, backHead);
      backHead = 0;
    }
    return next;
  }

  function pauseForLimit() {
    const delay = limitBackoff;
    limitBackoff = Math.min(120000, limitBackoff * 2);
    const fresh = pausedUntil <= Date.now();
    pausedUntil = Date.now() + delay;
    nextStartAt = Math.max(nextStartAt, pausedUntil);
    if (fresh) console.warn(`[WikiMasters prix] Limite du site. Pause ${Math.round(delay / 1000)} s, puis le tri reprend.`);
    clearTimeout(pumpTimer);
    pumpTimer = setTimeout(pump, nextStartAt - Date.now() + 20);
  }

  function enqueue(cards, front) {
    const batch = [];
    for (const card of cards) {
      if (!card?.id) continue;
      watchCard(card);
      if (queued.has(card.id) || inFlight.has(card.id) || priceCache.has(card.id) || failed.has(card.id)) continue;
      queued.add(card.id);
      batch.push(card);
    }
    if (!batch.length) return;
    batch.sort((a, b) => rarityRank(a.rarity) - rarityRank(b.rarity) || (a.wikipedia_title || "").localeCompare(b.wikipedia_title || "", "fr"));
    if (front) for (let index = batch.length - 1; index >= 0; index -= 1) frontQueue.push(batch[index]);
    else for (const card of batch) backQueue.push(card);
    pump();
  }

  async function fetchOne(card) {
    let response;
    let data = null;
    try {
      ({ response, data } = await wm.fetchSalesSummary(card.id));
    } catch {
      return "fail";
    }
    if (response.status === 429 || wm.salesLimited(data)) return "limit";
    if (!response.ok) return response.status >= 500 ? "fail" : "skip";
    if (!data) return "fail";
    const average = wm.readAverage(data, card.rarity);
    await rememberPrice(card.id, average === "retry" ? null : average);
    limitBackoff = 20000;
    return "ok";
  }

  function pump() {
    if (document.hidden || !onCollection()) return;
    if (active >= priceConcurrency) return;
    const wait = Math.max(nextStartAt, pausedUntil) - Date.now();
    if (wait > 0) {
      clearTimeout(pumpTimer);
      pumpTimer = setTimeout(pump, wait + 20);
      return;
    }
    const card = dequeue();
    if (!card) return;
    queued.delete(card.id);
    if (priceCache.has(card.id) || failed.has(card.id)) {
      pump();
      return;
    }
    nextStartAt = Date.now() + SALES_GAP;
    active += 1;
    inFlight.add(card.id);
    clearTimeout(pumpTimer);
    pumpTimer = setTimeout(pump, SALES_GAP);
    fetchOne(card).then((outcome) => {
      if (outcome === "ok") {
        attempts.delete(card.id);
        return;
      }
      if (outcome === "limit") {
        queued.add(card.id);
        frontQueue.push(card);
        pauseForLimit();
        return;
      }
      if (outcome === "skip") {
        failed.add(card.id);
        return;
      }
      const count = (attempts.get(card.id) || 0) + 1;
      attempts.set(card.id, count);
      if (count >= 3) {
        failed.add(card.id);
        return;
      }
      queued.add(card.id);
      setTimeout(() => {
        queued.delete(card.id);
        if (!priceCache.has(card.id) && !failed.has(card.id) && !inFlight.has(card.id)) enqueue([card], true);
      }, 2000 * count);
    }).finally(() => {
      active -= 1;
      inFlight.delete(card.id);
      pump();
    });
  }

  function rescueMissing() {
    if (document.hidden || !onCollection() || pausedUntil > Date.now()) return;
    const front = [];
    for (const group of document.querySelectorAll(".group")) {
      const info = readCard(group);
      if (!info) continue;
      const card = metaByKey.get(keyOf(info.title, info.rarity));
      if (!card || priceCache.has(card.id) || queued.has(card.id) || inFlight.has(card.id) || failed.has(card.id)) continue;
      front.push(card);
    }
    if (front.length) enqueue(front, true);
  }

  async function loadAllItems(url) {
    const signature = listSignature(url);
    if (pageLoads.has(signature)) return pageLoads.get(signature);
    const job = (async () => {
      const base = new URL(url, location.origin);
      base.searchParams.delete("page");
      const statsParams = new URLSearchParams(base.searchParams);
      statsParams.delete("stats");
      let pageCount = null;
      try {
        const statsResponse = await originalFetch(`/api/my-collection/stats?${statsParams}`, { credentials: "include" });
        if (statsResponse.ok) {
          const stats = await statsResponse.json();
          if (typeof stats.total === "number") pageCount = Math.min(500, Math.max(1, Math.ceil(stats.total / PAGE)));
        }
      } catch {
        pageCount = null;
      }
      const pendingIds = new Set();
      const items = [];
      const take = async (page) => {
        const pageUrl = new URL(base);
        pageUrl.searchParams.set("page", String(page));
        pageUrl.searchParams.set("stats", "0");
        let response = await originalFetch(pageUrl, { credentials: "include" });
        if (!response.ok) response = await originalFetch(pageUrl, { credentials: "include" });
        if (!response.ok) return [];
        const data = await response.json();
        for (const id of data.pendingTradeCardIds || []) pendingIds.add(id);
        return Array.isArray(data.collection) ? data.collection : [];
      };
      const pages = pageCount == null ? null : pageCount;
      if (pages != null) {
        for (let start = 0; start < pages; start += 8) {
          const count = Math.min(8, pages - start);
          for (const chunk of await Promise.all(Array.from({ length: count }, (_, index) => take(start + index)))) items.push(...chunk);
        }
      } else {
        for (let page = 0; items.length < PAGE * 500; page += 1) {
          const chunk = await take(page);
          items.push(...chunk);
          if (chunk.length < PAGE) break;
        }
      }
      return { items, pendingTradeCardIds: [...pendingIds] };
    })();
    pageLoads.set(signature, job);
    return job;
  }

  function compareItems(a, b) {
    const aPrice = itemPrice(a);
    const bPrice = itemPrice(b);
    if (aPrice != null && bPrice != null && aPrice !== bPrice) return bPrice - aPrice;
    if ((aPrice == null) !== (bPrice == null)) return aPrice == null ? 1 : -1;
    const rarity = rarityRank(a.card?.rarity) - rarityRank(b.card?.rarity);
    if (rarity) return rarity;
    return (a.card?.wikipedia_title || "").localeCompare(b.card?.wikipedia_title || "", "fr");
  }

  function sortedSlice(items, page) {
    if (!sortedCache || sortedCache.items !== items || sortedCache.stamp !== priceStamp) {
      sortedCache = { items, stamp: priceStamp, list: items.slice().sort(compareItems) };
    }
    return sortedCache.list.slice(page * PAGE, page * PAGE + PAGE);
  }

  function findCollectionDispatch() {
    const node = document.querySelector(".flex.flex-wrap.justify-center");
    if (!node) return null;
    if (node === cachedGrid && cachedDispatch) return cachedDispatch;
    cachedGrid = node;
    cachedDispatch = null;
    const key = Object.keys(node).find((name) => name.startsWith("__reactFiber$"));
    let fiber = key ? node[key] : null;
    for (let hops = 0; fiber && hops < 40; hops += 1, fiber = fiber.return) {
      for (let hook = fiber.memoizedState, count = 0; hook && count < 40; count += 1, hook = hook.next) {
        const value = hook.memoizedState;
        if (Array.isArray(value) && value[0]?.card?.wikipedia_title && typeof hook.queue?.dispatch === "function") {
          return (cachedDispatch = hook.queue.dispatch);
        }
      }
    }
    return null;
  }

  function scheduleLiveUpdate() {
    if (!sortMode() || !applied()) return;
    if (liveTimer) {
      liveAgain = true;
      return;
    }
    liveTimer = setTimeout(() => {
      liveTimer = 0;
      pushLiveOrder();
      if (!liveAgain) return;
      liveAgain = false;
      scheduleLiveUpdate();
    }, 350);
  }

  function pushLiveOrder() {
    if (!currentLoaded) return;
    if (ownedWiki) {
      const ordered = sortMode() ? ownedMatches(currentLoaded.items).slice().sort(compareItems) : ownedMatches(currentLoaded.items);
      if (!ordered.length) return;
      const signature = `wiki:${ordered.map((item) => item.card?.id).join(",")}`;
      if (signature === lastPushed) return;
      const dispatch = findCollectionDispatch();
      if (!dispatch) return;
      lastPushed = signature;
      dispatch(ordered);
      trackItems(ordered);
      return;
    }
    if (!sortMode() || !applied()) return;
    const slice = sortedSlice(currentLoaded.items, visiblePage);
    if (!slice.length) return;
    const signature = `${visiblePage}:${slice.map((item) => item.card?.id).join(",")}`;
    if (signature === lastPushed) return;
    const dispatch = findCollectionDispatch();
    if (!dispatch) return;
    lastPushed = signature;
    dispatch(slice);
    trackItems(slice);
  }

  function sortedResponse(loaded, page) {
    const collection = sortedSlice(loaded.items, page);
    trackItems(collection);
    return new Response(JSON.stringify({
      collection,
      total: null,
      rarityCounts: {},
      tagOptions: [],
      pendingTradeCardIds: loaded.pendingTradeCardIds || [],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }

  function useLoaded(signature, loaded) {
    if (currentSignature !== signature) {
      currentSignature = signature;
      resetCatalog();
      cachedDispatch = null;
    }
    currentLoaded = loaded;
    sortedCache = null;
    trackItems(loaded.items);
    refreshCollectionValue();
    releaseOwned(loaded);
  }

  async function applySortedView() {
    if (applying || applied() || !sortMode() || !currentLoaded) return;
    applying = true;
    sessionStorage.setItem(APPLIED_KEY, "1");
    const pending = frontQueue.splice(0);
    for (let index = backHead; index < backQueue.length; index += 1) pending.push(backQueue[index]);
    backQueue.length = 0;
    backHead = 0;
    for (const card of pending) queued.delete(card.id);
    enqueue(uniqueCards(currentLoaded.items), false);
    enqueue(uniqueCards(sortedSlice(currentLoaded.items, visiblePage)), true);
    lastPushed = "";
    if (findCollectionDispatch()) {
      pushLiveOrder();
      applying = false;
      return;
    }
    try {
      await wm.flushPricesNow();
      if (currentSignature) await saveList(currentSignature, currentLoaded);
    } catch {
    }
    location.reload();
  }

  async function saveList(signature, loaded) {
    const db = await wm.openDb();
    const tx = db.transaction("lists", "readwrite");
    tx.objectStore("lists").put({ at: Date.now(), ...loaded }, signature);
    await wm.done(tx);
  }

  async function readList(signature) {
    try {
      const row = await wm.idbGet("lists", signature);
      return row && Date.now() - row.at <= LIST_TTL ? row : null;
    } catch {
      return null;
    }
  }

  function kickIndex(url) {
    const signature = listSignature(url);
    if (currentSignature !== signature) {
      currentSignature = signature;
      resetCatalog();
      cachedDispatch = null;
    }
    loadAllItems(url).then((loaded) => {
      if (currentSignature !== signature) return;
      useLoaded(signature, loaded);
      saveList(signature, loaded).catch(() => {});
      if (sortMode()) {
        enqueue(uniqueCards(loaded.items), false);
        enqueue(uniqueCards(sortedSlice(loaded.items, visiblePage)), true);
      }
      patchLabel();
      if (sortMode()) applySortedView();
    });
  }

  function prefetch(response, url, index) {
    response.clone().json().then(async (data) => {
      await dbReady;
      trackItems(data?.collection);
      enqueue(uniqueCards(data?.collection), true);
      if (index && onCollection()) kickIndex(url);
    }).catch(() => {});
    return response;
  }

  function normTitle(value) {
    return String(value || "")
      .normalize("NFC")
      .replace(/_/g, " ")
      .replace(/[\u2019\u2018\u02BC]/g, "'")
      .replace(/\s+/g, " ")
      .trim()
      .toLocaleLowerCase("fr");
  }

  function matchesOwnedWiki(card) {
    if (!ownedWiki || !card) return false;
    if (!ownedWiki.titles.has(normTitle(card.wikipedia_title))) return false;
    if (card.lang && ownedWiki.lang && card.lang !== ownedWiki.lang) return false;
    return true;
  }

  function ownedMatches(items) {
    return (items || []).filter((item) => matchesOwnedWiki(item?.card));
  }

  function releaseOwned(loaded) {
    const waiters = ownedWaiters.splice(0);
    for (const resolve of waiters) resolve(loaded);
  }

  function whenOwnedItems() {
    if (currentLoaded) return Promise.resolve(currentLoaded.items || []);
    const pending = [...pageLoads.values()];
    if (pending.length) {
      return Promise.all(pending).then((rows) => {
        if (currentLoaded) return currentLoaded.items || [];
        const found = rows.find((row) => row && Array.isArray(row.items));
        return found ? found.items : null;
      }).catch(() => (currentLoaded ? currentLoaded.items || [] : null));
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(currentLoaded ? currentLoaded.items || [] : null), 20000);
      ownedWaiters.push((loaded) => {
        clearTimeout(timer);
        resolve(loaded?.items || []);
      });
    });
  }

  function collectionPayload(items, pendingTradeCardIds) {
    return new Response(JSON.stringify({
      collection: items,
      total: null,
      rarityCounts: {},
      tagOptions: [],
      pendingTradeCardIds: pendingTradeCardIds || [],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }

  async function ensureLoaded(url) {
    const signature = listSignature(url);
    if (currentLoaded?.items && currentSignature === signature) return currentLoaded;
    await dbReady;
    const saved = await readList(signature);
    if (saved?.items?.length) {
      useLoaded(signature, saved);
      return currentLoaded;
    }
    const loaded = await loadAllItems(url);
    useLoaded(signature, loaded);
    saveList(signature, loaded).catch(() => {});
    return currentLoaded;
  }

  async function applyOwnedWiki(filter) {
    const titles = new Set((filter?.titles || []).map((title) => normTitle(title)).filter(Boolean));
    const lang = filter?.lang || "";
    if (!titles.size) return { missing: true };
    const items = await whenOwnedItems();
    if (items == null) return { pending: true };
    const probe = { titles, lang };
    const matched = items.filter((item) => {
      const card = item?.card;
      if (!card || !probe.titles.has(normTitle(card.wikipedia_title))) return false;
      if (card.lang && probe.lang && card.lang !== probe.lang) return false;
      return true;
    });
    if (!matched.length) return { missing: true };
    const ordered = sortMode() ? matched.slice().sort(compareItems) : matched;
    ownedWiki = probe;
    lastPushed = `wiki:${ordered.map((item) => item.card?.id).join(",")}`;
    const dispatch = findCollectionDispatch();
    if (dispatch) {
      dispatch(ordered);
      trackItems(ordered);
    }
    return { missing: false, count: ordered.length };
  }

  async function handleCollection(input, init, url) {
    visiblePage = Number(url.searchParams.get("page") || "0") || 0;
    if (ownedWiki) {
      const loaded = await ensureLoaded(url);
      const matched = ownedMatches(loaded?.items);
      if (matched.length) {
        const ordered = sortMode() ? matched.slice().sort(compareItems) : matched;
        trackItems(ordered);
        return collectionPayload(ordered, loaded?.pendingTradeCardIds);
      }
      ownedWiki = null;
    }
    if (!sortMode()) return prefetch(await originalFetch(input, init), url, true);
    await dbReady;
    const signature = listSignature(url);
    const saved = await readList(signature);
    if (saved?.items?.length) {
      useLoaded(signature, saved);
      enqueue(uniqueCards(saved.items), false);
      enqueue(uniqueCards(sortedSlice(saved.items, visiblePage)), true);
      patchLabel();
      sessionStorage.setItem(APPLIED_KEY, "1");
      return sortedResponse(saved, visiblePage);
    }
    const response = await originalFetch(input, init);
    prefetch(response, url, false);
    if (onCollection()) kickIndex(url);
    return response;
  }

  window.fetch = async function (input, init) {
    const url = toUrl(input);
    const method = String((init && init.method) || (input instanceof Request ? input.method : "GET") || "GET").toUpperCase();
    if (url && url.origin === location.origin && url.pathname === "/api/my-collection" && method === "GET") {
      try {
        return await handleCollection(input, init, url);
      } catch (error) {
        console.warn("[WikiMasters prix]", error);
      }
    }
    return originalFetch(input, init);
  };

  function sortTrigger() {
    return document.querySelector('button[aria-label="Trier la collection"]');
  }

  function sortListbox() {
    return document.getElementById(sortTrigger()?.getAttribute("aria-controls") || "");
  }

  function patchLabel() {
    if (!sortMode()) return;
    const trigger = sortTrigger();
    const span = trigger?.querySelector("span.truncate");
    if (!span) return;
    const text = !catalogTotal ? "Prix …" : catalogMissing > 0 ? `Prix ${Math.floor(((catalogTotal - catalogMissing) / catalogTotal) * 100)}%` : "Prix moyen";
    if (span.textContent !== text) span.textContent = text;
    const title = catalogMissing > 0 ? `Prix moyen · ${catalogTotal - catalogMissing}/${catalogTotal}` : "Prix moyen";
    if (trigger.title !== title) trigger.title = title;
  }

  function markMenu(list) {
    const onClass = "bg-[var(--color-accent)]/12";
    const offClass = "hover:bg-[var(--color-surface-light)]";
    const selected = sortMode();
    for (const button of list.querySelectorAll('button[role="option"]')) {
      const mine = selected && button.dataset.wmSort === "1";
      button.setAttribute("aria-selected", mine ? "true" : "false");
      button.classList.toggle(onClass, mine);
      button.classList.toggle(offClass, !mine);
    }
  }

  function closeSortMenu() {
    const trigger = sortTrigger();
    if (trigger?.getAttribute("aria-expanded") === "true") trigger.click();
  }

  function onPickPrice(event) {
    event.preventDefault();
    event.stopPropagation();
    const already = sortMode() && applied();
    sessionStorage.setItem(SORT_KEY, "1");
    closeSortMenu();
    patchLabel();
    if (already) return;
    sessionStorage.removeItem(APPLIED_KEY);
    applying = false;
    lastPushed = "";
    if (currentLoaded) applySortedView();
  }

  function injectMenu() {
    const list = sortListbox();
    if (!list || list.querySelector("[data-wm-sort]")) {
      if (list && sortMode()) markMenu(list);
      return;
    }
    const sample = list.querySelector("li");
    if (!sample?.querySelector("button")) return;
    const item = sample.cloneNode(true);
    const copy = item.querySelector("button");
    item.dataset.wmSort = copy.dataset.wmSort = "1";
    (copy.querySelector("span span") || copy.querySelector("span") || copy).textContent = "Prix moyen";
    copy.addEventListener("click", onPickPrice);
    list.appendChild(item);
    markMenu(list);
  }

  function readCard(group) {
    const glow = group.querySelector('[class*="glow-"]');
    const pill = glow && [...glow.children].find((el) => {
      const className = String(el.className || "");
      return className.includes("top-2") && className.includes("left-2");
    });
    const title = glow?.querySelector("h3")?.textContent.trim() || "";
    const rarity = pill?.textContent.trim() || "";
    return title && rarity && pill ? { title, rarity, glow, pill } : null;
  }

  function svg(name, attrs, parent) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    parent?.append(el);
    return el;
  }

  function priceIcon() {
    const icon = svg("svg", {
      viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2",
      "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
    });
    svg("circle", { cx: "12", cy: "12", r: "9" }, icon);
    svg("path", { d: "M7.5 8.5 9.5 15.5 12 10 14.5 15.5 16.5 8.5" }, icon);
    return icon;
  }

  function schedulePaint() {
    if (paintTimer) return;
    paintTimer = setTimeout(() => {
      paintTimer = 0;
      paint();
    }, 60);
  }

  function badgeContent(row) {
    if (row.state === "loading") return ["…", "Chargement du prix moyen", "loading"];
    if (row.state === "ready" && typeof row.average === "number") {
      const text = money.format(Math.round(row.average));
      return [text, `${text} wikibidous — prix de vente moyen`, "ready"];
    }
    if (row.state === "ready") return ["—", "Aucune vente enregistrée pour cette rareté", "empty"];
    return ["?", "Prix moyen indisponible", "error"];
  }

  function paint() {
    if (!onCollection()) return;
    wm.pauseObserver();
    try {
      for (const group of document.querySelectorAll(".group")) {
        const card = readCard(group);
        if (!card) continue;
        for (const stale of group.querySelectorAll(".wm-price-badge")) {
          if (stale.parentElement !== card.glow) stale.remove();
        }
        const row = badgeState.get(keyOf(card.title, card.rarity));
        if (!row) continue;
        let badge = card.glow.querySelector(":scope > .wm-price-badge");
        if (!badge) {
          badge = document.createElement("span");
          badge.className = "wm-price-badge";
          badge.append(priceIcon(), document.createElement("span"));
          card.glow.appendChild(badge);
        }
        const pillH = card.pill.offsetHeight;
        if (pillH && badge.dataset.pillH !== String(pillH)) {
          const cs = getComputedStyle(card.pill);
          const font = parseFloat(cs.fontSize) || 12;
          const py = parseFloat(cs.paddingTop) || Math.max(1, Math.round(pillH * 0.14));
          const px = Math.max(parseFloat(cs.paddingLeft) || 0, Math.round(font * 0.42));
          const icon = Math.max(8, Math.round(Math.min(font, pillH - py * 2 || font)));
          const gap = Math.max(4, Math.round(font * 0.3));
          badge.style.cssText =
            `inset:auto;bottom:auto;right:auto;transform:none;box-sizing:border-box;width:max-content;height:${pillH}px;` +
            `left:${card.pill.offsetLeft + card.pill.offsetWidth + gap}px;top:${card.pill.offsetTop}px;` +
            `padding:${py}px ${px}px;font-size:${font}px;line-height:1;gap:${Math.max(2, Math.round(font * 0.22))}px;--wm-icon:${icon}px`;
          const chipH = badge.offsetHeight;
          if (chipH) badge.style.top = `${card.pill.offsetTop + (pillH - chipH) / 2}px`;
          badge.dataset.pillH = String(pillH);
        }
        const [text, baseTitle, state] = badgeContent(row);
        const priceRow = priceCache.get(metaByKey.get(keyOf(card.title, card.rarity))?.id);
        const title = wm.priceTrend(priceRow)
          ? `${baseTitle} · ${money.format(Math.round(priceRow.previous))} → ${money.format(Math.round(priceRow.average))}`
          : baseTitle;
        const value = badge.querySelector(":scope > span:not(.wm-trend)");
        if (value && value.textContent !== text) value.textContent = text;
        wm.syncTrend(badge, priceRow);
        if (badge.title !== title) badge.title = title;
        if (badge.dataset.state !== state) badge.dataset.state = state;
      }
    } finally {
      wm.resumeObserver();
    }
  }

  document.addEventListener("click", (event) => {
    const button = event.target.closest?.('button[role="option"]');
    const list = sortListbox();
    if (!button || button.dataset.wmSort === "1" || !list?.contains(button)) return;
    sessionStorage.removeItem(SORT_KEY);
    sessionStorage.removeItem(APPLIED_KEY);
    applying = false;
    lastPushed = "";
  }, true);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      pump();
      pushLiveOrder();
    }
  });

  try { sessionStorage.removeItem("wm-avg-cache-v1"); } catch {  }

  wm.onPushPriceBefore = () => {
    cachedGrid = cachedDispatch = null;
    document.getElementById("wm-price-bar")?.remove();
    if (!onCollection()) {
      ownedWiki = null;
      document.getElementById("wm-collection-tools")?.remove();
    }
  };
  wm.onPushPriceAfter = () => {
    mountCollectionValue();
    schedulePaint();
    pump();
  };
  wm.onReplacePrice = () => schedulePaint();
  wm.onCollectionDom = () => {
    injectMenu();
    patchLabel();
    mountCollectionValue();
    schedulePaint();
  };
  wm.priceBootBeforeObserve = () => {
    document.getElementById("wm-price-bar")?.remove();
  };
  wm.priceBootAfterObserve = () => {
    injectMenu();
    patchLabel();
    mountCollectionValue();
    dbReady.then(() => {
      if (onCollection()) refreshCollectionValue();
    });
    window.addEventListener("wm-price", () => {
      if (onCollection()) refreshCollectionValue();
    });
    window.addEventListener("wm-settings", () => {
      if (!onCollection()) return;
      const host = document.getElementById("wm-collection-tools");
      if (host) wm.mountDealControl(host);
    });
    setInterval(rescueMissing, 3000);
    window.addEventListener("pagehide", () => {
      wm.flushPricesNow();
    });
  };
  wm.ownedItems = () => currentLoaded?.items || null;
  wm.whenOwnedItems = whenOwnedItems;
  wm.applyOwnedWiki = applyOwnedWiki;
})();
