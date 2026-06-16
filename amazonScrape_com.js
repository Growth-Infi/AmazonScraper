const { chromium } = require("playwright-extra");
const stealth = require("puppeteer-extra-plugin-stealth");
const fs = require("fs");
const path = require("path");
const { createObjectCsvWriter } = require("csv-writer");

chromium.use(stealth());

// ─────────────────────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────────────────────

const CONFIG = {
  keywords: [], // fallback if no keywords.txt

  pagesPerKeyword: 1,   // page 1 only — that's where the money is
  maxRetries: 3,
  minDelay: 3000,
  maxDelay: 7000,

  // Phase 2 — visit each product page to get accurate brand
  // Set to true once you have a proxy, false for now
  fetchProductDetails: false,

  outputDir: "./output",
  headless: false, // set true for production

  // Proxy — set to "http://user:pass@host:port" or null
  proxy: null,
};

// ─────────────────────────────────────────────────────────────
// ROTATING USER AGENTS
// Amazon sees a different browser identity every context
// ─────────────────────────────────────────────────────────────

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
];

function randomUA() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

// ─────────────────────────────────────────────────────────────
// AMAZON-OWNED BRANDS TO FILTER OUT
// These are never prospects — Amazon runs their own ads for free
// ─────────────────────────────────────────────────────────────

const AMAZON_BRANDS = new Set([
  "amazon", "amazonbasics", "amazon basics", "kindle", "echo",
  "ring", "fire", "alexa", "audible", "whole foods", "zappos",
  "solimo", "presto", "happy belly", "wickedly prime", "mama bear",
]);

function isAmazonBrand(brand) {
  if (!brand) return false;
  return AMAZON_BRANDS.has(brand.toLowerCase());
}

// ─────────────────────────────────────────────────────────────
// UTILITIES
// ─────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randomDelay(min = CONFIG.minDelay, max = CONFIG.maxDelay) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function log(emoji, msg) {
  console.log(`${emoji} [${new Date().toLocaleTimeString()}] ${msg}`);
}

function ensureOutputDir() {
  if (!fs.existsSync(CONFIG.outputDir))
    fs.mkdirSync(CONFIG.outputDir, { recursive: true });
}

function loadKeywords(filePath = "./keywords.txt") {
  if (fs.existsSync(filePath)) {
    return fs
      .readFileSync(filePath, "utf-8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  }
  return CONFIG.keywords;
}

function saveCheckpoint(results) {
  fs.writeFileSync(
    path.join(CONFIG.outputDir, "checkpoint.json"),
    JSON.stringify(results, null, 2),
  );
}

function dedupeAds(ads) {
  const seen = new Set();
  return ads.filter((ad) => {
    const key = `${ad.keyword}__${ad.asin}__${ad.page}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ─────────────────────────────────────────────────────────────
// BOT CHALLENGE HANDLER
// Catches Amazon's "press button to continue" challenge page
// ─────────────────────────────────────────────────────────────

async function checkForBotChallenge(page) {
  const isChallenge = await page.evaluate(() => {
    const body = document.body?.innerText?.toLowerCase() || "";
    return (
      body.includes("press and hold") ||
      body.includes("press & hold") ||
      body.includes("continue shopping") ||
      body.includes("verify you're a human") ||
      body.includes("automated access") ||
      body.includes("robot or a human")
    );
  }).catch(() => false);

  if (isChallenge) throw new Error("Bot challenge detected");
}

// ─────────────────────────────────────────────────────────────
// PHASE 2 — PRODUCT DETAIL PAGE
// Visits amazon.com/dp/ASIN to get accurate brand name
// Only runs when CONFIG.fetchProductDetails = true
// Uses ASIN cache so each product page is only visited once
// ─────────────────────────────────────────────────────────────

async function fetchProductDetails(context, asin) {
  const url = `https://www.amazon.com/dp/${asin}`;
  const page = await context.newPage();

  // Block images/fonts/media — speeds up product page visits
  await page.route("**/*", (route) => {
    const type = route.request().resourceType();
    if (["image", "font", "media", "stylesheet"].includes(type)) route.abort();
    else route.continue();
  });

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await sleep(randomDelay(1500, 3000));

    // CAPTCHA check
    const isCaptcha = await page
      .locator("text=Enter the characters you see below")
      .isVisible()
      .catch(() => false);
    if (isCaptcha) throw new Error("CAPTCHA on product page");

    // Bot challenge check
    await checkForBotChallenge(page);

    const details = await page.evaluate(() => {
      const result = {};

      // #bylineInfo — "Visit the BRAND Store" or "Brand: BRAND"
      // Most reliable brand source on Amazon, present on 95%+ of products
      const byline = document.querySelector("#bylineInfo");
      if (byline) {
        const text = byline.textContent.trim();
        const brandMatch =
          text.match(/Visit the (.+?) Store/i) ||
          text.match(/Brand:\s*(.+)/i) ||
          text.match(/by\s+(.+)/i);
        if (brandMatch) result.brand = brandMatch[1].trim();
      }

      // Fallback: product details table
      if (!result.brand) {
        const tableSelectors = [
          "#productDetails_techSpec_section_1",
          "#productDetails_techSpec_section_2",
          "#productDetails_detailBullets_sections1",
          "#detailBullets_feature_div",
          "#prodDetails .prodDetTable",
        ];

        const specsMap = {};
        for (const sel of tableSelectors) {
          const table = document.querySelector(sel);
          if (!table) continue;
          table.querySelectorAll("tr").forEach((row) => {
            const th = row.querySelector("th, .prodDetSectionEntry");
            const td = row.querySelector("td, .prodDetAttrValue");
            if (th && td) {
              const key = th.textContent.trim().replace(/\s+/g, " ").replace(/:$/, "");
              const val = td.textContent.trim().replace(/\s+/g, " ");
              specsMap[key] = val;
            }
          });
        }

        for (const [key, val] of Object.entries(specsMap)) {
          if (key.toLowerCase().includes("brand")) {
            result.brand = val.split("\n")[0].trim();
            break;
          }
        }
      }

      return result;
    });

    await page.close();
    return details;
  } catch (err) {
    log("⚠️", `Detail fetch failed for ${asin}: ${err.message}`);
    await page.close();
    return {};
  }
}

async function enrichWithDetails(context, results) {
  log("🔬", `Phase 2: Enriching ${results.length} ads with product page brand data...`);

  const uniqueAsins = [...new Set(results.map((r) => r.asin))];
  // Shuffle so we don't hit ASINs in sequential order
  uniqueAsins.sort(() => Math.random() - 0.5);

  log("📦", `Unique ASINs to fetch: ${uniqueAsins.length}`);

  // ASIN cache — never visit the same product page twice
  const detailsMap = {};

  for (const asin of uniqueAsins) {
    const details = await fetchProductDetails(context, asin);
    detailsMap[asin] = details;

    const wait = randomDelay(3000, 7000);
    log("⏳", `${asin} → brand: ${details.brand || "?"} | waiting ${(wait / 1000).toFixed(1)}s`);
    await sleep(wait);
  }

  // Write brands back — filter out Amazon brands at this stage
  return results
    .map((r) => ({
      ...r,
      brand: detailsMap[r.asin]?.brand || r.brand,
    }))
    .filter((r) => !isAmazonBrand(r.brand));
}

// ─────────────────────────────────────────────────────────────
// PHASE 1 — SEARCH PAGE SCRAPER
// ─────────────────────────────────────────────────────────────

async function scrapePage(page, keyword, pageNum) {
  const url = `https://www.amazon.com/s?k=${encodeURIComponent(keyword)}&page=${pageNum}`;
  log("➡️", `Page ${pageNum}: ${url}`);

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });

  try {
    await page.waitForSelector('[data-component-type="s-search-result"]', { timeout: 20000 });
  } catch {
    throw new Error("No search results — possible block or CAPTCHA");
  }

  // CAPTCHA check
  const isCaptcha = await page
    .locator("text=Enter the characters you see below")
    .isVisible()
    .catch(() => false);
  if (isCaptcha) throw new Error("CAPTCHA detected");

  // Bot challenge check
  await checkForBotChallenge(page);

  // Scroll to trigger lazy-loaded sponsored content
  for (let i = 0; i < 4; i++) {
    await page.mouse.wheel(0, 1200);
    await sleep(randomDelay(800, 1800));
  }
  await page.waitForTimeout(2500);

  const ads = await page.evaluate(
    ({ keyword, pageNum }) => {

      // ── HELPERS ────────────────────────────────────────────

      function cleanText(text) {
        if (!text) return null;
        return text.replace(/\s+/g, " ").trim();
      }

      function cleanTitle(title) {
        if (!title) return null;
        let decoded = title;
        try {
          if (decoded.includes("+") && !decoded.includes(" ")) decoded = decoded.replace(/\+/g, " ");
          if (decoded.includes("%")) decoded = decodeURIComponent(decoded.replace(/\+/g, " "));
        } catch (_) {
          decoded = title.replace(/\+/g, " ");
        }
        return decoded
          .replace(/Sponsored\s*/gi, "")
          .replace(/Limited time deal\s*/gi, "")
          .replace(/Amazon'?s?\s+Choice\s*/gi, "")
          .replace(/\s+/g, " ")
          .trim();
      }

      function formatPrice(amount, currencyCode) {
        if (amount == null) return null;
        const symbols = { USD: "$", INR: "₹", GBP: "£", EUR: "€" };
        const symbol = symbols[currencyCode] || currencyCode + " ";
        return `${symbol}${Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      }

      // ── EMBEDDED JSON (most reliable source) ───────────────
      // Amazon bakes ad metadata into data-s-safe-ajax-modal-trigger
      // Contains: asin, title, price, adId, campaignId

      function extractFromEmbeddedJson(card) {
        try {
          const trigger = card.querySelector("[data-s-safe-ajax-modal-trigger]");
          if (!trigger) return null;

          const rawJson = trigger.getAttribute("data-s-safe-ajax-modal-trigger");
          if (!rawJson) return null;

          const parsed = JSON.parse(rawJson);
          const ajaxUrl = parsed.ajaxUrl || "";
          const match = ajaxUrl.match(/[?&]pl=([^&]+)/);
          if (!match) return null;

          const decoded = decodeURIComponent(match[1]);
          const plData = JSON.parse(decoded);
          const creative = plData?.adCreativeMetaData?.adCreativeDetails?.[0];
          if (!creative) return null;

          return {
            asin: creative.asin || null,
            title: cleanTitle(creative.title) || null,
            price: creative.priceInfo
              ? formatPrice(creative.priceInfo.amount, creative.priceInfo.currencyCode)
              : null,
            adId: creative.adId || null,
            campaignId: creative.campaignId || null,
          };
        } catch (_) {
          return null;
        }
      }

      // ── ASIN ───────────────────────────────────────────────

      function extractAsin(card) {
        const dataAsin = card.getAttribute("data-asin");
        if (dataAsin && dataAsin.length >= 10) return dataAsin;

        const link = card.querySelector("h2 a, a.a-link-normal");
        const href = link?.getAttribute("href") || "";

        const direct = href.match(/\/dp\/([A-Z0-9]{10})/);
        if (direct) return direct[1];

        const encoded = href.match(/dp%2F([A-Z0-9]{10})/);
        if (encoded) return encoded[1];

        return null;
      }

      // ── TITLE ──────────────────────────────────────────────

      function extractTitle(card) {
        const h2link = card.querySelector("h2 a");
        if (h2link) {
          const ariaLabel = h2link.getAttribute("aria-label");
          if (ariaLabel) return cleanTitle(ariaLabel.replace(/^Sponsored Ad - /, "").trim());
        }
        const h2 = card.querySelector("h2");
        if (h2) {
          const text = cleanText(h2.textContent);
          if (text && text.length > 5) return cleanTitle(text);
        }
        return null;
      }

      // ── PRICE ──────────────────────────────────────────────

      function extractPrice(card) {
        const offscreen = card.querySelector(".a-price .a-offscreen");
        const text = cleanText(offscreen?.textContent);
        if (text && /[\d]/.test(text)) return text;

        const whole = cleanText(card.querySelector(".a-price-whole")?.textContent);
        const fraction = cleanText(card.querySelector(".a-price-fraction")?.textContent);
        if (whole) return fraction ? `$${whole.replace(/\.$/, "")}.${fraction}` : `$${whole}`;

        const raw = card.innerText || "";
        const match = raw.match(/([$₹£€]\s?\d{1,3}(?:,\d{3})*(?:\.\d{2})?)/);
        if (match) return match[1].replace(/\s/, "");

        return null;
      }

      // ── BRAND (search page heuristic) ──────────────────────
      // ~70% accurate. When fetchProductDetails=true, this gets
      // overwritten with the accurate brand from the product page.

      const STOP_WORDS = new Set([
        "for", "with", "wireless", "bluetooth", "speaker", "speakers",
        "headphones", "earbuds", "running", "shoes", "mens", "womens",
        "men", "women", "portable", "the", "a", "an", "new", "best",
        "top", "premium", "pro", "ultra", "mini", "max", "plus", "smart",
        "digital", "electric", "automatic", "manual", "professional",
        "original", "insulated", "stainless", "steel", "travel", "coffee",
        "mug", "tumbler", "double", "wall", "vacuum", "pack", "set",
        "case", "slip", "on", "lightweight", "breathable", "non",
        "fashion", "casual", "comfortable", "athletic", "sneakers",
        "computer", "wired", "usb", "powered", "rgb", "volume",
        "waterproof", "outdoor", "party", "large", "stereo", "deep", "bass",
      ]);

      const INVALID_BRAND = [
        /bought/i, /past month/i, /limited/i, /deal/i,
        /amazon/i, /choice/i, /climate/i, /rating/i,
        /stars/i, /delivery/i, /prime/i, /\d+k\+/i,
        /[$₹£€]/, /^\d+$/,
      ];

      function isValidBrand(text) {
        if (!text || text.length < 2 || text.length > 40) return false;
        return !INVALID_BRAND.some((p) => p.test(text));
      }

      function brandFromTitle(title) {
        if (!title) return null;
        const words = title.split(/\s+/);
        const brandParts = [];

        for (const word of words) {
          const clean = word.replace(/[^a-zA-Z0-9]/g, "");
          if (!clean) break;
          const lower = clean.toLowerCase();
          if (/^\d/.test(clean)) break;
          if (STOP_WORDS.has(lower)) break;
          if (brandParts.length === 0 && /^(portable|wired|wireless)/i.test(clean)) break;

          brandParts.push(clean);

          if (brandParts.length === 1) {
            const next = words[brandParts.length];
            if (!next) break;
            const nextClean = next.replace(/[^a-zA-Z0-9]/g, "");
            const nextLower = nextClean.toLowerCase();
            const nextIsCapitalised = nextClean && nextClean[0] === nextClean[0].toUpperCase() && /[A-Z]/.test(nextClean[0]);
            if (!nextIsCapitalised || STOP_WORDS.has(nextLower) || /^\d/.test(nextClean)) break;
          }
          if (brandParts.length >= 2) break;
        }

        const candidate = brandParts.join(" ");
        return isValidBrand(candidate) ? candidate : null;
      }

      function brandFromUrl(card) {
        const link = card.querySelector("h2 a");
        if (!link) return null;
        const href = link.getAttribute("href") || "";

        let slug = null;
        const sspaMatch = href.match(/[?&]url=([^&]+)/);
        if (sspaMatch) {
          try {
            const decoded = decodeURIComponent(sspaMatch[1]);
            const m = decoded.match(/^\/([^/]+)\/dp\//);
            if (m) slug = decodeURIComponent(m[1]);
          } catch (_) { }
        }

        if (!slug) {
          const direct = href.match(/^\/([^/]+)\/dp\//);
          if (direct) {
            try { slug = decodeURIComponent(direct[1]); }
            catch (_) { slug = direct[1]; }
          }
        }

        if (!slug) return null;

        const parts = slug.split("-");
        const brandParts = [];
        for (const part of parts) {
          const clean = part.replace(/[^a-zA-Z0-9]/g, "");
          if (!clean || clean.length < 2) break;
          if (STOP_WORDS.has(clean.toLowerCase())) break;
          if (/^\d/.test(clean)) break;
          brandParts.push(clean);
          if (brandParts.length >= 2) break;
        }

        const candidate = brandParts.join(" ");
        return isValidBrand(candidate) ? candidate : null;
      }

      function brandFromDom(card) {
        const selectors = [
          "[data-cy='brand-name'] span",
          "[data-cy='brand-name']",
          ".s-line-clamp-1 .a-size-base-plus",
        ];
        for (const sel of selectors) {
          const el = card.querySelector(sel);
          if (!el) continue;
          const text = cleanText(el.textContent)
            ?.replace(/^(Visit the|Brand:|by)\s*/i, "")
            ?.replace(/\s+Store$/i, "")
            ?.trim();
          if (isValidBrand(text)) return text;
        }
        return null;
      }

      function extractBrand(title, card) {
        return (
          brandFromTitle(title) ||
          brandFromUrl(card) ||
          brandFromDom(card) ||
          "Unknown"
        );
      }

      // ── SPONSORED DETECTION ────────────────────────────────
      // Check all known patterns — Amazon A/B tests different markup

      function isSponsored(card) {
        if (card.querySelector('[aria-label="Sponsored"]')) return true;
        if (card.querySelector(".puis-sponsored-label-text")) return true;
        if (card.querySelector(".s-sponsored-label-text")) return true;
        if (card.querySelector("[data-s-safe-ajax-modal-trigger]")) return true;
        const spans = card.querySelectorAll("span");
        for (const s of spans) {
          if (s.childElementCount === 0 && s.textContent.trim() === "Sponsored") return true;
        }
        return false;
      }

      // ── RATING + REVIEWS ───────────────────────────────────

      function extractRating(card) {
        const el = card.querySelector(".a-icon-alt");
        if (!el) return null;
        return cleanText(el.textContent)?.match(/^[\d.]+/)?.[0] || null;
      }

      function extractReviewCount(card) {
        const el = card.querySelector('[aria-label$=" ratings"] .a-size-mini');
        if (el) return cleanText(el.textContent)?.replace(/[()]/g, "").trim() || null;
        const underline = card.querySelector(".s-underline-text");
        if (underline) {
          const text = cleanText(underline.textContent)?.replace(/[()]/g, "").trim();
          if (text && /^\d[\d,]*$/.test(text)) return text;
        }
        return null;
      }

      // ── MAIN LOOP ──────────────────────────────────────────

      const results = [];
      const allCards = document.querySelectorAll('[data-component-type="s-search-result"]');

      allCards.forEach((card, index) => {
        if (!isSponsored(card)) return;

        const asin = extractAsin(card);
        if (!asin || asin.length < 5) return;

        const fromJson = extractFromEmbeddedJson(card);

        const title = fromJson?.title || extractTitle(card);
        if (!title || title.length < 5) return;

        const price = fromJson?.price || extractPrice(card);
        const brand = extractBrand(title, card);
        const rating = extractRating(card);
        const reviewCount = extractReviewCount(card);

        // "200+ bought in past month" badge
        const boughtBadge = card.querySelector(".a-size-base.a-color-secondary");
        const boughtText = boughtBadge ? cleanText(boughtBadge.textContent) : null;
        const boughtMatch = boughtText?.match(/([\d,]+\+?\s*(?:K\+)?)\s+bought/i);
        const monthlyBought = boughtMatch ? boughtMatch[1] : null;

        const img = card.querySelector("img.s-image");
        const imageUrl = img?.getAttribute("src") || null;

        results.push({
          keyword,
          page: pageNum,
          position: index + 1,
          asin,
          brand,                          // ~70% accurate from search page
          title,
          price,
          rating,
          reviewCount,
          monthlyBought,
          imageUrl,
          productUrl: `https://www.amazon.com/dp/${asin}`,
          adId: fromJson?.adId || null,
          campaignId: fromJson?.campaignId || null,
          dataSource: fromJson ? "embedded_json" : "dom_scrape",
          timestamp: new Date().toISOString(),
        });
      });

      return results;
    },
    { keyword, pageNum },
  );

  return ads;
}

// ─────────────────────────────────────────────────────────────
// RETRY WRAPPER
// ─────────────────────────────────────────────────────────────

async function scrapeWithRetry(context, keyword, pageNum, attempt = 1) {
  const page = await context.newPage();

  await page.route("**/*", (route) => {
    const type = route.request().resourceType();
    if (["image", "font", "media"].includes(type)) route.abort();
    else route.continue();
  });

  try {
    log("🔍", `[${keyword}] page ${pageNum}, attempt ${attempt}`);
    const data = await scrapePage(page, keyword, pageNum);
    await page.close();

    const fromJson = data.filter((d) => d.dataSource === "embedded_json").length;
    log("✅", `Found ${data.length} ads (${fromJson} via JSON, ${data.length - fromJson} via DOM)`);
    return data;
  } catch (err) {
    await page.close();
    log("❌", err.message);

    if (attempt < CONFIG.maxRetries) {
      const wait = randomDelay(5000, 10000);
      log("🔁", `Retrying in ${(wait / 1000).toFixed(1)}s`);
      await sleep(wait);
      return scrapeWithRetry(context, keyword, pageNum, attempt + 1);
    }
    return [];
  }
}

// ─────────────────────────────────────────────────────────────
// AGGREGATION — brand prospect ranking
// ─────────────────────────────────────────────────────────────

function aggregateBrands(results) {
  const brandMap = {};

  for (const ad of results) {
    const brand = ad.brand;
    if (!brand || brand === "Unknown") continue;
    if (isAmazonBrand(brand)) continue;

    if (!brandMap[brand]) {
      brandMap[brand] = {
        brand,
        appearances: 0,
        keywords_targeted: new Set(),
        positions: [],
        asins: new Set(),
      };
    }

    brandMap[brand].appearances++;
    brandMap[brand].keywords_targeted.add(ad.keyword);
    brandMap[brand].positions.push(ad.position);
    brandMap[brand].asins.add(ad.asin);
  }

  return Object.values(brandMap)
    .map((b) => ({
      brand: b.brand,
      appearances: b.appearances,
      keywords_targeted: b.keywords_targeted.size,
      avg_position: (b.positions.reduce((a, c) => a + c, 0) / b.positions.length).toFixed(1),
      best_position: Math.min(...b.positions),
      unique_asins: b.asins.size,
    }))
    .sort((a, b) => b.appearances - a.appearances);
}

// ─────────────────────────────────────────────────────────────
// SAVE
// ─────────────────────────────────────────────────────────────

async function saveResults(results, ranked) {
  ensureOutputDir();
  const timestamp = Date.now();

  // Raw ads
  const jsonFile = path.join(CONFIG.outputDir, `amazon_ads_raw_${timestamp}.json`);
  fs.writeFileSync(jsonFile, JSON.stringify(results, null, 2));

  // Raw ads CSV
  const hasDetails = results.some((r) => r.material);
  const csvColumns = [
    { id: "keyword", title: "Keyword" },
    { id: "page", title: "Page" },
    { id: "position", title: "Position" },
    { id: "asin", title: "ASIN" },
    { id: "brand", title: "Brand" },
    { id: "title", title: "Title" },
    { id: "price", title: "Price" },
    { id: "rating", title: "Rating" },
    { id: "reviewCount", title: "Reviews" },
    { id: "monthlyBought", title: "Bought/Month" },
    { id: "productUrl", title: "Product URL" },
    { id: "adId", title: "Ad ID" },
    { id: "campaignId", title: "Campaign ID" },
    { id: "dataSource", title: "Data Source" },
    { id: "timestamp", title: "Timestamp" },
  ];

  const csvFile = path.join(CONFIG.outputDir, `amazon_ads_raw_${timestamp}.csv`);
  const csvWriter = createObjectCsvWriter({ path: csvFile, header: csvColumns });
  await csvWriter.writeRecords(results);

  // Prospect list CSV
  const prospectFile = path.join(CONFIG.outputDir, `amazon_prospects_${timestamp}.csv`);
  const prospectWriter = createObjectCsvWriter({
    path: prospectFile,
    header: [
      { id: "brand", title: "Brand" },
      { id: "appearances", title: "Appearances" },
      { id: "keywords_targeted", title: "Keywords Targeted" },
      { id: "avg_position", title: "Avg Position" },
      { id: "best_position", title: "Best Position" },
      { id: "unique_asins", title: "Unique ASINs" },
    ],
  });
  await prospectWriter.writeRecords(ranked);

  return { jsonFile, csvFile, prospectFile };
}

// ─────────────────────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────────────────────

async function main() {
  const keywords = loadKeywords();
  if (keywords.length === 0) {
    log("❌", "No keywords found. Add them to CONFIG.keywords or keywords.txt");
    process.exit(1);
  }

  log("🚀", `Starting scrape: ${keywords.length} keywords × ${CONFIG.pagesPerKeyword} page(s)`);
  ensureOutputDir();

  const browser = await chromium.launch({
    headless: CONFIG.headless,
    slowMo: 50,
    args: ["--no-sandbox", "--disable-blink-features=AutomationControlled"],
  });

  let allResults = [];

  // ── Phase 1: Search pages ───────────────────────────────────
  log("🔎", "Phase 1: Scraping search pages...");

  for (const keyword of keywords) {
    log("🔎", `─── Keyword: "${keyword}" ───`);

    const context = await browser.newContext({
      viewport: { width: 1366, height: 768 },
      userAgent: randomUA(),               // ← rotated every keyword
      locale: "en-US",
      ...(CONFIG.proxy ? { proxy: { server: CONFIG.proxy } } : {}),
    });

    for (let pageNum = 1; pageNum <= CONFIG.pagesPerKeyword; pageNum++) {
      const ads = await scrapeWithRetry(context, keyword, pageNum);
      allResults.push(...ads);

      if (pageNum < CONFIG.pagesPerKeyword) {
        const wait = randomDelay();
        log("⏳", `Waiting ${(wait / 1000).toFixed(1)}s before next page`);
        await sleep(wait);
      }
    }

    await context.close();
    saveCheckpoint(allResults);

    const wait = randomDelay(5000, 10000);
    log("⏳", `Waiting ${(wait / 1000).toFixed(1)}s before next keyword`);
    await sleep(wait);
  }

  // Dedupe
  const before = allResults.length;
  allResults = dedupeAds(allResults);
  log("🧹", `Deduped: ${before} → ${allResults.length} ads`);

  // ── Phase 2: Product page enrichment (optional) ─────────────
  if (CONFIG.fetchProductDetails && allResults.length > 0) {
    log("🔬", "Phase 2: Enriching with product page brand data...");

    const enrichContext = await browser.newContext({
      viewport: { width: 1366, height: 768 },
      userAgent: randomUA(),
      locale: "en-US",
      ...(CONFIG.proxy ? { proxy: { server: CONFIG.proxy } } : {}),
    });

    allResults = await enrichWithDetails(enrichContext, allResults);
    await enrichContext.close();
  } else if (!CONFIG.fetchProductDetails) {
    // Filter Amazon brands even without enrichment
    allResults = allResults.filter((r) => !isAmazonBrand(r.brand));
    log("🏷️", "Skipping Phase 2 (set fetchProductDetails: true to enable)");
  }

  // ── Aggregate + rank ────────────────────────────────────────
  const ranked = aggregateBrands(allResults);

  console.log("\n📊 TOP AD SPENDERS:");
  console.table(ranked.slice(0, 20));

  // ── Save ────────────────────────────────────────────────────
  const { jsonFile, csvFile, prospectFile } = await saveResults(allResults, ranked);

  // ── Stats ───────────────────────────────────────────────────
  const total = allResults.length;
  const withPrice = allResults.filter((r) => r.price).length;
  const withBrand = allResults.filter((r) => r.brand && r.brand !== "Unknown").length;
  const fromJson = allResults.filter((r) => r.dataSource === "embedded_json").length;

  console.log("\n══════════════════════════════════════════");
  console.log("  SCRAPE COMPLETE");
  console.log("══════════════════════════════════════════");
  console.log(`  Total ads       : ${total}`);
  console.log(`  Has price       : ${withPrice} (${pct(withPrice, total)}%)`);
  console.log(`  Has brand       : ${withBrand} (${pct(withBrand, total)}%)`);
  console.log(`  From JSON       : ${fromJson} (${pct(fromJson, total)}%)`);
  console.log(`  Raw JSON        : ${jsonFile}`);
  console.log(`  Raw CSV         : ${csvFile}`);
  console.log(`  Prospect list   : ${prospectFile}`);
  console.log("══════════════════════════════════════════\n");

  await browser.close();
}

function pct(n, total) {
  if (!total) return "0.0";
  return ((n / total) * 100).toFixed(1);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});