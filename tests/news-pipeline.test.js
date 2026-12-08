const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const news = require("../netlify/lib/news-core")._test;
const ingestion = require("../netlify/lib/ingest-news-core")._test;

test("category aliases preserve canonical feeds", () => {
  assert.equal(news.normalizeCategory("Andhra Pradesh"), "ap");
  assert.equal(news.normalizeCategory("TG"), "telangana");
  assert.equal(news.normalizeCategory("world"), "international");
  assert.equal(news.normalizeCategory("unknown"), "telangana");
});

test("business headlines do not get misclassified as bus transport", () => {
  assert.equal(news.imageSearchQuery("Business market update", "business", ""), "Indian stock market business");
  assert.equal(news.imageSearchQuery("City bus depot update", "telangana", ""), "public bus transport India");
});

test("fresh feed normalization removes duplicate article identities", () => {
  const now = new Date().toISOString();
  const items = [
    { title: "తెలంగాణలో తాజా పరీక్ష వార్తలు", link: "https://example.com/1", pubDate: now },
    { title: "తెలంగాణలో తాజా పరీక్ష వార్తలు", link: "https://example.com/2", pubDate: now },
    { title: "ఆంధ్రప్రదేశ్‌లో మరో తాజా కథనం", link: "https://example.com/3", pubDate: now }
  ];
  assert.equal(news.freshSorted(items).length, 2);
});

test("RSS item without associated media remains text-only", () => {
  const media = news.feedAssociatedMedia({ title: "తెలంగాణలో తాజా పరీక్ష వార్తలు" }, "telangana", "");
  assert.equal(media.url, null);
  assert.equal(media.imageType, "missing");
});

test("RSS media remains associated with the same article", () => {
  const url = "https://media.example.com/article-123.jpg";
  const media = news.feedAssociatedMedia({ title: "ఆంధ్రప్రదేశ్‌లో తాజా పరీక్ష వార్తలు", enclosure: { url } }, "ap", "");
  assert.equal(media.url, url);
  assert.equal(media.imageType, "event_candidate");
});

test("RSS stories without embedded media keep archive candidates pending editorial approval", async () => {
  const originalFetch = global.fetch;
  const previousPolicy = process.env.COMMONS_MEDIA_EDITOR_APPROVED;
  process.env.COMMONS_MEDIA_EDITOR_APPROVED = "false";
  global.fetch = async () => new Response(JSON.stringify({
    query: {
      pages: {
        1: {
          title: "File:Hyderabad traffic road.jpg",
          imageinfo: [{
            mime: "image/jpeg",
            thumburl: "https://upload.wikimedia.org/hyderabad-traffic.jpg",
            url: "https://upload.wikimedia.org/hyderabad-traffic-original.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Hyderabad_traffic_road.jpg",
            extmetadata: {
              LicenseShortName: { value: "CC BY-SA 4.0" },
              Artist: { value: "Test photographer" },
              ImageDescription: { value: "Hyderabad traffic road" }
            }
          }]
        }
      }
    }
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  try {
    const media = await news.articleImage({ title: "Hyderabad traffic road update" }, "telangana", "Hyderabad");
    assert.equal(media.url, "https://upload.wikimedia.org/hyderabad-traffic.jpg");
    assert.equal(media.imageType, "archive");
    assert.equal(media.label, "FILE PHOTO");
    assert.equal(media.requiresReview, true);
    assert.equal(media.approvalStatus, "pending");
    assert.ok(media.relevanceScore >= 80);
  } finally {
    global.fetch = originalFetch;
    if (previousPolicy === undefined) delete process.env.COMMONS_MEDIA_EDITOR_APPROVED;
    else process.env.COMMONS_MEDIA_EDITOR_APPROVED = previousPolicy;
  }
});

test("a global Commons policy cannot impersonate article-specific editorial approval", async () => {
  const originalFetch = global.fetch;
  const previousPolicy = process.env.COMMONS_MEDIA_EDITOR_APPROVED;
  process.env.COMMONS_MEDIA_EDITOR_APPROVED = "true";
  global.fetch = async () => new Response(JSON.stringify({
    query: {
      pages: {
        1: {
          title: "File:Hyderabad traffic road update.jpg",
          imageinfo: [{
            mime: "image/jpeg",
            thumburl: "https://upload.wikimedia.org/hyderabad-traffic-approved.jpg",
            url: "https://upload.wikimedia.org/hyderabad-traffic-approved-original.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Hyderabad_traffic_road_update.jpg",
            extmetadata: {
              LicenseShortName: { value: "CC BY-SA 4.0" },
              Artist: { value: "Test photographer" },
              ImageDescription: { value: "Hyderabad traffic road update" }
            }
          }]
        }
      }
    }
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  try {
    const media = await news.articleImage({ title: "Hyderabad traffic road update" }, "telangana", "Hyderabad");
    assert.equal(media.approvalStatus, "pending");
    assert.equal(media.rightsConfirmed, true);
    assert.equal(media.relevanceEvidence.humanConfirmed, false);
    assert.equal(media.label, "FILE PHOTO");
    assert.equal(media.requiresReview, true);
    assert.equal(news.editoriallyApprovedMedia(media), false);
  } finally {
    global.fetch = originalFetch;
    if (previousPolicy === undefined) delete process.env.COMMONS_MEDIA_EDITOR_APPROVED;
    else process.env.COMMONS_MEDIA_EDITOR_APPROVED = previousPolicy;
  }
});

test("migration quarantines legacy automated Commons approvals without deleting metadata", () => {
  const migration = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "../netlify/database/migrations/20261204103000_quarantine_automated_archive_media/migration.sql"),
    "utf8"
  );
  assert.match(migration, /approvalStatus.*pending/s);
  assert.match(migration, /requiresReview.*true/s);
  assert.match(migration, /humanConfirmed.*false/s);
  assert.match(migration, /NewsNeta editor approved the licensed Commons resolver/);
  assert.doesNotMatch(migration, /DELETE\s+FROM/i);
});

test("irrelevant archive matching falls back to no public image", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({
    query: {
      pages: {
        1: {
          title: "File:Scaly-breasted Munia in Hyderabad city India.jpg",
          imageinfo: [{
            mime: "image/jpeg",
            thumburl: "https://upload.wikimedia.org/hyderabad-bird.jpg",
            url: "https://upload.wikimedia.org/hyderabad-bird-original.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Hyderabad_bird.jpg",
            extmetadata: {
              LicenseShortName: { value: "CC BY-SA 4.0" },
              Artist: { value: "Test photographer" },
              ImageDescription: { value: "Wild bird in Hyderabad city India" }
            }
          }]
        }
      }
    }
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  try {
    const media = await news.articleImage({ title: "Hyderabad RTC bus route update" }, "telangana", "Hyderabad");
    assert.equal(media.url, null);
    assert.equal(media.imageType, "missing");
    assert.equal(media.requiresReview, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test("scheduled ingestion skips slow archive search and remains text-only", async () => {
  const originalFetch = global.fetch;
  let fetches = 0;
  global.fetch = async () => {
    fetches += 1;
    throw new Error("Archive search should be skipped during scheduled ingestion");
  };
  try {
    const media = await news.articleImage(
      { title: "Hyderabad RTC bus route update" },
      "telangana",
      "Hyderabad",
      0,
      { skipArchive: true }
    );
    assert.equal(fetches, 0);
    assert.equal(media.imageType, "missing");
    assert.equal(media.requiresReview, true);
    assert.equal(media.url, null);
  } finally {
    global.fetch = originalFetch;
  }
});

test("fresh news deduplicates canonical headline variants", () => {
  const now = new Date().toISOString();
  const items = news.freshSorted([
    { title: "తెలంగాణలో తాజా వార్త", link: "https://example.com/a", pubDate: now },
    { title: "తెలంగాణలో తాజా వార్త", link: "https://example.com/b", pubDate: now }
  ]);
  assert.equal(items.length, 1);
});

test("placeholder and logo image URLs are rejected", () => {
  assert.equal(news.trustedImageUrl("https://example.com/logo.png"), false);
  assert.equal(news.trustedImageUrl("https://example.com/placeholder.jpg"), false);
  assert.equal(news.trustedImageUrl("https://example.com/article.jpg"), true);
});

test("UUID-formatted GNews keys are normalized to the provider format", () => {
  assert.equal(
    news.normalizeGNewsApiKey("90d05b36-e8f0-41ae-9d4a-11b59b48c48d"),
    "90d05b36e8f041ae9d4a11b59b48c48d"
  );
  assert.equal(news.normalizeGNewsApiKey("0123456789abcdef0123456789abcdef"), "0123456789abcdef0123456789abcdef");
});

test("GNews article media remains blocked until provider rights policy is explicitly approved", () => {
  const previousRights = process.env.GNEWS_MEDIA_RIGHTS_CONFIRMED;
  const previousEditorial = process.env.GNEWS_MEDIA_EDITOR_APPROVED;
  delete process.env.GNEWS_MEDIA_RIGHTS_CONFIRMED;
  delete process.env.GNEWS_MEDIA_EDITOR_APPROVED;
  try {
    const media = news.gnewsArticleMedia({
      image: "https://media.example.com/exact-article.jpg",
      source: { name: "Example Publisher" }
    });
    assert.equal(media.approvalStatus, "pending");
    assert.equal(media.rightsConfirmed, false);
    assert.equal(media.requiresReview, true);
    assert.equal(news.editoriallyApprovedMedia(media), false);
  } finally {
    if (previousRights === undefined) delete process.env.GNEWS_MEDIA_RIGHTS_CONFIRMED;
    else process.env.GNEWS_MEDIA_RIGHTS_CONFIRMED = previousRights;
    if (previousEditorial === undefined) delete process.env.GNEWS_MEDIA_EDITOR_APPROVED;
    else process.env.GNEWS_MEDIA_EDITOR_APPROVED = previousEditorial;
  }
});

test("explicitly approved GNews provider media survives public serialization", () => {
  const previousRights = process.env.GNEWS_MEDIA_RIGHTS_CONFIRMED;
  const previousEditorial = process.env.GNEWS_MEDIA_EDITOR_APPROVED;
  process.env.GNEWS_MEDIA_RIGHTS_CONFIRMED = "true";
  process.env.GNEWS_MEDIA_EDITOR_APPROVED = "true";
  try {
    const media = news.gnewsArticleMedia({
      image: "https://media.example.com/exact-article.jpg",
      source: { name: "Example Publisher" }
    });
    assert.equal(media.approvalStatus, "approved");
    assert.equal(media.rightsConfirmed, true);
    assert.equal(media.relevanceEvidence.humanConfirmed, true);
    assert.equal(media.requiresReview, false);
    assert.equal(news.editoriallyApprovedMedia(media), true);
  } finally {
    if (previousRights === undefined) delete process.env.GNEWS_MEDIA_RIGHTS_CONFIRMED;
    else process.env.GNEWS_MEDIA_RIGHTS_CONFIRMED = previousRights;
    if (previousEditorial === undefined) delete process.env.GNEWS_MEDIA_EDITOR_APPROVED;
    else process.env.GNEWS_MEDIA_EDITOR_APPROVED = previousEditorial;
  }
});

test("legacy feed archive images are not returned as current article media", () => {
  const legacy = news.approvedPersistedImage({
    author_id: "feed:legacy",
    image_url: "https://upload.wikimedia.org/archive.jpg",
    featured_media: null
  });
  assert.equal(legacy, null);
  const approved = news.approvedPersistedImage({
    author_id: "feed:licensed",
    image_url: "https://publisher.example/story.jpg",
    featured_media: { url: "https://publisher.example/story.jpg", imageType: "event_candidate", relevanceScore: 88, requiresReview: false, approvalStatus: "approved", license: "Licensed syndication", rightsConfirmed: true, relevanceEvidence: { statement: "Exact publisher article image", humanConfirmed: true } }
  });
  assert.equal(approved, "https://publisher.example/story.jpg");
  const cmsApproved = news.approvedPersistedImage({
    author_id: "reporter-123",
    image_url: "https://newsneta.com/.netlify/functions/media?key=approved.jpg",
    featured_media: { url: "https://newsneta.com/.netlify/functions/media?key=approved.jpg", imageType: "cms_approved", relevanceScore: 100, approvalStatus: "approved", requiresReview: false, rightsConfirmed: true, relevanceEvidence: { statement: "Reporter uploaded for this article", humanConfirmed: true } }
  });
  assert.equal(cmsApproved, "https://newsneta.com/.netlify/functions/media?key=approved.jpg");
  assert.equal(news.approvedPersistedImage({
    author_id: "reporter-123",
    image_url: "https://newsneta.com/.netlify/functions/media?key=pending.jpg",
    featured_media: { url: "https://newsneta.com/.netlify/functions/media?key=pending.jpg", imageType: "pending" }
  }), null);
  assert.equal(news.approvedPersistedImage({
    author_id: "feed:licensed-archive",
    image_url: "https://upload.wikimedia.org/article-file-photo.jpg",
    featured_media: {
      url: "https://upload.wikimedia.org/article-file-photo.jpg",
      imageType: "archive",
      relevanceScore: 84,
      requiresReview: false,
      approvalStatus: "approved",
      license: "CC BY-SA 4.0",
      rightsConfirmed: true,
      relevanceEvidence: { statement: "Editor confirmed this archive image illustrates the named subject", humanConfirmed: true }
    }
  }), "https://upload.wikimedia.org/article-file-photo.jpg");
  assert.equal(news.approvedPersistedImage({
    author_id: "feed:approved-commons-resolver",
    image_url: "https://upload.wikimedia.org/approved-subject-file-photo.jpg",
    featured_media: {
      url: "https://upload.wikimedia.org/approved-subject-file-photo.jpg",
      imageType: "archive",
      relevanceScore: 58,
      requiresReview: false,
      approvalStatus: "approved",
      license: "CC BY 2.0",
      rightsConfirmed: true,
      relevanceEvidence: { statement: "Approved resolver matched the named subject", humanConfirmed: true }
    }
  }), "https://upload.wikimedia.org/approved-subject-file-photo.jpg");
  assert.equal(news.approvedPersistedImage({
    author_id: "feed:below-threshold-archive",
    image_url: "https://upload.wikimedia.org/weak-match.jpg",
    featured_media: {
      url: "https://upload.wikimedia.org/weak-match.jpg",
      imageType: "archive",
      relevanceScore: 57,
      requiresReview: false,
      approvalStatus: "approved",
      license: "CC BY 2.0",
      rightsConfirmed: true,
      relevanceEvidence: { statement: "Weak subject match", humanConfirmed: true }
    }
  }), null);
  assert.equal(news.approvedPersistedImage({
    author_id: "feed:topic-photo",
    image_url: "https://images.unsplash.com/topic.jpg",
    featured_media: {
      url: "https://images.unsplash.com/topic.jpg",
      source: "Unsplash",
      imageType: "representative",
      relevanceScore: 82,
      requiresReview: false,
      license: "Unsplash License"
    }
  }), null);
});

test("ingestion keeps stable identity and media on one canonical article", () => {
  const item = {
    id: "provider-article-123",
    title: "తెలంగాణలో తాజా పరీక్ష వార్తలు",
    pubDate: "2026-10-13T04:00:00.000Z",
    link: "https://publisher.example/article-123",
    source: "Licensed Publisher",
    media: { url: "https://media.example/article-123.jpg", imageType: "event_candidate", approvalStatus: "approved", requiresReview: false, license: "Licensed syndication", rightsConfirmed: true, relevanceEvidence: { statement: "Exact provider article image", humanConfirmed: true } }
  };
  const first = ingestion.canonicalArticle(item, "telangana", "licensed-news-api");
  const second = ingestion.canonicalArticle(item, "telangana", "licensed-news-api");
  assert.equal(first.identity, second.identity);
  assert.equal(first.slug, second.slug);
  assert.equal(first.imageUrl, item.media.url);
  assert.equal(first.featuredMedia.url, item.media.url);
});

test("fresh provider stories are explicitly classified as source-linked briefs", () => {
  const source = fs.readFileSync(path.join(__dirname, "../netlify/lib/news-core.js"), "utf8");
  assert.match(source, /contentStatus: "brief"/);
  assert.match(source, /sourceUrl: article\.url \|\| null/);
  assert.match(source, /sourceUrl: item\.link \|\| null/);
});

test("service worker clones before cache write and keeps representation parameters", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "sw.js"), "utf8");
  const clone = source.indexOf("const responseForCache = networkResponse.clone()");
  const put = source.indexOf("cache.put(stableRequest, responseForCache)");
  assert.ok(clone >= 0 && put > clone);
  assert.match(source, /searchParams\.delete\("refresh"\)/);
  assert.doesNotMatch(source, /searchParams\.delete\("cat"\)/);
  assert.doesNotMatch(source, /searchParams\.delete\("category"\)/);
  assert.doesNotMatch(source, /searchParams\.delete\("district"\)/);
});

test("service worker uses network-first media and does not cache failed images", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "sw.js"), "utf8");
  const mediaHandler = source.slice(source.indexOf("async function handleImageRequest"), source.indexOf("self.addEventListener(\"activate\""));
  assert.match(source, /CACHE_VERSION = "v99"/);
  assert.match(mediaHandler, /fetch\(request, \{ cache: "no-store" \}\)/);
  assert.match(mediaHandler, /isCacheableImage\(response\)/);
  assert.match(mediaHandler, /cache\.match\(request\)/);
  assert.match(mediaHandler, /response\.status >= 400 && response\.status < 500/);
  assert.match(mediaHandler, /cache\.delete\(request\)/);
});

test("ingestion preserves regional classification when latest feed sees the same article", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "netlify", "lib", "ingest-news-core.js"), "utf8");
  assert.match(source, /state=COALESCE\(EXCLUDED\.state, articles\.state\)/);
  assert.match(source, /district=COALESCE\(EXCLUDED\.district, articles\.district\)/);
});

test("ingestion preserves only explicitly approved persisted media when a later source update has none", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "netlify", "lib", "ingest-news-core.js"), "utf8");
  assert.match(source, /featured_media->>'approvalStatus'/);
  assert.match(source, /THEN articles\.image_url ELSE NULL END/);
  assert.match(source, /THEN articles\.featured_media ELSE NULL END/);
});

test("scheduled ingestion uses the rights-aware resolver instead of enclosure-only media", () => {
  const source = fs.readFileSync(path.join(__dirname, "../netlify/lib/news-core.js"), "utf8");
  const resolver = source.slice(source.indexOf("const imageResults ="), source.indexOf("const items = rawItems.map"));
  assert.match(resolver, /articleImage\(item, cat, district, index,/);
  assert.match(resolver, /skipArchive: ingestionMode/);
  assert.doesNotMatch(resolver, /rawItems\.map\(item => feedAssociatedMedia/);
});

test("licensed archive thumbnails are requested at a page-appropriate size", () => {
  const source = fs.readFileSync(path.join(__dirname, "../netlify/lib/news-core.js"), "utf8");
  assert.match(source, /iiurlwidth: "800"/);
});
test("media validation falls back from rejected HEAD to a successful image GET", async () => {
  const originalFetch = global.fetch;
  const methods = [];
  global.fetch = async (_url, options = {}) => {
    methods.push(options.method);
    if (options.method === "HEAD") return new Response("", { status: 405 });
    return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
      status: 206,
      headers: { "content-type": "image/jpeg" }
    });
  };
  try {
    assert.equal(await ingestion.validateMediaUrl("https://media.example/article.jpg"), true);
    assert.deepEqual(methods, ["HEAD", "GET"]);
  } finally {
    global.fetch = originalFetch;
  }
});
