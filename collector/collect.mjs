// Deal Raider collector.
// Pulls public deal RSS feeds, normalizes them, and writes ../public/deals.json.
// Runs on a schedule in GitHub Actions (see .github/workflows/collect.yml).
// Usage: node collect.mjs            (fetch live feeds)
//        node collect.mjs --file x.xml (parse a saved feed, for testing)

import { XMLParser } from "fast-xml-parser";
import { readFile, writeFile, mkdir } from "node:fs/promises";

const FEEDS = [
  { source: "DealNews", url: "https://www.dealnews.com/?rss=1&sort=time" },
  { source: "DealNews", url: "https://www.dealnews.com/?rss=1&sort=hotness" },
];
const OUT = new URL("../public/deals.json", import.meta.url);
const KEEP_HOURS = 72;
const MAX_DEALS = 300;

// Retailer name -> Deal Raider store id (matches ONLINE ids in public/data.js).
const STORE_MAP = {
  "amazon": "amazon", "walmart": "walmartcom", "target": "targetcom", "best buy": "bestbuy",
  "costco": "costcocom", "sam's club": "samsclub", "bj's wholesale club": "bjs", "the home depot": "homedepotcom",
  "home depot": "homedepotcom", "lowe's": "lowescom", "ace hardware": "acehardware", "tractor supply": "tractorsupply",
  "harbor freight": "harborfreight", "woot": "woot", "ebay": "ebay", "newegg": "newegg", "b&h photo-video": "bhphoto",
  "b&h photo": "bhphoto", "micro center": "microcenter", "gamestop": "gamestop", "apple": "apple", "samsung": "samsung",
  "dell": "dell", "dell technologies": "dell", "hp": "hp", "lenovo": "lenovo", "kohl's": "kohls", "macy's": "macys",
  "nordstrom rack": "nordstromrack", "nike": "nike", "adidas": "adidas", "under armour": "underarmour", "zappos": "zappos",
  "dsw": "dsw", "old navy": "oldnavy", "dick's sporting goods": "dicks", "academy sports + outdoors": "academy",
  "rei": "rei", "ulta": "ulta", "ulta beauty": "ulta", "sephora": "sephora", "walgreens": "walgreens", "cvs": "cvs",
  "chewy": "chewy", "petco": "petco", "wayfair": "wayfair", "ikea": "ikea", "staples": "staples", "office depot": "officedepot",
  "lego": "lego", "pokemon center": "pokemoncenter",
};

const slug = (s) => String(s || "other").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const num = (s) => {
  const n = parseFloat(String(s).replace(/[$,]/g, ""));
  return Number.isFinite(n) ? n : null;
};
const stripHtml = (s) => String(s || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();

// Try to find the original price in the deal text.
function findWasPrice(text, price) {
  const t = text.toLowerCase();
  const patterns = [
    /(?:list price|list|was|regularly|reg\.?|originally|msrp|retail)\s*(?:price)?\s*(?:of|is)?\s*\$([\d,]+(?:\.\d{2})?)/,
    /\$([\d,]+(?:\.\d{2})?)\s*(?:list|msrp|value|retail)/,
  ];
  for (const re of patterns) {
    const m = t.match(re);
    const v = m && num(m[1]);
    if (v && price != null && v > price) return v;
  }
  // "a savings of $X" / "$X off" -> was = price + X
  const s = t.match(/(?:savings of|save|that's)\s*\$([\d,]+(?:\.\d{2})?)/) || t.match(/\$([\d,]+(?:\.\d{2})?)\s*off/);
  const off = s && num(s[1]);
  if (off && price != null && off < 100000) return +(price + off).toFixed(2);
  return null;
}

function normalize(item, source) {
  const title = stripHtml(item.title);
  const desc = stripHtml(item.description);
  const retailer = stripHtml(item["dealnews:retailer"]) || "Other";
  const priceRaw = item["dealnews:price"];
  let price = num(typeof priceRaw === "object" ? priceRaw["#text"] : priceRaw);
  if (price == null) {
    const m = title.match(/\$([\d,]+(?:\.\d{2})?)/);
    price = m ? num(m[1]) : null;
  }
  // "Free" only when the item itself is free, not "free shipping".
  if (price == null && /\bfree\b(?!\s+(shipping|delivery|store pickup|returns|w\/|with))/i.test(title)) price = 0;
  // Sale events ("Up to 50% off") have no single price: keep them with the discount instead.
  const upToMatch = `${title} ${desc}`.match(/up to (\d{1,2})% off/i);
  const upTo = upToMatch ? +upToMatch[1] : null;
  if (price == null && !upTo) return null;
  const was = price == null ? null : findWasPrice(`${title} ${desc}`, price);
  const dealType = stripHtml(item["dealnews:dealType"]);
  if (/vacation|flight|cruise|hotel/i.test(`${title} ${stripHtml(item["dealnews:category"])}`)) return null; // skip travel packages
  const media = item["media:content"];
  const image = Array.isArray(media) ? media[0]?.["@_url"] : media?.["@_url"];
  const posted = Date.parse(item.pubDate) || Date.now();
  const expires = Date.parse(stripHtml(item["dealnews:expires"])) || null;
  const key = retailer.toLowerCase();
  const mapped = STORE_MAP[key] || Object.entries(STORE_MAP).find(([k]) => key.startsWith(k + " ") || key.startsWith(k + "!"))?.[1];
  return {
    id: `${slug(source)}-${String(item.guid?.["#text"] ?? item.guid ?? title).replace(/[^\w-]/g, "").slice(0, 40)}`,
    kind: "online",
    store: mapped || slug(retailer),
    storeName: retailer,
    title: title.replace(/\s+for\s+(from\s+)?\$[\d,.]+.*$/i, "").slice(0, 140) || title,
    headline: title,
    price,
    was,
    upTo,
    cat: stripHtml(item["dealnews:category"]) || "General",
    note: desc.slice(0, 160),
    url: stripHtml(item.link),
    image: image || null,
    staffPick: String(item["dealnews:staffPick"]).toLowerCase() === "true",
    dealType,
    source,
    posted,
    expires,
  };
}

async function fetchFeed(url) {
  const res = await fetch(url, { headers: { "User-Agent": "DealRaiderBot/1.0 (+https://dealraider.web.app)" } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

function parse(xml, source) {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });
  const doc = parser.parse(xml);
  let items = doc?.rss?.channel?.item || [];
  if (!Array.isArray(items)) items = [items];
  return items.map((it) => normalize(it, source)).filter(Boolean);
}

async function main() {
  const fileArg = process.argv.indexOf("--file");
  let fresh = [];
  if (fileArg > -1) {
    fresh = parse(await readFile(process.argv[fileArg + 1], "utf8"), "DealNews");
  } else {
    for (const f of FEEDS) {
      try {
        fresh.push(...parse(await fetchFeed(f.url), f.source));
        console.log(`ok   ${f.url}`);
      } catch (e) {
        console.warn(`fail ${f.url}: ${e.message}`);
      }
    }
  }

  // Merge with what we already had so deals stick around between runs.
  let old = [];
  try { old = JSON.parse(await readFile(OUT, "utf8")).deals || []; } catch {}
  const byId = new Map();
  for (const d of [...old, ...fresh]) byId.set(d.id, { ...byId.get(d.id), ...d });

  const cutoff = Date.now() - KEEP_HOURS * 3600e3;
  const deals = [...byId.values()]
    .filter((d) => d.posted >= cutoff && (!d.expires || d.expires > Date.now()))
    .sort((a, b) => b.posted - a.posted)
    .slice(0, MAX_DEALS);

  await mkdir(new URL("../public/", import.meta.url), { recursive: true });
  await writeFile(OUT, JSON.stringify({ updated: Date.now(), count: deals.length, deals }, null, 0));
  console.log(`wrote ${deals.length} deals (${fresh.length} fresh) to public/deals.json`);
  if (fileArg === -1 && fresh.length === 0) process.exitCode = 1;
}

main();
