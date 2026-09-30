(() => {
  const wm = window.__wm;
  if (!wm || wm.marketInstalled) return;
  wm.marketInstalled = true;

  const onMarketplace = wm.onMarketplace;
  const money = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 0 });
  const AUCTION_PAGE = /^\/marketplace\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;
  const AUCTION_API = /^\/api\/marketplace\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
  const EVEN_RATIO = 0.05;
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
    const band = Math.max(1, Math.round(Math.abs(average) * EVEN_RATIO));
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

  function renderDiff(price, row) {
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
      const auctionPrice = Math.round(price);
      const average = Math.round(row.average);
      const delta = auctionPrice - average;
      tone = diffTone(delta, average);
      const averageText = money.format(average);
      const deltaText = signedAmount(delta);
      title = `Prix moyen ${averageText}, écart ${deltaText}`;
      label = title;
      if (!placeDiff(node, price)) return;
      const parts = readyParts(node);
      const value = parts.average.querySelector("span");
      if (value && value.textContent !== averageText) value.textContent = averageText;
      if (parts.delta.textContent !== deltaText) parts.delta.textContent = deltaText;
      if (parts.delta.dataset.tone !== tone) parts.delta.dataset.tone = tone;
      if (node.hasAttribute("data-tone")) node.removeAttribute("data-tone");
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
      wm.rememberCachedPrice(id, value);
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
      renderDiff(info.price, row);
      return;
    }
    if (!rarity) return;
    renderDiff(info.price, { status: "loading" });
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
      return { id: String(id), rarity: String(auction.card?.rarity || auction.snapshot_rarity || "") };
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
    const value = control.querySelector("span");
    if (value && value.textContent !== text) value.textContent = text;
    if (control.title !== title) control.title = title;
    if (control.dataset.state !== state) control.dataset.state = state;
    const label = state === "idle" ? "Afficher le prix moyen" : title;
    if (control.getAttribute("aria-label") !== label) control.setAttribute("aria-label", label);
  }

  function showAverage(control, average) {
    if (typeof average === "number") {
      const text = money.format(Math.round(average));
      setLabel(control, text, `${text} wikibidous — prix de vente moyen`, "ready");
      return;
    }
    setLabel(control, "—", "Aucune vente enregistrée pour cette rareté", "empty");
  }

  function showIdle(control) {
    setLabel(control, "Prix", "Afficher le prix de vente moyen", "idle");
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
      wm.rememberCachedPrice(id, value);
      showAverage(control, value);
      schedulePaint();
    } catch {
      if (control.dataset.state === "loading") setLabel(control, "?", "Prix moyen indisponible", "error");
    }
  }

  function paint() {
    if (!onAuction()) document.getElementById("wm-auction-diff")?.remove();
    if (!onMarketplace()) return;
    wm.ensureStyle();
    wm.pauseObserver();
    try {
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
        place(control, pill);
      }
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
    window.addEventListener("popstate", () => queueMicrotask(schedulePaint));
    wm.dbReady.then(() => {
      if (onMarketplace()) schedulePaint();
    });
  };
})();
