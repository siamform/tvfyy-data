#!/usr/bin/env node
// Guards the publish step: refuses to deploy malformed or suspiciously empty data,
// so a bad upstream day can't wipe the live site.
import { readFile } from "node:fs/promises";

const read = async (f) => JSON.parse(await readFile(`dist/v1/${f}`, "utf8"));
const fail = (m) => {
  console.error("VALIDATION FAILED:", m);
  process.exit(1);
};

const manifest = await read("manifest.json");
if (manifest.schema !== 1) fail("schema");

const ch = await read("channels.json").catch(() => null);
if (ch) {
  if (!Array.isArray(ch.channels)) fail("channels not an array");
  const min = Number(process.env.MIN_CHANNELS || 1000);
  if (!process.env.PROBE_LIMIT && ch.channels.length < min) fail(`only ${ch.channels.length} channels (< ${min})`);
  for (const c of ch.channels.slice(0, 50000)) {
    if (!c.slug || !c.name || !Array.isArray(c.streams) || c.streams.length === 0) fail(`bad channel ${c.id}`);
    for (const s of c.streams) {
      const u = new URL(s.url);
      if (!["http:", "https:"].includes(u.protocol)) fail(`bad url scheme ${c.id}`);
    }
    if (c.logo && !c.logo.startsWith("https://")) fail(`insecure logo ${c.id}`);
  }
}
const m = await read("matches.json").catch(() => null);
if (m && !Array.isArray(m.matches)) fail("matches not an array");
console.log("ok", JSON.stringify({ channels: ch?.channels.length, matches: m?.matches.length }));
