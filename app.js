import http from "node:http";

const PORT = process.env.PORT || 3000;
const OPENXBL_API_KEY = process.env.OPENXBL_API_KEY || "";
let OPENXBL_XUID = process.env.OPENXBL_XUID || "";

// Perfiles de referencia con catálogos enormes (configurable desde Render con OPENXBL_HUNTERS)
const HUNTER_GAMERTAGS = (process.env.OPENXBL_HUNTERS || "Stallion83,Major Nelson")
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

const hunterCache = new Map(); // gamertag -> xuid

const GITHUB_URLS = [
  "https://raw.githubusercontent.com/jnetu/XboxAllTitle/main/XboxTitleIDs.json",
  "https://raw.githubusercontent.com/jnetu/XboxAllTitle/master/XboxTitleIDs.json",
  "https://cdn.jsdelivr.net/gh/jnetu/XboxAllTitle/XboxTitleIDs.json"
];

const KNOWN_HOURS = {
  1245620: 90, 1174180: 175, 1091500: 85, 883710: 32,
  367520: 55, 1240440: 30, 1551360: 70, 2050650: 45, 271590: 140
};

let xboxCatalog = [];
let xboxUpdatedAt = null;
const steamCache = new Map();
const xblCache = new Map();
const CACHE_TTL = 24 * 60 * 60 * 1000;

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function normName(name) {
  return String(name || "")
    .replace(/\((xbox\s*(one|360|series[^)]*)|windows[^)]*|pc|jp|japan|global)\)/gi, "")
    .replace(/\b(z version|enhanced|edition|definitive|voidheart edition|xbox one|series x\|s)\b/gi, "")
    .replace(/[^a-z0-9\s]/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function normLoose(name) {
  return normName(name).replace(/\b(redux|remastered|goty|complete)\b/gi, "").replace(/\s+/g, " ").trim();
}

async function syncXboxCatalog() {
  for (const url of GITHUB_URLS) {
    try {
      const r = await fetch(url, { cache: "no-store" });
      if (r.ok) {
        const data = await r.json();
        if (Array.isArray(data) && data.length) {
          xboxCatalog = data;
          xboxUpdatedAt = Date.now();
          console.log(`Catálogo Xbox/PC actualizado: ${data.length} títulos.`);
          return true;
        }
      }
    } catch {}
  }
  return false;
}

async function getOwnXuid() {
  if (OPENXBL_XUID || !OPENXBL_API_KEY) return OPENXBL_XUID;
  try {
    const r = await fetch("https://api.xbl.io/v2/account", {
      headers: { "X-Authorization": OPENXBL_API_KEY }
    });
    if (r.ok) {
      const d = await r.json();
      const id = d?.profileUsers?.[0]?.id;
      if (id) OPENXBL_XUID = String(id);
    }
  } catch {}
  return OPENXBL_XUID;
}

async function getHunterXuid(gamertag) {
  if (hunterCache.has(gamertag)) return hunterCache.get(gamertag);
  try {
    const r = await fetch(`https://api.xbl.io/v2/player/gamertag/${encodeURIComponent(gamertag)}`, {
      headers: { "X-Authorization": OPENXBL_API_KEY }
    });
    if (r.ok) {
      const d = await r.json();
      const id = d?.people?.[0]?.xuid || d?.profileUsers?.[0]?.id;
      if (id) {
        hunterCache.set(gamertag, String(id));
        return String(id);
      }
    }
  } catch {}
  hunterCache.set(gamertag, null);
  return null;
}

async function fetchXblTitleForXuid(xuid, titleId, is360Only) {
  const endpoint = is360Only
    ? `https://api.xbl.io/v2/achievements/x360/${xuid}/title/${titleId}`
    : `https://api.xbl.io/v2/achievements/player/${xuid}/${titleId}`;

  const r = await fetch(endpoint, {
    headers: {
      "X-Authorization": OPENXBL_API_KEY,
      "Accept-Language": "es-ES, es, en-US"
    }
  });
  if (!r.ok) return [];
  const data = await r.json();
  return data.achievements || [];
}

function countUnlocked(list) {
  return list.filter(a => a.progressState === "Achieved" && a.progression?.timeUnlocked && !String(a.progression.timeUnlocked).startsWith("0001-")).length;
}

// Calcula orden y tiempos naturales REALES usando los timeUnlocked de la partida de referencia
function buildXboxRoadmap(rawList, refGamertag) {
  const withTime = [];
  const withoutTime = [];

  for (const a of rawList) {
    const ts = a.progression?.timeUnlocked;
    const isValidTime = a.progressState === "Achieved" && ts && !String(ts).startsWith("0001-");
    const rarity = Number.parseFloat(a.rarity?.currentPercentage);
    const safeRarity = Number.isFinite(rarity) ? rarity : 50;
    const gs = Number(a.rewards?.[0]?.value ?? a.gamerscore ?? 10);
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

  // Si tenemos suficientes desbloqueos reales con fecha, reconstruimos las sesiones reales
  const usedRealSession = withTime.length >= 3;
  if (usedRealSession) {
    withTime.sort((a, b) => a.unlockedMs - b.unlockedMs);
    let sessionHours = 0.25;
    for (let i = 0; i < withTime.length; i++) {
      if (i > 0) {
        const deltaH = (withTime[i].unlockedMs - withTime[i - 1].unlockedMs) / 3600000;
        // Misma sesión (<= 4h): tiempo real exacto; salto de otro día (> 4h): pausa de cambio de sesión (~20 min)
        sessionHours += deltaH <= 4.0 ? Math.max(0.03, deltaH) : 0.35;
      }
      withTime[i].realHours = Number(sessionHours.toFixed(2));
      withTime[i].timeSource = refGamertag || "Partida real Xbox";
    }
  }

  withoutTime.sort((a, b) => b.rarityPct - a.rarityPct);

  const combined = [...withTime, ...withoutTime];
  if (!usedRealSession) {
    combined.sort((a, b) => b.rarityPct - a.rarityPct);
  }

  return {
    usedRealSession,
    refGamertag: usedRealSession ? (refGamertag || "Perfil Xbox") : null,
    achievements: combined.map((a, idx) => ({ order: idx + 1, ...a }))
  };
}

async function getOpenXblAchievements(titleId, devices = []) {
  if (!OPENXBL_API_KEY) return { achievements: [], usedRealSession: false, refGamertag: null };

  const cached = xblCache.get(String(titleId));
  if (cached && Date.now() - cached.savedAt < CACHE_TTL) return cached.data;

  const is360Only = devices.includes("Xbox360") && !devices.includes("XboxOne") && !devices.includes("XboxSeries");
  let bestList = [];
  let bestTag = null;
  let bestUnlocked = -1;

  // 1. Probar primero con tu propia cuenta
  const ownXuid = await getOwnXuid();
  if (ownXuid) {
    try {
      const list = await fetchXblTitleForXuid(ownXuid, titleId, is360Only);
      if (list.length) {
        bestList = list;
        bestUnlocked = countUnlocked(list);
        bestTag = "Tu perfil";
      }
    } catch {}
  }

  // 2. Si faltan logros o no los desbloqueaste, consultar perfiles de alto Gamerscore
  const needsBetterRef = !bestList.length || bestUnlocked < Math.max(3, Math.floor(bestList.length * 0.4));
  if (needsBetterRef) {
    for (const gt of HUNTER_GAMERTAGS) {
      const hXuid = await getHunterXuid(gt);
      if (!hXuid || hXuid === ownXuid) continue;
      try {
        const list = await fetchXblTitleForXuid(hXuid, titleId, is360Only);
        const unlocked = countUnlocked(list);
        if (list.length && unlocked > bestUnlocked) {
          bestList = list;
          bestUnlocked = unlocked;
          bestTag = gt;
          // Si ya sacó casi todo el juego, no gastamos más peticiones
          if (unlocked >= Math.max(5, Math.floor(list.length * 0.75))) break;
        }
      } catch {}
    }
  }

  if (!bestList.length) return { achievements: [], usedRealSession: false, refGamertag: null };

  const result = buildXboxRoadmap(bestList, bestTag);
  xblCache.set(String(titleId), { savedAt: Date.now(), data: result });
  return result;
}

async function findSteamAppIdByName(name) {
  const strict = normName(name);
  const loose = normLoose(name);
  if (strict.length < 2) return null;
  try {
    const r = await fetch(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(strict)}&l=spanish&cc=US`);
    const data = await r.json();
    const items = data.items || [];
    const exact = items.find(i => normName(i.name) === strict);
    if (exact) return exact.id;
    const close = items.find(i => normLoose(i.name) === loose);
    return close ? close.id : null;
  } catch {
    return null;
  }
}

async function getSteamAchievements(appid) {
  const cached = steamCache.get(appid);
  if (cached && Date.now() - cached.savedAt < CACHE_TTL) return cached.data;

  const [detailsRes, achRes, globalRes] = await Promise.all([
    fetch(`https://store.steampowered.com/api/appdetails?appids=${appid}&l=spanish`),
    fetch(`https://api.steampowered.com/IPlayerService/GetGameAchievements/v1/?appid=${appid}&language=spanish`),
    fetch(`https://api.steampowered.com/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/?gameid=${appid}&format=json`)
  ]);

  const detailsJson = await detailsRes.json();
  const achJson = await achRes.json();
  const globalJson = await globalRes.json();

  const appData = detailsJson?.[String(appid)]?.data;
  const rawAch = achJson?.response?.achievements || achJson?.achievements || [];
  const globalList = globalJson?.achievementpercentages?.achievements || [];

  const pctMap = new Map();
  for (const g of globalList) {
    pctMap.set(String(g.name || "").toLowerCase(), Number.parseFloat(g.percent) || 0);
  }

  const merged = rawAch.map(a => {
    const key = String(a.internal_name || "").toLowerCase();
    const pct = Number.parseFloat(a.player_percent_unlocked) || pctMap.get(key) || 0;
    const iconUrl = a.icon
      ? (String(a.icon).startsWith("http")
          ? a.icon
          : `https://shared.fastly.steamstatic.com/community_assets/images/apps/${appid}/${a.icon}`)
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

  steamCache.set(appid, { savedAt: Date.now(), data: payload });
  return payload;
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, "http://localhost");
  const path = reqUrl.pathname;

  if (path === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(HTML_PAGE);
    return;
  }

  if (path === "/api/sync") {
    if (req.method === "POST") await syncXboxCatalog();
    return sendJson(res, 200, {
      count: xboxCatalog.length,
      updatedAt: xboxUpdatedAt,
      openXblActive: Boolean(OPENXBL_API_KEY)
    });
  }

  if (path === "/api/search") {
    const q = (reqUrl.searchParams.get("q") || "").trim();
    const gen = reqUrl.searchParams.get("gen") || "all";
    if (q.length < 2) return sendJson(res, 200, []);

    const qLow = q.toLowerCase();
    const results = [];

    if (/^\d+$/.test(q)) {
      results.push({ source: "steam", appid: Number(q), title: "Abrir AppID Steam #" + q, sub: "Directo" });
    }

    const xMatches = xboxCatalog.filter(x => {
      const devs = (x.Devices || []).join(" ");
      const matchGen = gen === "all" || devs.toLowerCase().includes(gen.replace(/\s+/g, "").toLowerCase());
      const matchTxt = `${x.Name || ""} ${x.TitleId || ""}`.toLowerCase().includes(qLow);
      return matchGen && matchTxt;
    }).slice(0, 20);

    for (const x of xMatches) {
      results.push({
        source: "xbox",
        titleId: String(x.TitleId),
        title: x.Name,
        sub: `❎ XBOX/PC • ${(x.Devices || []).join("/")} • ${x.TotalAchievements || 0} logros (${x.TotalGamerscore || 0} G) • ID ${x.TitleId}`
      });
    }

    if (gen === "all" || gen === "Windows PC") {
      try {
        const r = await fetch(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&l=spanish&cc=US`);
        const sData = await r.json();
        for (const s of (sData.items || []).slice(0, 10)) {
          results.push({ source: "steam", appid: s.id, title: s.name, sub: `🎮 STEAM • AppID ${s.id}` });
        }
      } catch {}
    }

    return sendJson(res, 200, results);
  }

  if (path.startsWith("/api/xbox/")) {
    const tid = path.split("/").pop();
    const item = xboxCatalog.find(x => String(x.TitleId) === String(tid));
    if (!item) return sendJson(res, 404, { error: "TitleId no encontrado en el catálogo Xbox." });

    const base = normName(item.Name);
    const siblings = base.length >= 3
      ? xboxCatalog.filter(x => normName(x.Name) === base).slice(0, 10).map(x => ({
          titleId: String(x.TitleId),
          devices: (x.Devices || []).join("/"),
          gs: x.TotalGamerscore || 0,
          achCount: x.TotalAchievements || 0
        }))
      : [];

    const [xblData, appid] = await Promise.all([
      getOpenXblAchievements(item.TitleId, item.Devices || []),
      findSteamAppIdByName(item.Name)
    ]);

    let steamInfo = null;
    if (appid) {
      try { steamInfo = await getSteamAchievements(appid); } catch {}
    }

    const rawImg = item.DisplayImageHighQuality || item.DisplayImage || "";
    const lastRealHour = xblData.achievements.filter(a => a.realHours != null).pop()?.realHours;

    return sendJson(res, 200, {
      titleId: String(item.TitleId),
      title: item.Name,
      developer: item.DeveloperName || item.PublisherName || "Xbox / Windows PC",
      devices: item.Devices || ["Xbox"],
      cover: rawImg.replace(/^http:\/\//i, "https://"),
      steamAppId: appid,
      xboxTotalCount: item.TotalAchievements || xblData.achievements.length || 0,
      totalGS: item.TotalGamerscore || 0,
      estimatedHours: lastRealHour ? Math.max(1, Math.ceil(lastRealHour)) : (steamInfo?.estimatedHours || Math.max(10, Math.round((item.TotalAchievements || 20) * 0.9))),
      usedRealSession: xblData.usedRealSession,
      refGamertag: xblData.refGamertag,
      siblings,
      xboxAchievements: xblData.achievements,
      steamAchievements: steamInfo?.achievements || []
    });
  }

  if (path.startsWith("/api/steam/")) {
    const appid = Number.parseInt(path.split("/").pop(), 10);
    if (!appid) return sendJson(res, 400, { error: "AppID inválido" });
    try {
      const info = await getSteamAchievements(appid);
      const base = normName(info.title);
      const matchedXbox = base.length >= 3 ? xboxCatalog.filter(x => normName(x.Name) === base) : [];
      const firstXbox = matchedXbox[0];

      let xblData = { achievements: [], usedRealSession: false, refGamertag: null };
      if (firstXbox) {
        xblData = await getOpenXblAchievements(firstXbox.TitleId, firstXbox.Devices || []);
      }

      const lastRealHour = xblData.achievements.filter(a => a.realHours != null).pop()?.realHours;

      return sendJson(res, 200, {
        titleId: firstXbox ? String(firstXbox.TitleId) : `Steam #${appid}`,
        title: info.title,
        developer: info.developer,
        devices: firstXbox ? (firstXbox.Devices || ["Xbox"]) : ["Steam / PC"],
        cover: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appid}/library_600x900_2x.jpg`,
        steamAppId: appid,
        xboxTotalCount: firstXbox ? (firstXbox.TotalAchievements || 0) : 0,
        totalGS: firstXbox ? (firstXbox.TotalGamerscore || 1000) : 1000,
        estimatedHours: lastRealHour ? Math.max(1, Math.ceil(lastRealHour)) : info.estimatedHours,
        usedRealSession: xblData.usedRealSession,
        refGamertag: xblData.refGamertag,
        siblings: matchedXbox.slice(0, 10).map(x => ({
          titleId: String(x.TitleId),
          devices: (x.Devices || []).join("/"),
          gs: x.TotalGamerscore || 0,
          achCount: x.TotalAchievements || 0
        })),
        xboxAchievements: xblData.achievements,
        steamAchievements: info.achievements
      });
    } catch (err) {
      return sendJson(res, 500, { error: "Error cargando logros: " + err.message });
    }
  }

  res.writeHead(404);
  res.end("No encontrado");
});

const HTML_PAGE = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Xbox & Steam Natural Roadmap</title>
  <style>
    :root { --bg:#070a0f; --panel:#101622; --panel2:#172030; --border:#243147; --green:#107c10; --neon:#2ecc71; --blue:#38bdf8; --purple:#a855f7; --amber:#f59e0b; --text:#f1f5f9; --muted:#94a3b8; }
    * { box-sizing:border-box; margin:0; padding:0; }
    body { font-family:'Segoe UI',system-ui,sans-serif; color:var(--text); line-height:1.5; padding-bottom:4rem; background:radial-gradient(circle at 12% 0%,rgba(16,124,16,.18),transparent 40%),var(--bg); }
    .topbar { background:rgba(10,14,22,.92); backdrop-filter:blur(12px); border-bottom:1px solid var(--border); position:sticky; top:0; z-index:50; padding:.85rem 1.5rem; }
    .topbar-inner { max-width:1160px; margin:0 auto; display:flex; flex-wrap:wrap; gap:.75rem; align-items:center; justify-content:space-between; }
    .brand { display:flex; align-items:center; gap:.55rem; font-weight:800; font-size:1.08rem; }
    .orb { width:28px; height:28px; border-radius:50%; background:linear-gradient(135deg,var(--neon),var(--green)); display:grid; place-items:center; color:#041306; font-weight:900; }
    .search-group { display:flex; flex:1; max-width:600px; min-width:250px; gap:.5rem; }
    .gen-select { background:#070a0f; border:1px solid var(--border); color:var(--text); border-radius:10px; padding:.55rem .7rem; font-size:.84rem; max-width:165px; }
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
    .chip:hover, .chip.active { border-color:var(--neon); color:var(--neon); background:rgba(16,124,16,.24); }
    .hero { background:linear-gradient(135deg,#0f1622 0%,#0b2013 100%); border:1px solid var(--border); border-radius:18px; padding:1.5rem; margin-bottom:1.25rem; display:grid; grid-template-columns:215px 1fr; gap:1.7rem; align-items:center; }
    .xbox-case { width:215px; background:#0d1219; border-radius:12px; overflow:hidden; border:2px solid #263244; box-shadow:0 18px 34px rgba(0,0,0,.65); }
    .case-hdr { background:linear-gradient(90deg,#0a0d12,#107c10); padding:.4rem .7rem; display:flex; justify-content:space-between; font-size:.64rem; font-weight:800; border-bottom:2px solid var(--neon); }
    .case-art { aspect-ratio:2/3; background:#121b2b; display:flex; align-items:center; justify-content:center; overflow:hidden; }
    .case-art img { width:100%; height:100%; object-fit:cover; display:block; }
    .case-fb { padding:1rem; text-align:center; font-weight:800; color:var(--muted); }
    .case-ftr { background:#0a0e14; padding:.32rem; font-size:.66rem; color:var(--neon); font-weight:700; text-align:center; border-top:1px solid var(--border); }
    .title { font-size:1.9rem; font-weight:800; line-height:1.15; }
    .sub { color:var(--muted); font-size:.9rem; margin:.35rem 0 .9rem; }
    .stacks { background:rgba(7,10,15,.65); border:1px solid var(--border); border-radius:10px; padding:.6rem .85rem; margin-bottom:.85rem; }
    .stacks-lbl { font-size:.72rem; color:var(--muted); text-transform:uppercase; margin-bottom:.4rem; font-weight:700; }
    .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); gap:.7rem; }
    .kpi { background:rgba(7,10,15,.72); border:1px solid var(--border); border-radius:10px; padding:.65rem .85rem; }
    .kpi-v { font-size:1.12rem; font-weight:800; }
    .kpi-l { font-size:.7rem; color:var(--muted); text-transform:uppercase; }
    .actions { display:flex; flex-wrap:wrap; gap:.7rem; align-items:center; margin-top:1rem; }
    .btn-sec { background:var(--panel2); color:var(--blue); border:1px solid var(--border); padding:.48rem .9rem; border-radius:8px; cursor:pointer; font-weight:600; font-size:.84rem; }
    .hours { display:flex; align-items:center; gap:.45rem; font-size:.84rem; color:var(--muted); background:rgba(7,10,15,.6); padding:.32rem .7rem; border-radius:8px; border:1px solid var(--border); }
    .hours input { width:65px; background:#070a0f; border:1px solid var(--border); color:var(--text); padding:.22rem; border-radius:6px; text-align:center; font-weight:700; }
    .source-switcher { display:flex; flex-wrap:wrap; gap:.65rem; align-items:center; justify-content:space-between; background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:.85rem 1.1rem; margin-bottom:1rem; }
    .source-tabs { display:flex; flex-wrap:wrap; gap:.5rem; }
    .src-tab { display:inline-flex; align-items:center; gap:.45rem; padding:.5rem .95rem; border-radius:9px; border:1px solid var(--border); background:#070a0f; color:var(--muted); cursor:pointer; font-weight:700; font-size:.86rem; }
    .src-tab.xbox.active { background:rgba(16,124,16,.25); border-color:var(--neon); color:var(--neon); }
    .src-tab.steam.active { background:rgba(56,189,248,.16); border-color:var(--blue); color:var(--blue); }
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
      <div class="brand"><div class="orb">X</div><span>Xbox & Steam Natural Roadmap</span></div>
      <div class="search-group">
        <select id="genFilter" class="gen-select">
          <option value="all">Todas las Gen</option>
          <option value="Xbox360">Xbox 360</option>
          <option value="XboxOne">Xbox One</option>
          <option value="XboxSeries">Xbox Series X|S</option>
          <option value="WindowsPhone">Windows Phone</option>
          <option value="Windows PC">Windows PC</option>
        </select>
        <div class="search-wrap">
          <input id="searchBox" class="search-input" type="text" placeholder="Busca cualquier juego (estrenos, retirados, TitleId)..." autocomplete="off" />
          <div id="dropdown" class="dropdown"></div>
        </div>
      </div>
    </div>
  </header>

  <main class="container">
    <section class="sync-bar">
      <div>
        <div style="font-weight:700; font-size:.94rem;">📡 Motor Automático (Xbox Live + Cazadores Top + Steam)</div>
        <div id="syncStatus" style="font-size:.8rem; color:var(--muted);">Verificando catálogo...</div>
      </div>
      <button id="btnSync" class="btn-sync" onclick="triggerSync()">🔄 Actualizar catálogo ahora</button>
    </section>

    <div class="quick-bar">
      <span style="font-size:.82rem; color:var(--muted);">Populares:</span>
      <button class="chip" onclick="loadSteam(367520)">Hollow Knight</button>
      <button class="chip" onclick="loadSteam(1245620)">Elden Ring</button>
      <button class="chip" onclick="loadSteam(883710)">Resident Evil 2</button>
      <button class="chip" onclick="loadSteam(286690)">Metro 2033 Redux</button>
      <button class="chip" onclick="loadSteam(271590)">GTA V</button>
    </div>

    <div id="heroBox"></div>
    <div id="sourceBar"></div>
    <div id="diffBanner"></div>
    <section class="timeline" id="timeline"></section>
  </main>

  <script>
    var currentData = null;
    var activeTab = "xbox";
    var customHours = 40;
    var lastSearch = [];
    var lastSiblings = [];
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
          var xblTxt = d.openXblActive ? " • ❎ OpenXBL Activo" : " • ❎ OpenXBL sin clave";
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
      }, 250);
    }

    window.pickSearch = function(idx) {
      var item = lastSearch[idx];
      if (!item) return;
      dropdown.classList.remove("open");
      searchBox.value = "";
      if (item.source === "xbox") loadXbox(item.titleId);
      else loadSteam(item.appid);
    };

    window.pickSibling = function(idx) {
      var s = lastSiblings[idx];
      if (s) loadXbox(s.titleId);
    };

    async function loadXbox(tid) {
      setUrl("xbox", tid);
      showLoading();
      var r = await fetch("/api/xbox/" + encodeURIComponent(tid));
      var d = await r.json();
      if (!r.ok) return showError(d.error);
      currentData = d;
      customHours = d.estimatedHours;
      activeTab = (d.xboxAchievements && d.xboxAchievements.length) ? "xbox" : "steam";
      renderAll();
    }

    async function loadSteam(appid) {
      setUrl("steam", appid);
      showLoading();
      var r = await fetch("/api/steam/" + encodeURIComponent(appid));
      var d = await r.json();
      if (!r.ok) return showError(d.error);
      currentData = d;
      customHours = d.estimatedHours;
      activeTab = (d.xboxAchievements && d.xboxAchievements.length) ? "xbox" : "steam";
      renderAll();
    }

    function setUrl(src, id) {
      var u = new URL(window.location);
      u.searchParams.set("src", src);
      u.searchParams.set("id", id);
      window.history.replaceState({}, "", u);
    }

    function showLoading() {
      document.getElementById("heroBox").innerHTML = '<div class="msg">Analizando perfiles Xbox y construyendo orden natural...</div>';
      document.getElementById("sourceBar").innerHTML = "";
      document.getElementById("diffBanner").innerHTML = "";
      document.getElementById("timeline").innerHTML = "";
    }

    function showError(msg) {
      document.getElementById("heroBox").innerHTML = '<div class="msg" style="color:#fca5a5">' + esc(msg) + '</div>';
    }

    function switchTab(tab) {
      activeTab = tab;
      renderSourceBar();
      renderTimeline();
    }

    function renderAll() {
      lastSiblings = currentData.siblings || [];
      var stacksHtml = lastSiblings.length > 1
        ? '<div class="stacks"><div class="stacks-lbl">🔀 Stacks / IDs hermanos de Xbox:</div>' +
          lastSiblings.map(function(s, idx) {
            return '<button class="chip ' + (s.titleId === currentData.titleId ? "active" : "") + '" onclick="pickSibling(' + idx + ')">ID ' + esc(s.titleId) + ' • ' + esc(s.devices) + ' (' + s.achCount + ' logros / ' + s.gs + 'G)</button>';
          }).join("") + '</div>'
        : "";

      var fb = currentData.steamAppId ? "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/" + currentData.steamAppId + "/header.jpg" : "";
      var xCount = currentData.xboxTotalCount || (currentData.xboxAchievements || []).length;
      var sCount = (currentData.steamAchievements || []).length;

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
            stacksHtml +
            '<div class="kpis">' +
              '<div class="kpi"><div class="kpi-v" style="color:var(--neon)">' + xCount + ' logros</div><div class="kpi-l">❎ Oficial Xbox</div></div>' +
              '<div class="kpi"><div class="kpi-v" style="color:var(--blue)">' + sCount + ' logros</div><div class="kpi-l">🎮 Lista Steam</div></div>' +
              '<div class="kpi"><div class="kpi-v" style="color:var(--purple)">' + (currentData.totalGS || 1000).toLocaleString() + ' G</div><div class="kpi-l">Gamerscore Xbox</div></div>' +
            '</div>' +
            '<div class="actions">' +
              '<button class="btn-sec" onclick="copyLink()">🔗 Copiar enlace directo</button>' +
              '<label class="hours">Duración (h): <input type="number" min="1" max="1000" value="' + customHours + '" onchange="setHours(this.value)"></label>' +
            '</div>' +
          '</div>' +
        '</section>';

      renderSourceBar();
      renderTimeline();
    }

    function renderSourceBar() {
      var xLen = (currentData.xboxAchievements || []).length;
      var sLen = (currentData.steamAchievements || []).length;
      var xOfficialTotal = currentData.xboxTotalCount || 0;

      document.getElementById("sourceBar").innerHTML =
        '<div class="source-switcher">' +
          '<div class="source-tabs">' +
            '<button class="src-tab xbox ' + (activeTab === "xbox" ? "active" : "") + '" onclick="switchTab(\\'xbox\\')">❎ Solo Logros de Xbox (' + (xLen || xOfficialTotal) + ')</button>' +
            '<button class="src-tab steam ' + (activeTab === "steam" ? "active" : "") + '" onclick="switchTab(\\'steam\\')">🎮 Referencia Steam (' + sLen + ')</button>' +
          '</div>' +
          '<span style="font-size:.8rem; color:var(--muted);">Fuentes separadas</span>' +
        '</div>';

      var banner = "";
      if (activeTab === "xbox" && xLen > 0) {
        if (currentData.usedRealSession) {
          banner = '<div class="diff-banner diff-ok">⏱ <strong>Tiempos naturales reales calculados desde la partida de "' + esc(currentData.refGamertag) + '":</strong> orden cronológico real de desbloqueo en Xbox Live (' + xLen + ' logros).</div>';
        } else {
          banner = '<div class="diff-banner diff-ok">❎ <strong>Lista oficial directa de Xbox Live (' + xLen + ' logros):</strong> ordenados por rareza global real de Xbox Network.</div>';
        }
      } else if (activeTab === "steam" && xOfficialTotal > 0 && sLen > 0 && xOfficialTotal !== sLen) {
        banner = '<div class="diff-banner diff-warn">⚠️ <strong>Diferencia detectada:</strong> Xbox tiene <strong>' + xOfficialTotal + ' logros</strong> (' + currentData.totalGS + ' G), pero Steam tiene <strong>' + sLen + ' logros</strong>.</div>';
      } else if (activeTab === "steam" && sLen > 0) {
        banner = '<div class="diff-banner">🎮 <strong>Lista de referencia Steam (' + sLen + ' logros)</strong> ordenada por curva empírica global.</div>';
      }
      document.getElementById("diffBanner").innerHTML = banner;
    }

    function setHours(v) {
      customHours = Math.max(1, Number(v) || 30);
      renderTimeline();
    }

    function renderTimeline() {
      var list = activeTab === "xbox" ? (currentData.xboxAchievements || []) : (currentData.steamAchievements || []);
      if (!list.length) {
        document.getElementById("timeline").innerHTML = activeTab === "xbox"
          ? '<div class="msg">❎ Ninguno de los perfiles consultados ni la API pública de Xbox devolvieron logros individuales para este título (frecuente en juegos de Windows 8 / Phone cerrados). Si existe en PC, revisa la pestaña 🎮 Referencia Steam.</div>'
          : '<div class="msg">Este título no tiene lista equivalente en Steam.</div>';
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
            '<div class="c-name">' +
              (isXbox ? '<span class="src-badge-x">❎ XBOX</span>' : '<span class="src-badge-s">🎮 STEAM</span>') +
              '<span>' + esc(a.name) + '</span>' +
            '</div>' +
            '<p class="c-desc">' + esc(a.description) + '</p>' +
            '<div class="tags">' +
              (hasReal ? '<span class="tag real">⏱ Sesión real (' + esc(a.timeSource) + ')</span>' : '') +
              (a.xboxRare ? '<span class="tag rare">💎 Raro (&lt;10%)</span>' : '') +
              (a.hidden ? '<span class="tag">👁 Secreto</span>' : '') +
            '</div>' +
          '</div>' +
          '<div class="scores">' +
            '<div class="pct">' + a.rarityPct + '%</div>' +
            '<div class="ta">' + a.taScore + ' TA</div>' +
            '<div class="eq">' + (a.estimatedGS ? "~" + a.gs + " G est." : a.gs + " G real") + '</div>' +
          '</div>' +
        '</article>';
      }).join("");
    }

    function copyLink() {
      navigator.clipboard.writeText(window.location.href).then(function() {
        alert("Enlace copiado: " + window.location.href);
      });
    }

    searchBox.addEventListener("input", doSearch);
    genFilter.addEventListener("change", doSearch);
    document.addEventListener("click", function(e) { if (!e.target.closest(".search-group")) dropdown.classList.remove("open"); });

    refreshSyncStatus();
    var p = new URLSearchParams(window.location.search);
    var src = p.get("src") || "steam";
    var id = p.get("id") || "367520";
    if (src === "xbox") loadXbox(id); else loadSteam(id);
  </script>
</body>
</html>`;

syncXboxCatalog();
server.listen(PORT, () => console.log(`Web automática lista en http://localhost:${PORT}`));
