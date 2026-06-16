const { chromium } = require("playwright-extra")
const stealth = require("puppeteer-extra-plugin-stealth")
const { createObjectCsvWriter } = require("csv-writer")
const path = require("path")
const fs = require("fs")

chromium.use(stealth())

const CONFIG = {
    keywords: ["speakers"], // this is backup
    headless: false,  // is this is set to false then the browser pops up to show the process
    proxy: null,
    outputDir: "./output",
    keywordList: "./keywords.txt"
}

const USER_AGENTS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
];

const rawCsvColumns = [
    { id: "asin", title: "ASIN" },
    { id: "keyword", title: "Keyword" },
    { id: "title", title: "Title" },
    { id: "brand", title: "Brand" },
    { id: "position", title: "Position" },
    { id: "productUrl", title: "Product URL" },
    { id: "timestamp", title: "Timestamp" },
    // { id: "page", title: "Page" },
    // { id: "rating", title: "Rating" },
    // { id: "adId", title: "Ad ID" },
    // { id: "campaignId", title: "Campaign ID" },
    // { id: "dataSource", title: "Data Source" },
];

const analyticsCsvColumns = [
    { id: "brand", title: "BRAND" },
    { id: "appearance", title: "APPEARANCE" },
    { id: "keyword_targetted", title: "KEYWORDS TARGETTED" },
    { id: "avg_position", title: "AVERAGE POSITION" },
    { id: "best_position", title: "BEST POSITION" },
    { id: "unique_asins", title: "UNIQUE ASIN" },

];

function loadKeywords() {
    const filePath = CONFIG.keywordList
    if (fs.existsSync(filePath)) {
        return fs.readFileSync(filePath, "utf-8")
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
    }
    return CONFIG.keywords
}

function randomUA() {
    return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

function dedupeAds(ads) {
    const seen = new Set();
    return ads.filter((ad) => {
        if (seen.has(ad.asin)) return false;
        seen.add(ad.asin);
        return true;
    });
}

function randomDelay(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms) {
    return new Promise((res) => setTimeout(res, ms));
}

function ensureOutputDir() {
    if (!fs.existsSync(CONFIG.outputDir)) {
        fs.mkdirSync(CONFIG.outputDir, { recursive: true })
    }
}

function aggregateBrands(ads) {
    const brandMap = {}

    for (const ad of ads) {
        if (!brandMap[ad.brand]) {
            brandMap[ad.brand] = {
                appearance: 0,
                keywords: new Set(),
                asin: new Set(),
                positions: []
            }
        }
        brandMap[ad.brand].appearance++
        brandMap[ad.brand].keywords.add(ad.keyword)
        brandMap[ad.brand].asin.add(ad.asin)
        brandMap[ad.brand].positions.push(ad.position)
    }

    return Object.entries(brandMap).map(([brandName, b]) => ({
        brand: brandName,
        appearance: b.appearance,
        keyword_targetted: b.keywords.size,
        avg_position: b.positions.reduce((sum, p) => sum + p, 0) / b.positions.length,
        best_position: Math.min(...b.positions),
        unique_asins: b.asin.size
    }))
        .sort((a, b) => b.appearance - a.appearance)
}

async function main() {
    const browser = await chromium.launch({
        headless: CONFIG.headless
    })

    const allAds = []
    const keywords = loadKeywords()
    for (const keyword of keywords) {
        console.log("Scrapping keyword:", keyword)

        const context = await browser.newContext({ //this is like whem you choose a profile on chrome
            viewport: { width: 1366, height: 768 },
            locale: "en-US",
            userAgent: randomUA(),
        })

        const page = await context.newPage()
        const url = `https://www.amazon.in/s?k=${encodeURIComponent(keyword)}`;

        console.log(`opening search page url: ${url}`)

        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
        await page.waitForTimeout(3000)
        await page.waitForSelector('[data-component-type="s-search-result"]', {
            timeout: 20000,
        });
        // scroll down to trigger lazy loaded content
        for (let i = 0; i < 4; i++) {
            await page.mouse.wheel(0, 1200)
            await page.waitForTimeout(1000)
        }
        // gets all sponsored ads
        const ads = await page.evaluate(() => {  //everything inside this runs on the browser even the consoles
            const allCards = document.querySelectorAll('[data-component-type="s-search-result"]');
            let results = []

            allCards.forEach((card, index) => {
                const isSponsored =
                    card.querySelector('.puis-sponsored-label-text') ||
                    card.querySelector('.s-sponsored-label-text') ||
                    card.querySelector('[aria-label="Sponsored"]') ||
                    card.querySelector('[data-s-safe-ajax-modal-trigger]');

                if (!isSponsored) return;

                const asin = card.getAttribute('data-asin')
                if (!asin) return

                const titleEl = card.querySelector('h2 span');
                const title = titleEl?.innerText || null;
                if (!title) return;

                results.push({
                    asin,
                    title,
                    position: index + 1
                })
            });

            return results
        })
        // gets the brands of the extracted ads
        const formattedAds = []
        for (const ad of ads) {
            console.log(`Fetching brand for ${ad.asin}...`)
            const productPage = await context.newPage()
            const productPageUrl = `https://www.amazon.in/dp/${encodeURIComponent(ad.asin)}`;
            await productPage.goto(productPageUrl, { waitUntil: "domcontentloaded", timeout: 60000 })
            for (let i = 0; i < 4; i++) {
                await productPage.mouse.wheel(0, 1200)
                await productPage.waitForTimeout(1000)
            }
            const brand = await productPage.evaluate(() => {
                const rows = document.querySelectorAll("tr")

                for (const row of rows) {
                    const header = row.querySelector(".prodDetSectionEntry")
                    const data = row.querySelector(".prodDetAttrValue")

                    if (!header || !data) continue
                    if (header.textContent.trim() != "Brand Name" && header.textContent.trim() != "Brand") continue
                    return data.textContent.trim()
                }
            })
            console.log(brand)
            await productPage.close()
            if (brand && brand.toLowerCase().includes("amazon")) continue
            formattedAds.push({
                ...ad,
                brand: brand || "Unknown",
                productUrl: productPageUrl,
                keyword: keyword,
                timestamp: new Date().toISOString(),
            })
            await sleep(randomDelay(4000, 6000)) //potentially update to 8000, 15000 if were flagged as bots
        }

        console.log(`Found ${formattedAds.length} ads for "${keyword}"`);
        allAds.push(...formattedAds);

        // close context after each keyword so we can restart fresh
        await context.close();

        // wait between keywords so we don't look like a bot
        await sleep(randomDelay(4000, 6000))
    }

    ensureOutputDir()
    const dedupedAds = dedupeAds(allAds);
    const aggregatedData = aggregateBrands(allAds)
    console.log(`Deduped: ${allAds.length} → ${dedupedAds.length} ads`);

    const rawCsvFile = path.join(CONFIG.outputDir, `output_raw_${Date.now()}.csv`);
    const rawCsvWriter = createObjectCsvWriter({ path: rawCsvFile, header: rawCsvColumns })
    await rawCsvWriter.writeRecords(dedupedAds)
    console.log("Raw data saved to csv file.")

    const analyticsCsvFile = path.join(CONFIG.outputDir, `output_analytics_${Date.now()}.csv`);
    const analyticsCsvWriter = createObjectCsvWriter({ path: analyticsCsvFile, header: analyticsCsvColumns })
    await analyticsCsvWriter.writeRecords(aggregatedData)
    console.log("Analytic data saved to csv file.")

    // fs.writeFileSync('output.json', JSON.stringify(allAds, null, 2));
    // console.log(`Saved ${allAds.length} ads to output.json`);

    await browser.close()
}

main()