// Builds the public channel catalogue from iptv-org (publicly available, legal streams only)
// and health-checks every stream.

import { getJson, getText, pool, cleanText, cleanUrl, slugify, normName } from "./util.mjs";
import { probeStream } from "./probe.mjs";

const API = "https://iptv-org.github.io/api";

const PLAYLISTS = "https://iptv-org.github.io/iptv";

/** Parse an M3U into url → { group, logo }. Used only as a fallback for streams with no channel metadata. */
export function parseM3U(text) {
  const map = new Map();
  let meta = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#EXTINF")) {
      meta = {
        group: (line.match(/group-title="([^"]*)"/) || [])[1] || "",
        logo: (line.match(/tvg-logo="([^"]*)"/) || [])[1] || "",
      };
    } else if (line && !line.startsWith("#") && meta) {
      if (!map.has(line)) map.set(line, meta);
      meta = null;
    }
  }
  return map;
}

const QUALITY_RANK = (q) => {
  const n = parseInt(String(q || "").replace(/\D/g, ""), 10);
  return Number.isFinite(n) ? n : 0;
};

/** Grace rules (design-for-failure): one bad probe never removes a channel. */
const MAX_FAILS = 3; // consecutive failed runs before a previously-good stream is dropped
const GRACE_MS = 48 * 3600 * 1000; // ...and only if it hasn't been OK within this window

// Probe budget: a full run must always finish well inside the 50-minute job timeout.
const PROBE_BUDGET_MS = Number(process.env.PROBE_BUDGET_MS || 25 * 60 * 1000);

export async function buildChannels({ prevState = {}, concurrency = Number(process.env.PROBE_CONCURRENCY || 160), limit = 0, log = console.log } = {}) {
  const [streams, channels, feeds, logos, categories, countries, blocklist] = await Promise.all(
    ["streams", "channels", "feeds", "logos", "categories", "countries", "blocklist"].map((f) => getJson(`${API}/${f}.json`)),
  );
  log(`iptv-org: ${streams.length} streams, ${channels.length} channels`);

  // Fallback metadata for streams that iptv-org hasn't linked to a channel yet.
  const [byCountryM3U, byCategoryM3U] = await Promise.all(
    ["index.country.m3u", "index.category.m3u"].map((f) => getText(`${PLAYLISTS}/${f}`).then(parseM3U).catch(() => new Map())),
  );
  const countryCodeByName = new Map(countries.map((c) => [c.name.toLowerCase(), c.code]));
  const catIdByName = new Map(categories.map((c) => [c.name.toLowerCase(), c.id]));

  const blocked = new Set(blocklist.map((b) => b.channel));
  const chById = new Map(channels.map((c) => [c.id, c]));
  const catName = new Map(categories.map((c) => [c.id, c.name]));
  const countryByCode = new Map(countries.map((c) => [c.code, c]));

  const mainFeedLang = new Map();
  for (const f of feeds) if (f.is_main && !mainFeedLang.has(f.channel)) mainFeedLang.set(f.channel, f.languages || []);

  const logoByChannel = new Map();
  for (const l of logos) {
    const url = cleanUrl(l.url, { httpsOnly: true }); // https only: no mixed content on the site
    if (!url || l.in_use === false) continue;
    const prev = logoByChannel.get(l.channel);
    const score = (l.feed ? 0 : 2) + (l.format === "SVG" || l.format === "PNG" ? 1 : 0);
    if (!prev || score > prev.score) logoByChannel.set(l.channel, { url, score });
  }

  // 1. Normalise + filter untrusted stream records
  let candidates = [];
  const seenUrl = new Set();
  for (const s of streams) {
    const url = cleanUrl(s.url);
    if (!url || seenUrl.has(url)) continue;
    const ch = s.channel ? chById.get(s.channel) : null;
    if (s.channel && (blocked.has(s.channel) || !ch || ch.is_nsfw || ch.closed)) continue;
    seenUrl.add(url);
    const fbCountry = countryCodeByName.get((byCountryM3U.get(s.url)?.group || "").toLowerCase()) || null;
    const fbCats = (byCategoryM3U.get(s.url)?.group || "").split(";").map((g) => catIdByName.get(g.trim().toLowerCase())).filter(Boolean);
    const fbLogo = cleanUrl(byCountryM3U.get(s.url)?.logo || byCategoryM3U.get(s.url)?.logo || "", { httpsOnly: true }) || null;
    candidates.push({
      fbCountry,
      fbCats,
      fbLogo,
      url,
      channelId: s.channel || null,
      title: cleanText(s.title || ch?.name),
      quality: cleanText(s.quality, 10) || null,
      ua: cleanText(s.user_agent, 300) || null,
      ref: cleanUrl(s.referrer) || null,
      notAlways: Array.isArray(s.labels) && s.labels.some((l) => /not 24\/7/i.test(l)),
    });
  }
  // Test runs: spread the sample across the whole list so it is representative.
  if (limit && candidates.length > limit) {
    const step = candidates.length / limit;
    candidates = Array.from({ length: limit }, (_, i) => candidates[Math.floor(i * step)]);
  }
  log(`candidates after filtering: ${candidates.length}`);

  // 2. Probe every stream (bounded concurrency + per-request timeouts)
  const started = Date.now();
  let done = 0;
  let skipped = 0;
  const results = await pool(candidates, concurrency, async (c) => {
    // Out of budget: keep the previous verdict instead of probing (no state change).
    if (Date.now() - started > PROBE_BUDGET_MS) {
      skipped++;
      const p = prevState[c.url];
      if (++done % 2000 === 0) log(`probed ${done}/${candidates.length} (${Math.round((Date.now() - started) / 1000)}s, ${skipped} skipped)`);
      return p ? { state: p.g ? "geo" : p.f ? "fail" : "ok", web: p.w === 1, reason: "SKIPPED", skipped: true } : { state: "fail", web: false, reason: "SKIPPED", skipped: true };
    }
    const r = await probeStream(c.url, { userAgent: c.ua, referrer: c.ref, deadlineMs: 10000 });
    if (++done % 2000 === 0) log(`probed ${done}/${candidates.length} (${Math.round((Date.now() - started) / 1000)}s)`);
    return r;
  });

  // 3. Apply grace rules using previous state
  const now = Date.now();
  const nextState = {};
  const stats = { web: 0, app: 0, geo: 0, unstable: 0, dropped: 0 };
  const grouped = new Map();

  candidates.forEach((c, i) => {
    const r = results[i] || { state: "fail", web: false, reason: "PROBE_CRASH" };
    const prev = prevState[c.url] || { f: 0, ok: 0 };
    let status;
    if (r.skipped) {
      // Not checked this run: carry the previous record forward unchanged.
      if (prevState[c.url]) nextState[c.url] = prevState[c.url];
      if (!prevState[c.url] || r.state === "fail") {
        stats.dropped++;
        return;
      }
    }
    if (r.skipped) {
      status = r.state === "geo" ? "geo" : r.web ? "web" : "app";
    } else if (r.state === "ok") {
      nextState[c.url] = { f: 0, ok: now, w: r.web ? 1 : 0 };
      status = r.web ? "web" : "app";
    } else if (r.state === "geo") {
      nextState[c.url] = { f: 0, ok: prev.ok || 0, g: 1 };
      status = "geo";
    } else {
      const f = (prev.f || 0) + 1;
      nextState[c.url] = { f, ok: prev.ok || 0, w: prev.w || 0 };
      if (prev.ok && f < MAX_FAILS && now - prev.ok < GRACE_MS) status = "unstable";
      else {
        stats.dropped++;
        return;
      }
    }
    stats[status === "web" ? "web" : status === "app" ? "app" : status]++;

    const key = c.channelId || `x-${slugify(c.title)}`;
    if (!grouped.has(key)) grouped.set(key, { c, streams: [] });
    grouped.get(key).streams.push({
      url: c.url,
      q: c.quality,
      // web=true → playable directly in a browser on an HTTPS page
      web: status === "web" || (status === "unstable" && prev.w === 1),
      st: status,
      ...(c.ua ? { ua: c.ua } : {}),
      ...(c.ref ? { ref: c.ref } : {}),
      ...(c.notAlways ? { part: true } : {}),
    });
  });

  // 4. Assemble channel records
  const slugs = new Set();
  const out = [];
  for (const [key, { c, streams }] of grouped) {
    const ch = c.channelId ? chById.get(c.channelId) : null;
    const name = cleanText(ch?.name || c.title.replace(/\s*\(\d{3,4}p\)\s*$/, "").replace(/\s*\[.*?\]\s*$/, ""));
    if (!name) continue;
    const country = ch?.country || c.fbCountry || "INT";
    let slug = slugify(`${name}-${country}`) || slugify(key);
    let n = 2;
    while (slugs.has(slug)) slug = `${slugify(`${name}-${country}`)}-${n++}`;
    slugs.add(slug);

    const order = { web: 0, app: 1, geo: 2, unstable: 3 };
    streams.sort((a, b) => order[a.st] - order[b.st] || QUALITY_RANK(b.q) - QUALITY_RANK(a.q));

    const cats = (ch?.categories?.length ? ch.categories : c.fbCats?.length ? c.fbCats : ["general"]).filter((x) => catName.has(x) || x === "general");
    out.push({
      id: key,
      slug,
      name,
      alt: (ch?.alt_names || []).slice(0, 5).map((a) => cleanText(a)),
      logo: logoByChannel.get(c.channelId)?.url || c.fbLogo || null,
      country,
      categories: cats.length ? cats : ["general"],
      languages: (mainFeedLang.get(c.channelId) || []).slice(0, 4),
      web: streams.some((s) => s.web),
      streams: streams.slice(0, 6),
    });
  }
  out.sort((a, b) => Number(b.web) - Number(a.web) || a.name.localeCompare(b.name));

  // 5. Facets (only categories/countries that actually have channels)
  const catCount = new Map();
  const ctyCount = new Map();
  for (const ch of out) {
    for (const k of ch.categories) catCount.set(k, (catCount.get(k) || 0) + 1);
    ctyCount.set(ch.country, (ctyCount.get(ch.country) || 0) + 1);
  }
  const categoryList = [...catCount].map(([id, count]) => ({ id, name: catName.get(id) || "General", count })).sort((a, b) => b.count - a.count);
  const countryList = [...ctyCount]
    .map(([code, count]) => ({ code, name: countryByCode.get(code)?.name || "International", flag: countryByCode.get(code)?.flag || "", count }))
    .sort((a, b) => b.count - a.count);

  // Allow-list for the optional Cloudflare proxy: only hosts we publish (prevents an open proxy / SSRF).
  const hosts = new Set();
  for (const ch of out) for (const s of ch.streams) if (!s.web) try { hosts.add(new URL(s.url).host); } catch {}

  stats.skipped = skipped;
  return { channels: out, categories: categoryList, countries: countryList, hosts: [...hosts].sort(), state: nextState, stats, probeSeconds: Math.round((Date.now() - started) / 1000) };
}

/** Index for linking ESPN broadcaster names to our channels. */
export function buildNameIndex(channels) {
  const idx = new Map();
  for (const ch of channels) {
    for (const n of [ch.name, ...(ch.alt || [])]) {
      const k = normName(n);
      if (k.length >= 3 && !idx.has(k)) idx.set(k, ch.slug);
    }
  }
  return idx;
}
