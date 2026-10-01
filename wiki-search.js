(() => {
  const wm = window.__wm;
  if (!wm || wm.wikiInstalled) return;
  wm.wikiInstalled = true;

  const onGlobalCollection = wm.onGlobalCollection;
  const originalFetch = wm.originalFetch;
  const toUrl = wm.toUrl;
  const PAGE = wm.PAGE;
  const rarityRank = wm.rarityRank;
  const ensureStyle = wm.ensureStyle;

  const CATALOG = "https://cyrxjeppjqsxxjayfrur.supabase.co/rest/v1/cards";
  const CATALOG_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImN5cnhqZXBwanFzeHhqYXlmcnVyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzM4ODAzMzksImV4cCI6MjA4OTQ1NjMzOX0.BZluyXygNxuQGDPxFX1zG5i-cqp10CVK-8GGtuak4Rg";
  let pastedTitle = "";
  let pastedLang = "";
  let pastedCardsPromise = null;
  let siteSearchTimer = 0;
  let noteTimer = 0;
  let wikiDraft = "";
  let wikiMessage = "";
  let wikiKind = "";
  let wikiBusy = false;

  const HOST_ERROR = "Ce lien n’est pas un article Wikipédia.";
  const EMPTY_ERROR = "Colle un lien Wikipédia. Connard.";
  const NONE_ERROR = "Aucune carte ne correspond à cet article.";
  const FAIL_ERROR = "Impossible de chercher la carte pour le moment.";

  function catalogPayload(cards, url) {
    const rarities = url.searchParams.getAll("rarity");
    let list = cards.filter((card) => card?.id && card.wikipedia_title);
    if (rarities.length) list = list.filter((card) => rarities.includes(card.rarity));
    list.sort((a, b) => rarityRank(a.rarity) - rarityRank(b.rarity) || (a.wikipedia_title || "").localeCompare(b.wikipedia_title || "", "fr"));
    const page = Number(url.searchParams.get("page") || "0") || 0;
    const start = page * PAGE;
    return {
      cards: list.slice(start, start + PAGE),
      total: list.length,
      searchHasMore: start + PAGE < list.length,
      rarityCounts: {},
      friendOwners: {},
      ownedCardIds: [],
      wishlistCardIds: [],
      friendPendingOfferKeys: [],
    };
  }

  function loadPastedCards() {
    if (!pastedCardsPromise) {
      const params = new URLSearchParams({
        select: "id,wikipedia_title,wikipedia_url,summary,image_url,category,q_score,rarity,atk,def,pageviews,lang,hide_image,nsfw_image",
        limit: "20",
        wikipedia_title: `eq.${pastedTitle}`,
      });
      if (pastedLang) params.set("lang", `eq.${pastedLang}`);
      pastedCardsPromise = originalFetch(`${CATALOG}?${params}`, {
        headers: {
          accept: "application/json",
          apikey: CATALOG_KEY,
          authorization: `Bearer ${CATALOG_KEY}`,
        },
      }).then(async (response) => {
        if (!response.ok) throw new Error("lookup");
        const rows = await response.json();
        return Array.isArray(rows) ? rows : [];
      });
    }
    return pastedCardsPromise;
  }

  const nextFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = toUrl(input);
    const method = String((init && init.method) || (input instanceof Request ? input.method : "GET") || "GET").toUpperCase();
    const query = (url?.searchParams.get("q") || "").replace(/\s+/g, " ").trim();
    if (onGlobalCollection() && url && url.origin === location.origin && url.pathname === "/api/cards" && method === "GET" && pastedTitle && query === pastedTitle && query.length < 3 && url.searchParams.get("wishlist") !== "1") {
      try {
        const cards = await loadPastedCards();
        return new Response(JSON.stringify(catalogPayload(cards, url)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      } catch (error) {
        console.warn("[WikiMasters prix]", error);
      }
    }
    return nextFetch(input, init);
  };

  function clearCatalogCache(title) {
    try {
      const doomed = [];
      for (let i = 0; i < sessionStorage.length; i += 1) {
        const key = sessionStorage.key(i);
        if (!key || !key.startsWith("gc_v11_")) continue;
        let query = "";
        try { query = new URL(key.slice("gc_v11_".length), location.origin).searchParams.get("q") || ""; } catch { continue; }
        if (query.replace(/\s+/g, " ").trim() === title) doomed.push(key);
      }
      for (const key of doomed) sessionStorage.removeItem(key);
    } catch { }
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

  function decodePart(value) {
    try { return decodeURIComponent(value); } catch { return value; }
  }

  function parseArticle(raw) {
    const text = String(raw || "").trim();
    if (!text) return { error: "empty" };
    let candidate = text;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `https://${candidate}`;
    let url;
    try { url = new URL(candidate); } catch { return { error: "host" }; }
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const langMatch = host.match(/^(fr|en)(?:\.m)?\.wikipedia\.org$/);
    if (!langMatch) return { error: "host" };
    const path = decodePart(url.pathname);
    const at = path.toLowerCase().indexOf("/wiki/");
    if (at < 0) return { error: "host" };
    const title = path.slice(at + "/wiki/".length).replace(/_/g, " ").replace(/\s+/g, " ").trim();
    if (!title) return { error: "host" };
    return { lang: langMatch[1], title };
  }

  function cardMatches(card, article) {
    const wanted = normTitle(article.title);
    if (!wanted) return false;
    const fromUrl = card?.wikipedia_url ? parseArticle(card.wikipedia_url) : null;
    if (fromUrl && !fromUrl.error && fromUrl.lang === article.lang && normTitle(fromUrl.title) === wanted) return true;
    return card?.lang === article.lang && normTitle(card.wikipedia_title) === wanted;
  }

  async function catalogQuery(filters) {
    const params = new URLSearchParams({
      select: "id,wikipedia_title,wikipedia_url,lang,rarity",
      limit: "20",
    });
    for (const [key, value] of Object.entries(filters)) params.set(key, value);
    const response = await originalFetch(`${CATALOG}?${params}`, {
      headers: {
        accept: "application/json",
        apikey: CATALOG_KEY,
        authorization: `Bearer ${CATALOG_KEY}`,
      },
    });
    if (!response.ok) {
      const error = new Error("lookup");
      error.status = response.status;
      throw error;
    }
    const rows = await response.json();
    return Array.isArray(rows) ? rows : [];
  }

  async function findCards(article) {
    const byTitle = await catalogQuery({
      lang: `eq.${article.lang}`,
      wikipedia_title: `eq.${article.title}`,
    });
    const titleHits = byTitle.filter((card) => cardMatches(card, article));
    if (titleHits.length) return titleHits;
    const slug = article.title.replace(/ /g, "_");
    const byUrl = await catalogQuery({
      wikipedia_url: `eq.https://${article.lang}.wikipedia.org/wiki/${slug}`,
    });
    return byUrl.filter((card) => cardMatches(card, article));
  }

  function matchedTitle(cards, article) {
    return cards.map((card) => card.wikipedia_title).find((value) => value && normTitle(value) === normTitle(article.title)) || (cards.length ? article.title : "");
  }

  function siteSearchInput() {
    return document.querySelector('input[placeholder="Rechercher par titre ou catégorie..."]');
  }

  function setNativeValue(input, value) {
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    if (!desc?.set) return false;
    const tracker = input._valueTracker;
    if (tracker) tracker.setValue("");
    desc.set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }

  function hideShortSearchNote(title) {
    clearInterval(noteTimer);
    const started = Date.now();
    noteTimer = setInterval(() => {
      if (Date.now() - started > 8000) {
        clearInterval(noteTimer);
        noteTimer = 0;
        return;
      }
      const visible = [...document.querySelectorAll("span, h3")].some((el) => el.textContent.trim() === title);
      if (!visible) return;
      const note = [...document.querySelectorAll("p")].find((el) => !el.closest(".wm-wiki-search") && el.textContent.includes("au moins 3 caractères"));
      if (!note) return;
      note.remove();
      clearInterval(noteTimer);
      noteTimer = 0;
    }, 300);
  }

  function stripPastedParams() {
    try {
      const url = new URL(location.href);
      if (!url.searchParams.has("wmq") && !url.searchParams.has("wml")) return;
      url.searchParams.delete("wmq");
      url.searchParams.delete("wml");
      history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
    } catch { }
  }

  function clickSiteSearch(title) {
    const button = [...document.querySelectorAll("button")].find((el) => !el.closest(".wm-wiki-search") && el.textContent.trim() === "Rechercher");
    if (!button || button.disabled) return false;
    if (title.length < 3) clearCatalogCache(title);
    button.click();
    if (title.length < 3) hideShortSearchNote(title);
    stripPastedParams();
    return true;
  }

  function armPastedSearch(title, lang) {
    pastedTitle = title;
    pastedLang = /^(fr|en)$/.test(lang) ? lang : "";
    pastedCardsPromise = null;
    if (title.length < 3) clearCatalogCache(title);
  }

  function driveSiteSearch(title) {
    clearInterval(siteSearchTimer);
    const started = Date.now();
    siteSearchTimer = setInterval(() => {
      if (Date.now() - started > 12000) {
        clearInterval(siteSearchTimer);
        siteSearchTimer = 0;
        return;
      }
      const input = siteSearchInput();
      if (!input) return;
      if (input.value !== title) {
        setNativeValue(input, title);
        return;
      }
      if (!clickSiteSearch(title)) return;
      clearInterval(siteSearchTimer);
      siteSearchTimer = 0;
    }, 200);
  }

  function watchPastedArticle() {
    if (!onGlobalCollection()) return;
    let title = "";
    let lang = "";
    try {
      const params = new URLSearchParams(location.search);
      title = params.get("wmq") || "";
      lang = params.get("wml") || "";
    } catch { return; }
    title = title.replace(/\s+/g, " ").trim();
    if (!/^(fr|en)$/.test(lang)) lang = "";
    if (!title) return;
    armPastedSearch(title, lang);
    driveSiteSearch(title);
  }

  function renderWikiStatus(node) {
    node.textContent = wikiMessage;
    if (wikiKind) node.dataset.kind = wikiKind;
    else delete node.dataset.kind;
  }

  function setWikiStatus(message, kind) {
    wikiMessage = message || "";
    wikiKind = kind || "";
    const node = document.querySelector(".wm-wiki-search p");
    if (node) renderWikiStatus(node);
  }

  function wikiSearchSection() {
    const input = siteSearchInput();
    return input?.closest(".space-y-3") || null;
  }

  async function onWikiSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = form.querySelector("input");
    const button = form.querySelector("button");
    wikiDraft = input.value;
    const article = parseArticle(wikiDraft);
    if (article.error === "empty") {
      setWikiStatus(EMPTY_ERROR, "error");
      return;
    }
    if (article.error) {
      setWikiStatus(HOST_ERROR, "error");
      return;
    }
    wikiBusy = true;
    button.disabled = true;
    setWikiStatus("Recherche…");
    try {
      const cards = await findCards(article);
      const title = matchedTitle(cards, article);
      if (!title) {
        setWikiStatus(NONE_ERROR, "error");
        return;
      }
      if (wm.onCollection()) {
        if (typeof wm.applyOwnedWiki !== "function") {
          setWikiStatus(FAIL_ERROR, "error");
          return;
        }
        const result = await wm.applyOwnedWiki({
          titles: cards.map((card) => card.wikipedia_title).filter(Boolean),
          lang: article.lang,
        });
        if (result?.pending) {
          setWikiStatus("Ta collection est encore en cours de chargement.", "error");
          return;
        }
        if (result?.missing) {
          setWikiStatus("Cette carte n’est pas dans ta collection.", "error");
          return;
        }
        setWikiStatus("");
        return;
      }
      armPastedSearch(title, article.lang);
      driveSiteSearch(title);
      setWikiStatus("");
    } catch {
      setWikiStatus(FAIL_ERROR, "error");
    } finally {
      wikiBusy = false;
      const current = document.querySelector(".wm-wiki-search button");
      if (current) current.disabled = false;
    }
  }

  function buildWikiSearch() {
    const wrap = document.createElement("div");
    wrap.className = "wm-wiki-search";
    wrap.id = "wm-wiki-search";
    const form = document.createElement("form");
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "Lien d’un article Wikipédia";
    input.setAttribute("aria-label", "Lien d’un article Wikipédia");
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = wikiDraft;
    const button = document.createElement("button");
    button.type = "submit";
    button.textContent = "Voir la carte";
    button.disabled = wikiBusy;
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    renderWikiStatus(status);
    input.addEventListener("input", () => {
      wikiDraft = input.value;
    });
    form.addEventListener("submit", onWikiSubmit);
    form.append(input, button);
    wrap.append(form, status);
    return wrap;
  }

  let collectionWikiSelector = "";

  function placeWiki(section) {
    if (!section) return;
    const existing = document.getElementById("wm-wiki-search");
    const node = existing?.isConnected ? existing : buildWikiSearch();
    if (node.parentElement === section && section.firstElementChild === node) return;
    section.insertBefore(node, section.firstChild);
  }

  function collectionWikiSection() {
    const main = document.querySelector("main") || document.body;
    const selectors = [
      'input[placeholder="Rechercher par titre ou catégorie..."]',
      'input[placeholder*="Rechercher par titre"]',
      'input[placeholder*="titre ou catégorie"]',
      'input[placeholder*="Rechercher"]',
    ];
    for (const selector of selectors) {
      const input = [...main.querySelectorAll(selector)].find((el) => !el.closest(".wm-wiki-search, .wm-deal-control"));
      if (!input) continue;
      const section = input.closest(".space-y-3") || input.parentElement;
      if (!section) continue;
      collectionWikiSelector = selector;
      return section;
    }
    const grid = main.querySelector(".flex.flex-wrap.justify-center");
    const parent = grid?.parentElement || main;
    if (!parent) return null;
    collectionWikiSelector = grid ? "parent de .flex.flex-wrap.justify-center" : "main";
    return parent;
  }

  function mountCollectionWiki() {
    if (!wm.onCollection()) return;
    ensureStyle();
    placeWiki(collectionWikiSection());
  }

  function mountWikiSearch() {
    if (!onGlobalCollection()) {
      clearInterval(siteSearchTimer);
      siteSearchTimer = 0;
    }
    if (onGlobalCollection()) {
      ensureStyle();
      placeWiki(wikiSearchSection());
      return;
    }
    if (wm.onCollection()) return;
    document.getElementById("wm-wiki-search")?.remove();
  }

  wm.mountWikiSearch = mountWikiSearch;
  wm.collectionWikiSelector = () => collectionWikiSelector;
  const priorCollectionDom = wm.onCollectionDom;
  wm.onCollectionDom = () => {
    priorCollectionDom?.();
    mountCollectionWiki();
  };
  wm.wikiBoot = () => {
    watchPastedArticle();
    mountWikiSearch();
  };
  wm.wikiBootAfter = () => {
    window.addEventListener("popstate", () => queueMicrotask(mountWikiSearch));
  };
  wm.boot();
})();
