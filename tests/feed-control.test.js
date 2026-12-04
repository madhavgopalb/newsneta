const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..");

test("paused feeds stop before external ingestion", async () => {
  const ingestion = require(path.join(root, "netlify/lib/ingest-news-core.js"));
  const queries = [];
  const client = {
    async query(input) {
      const text = typeof input === "string" ? input : input.text;
      queries.push(text);
      if (/pg_try_advisory_xact_lock/.test(text)) return { rows: [{ acquired: true }] };
      if (/FROM feed_control/.test(text)) return { rows: [{ enabled: false }] };
      return { rows: [] };
    },
    release() {}
  };
  const response = await ingestion.handler(() => ({ pool: { connect: async () => client } }), ["latest"]);
  const payload = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.equal(payload.status, "paused");
  assert.equal(payload.reason, "feed-ingestion-disabled");
  assert.equal(queries.some(query => /INSERT INTO ingestion_runs/.test(query)), false);
});

test("paused feeds also block browser force-refresh provider calls", async () => {
  const news = require(path.join(root, "netlify/lib/news-core.js"))._test;
  const enabled = await news.feedRefreshAllowed(() => ({ pool: { query: async () => ({ rows: [{ enabled: false }] }) } }));
  assert.equal(enabled, false);
});

test("listing payload omits full bodies while article detail preserves availability", () => {
  const news = require(path.join(root, "netlify/lib/news-core.js"))._test;
  const listing = news.listingArticle({ id: "one", body: "full body", fullArticle: "full body", contentStatus: "newsroom_full_text", summary: "summary" });
  assert.equal(listing.body, undefined);
  assert.equal(listing.fullArticle, undefined);
  assert.equal(listing.hasFullArticle, true);
  assert.equal(listing.summary, "summary");
});

test("feed control is Admin-only, transactional and audited", async () => {
  const source = fs.readFileSync(path.join(root, "netlify/functions/feed-control.mjs"), "utf8");
  const migration = fs.readFileSync(path.join(root, "netlify/database/migrations/20261204100000_feed_control/migration.sql"), "utf8");
  assert.match(source, /user\?\.role !== "admin"/);
  assert.match(source, /await client\.query\("BEGIN"\)/);
  assert.match(source, /INSERT INTO feed_control_audit/);
  assert.match(source, /await client\.query\("COMMIT"\)/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS feed_control/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS feed_control_audit/);
});

test("service worker never caches feed control or authenticated edition responses", () => {
  const sw = fs.readFileSync(path.join(root, "sw.js"), "utf8");
  assert.match(sw, /"\/feed-control"/);
  assert.match(sw, /"\/refresh-news"/);
  assert.match(sw, /editions.*request\.headers\.has\("authorization"\)/s);
  assert.match(sw, /fetch\(request, \{ cache: "no-store" \}\)/);
});

test("feed status reports the next five-minute schedule", async () => {
  const module = await import(pathToFileURL(path.join(root, "netlify/functions/feed-control.mjs")));
  assert.equal(module.nextFiveMinuteRun(new Date("2026-12-04T10:02:41.000Z")), "2026-12-04T10:05:00.000Z");
});

test("General and Devotional are accepted by manual and scheduled ingestion", async () => {
  const refresh = await import(pathToFileURL(path.join(root, "netlify/functions/refresh-news.mjs")));
  assert.deepEqual(refresh.normalizeCategories(["general", "devotional"]), ["general", "devotional"]);
  const newsCore = fs.readFileSync(path.join(root, "netlify/lib/news-core.js"), "utf8");
  const ingestion = fs.readFileSync(path.join(root, "netlify/lib/ingest-news-core.js"), "utf8");
  assert.match(newsCore, /general: googleNewsUrl/);
  assert.match(newsCore, /devotional: googleNewsUrl/);
  assert.match(ingestion, /"general"/);
  assert.match(ingestion, /"devotional"/);
});
