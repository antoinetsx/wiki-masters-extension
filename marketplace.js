(() => {
  const wm = window.__wm;
  if (!wm || wm.marketInstalled) return;
  wm.marketInstalled = true;

  const onMarketplace = wm.onMarketplace;
  const money = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 0 });
  const AUCTION_PAGE = /^\/marketplace\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;
  const AUCTION_API = /^\/api\/marketplace\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
  const settled = new Map();
  const inflight = new Set();
  let observed = null;
  let paintTimer = 0;

  function onAuction() {
    return AUCTION_PAGE.test(location.pathname);
  }

  function auctionPageId() {
    return location.pathname.match(AUCTION_PAGE)?.[1]?.toLowerCase() || "";
  }

  function amount(value) {
    const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    return Number.isFinite(number) && number > 0 ? number : null;
  }

  // Hypothèse : aucun compteur d'offres (bids, bid_count) dans les objets lus.
  // Une offre existe si current_bid > 0 et que base_amount est vide ou différent.
  // current_bid vide ou 0 → entrée = base_amount. final_price n'est jamais l'entrée.
  // Aucun next_bid / min_next_bid / minimum_bid dans le repo : on calcule ceil(× 1,10).
  function entryPrice(auction) {
    if (!auction || typeof auction !== "object") return null;
    const current = amount(auction.current_bid);
    const base = amount(auction.base_amount);
    if (current == null) return base;
    if (base != null && current === base) return base;
    return Math.ceil((current * 11) / 10);
  }

  function auctionFromObject(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const card = value.card;
    const id = card?.id || value.card_id;
    const price = amount(value.current_bid) ?? amount(value.base_amount) ?? amount(value.final_price);
    if (!id || price == null) return null;
    return {
      auctionId: String(value.id || value.auction_id || ""),
      id: String(id),
      rarity: String(card?.rarity || value.snapshot_rarity || "").replace(/\s+/g, " ").trim(),
      price,
      entry: entryPrice(value),
    };
  }

  function fromFiber(fiber) {
    const props = fiber?.memoizedProps;
    const propsHit = auctionFromObject(props?.auction) || auctionFromObject(props?.data?.auction) || auctionFromObject(props?.data) || auctionFromObject(props);
    if (propsHit) return propsHit;
    let hook = fiber?.memoizedState;
    for (let count = 0; hook && count < 40; count += 1, hook = hook.next) {
      const state = hook.memoizedState;
      const hit = auctionFromObject(state) || auctionFromObject(state?.auction) || auctionFromObject(state?.data?.auction);
      if (hit) return hit;
    }
    return null;
  }

  function matchesPage(info) {
    if (!info) return false;
    const pageId = auctionPageId();
    if (!pageId || !info.auctionId) return true;
    return info.auctionId.toLowerCase() === pageId;
  }

  function findAuction() {
    const pageId = auctionPageId();
    const starts = [];
    for (const node of [document.getElementById("__next"), document.body, document.documentElement]) {
      if (!node) continue;
      const key = Object.keys(node).find((name) => name.startsWith("__reactContainer$") || name.startsWith("__reactFiber$"));
      if (key && node[key]) starts.push(node[key]);
    }
    const queue = [];
    for (const start of starts) {
      queue.push(start);
      if (start?.current) queue.push(start.current);
    }
    const seen = new Set();
    let loose = null;
    let count = 0;
    while (queue.length && count < 5000) {
      const fiber = queue.pop();
      if (!fiber || typeof fiber !== "object" || seen.has(fiber)) continue;
      seen.add(fiber);
      count += 1;
      const info = fromFiber(fiber);
      if (info) {
        if (pageId && info.auctionId && info.auctionId.toLowerCase() === pageId) return info;
        if (!loose && matchesPage(info)) loose = info;
      }
      if (fiber.child) queue.push(fiber.child);
      if (fiber.sibling) queue.push(fiber.sibling);
    }
    return loose;
  }

  function readAuction() {
    const pageId = auctionPageId();
    const live = findAuction();
    if (live?.auctionId && (!pageId || live.auctionId.toLowerCase() === pageId)) return live;
    if (observed?.auctionId && (!pageId || observed.auctionId.toLowerCase() === pageId)) return observed;
    if (live && matchesPage(live)) return live;
    if (observed && matchesPage(observed)) return observed;
    return null;
  }

  function rarityFromPage() {
    const glow = document.querySelector('[class*="glow-"]');
    const pill = glow && rarityPill(glow);
    return pill?.textContent.replace(/\s+/g, " ").trim() || "";
  }

  function digits(text) {
    return String(text || "").replace(/\D/g, "");
  }

  function isPriceElement(el, price) {
    if (!el || el.closest?.("#wm-auction-diff, .wm-price-badge")) return false;
    if (el.children?.length) return false;
    const raw = el.textContent.trim();
    const wanted = String(Math.round(price));
    return raw && digits(raw) === wanted && raw.length <= wanted.length + 12;
  }

  function pageRoot() {
    return document.querySelector("main") || document.body;
  }

  function findPriceNode(price) {
    const root = pageRoot();
    if (!root) return null;
    const hits = [];
    for (const el of root.querySelectorAll("p, span, strong, div, h2")) {
      if (!isPriceElement(el, price)) continue;
      const size = parseFloat(getComputedStyle(el).fontSize) || 0;
      const context = (el.parentElement?.textContent || "").toLocaleLowerCase("fr");
      hits.push({ el, size, labeled: /ench|offre|mise|prix/.test(context) ? 1 : 0 });
    }
    hits.sort((a, b) => b.labeled - a.labeled || b.size - a.size);
    return hits[0]?.el || null;
  }

  function findHeading() {
    return pageRoot()?.querySelector("h1") || null;
  }

  function placeDiff(node, price) {
    const current = node.previousElementSibling;
    if (node.isConnected && isPriceElement(current, price)) return true;
    const anchor = findPriceNode(price) || findHeading();
    if (!anchor?.parentElement) return node.isConnected;
    if (node.parentElement === anchor.parentElement && node.previousElementSibling === anchor) return true;
    anchor.insertAdjacentElement("afterend", node);
    return true;
  }

  function signedAmount(delta) {
    const abs = money.format(Math.abs(delta));
    if (delta > 0) return `+${abs}`;
    if (delta < 0) return `−${abs}`;
    return abs;
  }

  function diffTone(delta, average) {
    const band = Math.max(1, Math.round(Math.abs(average) * wm.dealRatio()));
    if (Math.abs(delta) <= band) return "even";
    return delta < 0 ? "good" : "bad";
  }

  function statusParts(node) {
    let text = node.querySelector(":scope > [data-role=\"status\"]");
    if (!text || node.childElementCount !== 1) {
      node.replaceChildren();
      text = document.createElement("span");
      text.dataset.role = "status";
      node.append(text);
    }
    return text;
  }

  function readyParts(node) {
    let average = node.querySelector(":scope > [data-role=\"average\"]");
    let delta = node.querySelector(":scope > [data-role=\"delta\"]");
    if (!average || !delta || node.childElementCount !== 2) {
      node.replaceChildren();
      average = document.createElement("span");
      average.className = "wm-auction-avg";
      average.dataset.role = "average";
      average.append(priceIcon(), document.createElement("span"));
      delta = document.createElement("span");
      delta.className = "wm-auction-delta";
      delta.dataset.role = "delta";
      node.append(average, delta);
    }
    return { average, delta };
  }

  function renderDiff(info, row) {
    const price = info.price;
    let node = document.getElementById("wm-auction-diff");
    if (!node) {
      node = document.createElement("span");
      node.id = "wm-auction-diff";
      node.className = "wm-auction-diff";
      node.setAttribute("role", "status");
    }
    if (!node.classList.contains("wm-auction-diff")) node.classList.add("wm-auction-diff");
    let tone = row.status;
    let title = "";
    let label = "";
    const ready = row.status === "ready" && typeof row.average === "number";
    if (ready) {
      const average = Math.round(row.average);
      const averageText = money.format(average);
      const entry = typeof info.entry === "number" ? Math.round(info.entry) : null;
      if (!placeDiff(node, price)) return;
      const parts = readyParts(node);
      const value = parts.average.querySelector(":scope > span:not(.wm-trend)");
      if (value && value.textContent !== averageText) value.textContent = averageText;
      if (entry == null) {
        title = `Prix moyen ${averageText}. Prix d’entrée indisponible`;
        label = title;
        if (parts.delta.textContent !== "—") parts.delta.textContent = "—";
        if (parts.delta.dataset.tone !== "even") parts.delta.dataset.tone = "even";
      } else {
        const delta = entry - average;
        tone = diffTone(delta, average);
        const deltaText = signedAmount(delta);
        const entryText = money.format(entry);
        title = `Prix moyen ${averageText}, entrée ${entryText}, écart ${deltaText}`;
        label = title;
        if (parts.delta.textContent !== deltaText) parts.delta.textContent = deltaText;
        if (parts.delta.dataset.tone !== tone) parts.delta.dataset.tone = tone;
      }
      if (node.hasAttribute("data-tone")) node.removeAttribute("data-tone");
      const priceRow = wm.priceCache.get(info.id);
      wm.syncTrend(parts.average, priceRow);
      if (wm.priceTrend(priceRow)) {
        title = `${title} · ${money.format(Math.round(priceRow.previous))} → ${averageText}`;
        label = title;
      }
    } else if (row.status === "loading") {
      label = "Comparaison…";
      title = "Comparaison avec le prix moyen";
    } else if (row.status === "empty") {
      label = "Aucune vente";
      title = "Aucune vente enregistrée pour cette rareté";
    } else if (row.status === "limit") {
      label = "Trop de requêtes";
      title = "Trop de requêtes automatisées";
    } else if (row.status === "error") {
      label = "Prix moyen indisponible";
      title = "Prix moyen indisponible";
    } else {
      node.remove();
      return;
    }
    if (!ready) {
      if (!placeDiff(node, price)) return;
      const text = statusParts(node);
      if (text.textContent !== label) text.textContent = label;
      if (node.dataset.tone !== tone) node.dataset.tone = tone;
    }
    if (node.title !== title) node.title = title;
    if (node.getAttribute("aria-label") !== label) node.setAttribute("aria-label", label);
  }

  function loadAverage(id, rarity) {
    if (settled.has(id) || inflight.has(id)) return;
    inflight.add(id);
    const pageId = auctionPageId();
    (async () => {
      await wm.dbReady;
      if (auctionPageId() !== pageId) return;
      const cached = wm.cachedAverage(id);
      if (cached !== undefined) {
        settled.set(id, { status: cached == null ? "empty" : "ready", average: cached });
        return;
      }
      const { response, data } = await wm.fetchSalesSummary(id);
      if (response.status === 429 || wm.salesLimited(data)) {
        settled.set(id, { status: "limit" });
        return;
      }
      if (!response.ok || !data) {
        settled.set(id, { status: "error" });
        return;
      }
      const average = wm.readAverage(data, rarity);
      const value = average === "retry" ? null : average;
      await Promise.resolve(wm.rememberCachedPrice(id, value));
      settled.set(id, { status: value == null ? "empty" : "ready", average: value });
    })().catch(() => {
      if (!settled.has(id)) settled.set(id, { status: "error" });
    }).finally(() => {
      inflight.delete(id);
      schedulePaint();
    });
  }

  function paintAuction() {
    if (!onAuction()) return;
    const info = readAuction();
    if (!info) return;
    const rarity = info.rarity || rarityFromPage();
    const row = settled.get(info.id);
    if (row) {
      renderDiff(info, row);
      return;
    }
    if (!rarity) return;
    renderDiff(info, { status: "loading" });
    loadAverage(info.id, rarity);
  }

  function noteAuction(url, data) {
    const auctionId = url.pathname.match(AUCTION_API)?.[1] || "";
    const auction = data?.auction && typeof data.auction === "object" ? data.auction : data;
    const info = auctionFromObject(auction);
    if (!info) return;
    if (info.auctionId && auctionId && info.auctionId.toLowerCase() !== auctionId.toLowerCase()) return;
    if (!info.auctionId) info.auctionId = auctionId;
    observed = info;
    schedulePaint();
  }

  function isAuctionApi(url) {
    return !!url && url.origin === location.origin && AUCTION_API.test(url.pathname);
  }

  const priorFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = wm.toUrl(input);
    const method = String((init && init.method) || (input instanceof Request ? input.method : "GET") || "GET").toUpperCase();
    const response = await priorFetch(input, init);
    if (method === "GET" && isAuctionApi(url)) response.clone().json().then((data) => noteAuction(url, data)).catch(() => {});
    return response;
  };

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

  function cardFromAnchor(anchor) {
    const key = Object.keys(anchor).find((name) => name.startsWith("__reactFiber$"));
    let fiber = key ? anchor[key] : null;
    for (let hops = 0; fiber && hops < 15; hops += 1, fiber = fiber.return) {
      const auction = fiber.memoizedProps?.auction;
      const id = auction?.card?.id || auction?.card_id;
      if (!id) continue;
      return {
        id: String(id),
        rarity: String(auction.card?.rarity || auction.snapshot_rarity || ""),
        current_bid: auction.current_bid,
        base_amount: auction.base_amount,
      };
    }
    return null;
  }

  function rarityPill(glow) {
    return [...glow.children].find((el) => {
      const className = String(el.className || "");
      return className.includes("top-2") && className.includes("left-2");
    }) || null;
  }

  function setLabel(control, text, title, state) {
    const value = control.querySelector(":scope > span:not(.wm-trend)");
    if (value && value.textContent !== text) value.textContent = text;
    if (control.title !== title) control.title = title;
    if (control.dataset.state !== state) control.dataset.state = state;
    const label = state === "idle" ? "Afficher le prix moyen" : title;
    if (control.getAttribute("aria-label") !== label) control.setAttribute("aria-label", label);
  }

  function showAverage(control, average) {
    const row = wm.priceCache.get(control.dataset.cardId);
    wm.syncTrend(control, typeof average === "number" ? row : null);
    if (typeof average === "number") {
      const text = money.format(Math.round(average));
      let title = `${text} wikibidous — prix de vente moyen`;
      if (wm.priceTrend(row)) title = `${title} · ${money.format(Math.round(row.previous))} → ${text}`;
      setLabel(control, text, title, "ready");
      return;
    }
    setLabel(control, "—", "Aucune vente enregistrée pour cette rareté", "empty");
  }

  function showIdle(control) {
    wm.syncTrend(control, null);
    setLabel(control, "Prix", "Afficher le prix de vente moyen", "idle");
  }

  const GRID_GAP = 500;
  const visibleFrames = new Set();
  const gridSeen = new WeakSet();
  const gridQueue = [];
  const gridQueued = new Set();
  const gridFailed = new Set();
  const gridInFlight = new Set();
  const gridAttempts = new Map();
  let gridActive = 0;
  let gridTimer = 0;
  let gridNextAt = 0;
  let gridPausedUntil = 0;
  let gridBackoff = 20000;

  function onGrid() {
    const path = location.pathname.replace(/\/+$/, "") || "/";
    return path === "/marketplace";
  }

  function stillVisible(id) {
    for (const anchor of visibleFrames) {
      if (cardFromAnchor(anchor)?.id === id) return true;
    }
    return false;
  }

  function dropQueued(id) {
    if (gridInFlight.has(id) || !gridQueued.has(id)) return;
    gridQueued.delete(id);
    const index = gridQueue.findIndex((card) => card.id === id);
    if (index >= 0) gridQueue.splice(index, 1);
  }

  const gridObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const anchor = entry.target;
      if (entry.isIntersecting) visibleFrames.add(anchor);
      else if (visibleFrames.delete(anchor)) {
        const id = cardFromAnchor(anchor)?.id;
        if (id && !stillVisible(id)) dropQueued(id);
      }
    }
    pumpGrid();
  });

  function frameInfo(anchor) {
    const info = cardFromAnchor(anchor);
    if (!info) return null;
    if (!info.rarity) {
      const glow = anchor.querySelector('[class*="glow-"]');
      const pill = glow && rarityPill(glow);
      if (pill) info.rarity = pill.textContent.trim();
    }
    return info;
  }

  function watchFrame(anchor) {
    if (!onGrid() || gridSeen.has(anchor)) return;
    gridSeen.add(anchor);
    gridObserver.observe(anchor);
  }

  function fillGridQueue() {
    for (const anchor of visibleFrames) {
      const info = frameInfo(anchor);
      if (!info?.id) continue;
      if (wm.priceCache.has(info.id) || gridFailed.has(info.id) || gridQueued.has(info.id) || gridInFlight.has(info.id)) continue;
      gridQueued.add(info.id);
      gridQueue.push({ id: info.id, rarity: info.rarity || "" });
    }
  }

  function pauseGrid() {
    const delay = gridBackoff;
    gridBackoff = Math.min(120000, gridBackoff * 2);
    const fresh = gridPausedUntil <= Date.now();
    gridPausedUntil = Date.now() + delay;
    gridNextAt = Math.max(gridNextAt, gridPausedUntil);
    if (fresh) console.warn(`[WikiMasters prix] Limite du site. Pause ${Math.round(delay / 1000)} s, puis les affaires reprennent.`);
    clearTimeout(gridTimer);
    gridTimer = setTimeout(pumpGrid, gridPausedUntil - Date.now() + 20);
  }

  async function fetchGridCard(card) {
    let response;
    let data = null;
    try {
      ({ response, data } = await wm.fetchSalesSummary(card.id));
    } catch {
      return "fail";
    }
    if (response.status === 429 || wm.salesLimited(data)) return "limit";
    if (!response.ok || !data) return response.status >= 500 ? "fail" : "skip";
    const average = wm.readAverage(data, card.rarity);
    await Promise.resolve(wm.rememberCachedPrice(card.id, average === "retry" ? null : average));
    gridBackoff = 20000;
    return "ok";
  }

  function pumpGrid() {
    if (document.hidden || !onGrid()) return;
    if (gridActive >= 1) return;
    const wait = Math.max(gridNextAt, gridPausedUntil) - Date.now();
    if (wait > 0) {
      clearTimeout(gridTimer);
      gridTimer = setTimeout(pumpGrid, wait + 20);
      return;
    }
    fillGridQueue();
    while (gridQueue.length && !stillVisible(gridQueue[0].id)) {
      const skipped = gridQueue.shift();
      gridQueued.delete(skipped.id);
    }
    const card = gridQueue.shift();
    if (!card) return;
    gridQueued.delete(card.id);
    if (wm.priceCache.has(card.id) || gridFailed.has(card.id) || !stillVisible(card.id)) {
      pumpGrid();
      return;
    }
    gridNextAt = Date.now() + GRID_GAP;
    gridActive += 1;
    gridInFlight.add(card.id);
    clearTimeout(gridTimer);
    gridTimer = setTimeout(pumpGrid, GRID_GAP);
    fetchGridCard(card).then((outcome) => {
      if (outcome === "ok") {
        gridAttempts.delete(card.id);
        return;
      }
      if (outcome === "limit") {
        if (stillVisible(card.id)) {
          gridQueued.add(card.id);
          gridQueue.unshift(card);
        }
        pauseGrid();
        return;
      }
      if (outcome === "skip") {
        gridFailed.add(card.id);
        return;
      }
      const count = (gridAttempts.get(card.id) || 0) + 1;
      gridAttempts.set(card.id, count);
      if (count >= 3) {
        gridFailed.add(card.id);
        return;
      }
      setTimeout(() => {
        if (gridFailed.has(card.id) || wm.priceCache.has(card.id) || gridInFlight.has(card.id) || !stillVisible(card.id)) return;
        if (!gridQueued.has(card.id)) {
          gridQueued.add(card.id);
          gridQueue.unshift(card);
        }
        pumpGrid();
      }, 2000 * count);
    }).finally(() => {
      gridActive -= 1;
      gridInFlight.delete(card.id);
      schedulePaint();
      pumpGrid();
    });
  }

  function paintDeal(anchor, info) {
    if (!onGrid()) {
      anchor.classList.remove("wm-good-deal");
      return;
    }
    const row = wm.priceCache.get(info.id);
    const average = row && typeof row.average === "number" ? row.average : null;
    const entry = entryPrice(info);
    if (average == null || entry == null) {
      anchor.classList.remove("wm-good-deal");
      return;
    }
    const rounded = Math.round(average);
    const good = diffTone(Math.round(entry) - rounded, rounded) === "good";
    anchor.classList.toggle("wm-good-deal", good);
  }

  function place(control, pill) {
    const pillH = pill.offsetHeight;
    if (!pillH || control.dataset.pillH === String(pillH)) return;
    const cs = getComputedStyle(pill);
    const font = parseFloat(cs.fontSize) || 12;
    const py = parseFloat(cs.paddingTop) || Math.max(1, Math.round(pillH * 0.14));
    const px = Math.max(parseFloat(cs.paddingLeft) || 0, Math.round(font * 0.42));
    const icon = Math.max(8, Math.round(Math.min(font, pillH - py * 2 || font)));
    const gap = Math.max(4, Math.round(font * 0.3));
    control.style.cssText =
      `inset:auto;bottom:auto;right:auto;transform:none;box-sizing:border-box;width:max-content;height:${pillH}px;` +
      `left:${pill.offsetLeft + pill.offsetWidth + gap}px;top:${pill.offsetTop}px;` +
      `padding:${py}px ${px}px;font-size:${font}px;line-height:1;gap:${Math.max(2, Math.round(font * 0.22))}px;--wm-icon:${icon}px`;
    const chipH = control.offsetHeight;
    if (chipH) control.style.top = `${pill.offsetTop + (pillH - chipH) / 2}px`;
    control.dataset.pillH = String(pillH);
  }

  async function onPriceClick(event) {
    event.preventDefault();
    event.stopPropagation();
    const control = event.currentTarget;
    const state = control.dataset.state;
    if (state === "loading" || state === "ready" || state === "empty" || state === "limit") return;
    const id = control.dataset.cardId;
    if (!id) return;
    control.dataset.state = "loading";
    setLabel(control, "…", "Chargement du prix moyen", "loading");
    try {
      await wm.dbReady;
      const cached = wm.cachedAverage(id);
      if (cached !== undefined) {
        showAverage(control, cached);
        schedulePaint();
        return;
      }
      const { response, data } = await wm.fetchSalesSummary(id);
      if (response.status === 429 || wm.salesLimited(data)) {
        setLabel(control, "Trop de requêtes", "Trop de requêtes automatisées", "limit");
        return;
      }
      if (!response.ok || !data) {
        setLabel(control, "?", "Prix moyen indisponible", "error");
        return;
      }
      const average = wm.readAverage(data, control.dataset.rarity || "");
      const value = average === "retry" ? null : average;
      await Promise.resolve(wm.rememberCachedPrice(id, value));
      showAverage(control, value);
      schedulePaint();
    } catch {
      if (control.dataset.state === "loading") setLabel(control, "?", "Prix moyen indisponible", "error");
    }
  }

  function paint() {
    if (!onAuction()) document.getElementById("wm-auction-diff")?.remove();
    if (!onGrid()) visibleFrames.clear();
    if (!onMarketplace()) {
      if (!wm.onCollection()) document.getElementById("wm-deal-control")?.remove();
      return;
    }
    wm.ensureStyle();
    wm.pauseObserver();
    try {
      const host = document.querySelector("main") || document.body;
      if (host) wm.mountDealControl(host);
      for (const anchor of document.querySelectorAll("a.card-frame")) {
        const glow = anchor.querySelector('[class*="glow-"]');
        const pill = glow && rarityPill(glow);
        const info = pill && cardFromAnchor(anchor);
        if (!glow || !pill || !info) continue;
        if (!info.rarity) info.rarity = pill.textContent.trim();
        let control = glow.querySelector(":scope > button.wm-price-badge");
        if (!control) {
          control = document.createElement("button");
          control.type = "button";
          control.className = "wm-price-badge";
          control.append(priceIcon(), document.createElement("span"));
          control.addEventListener("pointerdown", (event) => event.stopPropagation());
          control.addEventListener("click", onPriceClick);
          glow.appendChild(control);
        }
        if (control.dataset.cardId !== info.id) {
          control.dataset.cardId = info.id;
          control.dataset.rarity = info.rarity;
          delete control.dataset.state;
          delete control.dataset.pillH;
        }
        const state = control.dataset.state;
        if (state !== "loading" && state !== "limit" && state !== "error") {
          const cached = wm.cachedAverage(info.id);
          if (cached !== undefined) showAverage(control, cached);
          else if (state !== "idle") showIdle(control);
        }
        if (onGrid()) watchFrame(anchor);
        paintDeal(anchor, info);
        place(control, pill);
      }
      if (onGrid()) pumpGrid();
      paintAuction();
    } finally {
      wm.resumeObserver();
    }
  }

  function schedulePaint() {
    if (paintTimer) return;
    paintTimer = setTimeout(() => {
      paintTimer = 0;
      paint();
    }, 60);
  }

  wm.onMarketplaceDom = schedulePaint;
  wm.onMarketplaceRoute = schedulePaint;
  wm.marketBoot = () => {
    schedulePaint();
    window.addEventListener("wm-settings", () => schedulePaint());
    window.addEventListener("wm-price", () => {
      if (onMarketplace()) schedulePaint();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) pumpGrid();
    });
    window.addEventListener("popstate", () => queueMicrotask(schedulePaint));
    wm.dbReady.then(() => {
      if (onMarketplace()) schedulePaint();
    });
  };
})();
