const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const auth = require("../netlify/lib/cms-auth");

const env = {
  CMS_REPORTER_EMAIL: "reporter@example.test",
  CMS_REPORTER_PASSWORD: "reporter-secret"
};

test("CMS credentials are verified by role without exposing passwords to the browser", () => {
  assert.deepEqual(auth.authenticateCredentials("reporter@example.test", "reporter-secret", "reporter", env), {
    id: "reporter@example.test", email: "reporter@example.test", role: "reporter"
  });
  assert.equal(auth.authenticateCredentials("reporter@example.test", "wrong", "reporter", env), null);
  assert.equal(auth.authenticateCredentials("reporter@example.test", "reporter-secret", "admin", env), null);
});

test("CMS sessions are signed, expire, and reject tampering", () => {
  const now = Date.UTC(2026, 9, 14, 6);
  const token = auth.signSession({ id: "reporter@example.test", role: "reporter" }, "test-session-secret", now);
  assert.equal(auth.verifySession(token, "test-session-secret", now + 1000).role, "reporter");
  assert.equal(auth.verifySession(`${token}x`, "test-session-secret", now + 1000), null);
  assert.equal(auth.verifySession(token, "test-session-secret", now + 9 * 60 * 60 * 1000), null);
});

test("editorial role transitions enforce reporter review and admin publication", () => {
  assert.equal(auth.transitionAllowed("reporter", "draft", "submitted"), true);
  assert.equal(auth.transitionAllowed("reporter", "draft", "published"), false);
  assert.equal(auth.transitionAllowed("reviewer", "submitted", "reviewer_approved"), true);
  assert.equal(auth.transitionAllowed("admin", "reviewer_approved", "published"), true);
  assert.equal(auth.transitionAllowed("reviewer", "submitted", "published"), false);
});

test("service worker never stores authenticated CMS responses", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "sw.js"), "utf8");
  const cmsBranch = source.slice(source.indexOf('const privateFunction = ["/cms"'), source.indexOf('request.url.includes("/.netlify/functions/news")'));
  assert.match(cmsBranch, /"\/cms"/);
  assert.match(cmsBranch, /fetch\(request, \{ cache: "no-store" \}\)/);
  assert.doesNotMatch(cmsBranch, /cache\.put/);
});

test("public news API exposes canonical content revision and CMS media", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "netlify", "lib", "news-core.js"), "utf8");
  assert.match(source, /content_revision, content_status, image_alt, author_id,\s+full_content_review_required, full_content_review_reason FROM articles/);
  assert.match(source, /fullArticle: row\.content_status === "brief" \? "" : \(row\.body \|\| ""\)/);
  assert.match(source, /sourceUrl: row\.source_url \|\| null/);
  assert.match(source, /approvedPersistedImage\(row\)/);
});

test("CMS articles are stored as complete newsroom content", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "netlify", "functions", "cms.mjs"), "utf8");
  assert.match(source, /'newsroom_full_text'/);
  assert.match(source, /content_status='newsroom_full_text'/);
});

test("scheduled ingestion never recycles CMS articles into feed briefs", () => {
  const news = fs.readFileSync(path.join(__dirname, "..", "netlify", "lib", "news-core.js"), "utf8");
  assert.match(news, /ingestionMode \? licensedItems\.map\(publicMediaItem\) : mergeCanonicalArticles\(licensedItems\.map\(publicMediaItem\), persisted\)/);
  assert.match(news, /items: ingestionMode \? \[\] : persisted/);
  assert.match(news, /ingestionMode \? items\.map\(publicMediaItem\) : mergeCanonicalArticles\(items\.map\(publicMediaItem\), persisted\)/);
  assert.match(news, /if \(!ingestionMode && persisted\.length\)/);
  assert.match(news, /CASE WHEN id::text=\$1 THEN 0 ELSE 1 END/);
});

test("approved CMS uploads remain visible in local preview and production", () => {
  const news = fs.readFileSync(path.join(__dirname, "..", "netlify", "lib", "news-core.js"), "utf8");
  assert.match(news, /function trustedCmsMediaUrl/);
  assert.match(news, /\["localhost", "127\.0\.0\.1"\]/);
  assert.match(news, /return trustedCmsMediaUrl\(candidate\) \? candidate : null/);
});

test("CMS login accepts articles without optional media", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const backend = fs.readFileSync(path.join(__dirname, "..", "netlify", "functions", "cms.mjs"), "utf8");
  const start = source.indexOf("function cmsArticleDefaults");
  const defaults = source.slice(start, source.indexOf("cmsArticles = cmsArticles.map(cmsArticleDefaults)", start));
  assert.match(defaults, /imageUrl \? \[\{/);
  assert.match(defaults, /\}\] : \[\]\)/);
  assert.match(defaults, /media:normalizedMedia/);
  assert.doesNotMatch(defaults, /imageUrl\.match/);
  assert.match(backend, /featured \? JSON\.stringify\(\[featured\]\) : "\[\]"/);
  assert.match(backend, /featured \? JSON\.stringify\(featured\) : "\{\}"/);
});

test("failed CMS initialization clears partial login state", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const login = source.slice(source.indexOf('document.getElementById("loginForm")'), source.indexOf('document.getElementById("summarizeBtn")'));
  assert.match(login, /if\(!payload\.token \|\| !payload\.user\)/);
  assert.match(login, /sessionStorage\.removeItem\("newsneta-cms-token"\)/);
  assert.match(login, /currentCmsUser = null/);
});
