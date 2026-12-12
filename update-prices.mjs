// Updates the peso prices in cards.js from the TCG Price Lookup API.
// Peso price = USD market price x USD_TO_PHP x MULTIPLIER
import fs from "node:fs";
import vm from "node:vm";

// ---- EDIT THESE ----
const USD_TO_PHP = 64;      // pesos per 1 US dollar
const MULTIPLIER = 0.70;    // 70% of the USD price
const GAME = "onepiece";
// --------------------
const API_BASE = process.env.API_BASE || "https://api.tcgpricelookup.com/v1";
const KEY = process.env.TCG_API_KEY;
const MAX_REQUESTS = Number(process.env.MAX_REQUESTS || 150); // keeps us under the free daily limit
const CURSOR_FILE = "price-cursor.json";

if (!KEY) { console.error("Missing TCG_API_KEY secret."); process.exit(1); }

const ctx = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync("cards.js", "utf8"), ctx);
const SETS = ctx.SETS;

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const peso = (n) => "\u20B1" + Math.round(n).toLocaleString("en-US");

const KEYS = ["market", "market_price", "marketPrice"];
const toNum = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && !isNaN(Number(v)) ? Number(v) : undefined);
function deepFind(obj, keys) {
  if (obj && typeof obj === "object") {
    for (const k of keys) { const n = toNum(obj[k]); if (n !== undefined) return n; }
    for (const v of Object.values(obj)) { const r = deepFind(v, keys); if (r !== undefined) return r; }
  }
  return undefined;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let delayMs = 1500;

async function search(q) {
  const url = `${API_BASE}/cards/search?q=${encodeURIComponent(q)}&game=${GAME}&limit=10`;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(url, { headers: { "X-API-Key": KEY, Authorization: "Bearer " + KEY } });
    if (res.status === 429) {
      const ra = Number(res.headers.get("retry-after"));
      const wait = ra > 0 ? Math.min(ra, 120) : 65;
      const info = [...res.headers].filter(([k]) => /rate|retry|limit/i.test(k)).map(([k, v]) => k + "=" + v).join(" ");
      console.log(`Rate limited (try ${attempt}). Waiting ${wait}s. ${info}`);
      delayMs = Math.max(delayMs, 7000);
      await sleep(wait * 1000);
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      const e = new Error("HTTP " + res.status + ": " + (await res.text())); e.fatal = true; throw e;
    }
    if (!res.ok) throw new Error("HTTP " + res.status);
    const j = await res.json();
    return j.data || [];
  }
  const e = new Error("Still rate limited after 4 tries. Try again later."); e.fatal = true; throw e;
}

let shownSample = false;
function pickMatch(results, id) {
  const want = norm(id);
  if (!shownSample && results.length) {
    shownSample = true;
    console.log("Sample result fields:", Object.keys(results[0]).join(", "));
  }
  const hits = results.filter((r) => norm(JSON.stringify({ ...r, prices: undefined })).includes(want));
  const hasPrice = (r) => deepFind(r.prices, KEYS) !== undefined;
  const isAlt = (r) => /alt(ernate)?\s*art|parallel|manga|\bsp\b|promo/i.test([r.name, r.variant, r.printing, r.id].join(" "));
  const priced = hits.filter(hasPrice);
  const pool = [priced.filter((r) => !isAlt(r)), priced, hits.filter((r) => !isAlt(r)), hits].find((p) => p.length) || [];
  return pool[0];
}

const flat = [];
for (const code of Object.keys(SETS)) SETS[code].cards.forEach((c, i) => flat.push([code, i]));

let cursor = 0;
try { cursor = JSON.parse(fs.readFileSync(CURSOR_FILE, "utf8")).next || 0; } catch (e) {}
if (flat.length) cursor = cursor % flat.length;

let used = 0, updated = 0, missed = 0, processed = 0;
for (let n = 0; n < flat.length && used < MAX_REQUESTS; n++) {
  const [code, i] = flat[(cursor + n) % flat.length];
  const card = SETS[code].cards[i];
  processed++; used++;
  try {
    const m = pickMatch(await search(card[0]), card[0]);
    const usd = m && deepFind(m.prices, KEYS);
    if (usd === undefined) {
      missed++;
      console.log("No price found:", card[0], card[1], m ? "| variant: " + m.variant + " | prices: " + JSON.stringify(m.prices).slice(0, 300) : "| no matching result");
      continue;
    }
    card[5] = peso(usd * USD_TO_PHP * MULTIPLIER);
    updated++;
    console.log(card[0], card[1], "$" + usd, "->", card[5]);
  } catch (e) {
    console.error("Stopped:", e.message);
    if (e.fatal) break;
  }
  await sleep(delayMs);
}

const js = JSON.stringify;
const out = "// Prices are updated automatically by update-prices.mjs. Stock and card lists are yours to edit.\n" +
  "var FACEBOOK_URL = " + js(ctx.FACEBOOK_URL) + ";\nvar SETS = {\n" +
  Object.keys(SETS).map((code) => {
    const s = SETS[code];
    const cards = s.cards.map((c) => "    [" + c.map((v) => js(v)).join(", ") + "]");
    return "  " + code + ": { price: " + js(s.price) + ", stock: " + js(s.stock) + ", cards: [" +
      (cards.length ? "\n" + cards.join(",\n") + "\n  " : "") + "] }";
  }).join(",\n") + "\n};\n";
fs.writeFileSync("cards.js", out);
fs.writeFileSync(CURSOR_FILE, JSON.stringify({ next: flat.length ? (cursor + processed) % flat.length : 0 }));
console.log(`Done. Updated ${updated}, not found ${missed}, requests used ${used}.`);
