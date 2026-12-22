import http from "node:http";

const PORT = process.env.PORT || 3000;
const OPENXBL_API_KEY = (process.env.OPENXBL_API_KEY || "").trim().replace(/^['"]|['"]$/g, "");
let OPENXBL_XUID = (process.env.OPENXBL_XUID || "").trim();

const HUNTER_GAMERTAGS = (process.env.OPENXBL_HUNTERS || "Stallion83")
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

const hunterCache = new Map();

const GITHUB_URLS = [
  "https://raw.githubusercontent.com/jnetu/XboxAllTitle/main/XboxTitleIDs.json",
  "https://raw.githubusercontent.com/jnetu/XboxAllTitle/master/XboxTitleIDs.json",
  "https://cdn.jsdelivr.net/gh/jnetu/XboxAllTitle/XboxTitleIDs.json"
];

// Clásicos OG Xbox que recibieron logros en nov./dic. 2026 (TitleIds modernos verificados)
const EXTRA_2026_TITLES = [
  { TitleId: "654479291", Name: "Conker: Live and Reloaded (OG Xbox 2026)", Devices: ["OGXbox", "XboxOne", "XboxSeries", "PC"], TotalAchievements: 41, TotalGamerscore: 1000, DeveloperName: "Rare" },
  { TitleId: "963097868", Name: "BLiNX: The Time Sweeper (OG Xbox 2026)", Devices: ["OGXbox", "XboxOne", "XboxSeries", "PC"], TotalAchievements: 43, TotalGamerscore: 1000, DeveloperName: "Artoon" },
  { TitleId: "92932164",  Name: "Star Wars: Knights of the Old Republic (OG Xbox 2026)", Devices: ["OGXbox", "XboxOne", "XboxSeries", "PC"], TotalAchievements: 45, TotalGamerscore: 1000, DeveloperName: "BioWare" },
  { TitleId: "321401884", Name: "Star Wars: Knights of the Old Republic II (OG Xbox 2026)", Devices: ["OGXbox", "XboxOne", "XboxSeries", "PC"], TotalAchievements: 46, TotalGamerscore: 1000, DeveloperName: "Obsidian" },
  { TitleId: "508319625", Name: "The Elder Scrolls III: Morrowind (OG Xbox 2026)", Devices: ["OGXbox", "XboxOne", "XboxSeries", "PC"], TotalAchievements: 0, TotalGamerscore: 1000, DeveloperName: "Bethesda" }
];

const KNOWN_HOURS = {
  1245620: 90, 1174180: 175, 1091500: 85, 883710: 32,
  367520: 55, 1240440: 30, 1551360: 70, 2050650: 45, 271590: 140, 2273430: 35
};

let xboxCatalog = [...EXTRA_2026_TITLES];
let xboxUpdatedAt = null;
const steamCache = new Map();
const xblCache = new Map();
const CACHE_TTL = 24 * 60 * 60 * 1000;
const MAX_CACHE_ITEMS = 200;

function setBoundedCache(map, key, data) {
  if (map.size >= MAX_CACHE_ITEMS) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, { savedAt: Date.now(), data });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function safeFetchJson(url, options = {}) {
  try {
    const r = await fetch(url, options);
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { ok: r.ok, status: r.status, data, rawText: text.slice(0, 240) };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err.message };
  }
}

function applyAliases(str) {
  return str
    .replace(/\bbiohazard\b/g, "resident evil")
    .replace(/\bryu ga gotoku\b/g, "yakuza")
    .replace(/\bre\s*2\b/g, "2");
}

function normName(name) {
  const s = String(name || "")
    .replace(/\./g, "")
    .replace(/\((xbox\s*(one|360|series[^)]*)|og\s*xbox[^)]*|windows[^)]*|win\s*10|pc|jp|japan|global|asia|eu|us|de|au|ger|uk|ww|kor|cn|ru)\)/gi, "")
    .replace(/\b(z version|grotesque ver|enhanced|edition|definitive|voidheart edition|xbox one|series x\|s|for windows|pc version)\b/gi, "")
    .replace(/[^a-z0-9\s:–-]/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return applyAliases(s);
}

function normLoose(name) {
  return normName(name)
    .replace(/[:–-]/g, " ")
    .replace(/\b(redux|remastered|goty|complete|collection|hd|anniversary|game of the year|next gen|x)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function coreTitle(name) {
  const beforeSub = String(name || "").split(/[:–-]/)[0];
  return normLoose(beforeSub);
}

function detectRegionTag(name) {
  const s = String(name || "");
  if (/og xbox/i.test(s)) return "OG Xbox (2026)";
  if (/\((jp|japan)\)|\bz version\b|\bbiohazard\b|[\u3040-\u30ff\u4e00-\u9faf]/i.test(s)) return "JP / Asia";
  if (/\((de|ger|germany)\)/i.test(s)) return "Alemania";
  if (/\((au|australia)\)/i.test(s)) return "Australia";
  if (/\((eu|pal)\)/i.test(s)) return "Europa";
  if (/\((us|na|usa)\)/i.test(s)) return "USA";
  if (/\b(windows|win10|win 10|pc)\b/i.test(s)) return "Windows PC";
  if (/\b(redux|remastered|definitive|enhanced|series)\b/i.test(s)) return "Edición / Next-Gen";
  return "Global";
}

function findAllXboxStacks(referenceTitle) {
  const targetLoose = normLoose(referenceTitle);
  const targetCore = coreTitle(referenceTitle);
  if (targetCore.length < 3) return [];

  const matches = [];
  for (const x of xboxCatalog) {
    if (!x.Name) continue;
    const xLoose = normLoose(x.Name);
    const xCore = coreTitle(x.Name);
    if (xLoose === targetLoose || (xCore === targetCore && xCore.length >= 4)) {
      matches.push(x);
    }
  }

  matches.sort((a, b) => (b.TotalAchievements || 0) - (a.TotalAchievements || 0));
  return matches.slice(0, 20).map(x => ({
    titleId: String(x.TitleId),
    name: x.Name,
    regionTag: detectRegionTag(x.Name),
    devices: (x.Devices || []).join("/"),
    gs: x.TotalGamerscore || 0,
    achCount: x.TotalAchievements || 0
  }));
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => i);
  for (let j = 1; j <= b.length; j++) {
    let prev = dp[0];
    dp[0] = j;
    for (let i = 1; i <= a.length; i++) {
      const temp = dp[i];
      dp[i] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[i], dp[i - 1]);
      prev = temp;
    }
  }
  return dp[a.length];
}

function fuzzyScore(query, title) {
  const qClean = String(query || "").toLowerCase().replace(/\./g, "").replace(/[^a-z0-9\s]/g, " ").trim();
  const tClean = String(title || "").toLowerCase().replace(/\./g, "").replace(/[^a-z0-9\s]/g, " ").trim();
  if (!qClean || !tClean) return 0;
  if (tClean === qClean) return 100;
  if (tClean.includes(qClean)) return 85;

  const qCompact = qClean.replace(/\s+/g, "");
  const tCompact = tClean.replace(/\s+/g, "");
  if (qCompact.length >= 4 && tCompact.includes(qCompact)) return 80;

  const qTokens = qClean.split(/\s+/).filter(Boolean);
  const tTokens = tClean.split(/\s+/).filter(Boolean);
  let matched = 0;

  for (const qt of qTokens) {
    if (qt.length === 1) { if (tTokens.includes(qt)) matched += 0.7; continue; }
    let best = 0;
    for (const tt of tTokens) {
      if (tt === qt) { best = 1; break; }
      if (tt.includes(qt) || qt.includes(tt)) { best = Math.max(best, 0.85); continue; }
      if (qt[0] === tt[0] && Math.abs(qt.length - tt.length) <= 2 && qt.length >= 4) {
        const dist = levenshtein(qt, tt);
        if (dist <= 2) best = Math.max(best, 1 - dist * 0.25);
      }
    }
    matched += best;
  }

  const ratio = matched / Math.max(qTokens.length, 1);
  return ratio >= 0.55 ? Math.round(ratio * 75) : 0;
}

async function xblFetch(url) {
  const res = await safeFetchJson(url, {
    headers: {
      "X-Authorization": OPENXBL_API_KEY,
      "Accept": "application/json",
      "Accept-Language": "es-ES"
    }
  });
  const unwrapped = (res.data && res.data.content !== undefined && res.data.content !== null)
    ? res.data.content
    : res.data;
  return { ...res, raw: res.data, data: unwrapped };
}

function extractXuid(d) {
  if (!d) return "";
  return String(d.xuid || d.id || d.user?.xuid || d.profileUsers?.[0]?.id || d.people?.[0]?.xuid || "");
}

async function getOwnXuidInfo() {
  if (OPENXBL_XUID) return { xuid: OPENXBL_XUID, status: 200, msg: "OK" };
  if (!OPENXBL_API_KEY) return { xuid: "", status: 0, msg: "Sin OPENXBL_API_KEY" };

  const res = await xblFetch("https://api.xbl.io/v2/account");
  const id = extractXuid(res.data);
  if (id) OPENXBL_XUID = id;
  return { xuid: OPENXBL_XUID, status: res.status, msg: res.raw?.message || res.data?.message || "" };
}

async function getHunterXuid(gamertag) {
  if (hunterCache.has(gamertag)) return hunterCache.get(gamertag);

  let res = await xblFetch(`https://api.xbl.io/v2/friends/search/${encodeURIComponent(gamertag)}`);
  let id = extractXuid(res.data);
  if (!id) {
    res = await xblFetch(`https://api.xbl.io/v2/friends/search?gt=${encodeURIComponent(gamertag)}`);
    id = extractXuid(res.data);
  }
  hunterCache.set(gamertag, id || null);
  return hunterCache.get(gamertag);
}

// Descubre automáticamente juegos nuevos / clásicos actualizados desde el historial reciente del cazador o tuyo
async function discoverRecentXboxTitles(existingMap) {
  if (!OPENXBL_API_KEY) return 0;
  let added = 0;
  const targets = [];
  const own = await getOwnXuidInfo();
  if (own.xuid) targets.push(own.xuid);
  if (HUNTER_GAMERTAGS[0]) {
    const h = await getHunterXuid(HUNTER_GAMERTAGS[0]);
    if (h && !targets.includes(h)) targets.push(h);
  }

  for (const xuid of targets) {
    const res = await xblFetch(`https://api.xbl.io/v2/achievements/player/${xuid}`);
    const titles = res.data?.titles || [];
    for (const t of titles) {
      const tid = String(t.titleId || "");
      if (!tid || existingMap.has(tid)) continue;
      const entry = {
        TitleId: tid,
        Name: t.name || `Xbox Title #${tid}`,
        Devices: t.devices || ["Xbox"],
        DisplayImage: t.displayImage || "",
        TotalAchievements: t.achievement?.totalAchievements || 0,
        TotalGamerscore: t.achievement?.totalGamerscore || 0,
        DeveloperName: "Xbox Live (Descubierto en vivo)"
      };
      existingMap.set(tid, entry);
      added++;
    }
  }
  return added;
}

async function syncXboxCatalog() {
  const byId = new Map();
  for (const extra of EXTRA_2026_TITLES) byId.set(String(extra.TitleId), extra);

  for (const url of GITHUB_URLS) {
    const res = await safeFetchJson(url, { cache: "no-store" });
    if (res.ok && Array.isArray(res.data) && res.data.length) {
      for (const item of res.data) {
        if (item.TitleId && !byId.has(String(item.TitleId))) {
          byId.set(String(item.TitleId), item);
        }
      }
      break;
    }
  }

  const newlyDiscovered = await discoverRecentXboxTitles(byId);
  xboxCatalog = [...byId.values()];
  xboxUpdatedAt = Date.now();
  console.log(`Catálogo Xbox/PC v3.7 listo: ${xboxCatalog.length} títulos (+${newlyDiscovered} descubiertos en vivo).`);
  return true;
}

function extractAchList(d) {
  if (!d) return [];
  if (Array.isArray(d)) return d;
  if (Array.isArray(d.achievements)) return d.achievements;
  if (Array.isArray(d.titles) && Array.isArray(d.titles[0]?.achievements)) return d.titles[0].achievements;
  if (Array.isArray(d.items)) return d.items;
  return [];
}

async function fetchXblByTitleId(titleId) {
  let all = [], token = null, lastStatus = 200, lastKeys = [], lastMsg = "";
  for (let page = 0; page < 4; page++) {
    const url = token
      ? `https://api.xbl.io/v2/achievements/title/${titleId}/${encodeURIComponent(token)}`
      : `https://api.xbl.io/v2/achievements/title/${titleId}`;
    const res = await xblFetch(url);
    lastStatus = res.status;
    if (res.data && typeof res.data === "object") lastKeys = Object.keys(res.data);
    if (res.raw?.message) lastMsg = res.raw.message;
    if (!res.ok) break;
    const list = extractAchList(res.data);
    all = all.concat(list);
    token = res.data?.pagingInfo?.continuationToken || null;
    if (!token || !list.length) break;
  }
  return { list: all, status: lastStatus, keys: lastKeys, msg: lastMsg };
}

async function fetchXblEndpoint(url) {
  const res = await xblFetch(url);
  return {
    list: res.ok ? extractAchList(res.data) : [],
    status: res.status,
    keys: res.data && typeof res.data === "object" ? Object.keys(res.data) : [],
    msg: res.raw?.message || res.data?.message || ""
  };
}

function buildXboxRoadmap(rawList, refGamertag) {
  const withTime = [], withoutTime = [];
  let detectedTitle = "", totalGS = 0;

  for (const a of rawList) {
    if (!detectedTitle && a.titleAssociations?.[0]?.name) detectedTitle = a.titleAssociations[0].name;
    const ts = a.progression?.timeUnlocked || a.timeUnlocked;
    const isValidTime = (a.progressState === "Achieved" || a.unlocked === true) && ts && !String(ts).startsWith("0001-");
    const rarity = Number.parseFloat(a.rarity?.currentPercentage);
    const safeRarity = Number.isFinite(rarity) ? rarity : 50;
    const gs = Number(a.rewards?.[0]?.value ?? a.gamerscore ?? 10);
    totalGS += gs;
    const icon = a.mediaAssets?.[0]?.url || a.imageUnlocked || "";

    const baseObj = {
      source: "xbox",
      name: a.name || "Logro Xbox",
      description: a.description || a.lockedDescription || (a.isSecret ? "Logro secreto de Xbox." : "Sin descripción."),
      hidden: Boolean(a.isSecret),
      icon: String(icon).replace(/^http:\/\//i, "https://"),
      rarityPct: Number(safeRarity.toFixed(1)),
      gs,
      estimatedGS: false,
      taScore: Math.round(gs * Math.sqrt(100 / Math.max(safeRarity, 0.2))),
      xboxRare: safeRarity < 10,
      unlockedMs: isValidTime ? new Date(ts).getTime() : null
    };

    if (isValidTime && Number.isFinite(baseObj.unlockedMs)) withTime.push(baseObj);
    else withoutTime.push(baseObj);
  }

  const usedRealSession = withTime.length >= 3;
  if (usedRealSession) {
    withTime.sort((a, b) => a.unlockedMs - b.unlockedMs);
    let sessionHours = 0.25;
    for (let i = 0; i < withTime.length; i++) {
      if (i > 0) {
        const deltaH = (withTime[i].unlockedMs - withTime[i - 1].unlockedMs) / 3600000;
        sessionHours += deltaH <= 4.0 ? Math.max(0.03, deltaH) : 0.35;
      }
      withTime[i].realHours = Number(sessionHours.toFixed(2));
      withTime[i].timeSource = refGamertag || "Partida real Xbox";
    }
  }

  withoutTime.sort((a, b) => b.rarityPct - a.rarityPct);
  const combined = [...withTime, ...withoutTime];
  if (!usedRealSession) combined.sort((a, b) => b.rarityPct - a.rarityPct);

  return {
    usedRealSession,
    refGamertag: usedRealSession ? (refGamertag || "Perfil Xbox") : null,
    detectedTitle,
    computedGS: totalGS,
    achievements: combined.map((a, idx) => ({ order: idx + 1, ...a }))
  };
}

async function getOpenXblAchievements(titleId, devices = [], mediaType = "", modernTitleId = "") {
  if (!OPENXBL_API_KEY) {
    return { achievements: [], usedRealSession: false, refGamertag: null, diag: "OPENXBL_API_KEY no configurada en Render." };
  }

  const cached = xblCache.get(String(titleId));
  if (cached && Date.now() - cached.savedAt < CACHE_TTL) return cached.data;

  const has360 = devices.includes("Xbox360") || /360|arcade/i.test(String(mediaType));
  const idsToTry = [String(titleId)];
  if (modernTitleId && String(modernTitleId) !== String(titleId)) idsToTry.push(String(modernTitleId));

  let bestList = [], bestTag = null, lastHttp = 200, lastMsg = "", lastKeys = [];

  for (const tid of idsToTry) {
    if (!has360 || tid === String(modernTitleId)) {
      const direct = await fetchXblByTitleId(tid);
      lastHttp = direct.status; lastMsg = direct.msg; lastKeys = direct.keys;
      if (direct.list.length) { bestList = direct.list; bestTag = "Catálogo Xbox Live"; break; }
    }
  }

  const ownInfo = await getOwnXuidInfo();
  if (!bestList.length && ownInfo.xuid) {
    for (const tid of idsToTry) {
      const urls = has360
        ? [`https://api.xbl.io/v2/achievements/x360/${ownInfo.xuid}/title/${tid}`, `https://api.xbl.io/v2/achievements/title/${tid}`]
        : [`https://api.xbl.io/v2/achievements/player/${ownInfo.xuid}/${tid}`, `https://api.xbl.io/v2/achievements/player/${ownInfo.xuid}/title/${tid}`];
      for (const u of urls) {
        const res = await fetchXblEndpoint(u);
        lastHttp = res.status; lastMsg = res.msg; lastKeys = res.keys;
        if (res.list.length) { bestList = res.list; bestTag = "Tu perfil"; break; }
      }
      if (bestList.length) break;
    }
  }

  if (!bestList.length) {
    for (const gt of HUNTER_GAMERTAGS) {
      const hXuid = await getHunterXuid(gt);
      if (!hXuid) continue;
      for (const tid of idsToTry) {
        const urls = has360
          ? [`https://api.xbl.io/v2/achievements/x360/${hXuid}/title/${tid}`]
          : [`https://api.xbl.io/v2/achievements/player/${hXuid}/${tid}`, `https://api.xbl.io/v2/achievements/player/${hXuid}/title/${tid}`];
        for (const u of urls) {
          const res = await fetchXblEndpoint(u);
          lastHttp = res.status; lastMsg = res.msg; lastKeys = res.keys;
          if (res.list.length) { bestList = res.list; bestTag = gt; break; }
        }
        if (bestList.length) break;
      }
      if (bestList.length) break;
    }
  }

  if (!bestList.length) {
    const keysTxt = lastKeys.length ? ` | Keys: ${lastKeys.join(",")}` : "";
    const extra = lastMsg ? ` (${lastMsg})` : "";
    return { achievements: [], usedRealSession: false, refGamertag: null, diag: `OpenXBL HTTP ${lastHttp} para TitleId ${titleId}${extra}${keysTxt}` };
  }

  const result = { ...buildXboxRoadmap(bestList, bestTag), diag: "OK" };
  setBoundedCache(xblCache, String(titleId), result);
  return result;
}

async function searchSteamSmart(query) {
  const tryTerms = [query];
  const tokens = query.toLowerCase().replace(/\./g, "").replace(/[^a-z0-9\s]/g, " ").trim().split(/\s+/).filter(t => t.length >= 3);
  if (tokens.length >= 1) tryTerms.push(tokens[0].slice(0, 4));
  if (tokens.length >= 2) tryTerms.push(tokens[1].slice(0, 4));

  const seen = new Map();
  for (const term of tryTerms) {
    const res = await safeFetchJson(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&l=spanish&cc=US`);
    for (const item of (res.data?.items || [])) {
      if (!seen.has(item.id)) seen.set(item.id, item);
    }
    if (seen.size >= 5 && term === query) break;
  }

  return [...seen.values()]
    .map(item => ({ ...item, score: fuzzyScore(query, item.name) }))
    .filter(item => item.score >= 45 || seen.size <= 10)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);
}

async function findSteamAppIdByName(name) {
  const strict = normLoose(name);
  const core = coreTitle(name);
  if (core.length < 2) return null;
  const items = await searchSteamSmart(strict);
  const exact = items.find(i => normLoose(i.name) === strict);
  if (exact) return exact.id;
  const close = items.find(i => coreTitle(i.name) === core);
  return close ? close.id : null;
}

async function getSteamAchievements(appid) {
  const cached = steamCache.get(appid);
  if (cached && Date.now() - cached.savedAt < CACHE_TTL) return cached.data;

  const [detailsRes, achRes, globalRes] = await Promise.all([
    safeFetchJson(`https://store.steampowered.com/api/appdetails?appids=${appid}&l=spanish`),
    safeFetchJson(`https://api.steampowered.com/IPlayerService/GetGameAchievements/v1/?appid=${appid}&language=spanish`),
    safeFetchJson(`https://api.steampowered.com/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/?gameid=${appid}&format=json`)
  ]);

  const appData = detailsRes.data?.[String(appid)]?.data;
  const rawAch = achRes.data?.response?.achievements || achRes.data?.achievements || [];
  const globalList = globalRes.data?.achievementpercentages?.achievements || [];

  const pctMap = new Map();
  for (const g of globalList) pctMap.set(String(g.name || "").toLowerCase(), Number.parseFloat(g.percent) || 0);

  const merged = rawAch.map(a => {
    const key = String(a.internal_name || "").toLowerCase();
    const pct = Number.parseFloat(a.player_percent_unlocked) || pctMap.get(key) || 0;
    const iconUrl = a.icon
      ? (String(a.icon).startsWith("http") ? a.icon : `https://shared.fastly.steamstatic.com/community_assets/images/apps/${appid}/${a.icon}`)
      : "";
    return {
      source: "steam",
      name: a.localized_name || a.internal_name || "Logro",
      description: a.localized_desc || (a.hidden ? "Logro secreto." : "Sin descripción oficial."),
      hidden: Boolean(a.hidden),
      icon: iconUrl,
      rarityPct: Number(pct.toFixed(1))
    };
  });

  merged.sort((a, b) => b.rarityPct - a.rarityPct);
  const total = merged.length;
  const estimatedHours = KNOWN_HOURS[appid] || Math.min(120, Math.max(12, Math.round(total * 1.1)));

  const achievements = merged.map((a, idx) => {
    const baseG = a.rarityPct < 5 ? 50 : a.rarityPct < 15 ? 30 : a.rarityPct < 40 ? 20 : 10;
    const taScore = Math.round(baseG * Math.sqrt(100 / Math.max(a.rarityPct, 0.2)));
    return { order: idx + 1, ...a, gs: baseG, estimatedGS: true, taScore, xboxRare: a.rarityPct < 10 };
  });

  const payload = {
    appid,
    title: appData?.name || `Juego #${appid}`,
    developer: (appData?.developers || []).join(", ") || "Multiplataforma",
    estimatedHours,
    totalAchievements: achievements.length,
    achievements
  };

  if (achievements.length) setBoundedCache(steamCache, appid, payload);
  return payload;
}

function buildVersionDropdown(xboxStacks, steamAppId, steamName, steamCount) {
  const options = [];
  for (const x of xboxStacks) {
    options.push({
      key: `xbox:${x.titleId}`,
      label: `❎ [${x.devices}] ${x.name} (${x.regionTag}) — ${x.achCount} logros / ${x.gs} G • ID: ${x.titleId}`
    });
  }
  if (steamAppId) {
    options.push({
      key: `steam:${steamAppId}`,
      label: `🎮 [Steam / PC] ${steamName || "Versión Steam"} — ${steamCount} logros • AppID: ${steamAppId}`
    });
  }
  return options;
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, "http://localhost");
  const path = reqUrl.pathname;

  if (path === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(HTML_PAGE);
    return;
  }

  if (path === "/api/xbl-test") {
    const own = await getOwnXuidInfo();
    return sendJson(res, 200, { hasKey: Boolean(OPENXBL_API_KEY), ownXuidFound: Boolean(own.xuid), accountStatus: own.status, accountMsg: own.msg });
  }

  if (path.startsWith("/api/xbl-debug/")) {
    const tid = path.split("/").pop();
    const own = await getOwnXuidInfo();
    const hunter = await getHunterXuid(HUNTER_GAMERTAGS[0] || "Stallion83");
    const [rTitle, rPlayer, r360Own, r360Hunter] = await Promise.all([
      xblFetch(`https://api.xbl.io/v2/achievements/title/${tid}`),
      own.xuid ? xblFetch(`https://api.xbl.io/v2/achievements/player/${own.xuid}/${tid}`) : Promise.resolve({ status: 0, data: null }),
      own.xuid ? xblFetch(`https://api.xbl.io/v2/achievements/x360/${own.xuid}/title/${tid}`) : Promise.resolve({ status: 0, data: null }),
      hunter ? xblFetch(`https://api.xbl.io/v2/achievements/x360/${hunter}/title/${tid}`) : Promise.resolve({ status: 0, data: null })
    ]);
    return sendJson(res, 200, {
      titleId: tid, ownXuid: own.xuid, hunterXuid: hunter,
      titleEndpoint: { status: rTitle.status, count: extractAchList(rTitle.data).length },
      playerEndpoint: { status: rPlayer.status, count: extractAchList(rPlayer.data).length },
      x360Own: { status: r360Own.status, count: extractAchList(r360Own.data).length },
      x360Hunter: { status: r360Hunter.status, count: extractAchList(r360Hunter.data).length }
    });
  }

  if (path === "/api/sync") {
    if (req.method === "POST") await syncXboxCatalog();
    return sendJson(res, 200, { count: xboxCatalog.length, updatedAt: xboxUpdatedAt, openXblActive: Boolean(OPENXBL_API_KEY) });
  }

  if (path === "/api/search") {
    const q = (reqUrl.searchParams.get("q") || "").trim();
    const gen = reqUrl.searchParams.get("gen") || "all";
    if (q.length < 2) return sendJson(res, 200, []);

    const results = [];
    if (/^xbox:\d+$/i.test(q)) {
      const tid = q.split(":")[1];
      results.push({ source: "xbox", titleId: tid, title: "Abrir Xbox TitleId #" + tid, sub: "Consulta directa a Xbox Live", score: 100 });
    } else if (/^\d+$/.test(q)) {
      results.push({ source: "steam", appid: Number(q), title: "Abrir AppID Steam #" + q, sub: "Directo", score: 100 });
    }

    const scoredXbox = [];
    for (const x of xboxCatalog) {
      const devs = (x.Devices || []).join(" ") + " " + (x.MediaItemType || "");
      if (gen !== "all") {
        const gLow = gen.replace(/\s+/g, "").toLowerCase();
        if (gLow === "ogxbox" && !devs.toLowerCase().includes("ogxbox") && !/original xbox/i.test(x.Name || "")) continue;
        else if (gLow === "gfwl" && !/gfwl|win32/i.test(devs)) continue;
        else if (gLow !== "ogxbox" && gLow !== "gfwl" && !devs.toLowerCase().includes(gLow)) continue;
      }
      if (String(x.TitleId) === q) { scoredXbox.push({ x, score: 100 }); continue; }
      const sc = fuzzyScore(q, x.Name);
      if (sc >= 45) scoredXbox.push({ x, score: sc });
    }
    scoredXbox.sort((a, b) => b.score - a.score);

    for (const { x, score } of scoredXbox.slice(0, 18)) {
      results.push({
        source: "xbox",
        titleId: String(x.TitleId),
        title: x.Name,
        sub: `❎ ${(x.Devices || []).join("/")} • ${detectRegionTag(x.Name)} • ${x.TotalAchievements || 0} logros (${x.TotalGamerscore || 0} G) • ID ${x.TitleId}`,
        score
      });
    }

    if (gen === "all" || gen === "Windows PC") {
      const steamItems = await searchSteamSmart(q);
      for (const s of steamItems.slice(0, 10)) {
        results.push({ source: "steam", appid: s.id, title: s.name, sub: `🎮 STEAM • AppID ${s.id}`, score: s.score });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return sendJson(res, 200, results.slice(0, 25));
  }

  if (path.startsWith("/api/xbox/")) {
    const tid = path.split("/").pop();
    const catItem = xboxCatalog.find(x => String(x.TitleId) === String(tid));
    const item = catItem || {
      TitleId: tid, Name: `Xbox Title #${tid}`, Devices: ["Xbox"], MediaItemType: "", ModernTitleId: "", TotalAchievements: 0, TotalGamerscore: 0
    };

    const xblData = await getOpenXblAchievements(item.TitleId, item.Devices || [], item.MediaItemType || "", item.ModernTitleId || "");
    const realTitle = catItem ? item.Name : (xblData.detectedTitle || item.Name);

    let siblings = findAllXboxStacks(realTitle);
    if (!siblings.some(s => s.titleId === String(tid))) {
      siblings.unshift({
        titleId: String(tid),
        name: realTitle,
        regionTag: detectRegionTag(realTitle),
        devices: (item.Devices || ["Xbox"]).join("/"),
        gs: item.TotalGamerscore || xblData.computedGS || 0,
        achCount: item.TotalAchievements || xblData.achievements.length || 0
      });
    }

    const appid = await findSteamAppIdByName(realTitle);
    let steamInfo = null;
    if (appid) { try { steamInfo = await getSteamAchievements(appid); } catch {} }

    const rawImg = item.DisplayImageHighQuality || item.DisplayImage || "";
    const lastRealHour = xblData.achievements.filter(a => a.realHours != null).pop()?.realHours;
    const versions = buildVersionDropdown(siblings, appid, steamInfo?.title, steamInfo?.totalAchievements || 0);

    return sendJson(res, 200, {
      currentVersionKey: `xbox:${item.TitleId}`,
      activeMode: "xbox",
      xblDiag: xblData.diag,
      versions,
      titleId: String(item.TitleId),
      title: realTitle,
      developer: item.DeveloperName || item.PublisherName || "Xbox / Windows PC",
      devices: item.Devices || ["Xbox"],
      cover: rawImg.replace(/^http:\/\//i, "https://"),
      steamAppId: appid,
      xboxTotalCount: item.TotalAchievements || xblData.achievements.length || 0,
      steamTotalCount: steamInfo?.totalAchievements || 0,
      totalGS: item.TotalGamerscore || xblData.computedGS || 0,
      estimatedHours: lastRealHour ? Math.max(1, Math.ceil(lastRealHour)) : Math.max(10, Math.round((item.TotalAchievements || xblData.achievements.length || 20) * 0.9)),
      usedRealSession: xblData.usedRealSession,
      refGamertag: xblData.refGamertag,
      achievements: xblData.achievements
    });
  }

  if (path.startsWith("/api/steam/")) {
    const appid = Number.parseInt(path.split("/").pop(), 10);
    if (!appid) return sendJson(res, 400, { error: "AppID inválido" });
    const info = await getSteamAchievements(appid);
    const matchedXbox = findAllXboxStacks(info.title);
    const versions = buildVersionDropdown(matchedXbox, appid, info.title, info.totalAchievements);

    return sendJson(res, 200, {
      currentVersionKey: `steam:${appid}`,
      activeMode: "steam",
      xblDiag: null,
      versions,
      titleId: `Steam #${appid}`,
      title: info.title,
      developer: info.developer,
      devices: ["Steam / Multiplataforma"],
      cover: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appid}/library_600x900_2x.jpg`,
      steamAppId: appid,
      xboxTotalCount: matchedXbox[0]?.achCount || 0,
      steamTotalCount: info.totalAchievements,
      totalGS: matchedXbox[0]?.gs || 1000,
      estimatedHours: info.estimatedHours,
      usedRealSession: false,
      refGamertag: null,
      achievements: info.achievements
    });
  }

  res.writeHead(404);
  res.end("No encontrado");
});

const HTML_PAGE = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Xbox & Steam Roadmap v3.7</title>
  <style>
    :root { --bg:#070a0f; --panel:#101622; --panel2:#172030; --border:#243147; --green:#107c10; --neon:#2ecc71; --blue:#38bdf8; --purple:#a855f7; --amber:#f59e0b; --text:#f1f5f9; --muted:#94a3b8; }
    * { box-sizing:border-box; margin:0; padding:0; }
    body { font-family:'Segoe UI',system-ui,sans-serif; color:var(--text); line-height:1.5; padding-bottom:4rem; background:radial-gradient(circle at 12% 0%,rgba(16,124,16,.18),transparent 40%),var(--bg); }
    .topbar { background:rgba(10,14,22,.92); backdrop-filter:blur(12px); border-bottom:1px solid var(--border); position:sticky; top:0; z-index:50; padding:.85rem 1.5rem; }
    .topbar-inner { max-width:1160px; margin:0 auto; display:flex; flex-wrap:wrap; gap:.75rem; align-items:center; justify-content:space-between; }
    .brand { display:flex; align-items:center; gap:.55rem; font-weight:800; font-size:1.08rem; }
    .ver-badge { font-size:.68rem; background:rgba(46,204,113,.16); color:var(--neon); border:1px solid rgba(46,204,113,.4); padding:2px 7px; border-radius:999px; }
    .orb { width:28px; height:28px; border-radius:50%; background:linear-gradient(135deg,var(--neon),var(--green)); display:grid; place-items:center; color:#041306; font-weight:900; }
    .search-group { display:flex; flex:1; max-width:610px; min-width:250px; gap:.5rem; }
    .gen-select { background:#070a0f; border:1px solid var(--border); color:var(--text); border-radius:10px; padding:.55rem .7rem; font-size:.84rem; max-width:170px; }
    .search-wrap { position:relative; flex:1; }
    .search-input { width:100%; padding:.62rem .95rem; border-radius:10px; background:#070a0f; border:1px solid var(--border); color:var(--text); font-size:.92rem; }
    .dropdown { position:absolute; top:calc(100% + 6px); left:0; right:0; background:var(--panel2); border:1px solid var(--border); border-radius:10px; box-shadow:0 18px 38px rgba(0,0,0,.78); display:none; max-height:390px; overflow-y:auto; z-index:70; }
    .dropdown.open { display:block; }
    .drop-item { padding:.68rem .95rem; cursor:pointer; display:flex; justify-content:space-between; align-items:center; gap:.75rem; border-bottom:1px solid var(--border); }
    .drop-item:hover { background:#223047; }
    .drop-sub { font-size:.74rem; color:var(--muted); }
    .container { max-width:1160px; margin:0 auto; padding:1.35rem 1.5rem; }
    .sync-bar { background:var(--panel); border:1px solid var(--border); border-radius:13px; padding:.85rem 1.15rem; margin-bottom:1.25rem; display:flex; flex-wrap:wrap; gap:1rem; align-items:center; justify-content:space-between; }
    .btn-sync { background:var(--green); color:#fff; border:1px solid var(--neon); padding:.5rem .95rem; border-radius:8px; cursor:pointer; font-weight:700; font-size:.84rem; }
    .quick-bar { display:flex; flex-wrap:wrap; gap:.45rem; align-items:center; margin-bottom:1.25rem; }
    .chip { background:var(--panel); border:1px solid var(--border); color:var(--text); padding:.34rem .82rem; border-radius:999px; cursor:pointer; font-size:.82rem; }
    .chip:hover { border-color:var(--neon); color:var(--neon); background:rgba(16,124,16,.24); }
    .hero { background:linear-gradient(135deg,#0f1622 0%,#0b2013 100%); border:1px solid var(--border); border-radius:18px; padding:1.5rem; margin-bottom:1.25rem; display:grid; grid-template-columns:215px 1fr; gap:1.7rem; align-items:center; }
    .xbox-case { width:215px; background:#0d1219; border-radius:12px; overflow:hidden; border:2px solid #263244; box-shadow:0 18px 34px rgba(0,0,0,.65); }
    .case-hdr { background:linear-gradient(90deg,#0a0d12,#107c10); padding:.4rem .7rem; display:flex; justify-content:space-between; font-size:.64rem; font-weight:800; border-bottom:2px solid var(--neon); }
    .case-art { aspect-ratio:2/3; background:#121b2b; display:flex; align-items:center; justify-content:center; overflow:hidden; }
    .case-art img { width:100%; height:100%; object-fit:cover; display:block; }
    .case-fb { padding:1rem; text-align:center; font-weight:800; color:var(--muted); }
    .case-ftr { background:#0a0e14; padding:.32rem; font-size:.66rem; color:var(--neon); font-weight:700; text-align:center; border-top:1px solid var(--border); }
    .title { font-size:1.9rem; font-weight:800; line-height:1.15; }
    .sub { color:var(--muted); font-size:.9rem; margin:.35rem 0 .9rem; }
    .version-box { background:rgba(7,10,15,.72); border:1px solid var(--neon); border-radius:11px; padding:.75rem .95rem; margin-bottom:1rem; }
    .version-lbl { font-size:.76rem; color:var(--neon); text-transform:uppercase; font-weight:800; margin-bottom:.4rem; letter-spacing:.04em; }
    .version-select { width:100%; background:#0a111c; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:.6rem .8rem; font-size:.9rem; font-weight:600; cursor:pointer; }
    .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); gap:.7rem; }
    .kpi { background:rgba(7,10,15,.72); border:1px solid var(--border); border-radius:10px; padding:.65rem .85rem; }
    .kpi-v { font-size:1.12rem; font-weight:800; }
    .kpi-l { font-size:.7rem; color:var(--muted); text-transform:uppercase; }
    .actions { display:flex; flex-wrap:wrap; gap:.7rem; align-items:center; margin-top:1rem; }
    .btn-sec { background:var(--panel2); color:var(--blue); border:1px solid var(--border); padding:.48rem .9rem; border-radius:8px; cursor:pointer; font-weight:600; font-size:.84rem; }
    .hours { display:flex; align-items:center; gap:.45rem; font-size:.84rem; color:var(--muted); background:rgba(7,10,15,.6); padding:.32rem .7rem; border-radius:8px; border:1px solid var(--border); }
    .hours input { width:65px; background:#070a0f; border:1px solid var(--border); color:var(--text); padding:.22rem; border-radius:6px; text-align:center; font-weight:700; }
    .diff-banner { border-radius:10px; padding:.75rem 1rem; margin-bottom:1.1rem; font-size:.88rem; border:1px solid var(--border); background:var(--panel); }
    .diff-warn { border-color:rgba(245,158,11,.5); background:rgba(245,158,11,.1); color:#fde68a; }
    .diff-ok { border-color:rgba(46,204,113,.4); background:rgba(46,204,113,.09); color:#bbf7d0; }
    .timeline { position:relative; padding-left:2.3rem; display:flex; flex-direction:column; gap:.85rem; }
    .timeline::before { content:""; position:absolute; left:15px; top:12px; bottom:12px; width:2px; background:var(--border); }
    .card { position:relative; background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:.95rem 1.1rem; display:flex; gap:1rem; align-items:center; }
    .card.xbox-card { border-left:4px solid var(--neon); }
    .card.steam-card { border-left:4px solid var(--blue); }
    .card.rare { box-shadow:inset 0 0 0 1px rgba(168,85,247,.3); }
    .dot { position:absolute; left:-2.3rem; width:32px; height:32px; border-radius:50%; background:var(--panel2); border:2px solid var(--neon); color:var(--neon); font-size:.74rem; font-weight:800; display:grid; place-items:center; }
    .card.steam-card .dot { border-color:var(--blue); color:var(--blue); }
    .icon-box { width:64px; height:64px; flex-shrink:0; border-radius:9px; overflow:hidden; border:1px solid var(--border); background:#070a0f; }
    .icon-box img { width:100%; height:100%; object-fit:cover; display:block; }
    .t-pill { width:112px; flex-shrink:0; background:#070a0f; border:1px solid var(--border); border-radius:9px; padding:.45rem; text-align:center; }
    .t-at { font-size:.95rem; font-weight:800; color:var(--blue); }
    .t-lbl { font-size:.63rem; color:var(--muted); text-transform:uppercase; }
    .c-body { flex:1; min-width:0; }
    .c-name { font-size:1.02rem; font-weight:700; display:flex; align-items:center; gap:.45rem; flex-wrap:wrap; }
    .src-badge-x { font-size:.68rem; padding:2px 7px; border-radius:5px; background:rgba(16,124,16,.28); color:var(--neon); border:1px solid rgba(46,204,113,.45); font-weight:800; }
    .src-badge-s { font-size:.68rem; padding:2px 7px; border-radius:5px; background:rgba(56,189,248,.16); color:var(--blue); border:1px solid rgba(56,189,248,.4); font-weight:800; }
    .c-desc { color:var(--muted); font-size:.88rem; margin:.2rem 0 .45rem; }
    .tags { display:flex; flex-wrap:wrap; gap:.35rem; align-items:center; }
    .tag { font-size:.7rem; padding:2px 7px; border-radius:5px; background:#1e293b; color:#cbd5e1; border:1px solid #334155; }
    .tag.rare { background:rgba(168,85,247,.16); color:#d8b4fe; border-color:rgba(168,85,247,.42); }
    .tag.real { background:rgba(46,204,113,.14); color:#86efac; border-color:rgba(46,204,113,.35); }
    .scores { text-align:right; min-width:115px; }
    .pct { font-size:1.05rem; font-weight:800; color:var(--neon); }
    .ta { font-size:.84rem; font-weight:700; color:var(--blue); }
    .eq { font-size:.74rem; color:var(--muted); }
    .msg { background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:1.75rem; text-align:center; color:var(--muted); }
    @media (max-width:820px) {
      .hero { grid-template-columns:1fr; text-align:center; }
      .xbox-case { margin:0 auto; }
      .actions { justify-content:center; }
      .card { flex-direction:column; align-items:stretch; }
      .t-pill { width:100%; display:flex; justify-content:space-between; }
      .scores { text-align:left; display:flex; gap:1rem; }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand"><div class="orb">X</div><span>Xbox & Steam Roadmap</span><span class="ver-badge">v3.7</span></div>
      <div class="search-group">
        <select id="genFilter" class="gen-select">
          <option value="all">Todas las Gen</option>
          <option value="OGXbox">Xbox Original (2001)</option>
          <option value="Xbox360">Xbox 360</option>
          <option value="GFWL">GFWL (Win 7)</option>
          <option value="XboxOne">Xbox One</option>
          <option value="XboxSeries">Xbox Series X|S</option>
          <option value="WindowsPhone">Windows Phone</option>
          <option value="Windows PC">Windows PC</option>
        </select>
        <div class="search-wrap">
          <input id="searchBox" class="search-input" type="text" placeholder="Escribe cualquier juego (ej. conker, fear 2, blazblue)..." autocomplete="off" />
          <div id="dropdown" class="dropdown"></div>
        </div>
      </div>
    </div>
  </header>

  <main class="container">
    <section class="sync-bar">
      <div>
        <div style="font-weight:700; font-size:.94rem;">📡 Motor Automático (Xbox Live + Nuevos OG Xbox 2026 + Stacks)</div>
        <div id="syncStatus" style="font-size:.8rem; color:var(--muted);">Verificando catálogo...</div>
      </div>
      <button id="btnSync" class="btn-sync" onclick="triggerSync()">🔄 Actualizar catálogo ahora</button>
    </section>

    <div class="quick-bar">
      <span style="font-size:.82rem; color:var(--muted);">Populares:</span>
      <button class="chip" onclick="loadVersion('xbox:654479291')">Conker (OG Xbox 2026)</button>
      <button class="chip" onclick="loadVersion('xbox:963097868')">BLiNX (OG Xbox 2026)</button>
      <button class="chip" onclick="loadVersion('xbox:92932164')">KOTOR (OG Xbox 2026)</button>
      <button class="chip" onclick="loadVersion('xbox:2056583125')">BlazBlue Entropy Effect X</button>
      <button class="chip" onclick="loadVersion('steam:367520')">Hollow Knight</button>
      <button class="chip" onclick="loadVersion('steam:1245620')">Elden Ring</button>
    </div>

    <div id="heroBox"></div>
    <div id="diffBanner"></div>
    <section class="timeline" id="timeline"></section>
  </main>

  <script>
    var currentData = null;
    var customHours = 40;
    var lastSearch = [];
    var searchTimer = null;

    function esc(s) {
      return String(s == null ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }

    function fmtTime(hFloat) {
      var mins = Math.max(5, Math.round(hFloat * 60));
      var h = Math.floor(mins / 60);
      var m = mins % 60;
      return String(h).padStart(2, "0") + "h " + String(m).padStart(2, "0") + "m";
    }

    window.imgFb = function(img) {
      var fb = img.getAttribute("data-fb");
      if (fb && !img.getAttribute("data-tried")) {
        img.setAttribute("data-tried", "1");
        img.src = fb;
      } else {
        img.parentElement.innerHTML = '<div class="case-fb">' + esc(img.getAttribute("data-title") || "") + '</div>';
      }
    };

    async function refreshSyncStatus() {
      try {
        var r = await fetch("/api/sync");
        var d = await r.json();
        if (d.count) {
          var dt = new Date(d.updatedAt).toLocaleString("es-PE", { dateStyle: "medium", timeStyle: "short" });
          var xblTxt = d.openXblActive ? " • ❎ OpenXBL Activo" : " • ⚠️ OpenXBL sin clave";
          document.getElementById("syncStatus").innerHTML = '<span style="color:var(--neon)">✔ ' + d.count.toLocaleString() + ' títulos Xbox/PC' + xblTxt + ' — ' + esc(dt) + '</span>';
        }
      } catch {}
    }

    async function triggerSync() {
      var btn = document.getElementById("btnSync");
      btn.disabled = true;
      btn.textContent = "⏳ Actualizando...";
      try {
        await fetch("/api/sync", { method: "POST" });
        await refreshSyncStatus();
      } finally {
        btn.disabled = false;
        btn.textContent = "🔄 Actualizar catálogo ahora";
      }
    }

    var searchBox = document.getElementById("searchBox");
    var dropdown = document.getElementById("dropdown");
    var genFilter = document.getElementById("genFilter");

    function doSearch() {
      clearTimeout(searchTimer);
      var q = searchBox.value.trim();
      if (q.length < 2) { dropdown.classList.remove("open"); return; }
      searchTimer = setTimeout(async function() {
        var r = await fetch("/api/search?q=" + encodeURIComponent(q) + "&gen=" + encodeURIComponent(genFilter.value));
        lastSearch = await r.json();
        dropdown.innerHTML = lastSearch.length
          ? lastSearch.map(function(item, idx) {
              return '<div class="drop-item" onclick="pickSearch(' + idx + ')"><div><strong>' + esc(item.title) + '</strong><div class="drop-sub">' + esc(item.sub) + '</div></div></div>';
            }).join("")
          : '<div class="drop-item"><span class="drop-sub">Sin resultados.</span></div>';
        dropdown.classList.add("open");
      }, 260);
    }

    window.pickSearch = function(idx) {
      var item = lastSearch[idx];
      if (!item) return;
      dropdown.classList.remove("open");
      searchBox.value = "";
      if (item.source === "xbox") loadVersion("xbox:" + item.titleId);
      else loadVersion("steam:" + item.appid);
    };

    window.loadVersion = async function(key) {
      var parts = String(key).split(":");
      var src = parts[0];
      var id = parts[1];
      var u = new URL(window.location);
      u.searchParams.set("src", src);
      u.searchParams.set("id", id);
      window.history.replaceState({}, "", u);

      document.getElementById("heroBox").innerHTML = '<div class="msg">Cargando todas las regiones/versiones y sus logros...</div>';
      document.getElementById("diffBanner").innerHTML = "";
      document.getElementById("timeline").innerHTML = "";

      var endpoint = src === "xbox" ? "/api/xbox/" + encodeURIComponent(id) : "/api/steam/" + encodeURIComponent(id);
      var r = await fetch(endpoint);
      var d = await r.json();
      if (!r.ok) {
        document.getElementById("heroBox").innerHTML = '<div class="msg" style="color:#fca5a5">' + esc(d.error || "Error") + '</div>';
        return;
      }
      currentData = d;
      customHours = d.estimatedHours;
      renderAll();
    };

    function renderAll() {
      var versions = currentData.versions || [];
      var verDropdownHtml = versions.length
        ? '<div class="version-box"><div class="version-lbl">🔀 Versiones, Regiones y Stacks detectados (' + versions.length + '):</div>' +
          '<select class="version-select" onchange="loadVersion(this.value)">' +
          versions.map(function(v) {
            return '<option value="' + esc(v.key) + '" ' + (v.key === currentData.currentVersionKey ? "selected" : "") + '>' + esc(v.label) + '</option>';
          }).join("") +
          '</select></div>'
        : "";

      var fb = currentData.steamAppId ? "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/" + currentData.steamAppId + "/header.jpg" : "";

      document.getElementById("heroBox").innerHTML =
        '<section class="hero">' +
          '<div class="xbox-case">' +
            '<div class="case-hdr"><span>XBOX / PC</span><span>' + esc(currentData.titleId) + '</span></div>' +
            '<div class="case-art"><img src="' + esc(currentData.cover) + '" data-fb="' + esc(fb) + '" data-title="' + esc(currentData.title) + '" onerror="imgFb(this)"></div>' +
            '<div class="case-ftr">' + esc((currentData.devices || []).join(" • ")) + '</div>' +
          '</div>' +
          '<div>' +
            '<h1 class="title">' + esc(currentData.title) + '</h1>' +
            '<div class="sub">' + esc(currentData.developer) + '</div>' +
            verDropdownHtml +
            '<div class="kpis">' +
              '<div class="kpi"><div class="kpi-v" style="color:var(--neon)">' + (currentData.xboxTotalCount || 0) + ' logros</div><div class="kpi-l">❎ Oficial Xbox</div></div>' +
              '<div class="kpi"><div class="kpi-v" style="color:var(--blue)">' + (currentData.steamTotalCount || 0) + ' logros</div><div class="kpi-l">🎮 Lista Steam</div></div>' +
              '<div class="kpi"><div class="kpi-v" style="color:var(--purple)">' + (currentData.totalGS || 1000).toLocaleString() + ' G</div><div class="kpi-l">Gamerscore Xbox</div></div>' +
            '</div>' +
            '<div class="actions">' +
              '<button class="btn-sec" onclick="copyLink()">🔗 Copiar enlace directo</button>' +
              '<label class="hours">Duración (h): <input type="number" min="1" max="1000" value="' + customHours + '" onchange="setHours(this.value)"></label>' +
            '</div>' +
          '</div>' +
        '</section>';

      var list = currentData.achievements || [];
      var banner = "";
      if (currentData.activeMode === "xbox" && list.length) {
        banner = currentData.usedRealSession
          ? '<div class="diff-banner diff-ok">⏱ <strong>Lista oficial de Xbox Live (' + list.length + ' logros) + Tiempos reales de "' + esc(currentData.refGamertag) + '".</strong></div>'
          : '<div class="diff-banner diff-ok">❎ <strong>Lista oficial de Xbox Live (' + list.length + ' logros)</strong> ordenada por rareza global real.</div>';
      } else if (currentData.activeMode === "steam" && currentData.xboxTotalCount > 0 && currentData.xboxTotalCount !== currentData.steamTotalCount) {
        banner = '<div class="diff-banner diff-warn">⚠️ <strong>Diferencia de lista:</strong> Xbox tiene <strong>' + currentData.xboxTotalCount + ' logros</strong>, mientras Steam tiene <strong>' + currentData.steamTotalCount + '</strong>.</div>';
      } else if (currentData.activeMode === "steam") {
        banner = '<div class="diff-banner">🎮 <strong>Mostrando lista de Steam (' + list.length + ' logros).</strong></div>';
      }
      document.getElementById("diffBanner").innerHTML = banner;

      renderTimeline();
    }

    function setHours(v) { customHours = Math.max(1, Number(v) || 30); renderTimeline(); }

    function renderTimeline() {
      var list = currentData.achievements || [];
      if (!list.length) {
        var reason = currentData.xblDiag ? "<br><br><strong>Motivo técnico:</strong> " + esc(currentData.xblDiag) : "";
        var steamBtn = currentData.steamAppId ? '<br><br><button class="btn-sec" onclick="loadVersion(\\'steam:' + currentData.steamAppId + '\\')">🎮 Cambiar manualmente a la versión de Steam (' + currentData.steamTotalCount + ' logros)</button>' : "";
        document.getElementById("timeline").innerHTML = '<div class="msg">❎ Esta versión de Xbox no devolvió logros individuales.' + reason + steamBtn + '</div>';
        return;
      }

      var total = list.length;
      document.getElementById("timeline").innerHTML = list.map(function(a) {
        var hasReal = a.realHours != null;
        var natHour = hasReal ? a.realHours : Math.pow((a.order - 0.5) / total, 1.35) * customHours;
        var iconHtml = a.icon ? '<div class="icon-box"><img src="' + esc(a.icon) + '" loading="lazy" onerror="this.parentElement.remove()"></div>' : "";
        var isXbox = a.source === "xbox";

        return '<article class="card ' + (isXbox ? "xbox-card" : "steam-card") + (a.xboxRare ? " rare" : "") + '">' +
          '<div class="dot">#' + String(a.order).padStart(2, "0") + '</div>' +
          iconHtml +
          '<div class="t-pill"><div class="t-at">' + fmtTime(natHour) + '</div><div class="t-lbl">' + (hasReal ? "Tiempo real" : "Tiempo est.") + '</div></div>' +
          '<div class="c-body">' +
            '<div class="c-name">' + (isXbox ? '<span class="src-badge-x">❎ XBOX</span>' : '<span class="src-badge-s">🎮 STEAM</span>') + '<span>' + esc(a.name) + '</span></div>' +
            '<p class="c-desc">' + esc(a.description) + '</p>' +
            '<div class="tags">' +
              (hasReal ? '<span class="tag real">⏱ Sesión real (' + esc(a.timeSource) + ')</span>' : '') +
              (a.xboxRare ? '<span class="tag rare">💎 Raro (&lt;10%)</span>' : '') +
              (a.hidden ? '<span class="tag">👁 Secreto</span>' : '') +
            '</div>' +
          '</div>' +
          '<div class="scores"><div class="pct">' + a.rarityPct + '%</div><div class="ta">' + a.taScore + ' TA</div><div class="eq">' + (a.estimatedGS ? "~" + a.gs + " G est." : a.gs + " G real") + '</div></div>' +
        '</article>';
      }).join("");
    }

    function copyLink() {
      navigator.clipboard.writeText(window.location.href).then(function() { alert("Enlace copiado: " + window.location.href); });
    }

    searchBox.addEventListener("input", doSearch);
    genFilter.addEventListener("change", doSearch);
    document.addEventListener("click", function(e) { if (!e.target.closest(".search-group")) dropdown.classList.remove("open"); });

    refreshSyncStatus();
    var p = new URLSearchParams(window.location.search);
    loadVersion((p.get("src") || "xbox") + ":" + (p.get("id") || "654479291"));
  </script>
</body>
</html>`;

syncXboxCatalog();
server.listen(PORT, () => console.log(`Web v3.7 lista en http://localhost:${PORT}`));
