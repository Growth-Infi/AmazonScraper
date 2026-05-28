# Amazon Sponsored Ad Scraper

A Node.js scraper that extracts sponsored product listings from Amazon.com search results. It captures ASIN, brand, title, price, ratings, review count, ad ID, campaign ID, and more — exported as both JSON and CSV.

---

## Requirements

- **Node.js** 18 or higher
- **npm** (comes with Node.js)

---

## Installation

```bash
npm install playwright csv-writer
npx playwright install chromium
```

---

## Setup

Provide keywords using one of two methods:

**Option A — keywords.txt (recommended)**

Create a `keywords.txt` file in the project root, one keyword per line:

```
bluetooth speaker
running shoes
coffee mug
```

**Option B — Edit the config directly**

Open the script and add keywords to the `CONFIG.keywords` array at the top.

---

## Running

```bash
node scraper.js
```

Output is saved automatically to `./output/` (created if it doesn't exist).

---

## Output

Each run produces two timestamped files in `./output/`:

| File                              | Description                            |
| --------------------------------- | -------------------------------------- |
| `amazon_com_ads_<timestamp>.json` | Full structured data                   |
| `amazon_com_ads_<timestamp>.csv`  | Spreadsheet-friendly format            |
| `checkpoint.json`                 | Auto-saved progress after each keyword |

---

## Configuration

Edit the `CONFIG` object at the top of the script:

| Option                  | Default         | Description                                                                            |
| ----------------------- | --------------- | -------------------------------------------------------------------------------------- |
| `pagesPerKeyword`       | `3`             | Search result pages to scrape per keyword                                              |
| `fetchProductDetails`   | `false`         | Visit each product page for accurate brand/material/colour data. Doubles request count |
| `headless`              | `true`          | Set to `false` to watch the browser run                                                |
| `proxy`                 | `null`          | Set to `"http://user:pass@host:port"` if needed                                        |
| `minDelay` / `maxDelay` | `3000` / `7000` | Random delay range (ms) between pages                                                  |
| `maxRetries`            | `3`             | Retry attempts per page on failure                                                     |

---

## How the Code Works

### Keyword loading

Keywords are read from `keywords.txt` if it exists, otherwise falls back to `CONFIG.keywords`.

### Browser automation

Uses **Playwright** with a Chromium browser. Each keyword gets its own browser context with a realistic Windows/Chrome user agent. Images, fonts, and media are blocked to speed up requests.

### Data extraction — two strategies

**1. Embedded JSON (primary)**
Every sponsored card on Amazon contains a hidden feedback link with a `pl=` URL parameter. This parameter is a URL-encoded JSON blob injected by Amazon's own ad system. It contains the ASIN, title, price, ad ID, and campaign ID in structured form — more reliable than scraping the DOM.

**2. DOM scraping (fallback)**
If the JSON approach fails, the scraper reads directly from the HTML: product title from `h2`, price from `.a-price .a-offscreen`, ASIN from `data-asin`, etc.

### Brand detection

Brand is extracted in priority order:

1. First capitalised word(s) from the product title (stops at numbers and stop words)
2. First segment of the URL slug (`/Brand-Name/dp/ASIN`)
3. DOM selectors like `[data-cy="brand-name"]`

If `fetchProductDetails` is enabled, it visits each product's `/dp/ASIN` page and reads the brand from the `#bylineInfo` element — more accurate but slower.

### Sponsored detection

A card is marked sponsored if it has a `[data-s-safe-ajax-modal-trigger]` attribute, a `.puis-sponsored-label-text` element, an `[aria-label="Sponsored"]` label, or a span with exactly the text "Sponsored".

### Retry and checkpointing

Failed pages are retried up to `maxRetries` times with a random delay. Progress is saved to `checkpoint.json` after every keyword so a crash doesn't lose all data.

### Deduplication

Results are deduplicated on `keyword + ASIN + page` before saving.

---

## Notes

- The scraper includes basic anti-detection measures (no-sandbox, disabling the webdriver flag, random delays) but is not guaranteed to bypass all bot detection.
- If you see a CAPTCHA error in the logs, increase `minDelay`/`maxDelay` or use a proxy.
