// Deal Raider collector.
// Pulls public deal RSS feeds, normalizes them, and writes ../public/deals.json.
// Runs on a schedule in GitHub Actions (see .github/workflows/collect.yml).
// Usage: node collect.mjs            (fetch live feeds)
//        node collect.mjs --file x.xml (parse a saved feed, for testing)

import { XMLParser } from "fast-xml-parser";
import { readFile, writeFile, mkdir } from "node:fs/promises";

const DN = (path) => ({ source: "DealNews", type: "dealnews", url: `https://www.dealnews.com/${path}` });
const FEEDS = [
  DN("?rss=1&sort=time"),
  DN("?rss=1&sort=hotness"),
  DN("c142/Electronics/?rss=1"),
  DN("c39/Computers/?rss=1"),
  DN("c196/Home-Garden/?rss=1"),
  DN("c202/Clothing-Accessories/?rss=1"),
  DN("c211/Sports-Fitness/?rss=1"),
  DN("c186/Toys-Hobbies/?rss=1"),
  DN("c756/Health-Beauty/?rss=1"),
  DN("c180/Gaming-Toys/Video-Games/?rss=1"),
  { source: "9to5Toys", type: "9to5toys", url: "https://9to5toys.com/feed/" },
];
const SCHEMA = 4; // bump to drop deals saved by older collector versions
const OUT = new URL("../public/deals.json", import.meta.url);
const KEEP_HOURS = 7 * 24;
const MAX_DEALS = 600;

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

// Store from a link's domain (used for feeds that link straight to stores).
const DOMAIN_STORE = [
  [/amazon\.|amzn\.to|link\.amazon/, "Amazon"], [/bestbuy/, "Best Buy"], [/walmart/, "Walmart"], [/target\.com|goto\.target/, "Target"],
  [/homedepot/, "Home Depot"], [/lowes/, "Lowe's"], [/costco/, "Costco"], [/woot/, "Woot"], [/ebay/, "eBay"], [/newegg/, "Newegg"],
  [/bhphotovideo/, "B&H Photo"], [/samsung/, "Samsung"], [/apple\.com/, "Apple"], [/dell\./, "Dell"], [/lenovo/, "Lenovo"], [/nike/, "Nike"],
  [/adidas/, "Adidas"], [/lego\.com/, "LEGO"], [/eufy|anker/, "Anker"],
];
const storeFromText = (title, href) => {
  const m = title.match(/\b(?:at|on|from|via)\s+(Amazon|Best Buy|Walmart|Target|Home Depot|Lowe's|Costco|Woot|eBay|Newegg|B&H|Samsung|Apple|Dell|Lenovo|Nike|Adidas|LEGO|Kohl's|Macy's|GameStop)\b/i);
  if (m) return m[1];
  for (const [re, name] of DOMAIN_STORE) if (re.test(href || "")) return name;
  return null;
};
const firstStoreLink = (html, selfHost) => {
  for (const m of String(html || "").matchAll(/href=["']([^"']+)["']/gi)) {
    const u = m[1].replace(/&amp;/g, "&");
    if (/^https?:\/\//.test(u) && !u.includes(selfHost) && !/(twitter|x|facebook|instagram|youtube|reddit)\.com|wp\.me|9to5mac|9to5google|electrek/.test(u)) return u;
  }
  return null;
};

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

function normalizeDealNews(item, source) {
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
  // Deal id = the first number in the guid (some guids look like "22462478:39"); product-page links carry a different id.
  const idFromGuid = String(item.guid?.["#text"] ?? item.guid ?? "").match(/\d{6,}/);
  const idFromLink = /\/products\//.test(stripHtml(item.link)) ? null : stripHtml(item.link).match(/\/(\d{6,})\.html/);
  const guid = idFromGuid ? idFromGuid[0] : idFromLink ? idFromLink[1] : "";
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
    url: guid ? `https://www.dealnews.com/lw/click.html?20,2,${guid}` : stripHtml(item.link), // "Buy Now" -> straight to the store
    infoUrl: stripHtml(item.link),
    image: image || null,
    staffPick: String(item["dealnews:staffPick"]).toLowerCase() === "true",
    dealType,
    source,
    posted,
    expires,
    v: SCHEMA,
  };
}

function normalize9to5(item, source) {
  const title = stripHtml(item.title);
  if (/weekly|best of|roundup|deals? hub|podcast/i.test(title)) return null; // skip roundups
  const html = String(item["content:encoded"] || item.description || "");
  const text = stripHtml(html);
  const url = firstStoreLink(html, "9to5toys.com");
  if (!url) return null;
  // Price: "now $70", "for $150", "just $29.99", "$69.99 shipped"
  const pm = title.match(/(?:now|for|just|only|at|down to|drops to)\s+\$([\d,]+(?:\.\d{2})?)(?![\d,.]*\s*(?:off|discount|savings))/i) || text.match(/\$([\d,]+(?:\.\d{2})?)\s+shipped/i) || title.match(/^\$([\d,]+(?:\.\d{2})?)\b/);
  let price = pm ? num(pm[1]) : null;
  const pct = title.match(/(\d{1,2})% off/i);
  const offAmt = title.match(/\$([\d,]+)\s+off/i);
  let was = price != null ? findWasPrice(text, price) : null;
  if (price != null && !was && offAmt) was = +(price + num(offAmt[1])).toFixed(2);
  const upTo = price == null && pct ? +pct[1] : null;
  if (price == null && !upTo) return null;
  const storeName = storeFromText(title, url) || "Online";
  const key = storeName.toLowerCase();
  const media = item["media:content"] || item["media:thumbnail"];
  const imgFromHtml = html.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1];
  const image = (Array.isArray(media) ? media[0]?.["@_url"] : media?.["@_url"]) || imgFromHtml || null;
  const guid = stripHtml(item.guid?.["#text"] ?? item.guid ?? item.link);
  return {
    id: `9to5toys-${slug(guid).slice(-40)}`,
    kind: "online",
    store: STORE_MAP[key] || slug(storeName),
    storeName,
    title: title.slice(0, 140),
    headline: title,
    price,
    was: was && price != null && was > price ? was : null,
    upTo,
    cat: stripHtml([].concat(item.category || [])[0]) || "General",
    note: text.slice(0, 160),
    url,
    infoUrl: stripHtml(item.link),
    image,
    staffPick: false,
    dealType: "product",
    source,
    posted: Date.parse(item.pubDate) || Date.now(),
    expires: null,
    v: SCHEMA,
  };
}

async function fetchFeed(url) {
  const res = await fetch(url, { headers: { "User-Agent": "DealRaiderBot/1.0 (+https://dealraider.web.app)" } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

function parse(xml, source, type = "dealnews") {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });
  const doc = parser.parse(xml);
  let items = doc?.rss?.channel?.item || [];
  if (!Array.isArray(items)) items = [items];
  const fn = type === "9to5toys" ? normalize9to5 : normalizeDealNews;
  return items.map((it) => { try { return fn(it, source); } catch { return null; } }).filter(Boolean);
}

async function main() {
  const fileArg = process.argv.indexOf("--file");
  let fresh = [];
  if (fileArg > -1) {
    fresh = parse(await readFile(process.argv[fileArg + 1], "utf8"), "DealNews");
  } else {
    for (const f of FEEDS) {
      try {
        const got = parse(await fetchFeed(f.url), f.source, f.type);
        fresh.push(...got);
        console.log(`ok   ${got.length.toString().padStart(3)}  ${f.url}`);
      } catch (e) {
        console.warn(`fail ${f.url}: ${e.message}`);
      }
    }
  }

  // Merge with what we already had so deals stick around between runs.
  let old = [];
  try { old = (JSON.parse(await readFile(OUT, "utf8")).deals || []).filter((d) => d.v === SCHEMA); } catch {}
  const byId = new Map();
  for (const d of [...old, ...fresh]) byId.set(d.id, { ...byId.get(d.id), ...d });

  const cutoff = Date.now() - KEEP_HOURS * 3600e3;
  // Same deal from two feeds: keep one per title+store.
  const seen = new Set();
  const deals = [...byId.values()]
    .filter((d) => { const k = (d.storeName + "|" + d.title).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
    .filter((d) => d.posted >= cutoff && (!d.expires || d.expires > Date.now()))
    .sort((a, b) => b.posted - a.posted)
    .slice(0, MAX_DEALS);

  await mkdir(new URL("../public/", import.meta.url), { recursive: true });
  await writeFile(OUT, JSON.stringify({ updated: Date.now(), count: deals.length, deals }, null, 0));
  console.log(`wrote ${deals.length} deals (${fresh.length} fresh) to public/deals.json`);
  if (fileArg === -1 && fresh.length === 0) process.exitCode = 1;
}

main();
