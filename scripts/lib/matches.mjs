// Fixtures, live scores and broadcasters from ESPN's public scoreboard API (no key, CORS-enabled).
// Same source VyseTV uses. Only metadata is collected here, never streams.

import { getJson, pool, cleanText, cleanUrl, slugify, normName, fetchWithTimeout, UA } from "./util.mjs";

const BASE = "https://site.api.espn.com/apis/site/v2/sports";

export const LEAGUES = [
  ["soccer/fifa.world", "FIFA World Cup", "football"],
  ["soccer/uefa.champions", "UEFA Champions League", "football"],
  ["soccer/uefa.europa", "UEFA Europa League", "football"],
  ["soccer/uefa.europa.conf", "UEFA Conference League", "football"],
  ["soccer/eng.1", "Premier League", "football"],
  ["soccer/eng.fa", "FA Cup", "football"],
  ["soccer/eng.league_cup", "EFL Cup", "football"],
  ["soccer/esp.1", "LaLiga", "football"],
  ["soccer/ita.1", "Serie A", "football"],
  ["soccer/ger.1", "Bundesliga", "football"],
  ["soccer/fra.1", "Ligue 1", "football"],
  ["soccer/por.1", "Primeira Liga", "football"],
  ["soccer/ned.1", "Eredivisie", "football"],
  ["soccer/ksa.1", "Saudi Pro League", "football"],
  ["soccer/usa.1", "MLS", "football"],
  ["soccer/ind.1", "Indian Super League", "football"],
  ["soccer/conmebol.libertadores", "Copa Libertadores", "football"],
  ["basketball/nba", "NBA", "basketball"],
  ["football/nfl", "NFL", "american-football"],
  ["hockey/nhl", "NHL", "hockey"],
  ["baseball/mlb", "MLB", "baseball"],
  ["mma/ufc", "UFC", "mma"],
  ["racing/f1", "Formula 1", "motorsport"],
];

const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, "");

function side(c) {
  if (!c) return null;
  const t = c.team || c.athlete || {};
  return {
    name: cleanText(t.displayName || t.name || t.fullName),
    short: cleanText(t.abbreviation || t.shortDisplayName || "", 12),
    logo: cleanUrl(t.logo || t.flag?.href || t.headshot?.href, { httpsOnly: true }) || null,
    score: c.score !== undefined && c.score !== null ? cleanText(typeof c.score === "object" ? c.score.displayValue : c.score, 40) : null,
  };
}

function toMatch(e, league, sport, nameIndex) {
  const comp = e.competitions?.[0] || {};
  const comps = comp.competitors || [];
  const home = comps.find((c) => c.homeAway === "home") || comps[0];
  const away = comps.find((c) => c.homeAway === "away") || comps[1];
  const twoSided = comps.length === 2;

  const broadcasts = [
    ...new Set([
      ...(comp.broadcasts || []).flatMap((b) => b.names || []),
      ...(comp.geoBroadcasts || []).map((g) => g.media?.shortName).filter(Boolean),
    ].map((n) => cleanText(n, 60))),
  ].slice(0, 12);

  const channels = [...new Set(broadcasts.map((b) => nameIndex.get(normName(b))).filter(Boolean))];
  const title = cleanText(twoSided && home && away ? `${side(home).name} vs ${side(away).name}` : e.name, 160);
  const st = e.status?.type || {};

  return {
    id: `espn-${cleanText(e.id, 20)}`,
    slug: `${slugify(title)}-${cleanText(e.id, 20)}`,
    sport,
    league: { id: cleanText(league.id || "", 40), name: cleanText(league.name, 80), logo: cleanUrl(league.logo, { httpsOnly: true }) || null },
    title,
    start: e.date,
    state: st.state === "in" ? "live" : st.state === "post" ? "finished" : "upcoming",
    status: cleanText(st.shortDetail || st.detail || st.description, 60),
    home: twoSided ? side(home) : null,
    away: twoSided ? side(away) : null,
    venue: cleanText(comp.venue?.fullName, 100) || null,
    broadcasts,
    channels,
  };
}

export async function buildMatches({ nameIndex = new Map(), daysBack = 1, daysAhead = 3, log = console.log } = {}) {
  const today = new Date();
  const dates = [];
  for (let i = -daysBack; i <= daysAhead; i++) dates.push(ymd(new Date(today.getTime() + i * 86400000)));

  const jobs = LEAGUES.flatMap(([path, name, sport]) => dates.map((d) => ({ path, name, sport, d })));
  const errors = [];
  const results = await pool(jobs, 6, async (j) => {
    try {
      const data = await getJson(`${BASE}/${j.path}/scoreboard?dates=${j.d}&limit=200`, { retries: 2, timeoutMs: 12000 });
      const lg = data.leagues?.[0] || {};
      const league = { id: j.path, name: lg.name || j.name, logo: lg.logos?.[0]?.href };
      return (data.events || []).map((e) => toMatch(e, league, j.sport, nameIndex));
    } catch (e) {
      errors.push(`${j.path}@${j.d}: ${e.message}`);
      return [];
    }
  });

  // Cricket: one endpoint covering every current competition (important for Bangladesh/India/Pakistan users).
  try {
    const data = await getJson(`${BASE}/cricket/scorepanel`, { retries: 2 });
    for (const s of data.scores || []) {
      const lg = s.leagues?.[0] || {};
      const league = { id: `cricket/${lg.id}`, name: lg.name, logo: lg.logos?.[0]?.href };
      results.push((s.events || []).map((e) => toMatch(e, league, "cricket", nameIndex)));
    }
  } catch (e) {
    errors.push(`cricket: ${e.message}`);
  }

  const byId = new Map();
  for (const list of results) for (const m of list || []) if (m?.start) byId.set(m.id, m);

  const cutoff = Date.now() - 24 * 3600 * 1000;
  const rank = { live: 0, upcoming: 1, finished: 2 };
  const matches = [...byId.values()]
    .filter((m) => m.state !== "finished" || new Date(m.start).getTime() > cutoff)
    .sort((a, b) => rank[a.state] - rank[b.state] || (a.state === "finished" ? -1 : 1) * (new Date(a.start) - new Date(b.start)));

  // Drop logo URLs that the CDN no longer serves (ESPN returns 404 for many cricket team ids),
  // so clients show their placeholder instead of a broken image. Network errors keep the URL.
  const logos = [...new Set(matches.flatMap((m) => [m.home?.logo, m.away?.logo, m.league?.logo]).filter(Boolean))];
  const dead = new Set();
  await pool(logos, 16, async (url) => {
    try {
      const r = await fetchWithTimeout(url, { method: "HEAD", headers: { "user-agent": UA } }, 6000);
      if (r.status === 404 || r.status === 410 || r.status === 403) dead.add(url);
    } catch { /* unknown: keep */ }
  });
  for (const m of matches) {
    for (const s of [m.home, m.away, m.league]) if (s?.logo && dead.has(s.logo)) s.logo = null;
  }
  log(`logos: ${logos.length} checked, ${dead.size} dead removed`);

  log(`matches: ${matches.length} (${matches.filter((m) => m.state === "live").length} live), source errors: ${errors.length}`);
  return { matches, errors: errors.slice(0, 50) };
}
