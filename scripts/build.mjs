#!/usr/bin/env node
// TVfyy public data build.
//   node scripts/build.mjs            → full run: channels + health check + matches
//   node scripts/build.mjs --matches  → fast run: matches only, channels reused from last publish
// Output: dist/v1/*.json (published to GitHub Pages by the workflow).
//
// Failure policy: if a source is down, the previous published file is reused, so the site never
// goes empty. The run still fails loudly (exit 1) only if nothing at all could be produced.

import { mkdir, writeFile } from "node:fs/promises";
import { buildChannels, buildNameIndex } from "./lib/channels.mjs";
import { buildMatches } from "./lib/matches.mjs";
import { getJson } from "./lib/util.mjs";

const args = new Set(process.argv.slice(2));
const MATCHES_ONLY = args.has("--matches");
const LIMIT = Number(process.env.PROBE_LIMIT || 0); // for local testing
const PREV_BASE = (process.env.PREV_BASE || "https://siamform.github.io/tvfyy-data").replace(/\/$/, "");
const OUT = "dist/v1";
const SCHEMA_VERSION = 1;

const log = (...a) => console.log(new Date().toISOString(), ...a);

async function prev(name, fallback) {
  try {
    return await getJson(`${PREV_BASE}/v1/${name}`, { retries: 1, timeoutMs: 20000 });
  } catch (e) {
    log(`no previous ${name} (${e.message})`);
    return fallback;
  }
}

async function write(name, data) {
  const body = JSON.stringify(data);
  await writeFile(`${OUT}/${name}`, body);
  return { name, bytes: Buffer.byteLength(body) };
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const runStarted = new Date();
  const status = { schema: SCHEMA_VERSION, runAt: runStarted.toISOString(), mode: MATCHES_ONLY ? "matches" : "full", jobs: {} };
  const prevManifest = await prev("manifest.json", null);

  // ── Channels ────────────────────────────────────────────────────────────────
  let channelsDoc, categories, countries, hosts, state;
  if (MATCHES_ONLY) {
    [channelsDoc, categories, countries, hosts, state] = await Promise.all([
      prev("channels.json", null), prev("categories.json", []), prev("countries.json", []), prev("hosts.json", []), prev("state.json", {}),
    ]);
    status.jobs.channels = { ok: Boolean(channelsDoc), reused: true, at: prevManifest?.channels?.generatedAt || null };
  } else {
    const t0 = Date.now();
    try {
      const prevState = await prev("state.json", {});
      const r = await buildChannels({ prevState, limit: LIMIT, log });
      channelsDoc = { schema: SCHEMA_VERSION, generatedAt: new Date().toISOString(), source: "iptv-org", channels: r.channels };
      ({ categories, countries, hosts, state } = r);
      status.jobs.channels = { ok: true, durationS: Math.round((Date.now() - t0) / 1000), probeS: r.probeSeconds, stats: r.stats, count: r.channels.length, at: channelsDoc.generatedAt };
    } catch (e) {
      log("channel build failed, reusing previous:", e.message);
      [channelsDoc, categories, countries, hosts, state] = await Promise.all([
        prev("channels.json", null), prev("categories.json", []), prev("countries.json", []), prev("hosts.json", []), prev("state.json", {}),
      ]);
      status.jobs.channels = { ok: false, error: String(e.message).slice(0, 300), reused: Boolean(channelsDoc) };
    }
  }

  // ── Matches ─────────────────────────────────────────────────────────────────
  let matchesDoc;
  try {
    const t0 = Date.now();
    const nameIndex = buildNameIndex(channelsDoc?.channels || []);
    const r = await buildMatches({ nameIndex, log });
    matchesDoc = { schema: SCHEMA_VERSION, generatedAt: new Date().toISOString(), source: "espn", matches: r.matches };
    status.jobs.matches = { ok: true, durationS: Math.round((Date.now() - t0) / 1000), count: r.matches.length, sourceErrors: r.errors.length, errors: r.errors.slice(0, 10), at: matchesDoc.generatedAt };
  } catch (e) {
    matchesDoc = await prev("matches.json", null);
    status.jobs.matches = { ok: false, error: String(e.message).slice(0, 300), reused: Boolean(matchesDoc) };
  }

  if (!channelsDoc && !matchesDoc) {
    log("FATAL: nothing to publish");
    process.exit(1);
  }

  const files = [];
  if (channelsDoc) {
    files.push(await write("channels.json", channelsDoc));
    // Lightweight list for the website: only channels with at least one browser-playable stream.
    const web = { ...channelsDoc, channels: channelsDoc.channels.filter((c) => c.web).map((c) => ({ ...c, streams: c.streams.filter((s) => s.web) })) };
    files.push(await write("channels.web.json", web));
  }
  files.push(await write("categories.json", categories || []));
  files.push(await write("countries.json", countries || []));
  files.push(await write("hosts.json", hosts || []));
  files.push(await write("state.json", state || {}));
  if (matchesDoc) files.push(await write("matches.json", matchesDoc));

  const manifest = {
    schema: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    channels: { generatedAt: channelsDoc?.generatedAt || null, count: channelsDoc?.channels.length || 0, web: channelsDoc?.channels.filter((c) => c.web).length || 0 },
    matches: { generatedAt: matchesDoc?.generatedAt || null, count: matchesDoc?.matches.length || 0, live: matchesDoc?.matches.filter((m) => m.state === "live").length || 0 },
    files: files.map((f) => f.name),
  };
  status.durationS = Math.round((Date.now() - runStarted.getTime()) / 1000);
  status.files = files;
  await write("manifest.json", manifest);
  await write("status.json", status);

  await writeFile("dist/.nojekyll", "");
  await writeFile(
    "dist/index.html",
    `<!doctype html><meta charset="utf-8"><title>TVfyy data</title><body style="font-family:system-ui;padding:2rem"><h1>TVfyy public data</h1><p>Generated ${manifest.generatedAt}. ${manifest.channels.count} channels (${manifest.channels.web} web-playable), ${manifest.matches.count} matches.</p><ul>${manifest.files.map((f) => `<li><a href="v1/${f}">v1/${f}</a></li>`).join("")}<li><a href="v1/manifest.json">v1/manifest.json</a></li><li><a href="v1/status.json">v1/status.json</a></li></ul></body>`,
  );
  log("done", JSON.stringify({ manifest, files }));
  finished = true;
}

// If the event loop empties before main() finishes (a hung promise with no timers), Node would
// exit with code 0 and nothing written. Treat that as a failure so the deploy is blocked.
let finished = false;
process.on("exit", (code) => {
  if (!finished && code === 0) {
    console.error("build exited before finishing (unsettled work)");
    process.exitCode = 1;
  }
});

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
