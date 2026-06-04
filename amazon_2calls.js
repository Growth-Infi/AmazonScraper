const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const { createObjectCsvWriter } = require("csv-writer");

// ─────────────────────────────────────────────────────────────
// CONFIG — edit these to control scraper behaviour
// ─────────────────────────────────────────────────────────────

const CONFIG = {
  // Keywords to search for — grouped by category for easier analysis
  keywords: [],

  pagesPerKeyword: 3, // how many search result pages per keyword
  maxRetries: 3, // retry a page this many times on failure
  minDelay: 3000, // minimum ms wait between pages
  maxDelay: 7000, // maximum ms wait between pages

  // Set to true to do a second request to each product's detail page
  // to get accurate brand + material + colour etc.
  // This doubles your requests but gives perfect brand data.
  fetchProductDetails: false,

  // NEW: Smart brand enrichment — only fetches detail pages for ads
  // where the title-based brand extraction looks uncertain.
  // More efficient than fetchProductDetails (which fetches ALL ASINs).
  // Set to true to enable. fetchProductDetails takes priority if both true.
  smartBrandEnrichment: true,

  // Concurrency for smart brand enrichment — how many detail pages
  // to fetch in parallel. Keep low (2–3) to avoid blocks.
  enrichmentConcurrency: 3,

  outputDir: "./output",
  headless: true, // set false to watch the browser

  // Optional proxy — set to e.g. "http://user:pass@host:port" or null
  proxy: null,
};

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
// HEURISTIC: did title-based brand extraction look uncertain?
// Used by smartBrandEnrichment to decide which ASINs to re-fetch.
// ─────────────────────────────────────────────────────────────

function titleBrandLooksWeak(title, extractedBrand) {
  if (!extractedBrand || extractedBrand === "Unknown") return true;
  if (!title) return true;

  // If the extracted brand doesn't actually appear in the title,
  // the heuristic grabbed the wrong word (e.g. "Sports" from
  // "Sports Water Bottle 32oz" when real brand is "COKTIK")
  if (!title.toLowerCase().includes(extractedBrand.toLowerCase())) return true;

  // Generic words that are never real brand names
  const genericWords = [
    "sports",
    "water",
    "premium",
    "best",
    "new",
    "hot",
    "portable",
    "wireless",
    "electric",
    "digital",
    "smart",
    "professional",
    "travel",
    "outdoor",
    "heavy",
    "large",
    "small",
    "extra",
    "super",
    "ultra",
    "mini",
    "multi",
    "auto",
    "fast",
    "quick",
    "easy",
    "simple",
    "classic",
    "original",
    "natural",
    "pure",
    "fresh",
    "soft",
    "hard",
    "light",
    "heavy",
    "high",
    "low",
    "long",
    "short",
    "wide",
    "thin",
  ];
  if (genericWords.includes(extractedBrand.toLowerCase())) return true;

  return false;
}

// ─────────────────────────────────────────────────────────────
// PRODUCT DETAIL PAGE SCRAPER — FAST BRAND-ONLY VERSION
// Used by smartBrandEnrichment. Blocks all assets, only reads
// the brand from the structured HTML on the product page.
// ─────────────────────────────────────────────────────────────

async function fetchBrandFromDetailPage(context, asin) {
  const url = `https://www.amazon.com/dp/${asin}`;
  const page = await context.newPage();

  // Block everything except the main HTML document — we only need the DOM
  await page.route("**/*", (route) => {
    const type = route.request().resourceType();
    if (type === "document") return route.continue();
    route.abort();
  });

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });

    const brand = await page.evaluate(() => {
      // Method 1: #bylineInfo — "Brand: GDEIZY" or "Visit the GDEIZY Store"
      const byline = document.querySelector("#bylineInfo");
      if (byline) {
        const text = byline.textContent.trim();
        const m =
          text.match(/Brand:\s*(.+)/i) || text.match(/Visit the (.+?) Store/i);
        if (m) return m[1].trim();
      }

      // Method 2: product overview table (above-the-fold quick specs)
      // This is the table with Brand / Material / Color / Capacity rows
      const overviewRows = document.querySelectorAll(
        "#productOverview_feature_div tr, #poExpander tr",
      );
      for (const row of overviewRows) {
        const cells = row.querySelectorAll("td");
        if (cells.length >= 2) {
          const label = cells[0].textContent.trim().toLowerCase();
          if (label === "brand") {
            return cells[1].textContent.trim();
          }
        }
      }

      // Method 3: tech specs table (below-the-fold product details section)
      const techRows = document.querySelectorAll(
        "#productDetails_techSpec_section_1 tr, " +
          "#productDetails_techSpec_section_2 tr, " +
          "#detailBullets_feature_div li",
      );
      for (const row of techRows) {
        const th = row.querySelector("th");
        const td = row.querySelector("td");
        if (th && td) {
          const label = th.textContent.trim().toLowerCase();
          if (label === "brand") return td.textContent.trim();
        }
        // detailBullets format: <span>Brand:</span> <span>GDEIZY</span>
        const spans = row.querySelectorAll("span");
        if (spans.length >= 2) {
          const label = spans[0].textContent
            .trim()
            .replace(/:$/, "")
            .toLowerCase();
          if (label === "brand") return spans[1].textContent.trim();
        }
      }

      return null;
    });

    await page.close();
    return brand || null;
  } catch (err) {
    await page.close();
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// PRODUCT DETAIL PAGE SCRAPER — FULL VERSION
// Fetches brand + extra attributes from the individual product
// page. Only runs when CONFIG.fetchProductDetails = true.
// ─────────────────────────────────────────────────────────────

async function fetchProductDetails(context, asin) {
  const url = `https://www.amazon.com/dp/${asin}`;
  const page = await context.newPage();

  // Block images/fonts to make this fast
  await page.route("**/*", (route) => {
    const type = route.request().resourceType();
    if (["image", "font", "media", "stylesheet"].includes(type)) route.abort();
    else route.continue();
  });

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(1500);

    const details = await page.evaluate(() => {
      const result = {};

      // ── BRAND from byline ──────────────────────────────────
      const byline = document.querySelector("#bylineInfo");
      if (byline) {
        const text = byline.textContent.trim();
        const brandMatch =
          text.match(/Visit the (.+?) Store/i) ||
          text.match(/Brand:\s*(.+)/i) ||
          text.match(/by\s+(.+)/i);
        if (brandMatch) result.brand = brandMatch[1].trim();
      }

      // ── TECH SPECS TABLE ───────────────────────────────────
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
        const rows = table.querySelectorAll("tr");
        rows.forEach((row) => {
          const th = row.querySelector("th, .prodDetSectionEntry");
          const td = row.querySelector("td, .prodDetAttrValue");
          if (th && td) {
            const key = th.textContent
              .trim()
              .replace(/\s+/g, " ")
              .replace(/:$/, "");
            const val = td.textContent.trim().replace(/\s+/g, " ");
            specsMap[key] = val;
          }
        });
      }

      // ── PRODUCT OVERVIEW bullets ───────────────────────────
      const overviewSel = "#productOverview_feature_div tr, #poExpander tr";
      document.querySelectorAll(overviewSel).forEach((row) => {
        const cells = row.querySelectorAll("td");
        if (cells.length >= 2) {
          const key = cells[0].textContent
            .trim()
            .replace(/\s+/g, " ")
            .replace(/:$/, "");
          const val = cells[1].textContent.trim().replace(/\s+/g, " ");
          specsMap[key] = val;
        }
      });

      const lookup = (keys) => {
        for (const k of keys) {
          for (const [tableKey, val] of Object.entries(specsMap)) {
            if (tableKey.toLowerCase().includes(k.toLowerCase())) return val;
          }
        }
        return null;
      };

      if (!result.brand) result.brand = lookup(["brand"]);
      result.material = lookup(["material"]);
      result.color = lookup(["color", "colour"]);
      result.capacity = lookup(["capacity", "volume", "fluid ounce"]);
      result.itemWeight = lookup(["item weight", "weight"]);
      result.dimensions = lookup(["dimension", "size"]);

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

// ─────────────────────────────────────────────────────────────
// SMART BRAND ENRICHMENT
// Only fetches detail pages for ASINs where title-based brand
// extraction looked uncertain. Much more efficient than fetching
// every single product page.
// ─────────────────────────────────────────────────────────────

async function enrichBrandsEfficiently(context, results) {
  // Step 1: identify rows with uncertain brand extraction
  const uncertainResults = results.filter((r) =>
    titleBrandLooksWeak(r.title, r.brand),
  );

  if (uncertainResults.length === 0) {
    log("✅", "All brands look confident — skipping enrichment");
    return results;
  }

  // Step 2: dedupe — only fetch each ASIN once even if it
  // appeared across multiple keywords
  const uniqueAsins = [...new Set(uncertainResults.map((r) => r.asin))];
  log(
    "🔬",
    `Smart enrichment: ${uncertainResults.length} uncertain rows → ${uniqueAsins.length} unique ASINs to fetch`,
  );

  const detailsMap = {};
  const CONCURRENCY = CONFIG.enrichmentConcurrency;

  // Step 3: fetch in small parallel batches
  for (let i = 0; i < uniqueAsins.length; i += CONCURRENCY) {
    const batch = uniqueAsins.slice(i, i + CONCURRENCY);

    const batchBrands = await Promise.all(
      batch.map((asin) => fetchBrandFromDetailPage(context, asin)),
    );

    batch.forEach((asin, idx) => {
      detailsMap[asin] = batchBrands[idx];
    });

    const done = Math.min(i + CONCURRENCY, uniqueAsins.length);
    log("⏳", `Enriched ${done}/${uniqueAsins.length} ASINs`);

    // Polite pause between batches
    if (i + CONCURRENCY < uniqueAsins.length) {
      await sleep(randomDelay(2000, 4000));
    }
  }

  // Step 4: merge brand data back into results
  // Only update rows where we actually got a better brand
  return results.map((r) => {
    const fetchedBrand = detailsMap[r.asin];
    if (fetchedBrand && titleBrandLooksWeak(r.title, r.brand)) {
      return {
        ...r,
        brand: fetchedBrand,
        brandSource: "detail_page",
      };
    }
    return {
      ...r,
      brandSource:
        r.brand && r.brand !== "Unknown" ? "title_heuristic" : "unknown",
    };
  });
}

// ─────────────────────────────────────────────────────────────
// OPTIONAL: ENRICH WITH FULL PRODUCT DETAIL PAGE DATA
// Visits each unique ASIN's product page to get accurate brand
// + material, color, capacity etc.
// Controlled by CONFIG.fetchProductDetails.
// ─────────────────────────────────────────────────────────────

async function enrichWithDetails(context, results) {
  log("🔬", `Enriching ${results.length} ads with product detail data...`);

  const uniqueAsins = [...new Set(results.map((r) => r.asin))];
  log("📦", `Unique ASINs to fetch: ${uniqueAsins.length}`);

  const detailsMap = {};
  for (const asin of uniqueAsins) {
    const details = await fetchProductDetails(context, asin);
    detailsMap[asin] = details;

    const wait = randomDelay(1500, 3500);
    log(
      "⏳",
      `Fetched ${asin} → brand: ${details.brand || "?"} | waiting ${(wait / 1000).toFixed(1)}s`,
    );
    await sleep(wait);
  }

  return results.map((r) => ({
    ...r,
    brand: detailsMap[r.asin]?.brand || r.brand,
    brandSource: detailsMap[r.asin]?.brand ? "detail_page" : "title_heuristic",
    material: detailsMap[r.asin]?.material || null,
    color: detailsMap[r.asin]?.color || null,
    capacity: detailsMap[r.asin]?.capacity || null,
    itemWeight: detailsMap[r.asin]?.itemWeight || null,
    dimensions: detailsMap[r.asin]?.dimensions || null,
  }));
}

// ─────────────────────────────────────────────────────────────
// SEARCH PAGE SCRAPER
// ─────────────────────────────────────────────────────────────

async function scrapePage(page, keyword, pageNum) {
  const url = `https://www.amazon.com/s?k=${encodeURIComponent(keyword)}&page=${pageNum}`;
  log("➡️", `Page ${pageNum}: ${url}`);

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });

  try {
    await page.waitForSelector('[data-component-type="s-search-result"]', {
      timeout: 20000,
    });
  } catch {
    throw new Error("No search results found — possible block or CAPTCHA");
  }

  // CAPTCHA check
  const isCaptcha = await page
    .locator("text=Enter the characters you see below")
    .isVisible()
    .catch(() => false);
  if (isCaptcha) throw new Error("CAPTCHA detected");

  // Scroll to trigger lazy loading of sponsored content
  for (let i = 0; i < 4; i++) {
    await page.mouse.wheel(0, 1200);
    await sleep(randomDelay(800, 1800));
  }
  await page.waitForTimeout(2500);

  const ads = await page.evaluate(
    ({ keyword, pageNum }) => {
      // ── TEXT HELPERS ───────────────────────────────────────

      function cleanText(text) {
        if (!text) return null;
        return text.replace(/\s+/g, " ").trim();
      }

      function cleanTitle(title) {
        if (!title) return null;
        let decoded = title;
        try {
          if (decoded.includes("+") && !decoded.includes(" ")) {
            decoded = decoded.replace(/\+/g, " ");
          }
          if (decoded.includes("%")) {
            decoded = decodeURIComponent(decoded.replace(/\+/g, " "));
          }
        } catch (_) {
          decoded = title.replace(/\+/g, " ");
        }
        return decoded
          .replace(/Sponsored\s*/gi, "")
          .replace(/Limited time deal\s*/gi, "")
          .replace(/Amazon'?s?\s+Choice\s*/gi, "")
          .replace(/Climate Pledge Friendly\s*/gi, "")
          .replace(/\s+/g, " ")
          .trim();
      }

      // ── PRIMARY DATA SOURCE: EMBEDDED JSON ────────────────

      function extractFromEmbeddedJson(card) {
        try {
          const trigger = card.querySelector(
            "[data-s-safe-ajax-modal-trigger]",
          );
          if (!trigger) return null;

          const rawJson = trigger.getAttribute(
            "data-s-safe-ajax-modal-trigger",
          );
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
              ? formatPrice(
                  creative.priceInfo.amount,
                  creative.priceInfo.currencyCode,
                )
              : null,
            adId: creative.adId || null,
            campaignId: creative.campaignId || null,
          };
        } catch (_) {
          return null;
        }
      }

      function formatPrice(amount, currencyCode) {
        if (amount == null) return null;
        const symbols = { USD: "$", INR: "₹", GBP: "£", EUR: "€" };
        const symbol = symbols[currencyCode] || currencyCode + " ";
        return `${symbol}${Number(amount).toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}`;
      }

      // ── ASIN EXTRACTION ────────────────────────────────────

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

      // ── TITLE EXTRACTION (DOM fallback) ───────────────────

      function extractTitle(card) {
        const h2link = card.querySelector("h2 a");
        if (h2link) {
          const ariaLabel = h2link.getAttribute("aria-label");
          if (ariaLabel) {
            return cleanTitle(ariaLabel.replace(/^Sponsored Ad - /, "").trim());
          }
        }
        const h2 = card.querySelector("h2");
        if (h2) {
          const text = cleanText(h2.textContent);
          if (text && text.length > 5) return cleanTitle(text);
        }
        return null;
      }

      // ── PRICE EXTRACTION (DOM fallback) ────────────────────

      function extractPrice(card) {
        const offscreen = card.querySelector(".a-price .a-offscreen");
        const text = cleanText(offscreen?.textContent);
        if (text && /[\d]/.test(text)) return text;

        const whole = cleanText(
          card.querySelector(".a-price-whole")?.textContent,
        );
        const fraction = cleanText(
          card.querySelector(".a-price-fraction")?.textContent,
        );
        if (whole) {
          return fraction
            ? `$${whole.replace(/\.$/, "")}.${fraction}`
            : `$${whole}`;
        }

        const raw = card.innerText || "";
        const match = raw.match(/([$₹£€]\s?\d{1,3}(?:,\d{3})*(?:\.\d{2})?)/);
        if (match) return match[1].replace(/\s/, "");

        return null;
      }

      // ── BRAND EXTRACTION ───────────────────────────────────

      const STOP_WORDS = new Set([
        "for",
        "with",
        "wireless",
        "bluetooth",
        "speaker",
        "speakers",
        "headphones",
        "earbuds",
        "running",
        "shoes",
        "mens",
        "womens",
        "men",
        "women",
        "portable",
        "the",
        "a",
        "an",
        "new",
        "best",
        "top",
        "premium",
        "pro",
        "ultra",
        "mini",
        "max",
        "plus",
        "smart",
        "digital",
        "electric",
        "automatic",
        "manual",
        "professional",
        "original",
        "insulated",
        "stainless",
        "steel",
        "travel",
        "coffee",
        "mug",
        "tumbler",
        "double",
        "wall",
        "vacuum",
        "pack",
        "set",
        "case",
        "slip",
        "on",
        "lightweight",
        "breathable",
        "non",
        "fashion",
        "casual",
        "comfortable",
        "athletic",
        "sneakers",
        "computer",
        "wired",
        "usb",
        "powered",
        "rgb",
        "volume",
        "waterproof",
        "outdoor",
        "party",
        "large",
        "stereo",
        "deep",
        "bass",
        "sports",
        "water",
        "bottle",
        "holder",
        "stand",
      ]);

      const INVALID_BRAND = [
        /bought/i,
        /past month/i,
        /limited/i,
        /deal/i,
        /amazon/i,
        /choice/i,
        /climate/i,
        /rating/i,
        /stars/i,
        /delivery/i,
        /prime/i,
        /\d+k\+/i,
        /[$₹£€]/,
        /^\d+$/,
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
          if (!clean || clean.length < 1) break;
          const lower = clean.toLowerCase();

          if (/^\d/.test(clean)) break;
          if (STOP_WORDS.has(lower)) break;
          if (
            brandParts.length === 0 &&
            /^(portable|wired|wireless)/i.test(clean)
          )
            break;

          brandParts.push(clean);

          if (brandParts.length === 1) {
            const next = words[brandParts.length];
            if (!next) break;
            const nextClean = next.replace(/[^a-zA-Z0-9]/g, "");
            const nextLower = nextClean.toLowerCase();
            const nextIsCapitalised =
              nextClean &&
              nextClean[0] === nextClean[0].toUpperCase() &&
              /[A-Z]/.test(nextClean[0]);
            if (
              !nextIsCapitalised ||
              STOP_WORDS.has(nextLower) ||
              /^\d/.test(nextClean)
            )
              break;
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
          } catch (_) {}
        }

        if (!slug) {
          const direct = href.match(/^\/([^/]+)\/dp\//);
          if (direct) {
            try {
              slug = decodeURIComponent(direct[1]);
            } catch (_) {
              slug = direct[1];
            }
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

      function isSponsored(card) {
        if (card.querySelector('[aria-label="Sponsored"]')) return true;
        if (card.querySelector(".puis-sponsored-label-text")) return true;
        if (card.querySelector(".s-sponsored-label-text")) return true;
        if (card.querySelector("[data-s-safe-ajax-modal-trigger]")) return true;
        const spans = card.querySelectorAll("span");
        for (const s of spans) {
          if (s.childElementCount === 0 && s.textContent.trim() === "Sponsored")
            return true;
        }
        return false;
      }

      // ── RATING & REVIEWS ───────────────────────────────────

      function extractRating(card) {
        const el = card.querySelector(".a-icon-alt");
        if (!el) return null;
        const text = cleanText(el.textContent);
        return text?.match(/^[\d.]+/)?.[0] || null;
      }

      function extractReviewCount(card) {
        const el = card.querySelector('[aria-label$=" ratings"] .a-size-mini');
        if (el)
          return cleanText(el.textContent)?.replace(/[()]/g, "").trim() || null;

        const underline = card.querySelector(".s-underline-text");
        if (underline) {
          const text = cleanText(underline.textContent)
            ?.replace(/[()]/g, "")
            .trim();
          if (text && /^\d[\d,]*$/.test(text)) return text;
        }
        return null;
      }

      // ── MAIN LOOP ──────────────────────────────────────────

      const results = [];
      const allCards = document.querySelectorAll(
        '[data-component-type="s-search-result"]',
      );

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

        const productUrl = `https://www.amazon.com/dp/${asin}`;

        const img = card.querySelector("img.s-image");
        const imageUrl = img?.getAttribute("src") || null;

        const boughtBadge = card.querySelector(
          ".a-size-base.a-color-secondary",
        );
        const boughtText = boughtBadge
          ? cleanText(boughtBadge.textContent)
          : null;
        const boughtMatch = boughtText?.match(
          /([\d,]+\+?\s*(?:K\+)?)\s+bought/i,
        );
        const monthlyBought = boughtMatch ? boughtMatch[1] : null;

        results.push({
          keyword,
          page: pageNum,
          position: index + 1,
          asin,
          brand,
          title,
          price,
          rating,
          reviewCount,
          monthlyBought,
          imageUrl,
          productUrl,
          adId: fromJson?.adId || null,
          campaignId: fromJson?.campaignId || null,
          dataSource: fromJson ? "embedded_json" : "dom_scrape",
          brandSource: "title_heuristic", // may be updated by enrichment later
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

    const fromJson = data.filter(
      (d) => d.dataSource === "embedded_json",
    ).length;
    log(
      "✅",
      `Found ${data.length} ads (${fromJson} via JSON, ${data.length - fromJson} via DOM)`,
    );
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
// SAVE RESULTS
// ─────────────────────────────────────────────────────────────

async function saveResults(results) {
  ensureOutputDir();
  const timestamp = Date.now();

  const jsonFile = path.join(
    CONFIG.outputDir,
    `amazon_com_ads_${timestamp}.json`,
  );
  fs.writeFileSync(jsonFile, JSON.stringify(results, null, 2));

  const hasDetails = results.some((r) => r.material);
  const csvColumns = [
    { id: "keyword", title: "Keyword" },
    { id: "page", title: "Page" },
    { id: "position", title: "Position" },
    { id: "asin", title: "ASIN" },
    { id: "brand", title: "Brand" },
    { id: "brandSource", title: "Brand Source" },
    { id: "title", title: "Title" },
    { id: "price", title: "Price" },
    { id: "rating", title: "Rating" },
    { id: "reviewCount", title: "Reviews" },
    { id: "monthlyBought", title: "Bought/Month" },
    ...(hasDetails
      ? [
          { id: "material", title: "Material" },
          { id: "color", title: "Color" },
          { id: "capacity", title: "Capacity" },
          { id: "itemWeight", title: "Item Weight" },
          { id: "dimensions", title: "Dimensions" },
        ]
      : []),
    { id: "productUrl", title: "Product URL" },
    { id: "adId", title: "Ad ID" },
    { id: "campaignId", title: "Campaign ID" },
    { id: "dataSource", title: "Data Source" },
    { id: "timestamp", title: "Timestamp" },
  ];

  const csvFile = path.join(
    CONFIG.outputDir,
    `amazon_com_ads_${timestamp}.csv`,
  );
  const csvWriter = createObjectCsvWriter({
    path: csvFile,
    header: csvColumns,
  });
  await csvWriter.writeRecords(results);

  return { jsonFile, csvFile };
}

// ─────────────────────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────────────────────

async function main() {
  const keywords = loadKeywords();
  log(
    "🚀",
    `Starting amazon.com scrape: ${keywords.length} keywords × ${CONFIG.pagesPerKeyword} pages`,
  );
  ensureOutputDir();

  const browser = await chromium.launch({
    headless: CONFIG.headless,
    slowMo: 50,
    args: [
      "--no-sandbox",
      "--disable-blink-features=AutomationControlled",
      "--disable-web-security",
    ],
  });

  let allResults = [];

  for (const keyword of keywords) {
    log("🔎", `─── Keyword: "${keyword}" ───`);

    const context = await browser.newContext({
      viewport: { width: 1366, height: 768 },
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      locale: "en-US",
      ...(CONFIG.proxy ? { proxy: { server: CONFIG.proxy } } : {}),
    });

    await context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });

    for (let pageNum = 1; pageNum <= CONFIG.pagesPerKeyword; pageNum++) {
      const ads = await scrapeWithRetry(context, keyword, pageNum);
      allResults.push(...ads);

      if (pageNum < CONFIG.pagesPerKeyword) {
        const wait = randomDelay();
        log(
          "⏳",
          `Waiting ${(wait / 1000).toFixed(1)}s before page ${pageNum + 1}`,
        );
        await sleep(wait);
      }
    }

    // ── ENRICHMENT: choose mode based on config ─────────────
    //
    // fetchProductDetails = true  → fetch ALL ASINs, get full specs
    // smartBrandEnrichment = true → fetch only uncertain ASINs, brand only
    // both false                  → use title heuristic only (fastest)

    if (CONFIG.fetchProductDetails) {
      // Full enrichment: brand + material + color + capacity etc.
      const keywordResults = allResults.filter((r) => r.keyword === keyword);
      const enriched = await enrichWithDetails(context, keywordResults);
      allResults = [
        ...allResults.filter((r) => r.keyword !== keyword),
        ...enriched,
      ];
    } else if (CONFIG.smartBrandEnrichment) {
      // Smart enrichment: brand only, only for uncertain rows
      const keywordResults = allResults.filter((r) => r.keyword === keyword);
      const enriched = await enrichBrandsEfficiently(context, keywordResults);
      allResults = [
        ...allResults.filter((r) => r.keyword !== keyword),
        ...enriched,
      ];
    }

    await context.close();
    saveCheckpoint(allResults);

    const wait = randomDelay(5000, 10000);
    log("⏳", `Waiting ${(wait / 1000).toFixed(1)}s before next keyword`);
    await sleep(wait);
  }

  // ── DEDUPLICATE ────────────────────────────────────────────
  const before = allResults.length;
  allResults = dedupeAds(allResults);
  log("🧹", `Deduped: ${before} → ${allResults.length} ads`);

  // ── SAVE ───────────────────────────────────────────────────
  const { jsonFile, csvFile } = await saveResults(allResults);

  // ── STATS ──────────────────────────────────────────────────
  const total = allResults.length;
  const withPrice = allResults.filter((r) => r.price).length;
  const withBrand = allResults.filter(
    (r) => r.brand && r.brand !== "Unknown",
  ).length;
  const fromDetailPage = allResults.filter(
    (r) => r.brandSource === "detail_page",
  ).length;
  const fromHeuristic = allResults.filter(
    (r) => r.brandSource === "title_heuristic",
  ).length;
  const fromJson = allResults.filter(
    (r) => r.dataSource === "embedded_json",
  ).length;

  console.log("\n══════════════════════════════════════════");
  console.log("  SCRAPE COMPLETE — amazon.com");
  console.log("══════════════════════════════════════════");
  console.log(`  Total ads         : ${total}`);
  console.log(`  Has price         : ${withPrice} (${pct(withPrice, total)}%)`);
  console.log(`  Has brand         : ${withBrand} (${pct(withBrand, total)}%)`);
  console.log(
    `  Brand via detail  : ${fromDetailPage} (${pct(fromDetailPage, total)}%)`,
  );
  console.log(
    `  Brand via title   : ${fromHeuristic} (${pct(fromHeuristic, total)}%)`,
  );
  console.log(`  Data from JSON    : ${fromJson}  (${pct(fromJson, total)}%)`);
  console.log(`  JSON output       : ${jsonFile}`);
  console.log(`  CSV output        : ${csvFile}`);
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
