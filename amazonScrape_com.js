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
// PRODUCT DETAIL PAGE SCRAPER
// Fetches brand + extra attributes from the individual product
// page. Only runs when CONFIG.fetchProductDetails = true.
// ─────────────────────────────────────────────────────────────

/**
 * Visits https://www.amazon.com/dp/<ASIN> and pulls:
 *   - Brand (from #bylineInfo or the product details table)
 *   - Material, Colour, Capacity (from the tech specs table)
 *
 * WHY THIS IS RELIABLE:
 * The product detail page has a structured table (#productDetails_techSpec_section_1
 * or #productOverview_feature_div) with labelled rows. These are filled by
 * the brand themselves when they list the item, so they're accurate.
 */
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
      // "#bylineInfo" is the "Visit the TILUCK Store" / "Brand: TILUCK" link
      const byline = document.querySelector("#bylineInfo");
      if (byline) {
        const text = byline.textContent.trim();
        // Could be "Visit the TILUCK Store" or "Brand: TILUCK"
        const brandMatch =
          text.match(/Visit the (.+?) Store/i) ||
          text.match(/Brand:\s*(.+)/i) ||
          text.match(/by\s+(.+)/i);
        if (brandMatch) result.brand = brandMatch[1].trim();
      }

      // ── TECH SPECS TABLE ───────────────────────────────────
      // Amazon has 2–3 possible tables depending on category.
      // We scan all of them and grab key→value pairs.
      const tableSelectors = [
        "#productDetails_techSpec_section_1", // electronics
        "#productDetails_techSpec_section_2",
        "#productDetails_detailBullets_sections1", // general
        "#detailBullets_feature_div", // older layout
        "#prodDetails .prodDetTable", // some categories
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

      // ── PRODUCT OVERVIEW bullets (quick-glance feature boxes) ─
      // These are the coloured pills on the product page above the fold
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

      // Map known spec keys to our output fields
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
// SEARCH PAGE SCRAPER
// This is the main extraction logic that runs inside the browser
// ─────────────────────────────────────────────────────────────

async function scrapePage(page, keyword, pageNum) {
  // amazon.com uses the same URL structure as amazon.in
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

  // ── PAGE EVALUATION (runs inside the browser tab) ──────────
  // Everything inside page.evaluate() is executed in the browser's
  // JavaScript context, NOT in Node.js. You cannot access Node
  // variables directly — that's why keyword/pageNum are passed
  // as the second argument.
  const ads = await page.evaluate(
    ({ keyword, pageNum }) => {
      // ── TEXT HELPERS ───────────────────────────────────────

      function cleanText(text) {
        if (!text) return null;
        return text.replace(/\s+/g, " ").trim();
      }

      function cleanTitle(title) {
        if (!title) return null;
        // The embedded JSON title is sometimes URL-encoded:
        //   "Portable+Bluetooth+Speaker" → "Portable Bluetooth Speaker"
        // We try decoding it; if that throws (malformed URI) we use as-is.
        let decoded = title;
        try {
          // Replace + with space BEFORE decodeURIComponent so %2B stays as +
          // but literal + signs (used as space in query strings) become spaces
          if (decoded.includes("+") && !decoded.includes(" ")) {
            decoded = decoded.replace(/\+/g, " ");
          }
          // Decode any remaining %XX sequences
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
      //
      // Every sponsored card on amazon.com has a link like:
      //
      //   <span data-action="s-safe-ajax-modal-trigger"
      //         data-s-safe-ajax-modal-trigger='{"ajaxUrl":"/af/sp-loom/feedback-form?pl=..."}'>
      //
      // The `pl` value is a URL-encoded JSON string. Decoded it looks like:
      //
      //   {
      //     "adPlacementMetaData": { "searchTerms": "Y29mZmVlIG11Zw==", ... },
      //     "adCreativeMetaData": {
      //       "adCreativeDetails": [{
      //         "asin": "B0GC5FZRX3",
      //         "title": "TILUCK 20 oz Insulated...",
      //         "priceInfo": { "amount": 13.99, "currencyCode": "USD" },
      //         "adId": "A06867512OMB8EPCZ35GQ",
      //         "campaignId": "A09400671XS7SILIM7B4U"
      //       }]
      //     }
      //   }
      //
      // This is injected by Amazon's own ad system — very stable.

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

          // pl= contains a URL-encoded JSON blob
          const match = ajaxUrl.match(/[?&]pl=([^&]+)/);
          if (!match) return null;

          const decoded = decodeURIComponent(match[1]);
          const plData = JSON.parse(decoded);

          // adCreativeDetails is an array; grab first element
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
          return null; // JSON parse failure — fall through to DOM scraping
        }
      }

      function formatPrice(amount, currencyCode) {
        if (amount == null) return null;
        const symbols = { USD: "$", INR: "₹", GBP: "£", EUR: "€" };
        const symbol = symbols[currencyCode] || currencyCode + " ";
        // toLocaleString gives comma-separated thousands
        return `${symbol}${Number(amount).toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}`;
      }

      // ── ASIN EXTRACTION ────────────────────────────────────
      //
      // Three places to find the ASIN:
      //   1. data-asin on the card element itself (fastest)
      //   2. /dp/<ASIN> in the product URL
      //   3. dp%2F<ASIN> in the encoded sspa click URL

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
      //
      // h2 contains the product title on every Amazon search card.
      // The aria-label on the anchor inside h2 is even cleaner
      // because it doesn't include badge text (Sponsored, etc.)

      function extractTitle(card) {
        const h2link = card.querySelector("h2 a");
        if (h2link) {
          const ariaLabel = h2link.getAttribute("aria-label");
          if (ariaLabel) {
            // Strip the "Sponsored Ad - " prefix Amazon sometimes adds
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
      //
      // .a-price .a-offscreen holds the machine-readable price string
      // like "$13.99". The offscreen class means it's hidden visually
      // but present in the DOM for accessibility — perfect for scraping.

      function extractPrice(card) {
        // Best: screen-reader price element
        const offscreen = card.querySelector(".a-price .a-offscreen");
        const text = cleanText(offscreen?.textContent);
        if (text && /[\d]/.test(text)) return text;

        // Fallback: assemble from whole + fraction parts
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

        // Last resort: regex scan over visible text
        const raw = card.innerText || "";
        const match = raw.match(/([$₹£€]\s?\d{1,3}(?:,\d{3})*(?:\.\d{2})?)/);
        if (match) return match[1].replace(/\s/, "");

        return null;
      }

      // ── BRAND EXTRACTION (search page heuristic) ───────────
      //
      // PROBLEM: Amazon.com search results don't reliably show brand.
      // APPROACH: Extract from the URL slug.
      //
      // Example URL: /TILUCK-20-Insulated-Stainless-Tumbler/dp/B0GC5FZRX3
      //                ^^^^^^
      // The slug is the human-readable product name. The brand is
      // typically the first 1–2 capitalised words before a stop word
      // like "for", "with", "wireless", etc.
      //
      // This is imperfect (~70% accuracy). For 100% accuracy set
      // CONFIG.fetchProductDetails = true, which visits each product
      // page and reads the brand from the structured #bylineInfo element.

      // ── BRAND EXTRACTION ───────────────────────────────────
      //
      // THREE strategies in priority order:
      //
      // STRATEGY 1 — Extract from clean title (BEST for amazon.com)
      //   The JSON title is already decoded and accurate.
      //   Brand is almost always the first capitalised word(s) before
      //   a stop word or a number. Examples:
      //     "BassBloom Roar 3 Portable..." → "BassBloom"
      //     "TILUCK 20 oz Insulated..."    → "TILUCK"
      //     "Reebok Swiftstrike Running..." → "Reebok"
      //     "Feethit Mens Slip On..."       → "Feethit"
      //
      // STRATEGY 2 — URL slug (sspa URLs are double-encoded)
      //   The href is: url=%2FBrand-Name%2Fdp%2FASIN
      //   %2F is /, so after one decodeURIComponent: /Brand-Name/dp/ASIN
      //   We must handle both double-encoded and single-encoded forms.
      //
      // STRATEGY 3 — DOM selectors (byline, brand label)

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
        "shoes",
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
      ]);

      // Words that are definitely not a brand name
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
        // Split on spaces; walk forward collecting brand words
        // Stop when we hit: a stop word, a number, punctuation, or after 1-2 words
        const words = title.split(/\s+/);
        const brandParts = [];

        for (const word of words) {
          // Strip trailing punctuation for the check but keep original
          const clean = word.replace(/[^a-zA-Z0-9]/g, "");
          if (!clean || clean.length < 1) break;
          const lower = clean.toLowerCase();

          // Stop at numbers (20, 30W, 80W, etc.)
          if (/^\d/.test(clean)) break;
          // Stop at stop words
          if (STOP_WORDS.has(lower)) break;
          // Stop at generic descriptors even if capitalised
          if (
            brandParts.length === 0 &&
            /^(portable|wired|wireless)/i.test(clean)
          )
            break;

          brandParts.push(clean);

          // After 1st word: only continue if 2nd word looks like a brand suffix
          // (all-caps like "MG II", or compound brand like "BassBloom Roar")
          // We stop here for most normal brands (Feethit, YIER, Mishansha, etc.)
          if (brandParts.length === 1) {
            const next = words[brandParts.length];
            if (!next) break;
            const nextClean = next.replace(/[^a-zA-Z0-9]/g, "");
            const nextLower = nextClean.toLowerCase();
            // Continue only if next word is also capitalised AND not a stop word AND not a number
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
            // Cap at 2 words total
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

        // sspa click URL: url=%2FBrand-Name%2Fdp%2FASIN
        // After one decodeURIComponent, %2F → / giving /Brand-Name/dp/ASIN
        let slug = null;

        const sspaMatch = href.match(/[?&]url=([^&]+)/);
        if (sspaMatch) {
          try {
            const decoded = decodeURIComponent(sspaMatch[1]); // %2F → /
            const m = decoded.match(/^\/([^/]+)\/dp\//);
            if (m) slug = decodeURIComponent(m[1]); // decode slug itself
          } catch (_) {}
        }

        // Direct href: /Brand-Name/dp/ASIN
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
          brandFromTitle(title) || // Strategy 1: from decoded title (best)
          brandFromUrl(card) || // Strategy 2: from URL slug
          brandFromDom(card) || // Strategy 3: from DOM labels
          "Unknown"
        );
      }

      // ── SPONSORED DETECTION ────────────────────────────────
      //
      // A card is sponsored if ANY of these are true:
      //   1. Has a "Sponsored" aria-label element
      //   2. Has the .puis-sponsored-label-text class (amazon.com label)
      //   3. Has a data-s-safe-ajax-modal-trigger attr (feedback link
      //      only exists on sponsored cards)
      //   4. Contains a span with exactly the text "Sponsored"
      //
      // We check all 4 because Amazon A/B tests different markup.

      function isSponsored(card) {
        if (card.querySelector('[aria-label="Sponsored"]')) return true;
        if (card.querySelector(".puis-sponsored-label-text")) return true;
        if (card.querySelector(".s-sponsored-label-text")) return true;
        if (card.querySelector("[data-s-safe-ajax-modal-trigger]")) return true;
        // text scan — slower but catches edge cases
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
        // "4.6 out of 5 stars" → "4.6"
        return text?.match(/^[\d.]+/)?.[0] || null;
      }

      function extractReviewCount(card) {
        // aria-label="342 ratings" is the most reliable
        const el = card.querySelector('[aria-label$=" ratings"] .a-size-mini');
        if (el)
          return cleanText(el.textContent)?.replace(/[()]/g, "").trim() || null;

        // Fallback: underline text (the number link next to stars)
        const underline = card.querySelector(".s-underline-text");
        if (underline) {
          const text = cleanText(underline.textContent)
            ?.replace(/[()]/g, "")
            .trim();
          // Make sure it's a number
          if (text && /^\d[\d,]*$/.test(text)) return text;
        }
        return null;
      }

      // ── MAIN LOOP ──────────────────────────────────────────
      // Iterate every search result card, detect if sponsored,
      // extract all fields, push to results array.

      const results = [];
      const allCards = document.querySelectorAll(
        '[data-component-type="s-search-result"]',
      );

      allCards.forEach((card, index) => {
        if (!isSponsored(card)) return;

        const asin = extractAsin(card);
        if (!asin || asin.length < 5) return;

        // Try embedded JSON first — most accurate
        const fromJson = extractFromEmbeddedJson(card);

        const title = fromJson?.title || extractTitle(card);
        if (!title || title.length < 5) return;

        const price = fromJson?.price || extractPrice(card);
        const brand = extractBrand(title, card); // title-first strategy
        const rating = extractRating(card);
        const reviewCount = extractReviewCount(card);

        // Product URL — we build a clean canonical URL from the ASIN
        // This avoids the messy /sspa/click?... tracking URL
        const productUrl = `https://www.amazon.com/dp/${asin}`;

        // Image URL — blocked during scraping for speed, may be null
        const img = card.querySelector("img.s-image");
        const imageUrl = img?.getAttribute("src") || null;

        // "200+ bought in past month" badge text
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
          brand: brand,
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

  // Abort images/fonts/media — we don't need them and they slow things down.
  // NOTE: if you set fetchProductDetails=false and want imageUrls,
  // remove "image" from this list.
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
// OPTIONAL: ENRICH WITH PRODUCT DETAIL PAGE DATA
// Visits each unique ASIN's product page to get accurate brand.
// Controlled by CONFIG.fetchProductDetails.
// ─────────────────────────────────────────────────────────────

async function enrichWithDetails(context, results) {
  log("🔬", `Enriching ${results.length} ads with product detail data...`);

  // Only visit each ASIN once, even if it appeared in multiple searches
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

  // Merge detail data back into each result row
  return results.map((r) => ({
    ...r,
    brand: detailsMap[r.asin]?.brand || r.brand,
    material: detailsMap[r.asin]?.material || null,
    color: detailsMap[r.asin]?.color || null,
    capacity: detailsMap[r.asin]?.capacity || null,
    itemWeight: detailsMap[r.asin]?.itemWeight || null,
    dimensions: detailsMap[r.asin]?.dimensions || null,
  }));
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

  // Build CSV columns — include detail columns only if we fetched them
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
      // Mimic a real Chrome browser on Windows
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      locale: "en-US",
      ...(CONFIG.proxy ? { proxy: { server: CONFIG.proxy } } : {}),
    });

    // Hide Playwright's webdriver fingerprint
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

    // ── OPTIONALLY enrich with detail page data ─────────────
    // We do this per-keyword so we can checkpoint after each one.
    if (CONFIG.fetchProductDetails && allResults.length > 0) {
      const keywordResults = allResults.filter((r) => r.keyword === keyword);
      const enriched = await enrichWithDetails(context, keywordResults);
      // Replace the results for this keyword with enriched versions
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
    (r) => r.brand && r.brand !== "PENDING" && r.brand !== "Unknown",
  ).length;
  const fromJson = allResults.filter(
    (r) => r.dataSource === "embedded_json",
  ).length;

  console.log("\n══════════════════════════════════════════");
  console.log("  SCRAPE COMPLETE — amazon.com");
  console.log("══════════════════════════════════════════");
  console.log(`  Total ads      : ${total}`);
  console.log(`  Has price      : ${withPrice} (${pct(withPrice, total)}%)`);
  console.log(`  Has brand      : ${withBrand} (${pct(withBrand, total)}%)`);
  console.log(`  From JSON      : ${fromJson}  (${pct(fromJson, total)}%)`);
  console.log(`  JSON output    : ${jsonFile}`);
  console.log(`  CSV output     : ${csvFile}`);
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
