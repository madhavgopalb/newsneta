const crypto = require("node:crypto");
const { handler: fetchNews, _test: newsTest } = require("./news-core");
const { feedsEnabled } = require("./feed-control");

// Transaction-scoped locks are required with pooled Postgres connections. The
// new key intentionally bypasses any orphaned session lock from older deploys.
const LOCK_ID = 638281003;
const DEFAULT_CATEGORIES = ["latest", "ap", "telangana", "politics", "general", "national", "international", "devotional", "cinema", "sports", "cricket", "technology", "business", "education", "jobs", "viral"];
const MAX_RETRIES = 2;
const DEFAULT_MEDIA_ENRICH_BUDGET = 12;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const safeText = value => String(value || "").replace(/\s+/g, " ").trim();
const safeBody = value => String(value || "")
  .replace(/\0/g, "")
  .replace(/\r\n?/g, "\n")
  .split(/\n{2,}/)
  .map(paragraph => paragraph.replace(/[ \t]+/g, " ").trim())
  .filter(Boolean)
  .join("\n\n")
  .trim();
const safeDescription = value => safeBody(String(value || "")
  .replace(/<\s*br\s*\/?>/gi, "\n")
  .replace(/<\/(?:p|div|li|h[1-6])>/gi, "\n\n")
  .replace(/<[^>]+>/g, " "));
const stableHash = value => crypto.createHash("sha256").update(String(value)).digest("hex");
const slugFor = (title, identity) => {
  const base = safeText(title).toLowerCase().replace(/[^a-z0-9\u0c00-\u0c7f]+/gu, "-").replace(/^-|-$/g, "").slice(0, 150) || "news";
  return `${base}-${stableHash(identity).slice(0, 12)}`;
};

async function withRetry(operation, label) {
  let error;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      return await operation();
    } catch (caught) {
      error = caught;
      if (attempt === MAX_RETRIES) break;
      await sleep(500 * (2 ** attempt));
    }
  }
  throw new Error(`${label}: ${error?.message || error}`);
}

function canonicalArticle(item, category, provider) {
  const sourceUrl = safeText(item.link || item.url);
  const sourceArticleId = safeText(item.id || item.guid || sourceUrl).slice(0, 320);
  if (!sourceArticleId || !safeText(item.title) || !item.pubDate) return null;
  const candidateMedia = item.media && item.media.url ? item.media : null;
  const relevanceEvidence = candidateMedia?.relevanceEvidence || candidateMedia?.relevance_evidence || {};
  const mediaApproved = candidateMedia
    && String(candidateMedia.approvalStatus || candidateMedia.approval_status || "").toLowerCase() === "approved"
    && candidateMedia.requiresReview !== true
    && (candidateMedia.rightsConfirmed === true || candidateMedia.rights_confirmed === true)
    && relevanceEvidence.humanConfirmed === true
    && candidateMedia.license
    && !/unknown|verify/i.test(String(candidateMedia.license));
  const media = mediaApproved ? candidateMedia : null;
  const contentStatus = item.contentStatus === "licensed_full_text" ? "licensed_full_text" : "brief";
  const sourceDescription = safeDescription(item.sourceDescription || item.description || item.summary || item.aiSummary);
  return {
    identity: sourceArticleId,
    slug: slugFor(item.title, `${provider}:${sourceArticleId}`),
    title: safeText(item.title),
    summary: safeText(item.summary || item.description || item.aiSummary).slice(0, 1000),
    sourceDescription,
    body: contentStatus === "licensed_full_text" ? safeBody(item.body || item.fullArticle) : "",
    contentStatus,
    category,
    state: item.state || (category === "ap" ? "Andhra Pradesh" : category === "telangana" ? "Telangana" : null),
    district: item.district || null,
    authorId: `feed:${safeText(item.source || provider).slice(0, 140) || provider}`,
    sourceUrl,
    sourceName: safeText(item.source || provider).slice(0, 200),
    publishedAt: new Date(item.pubDate),
    imageUrl: media?.url || null,
    thumbnailUrl: media?.thumbnailUrl || media?.url || null,
    featuredMedia: media,
    fullContentReviewRequired: item.fullContentReviewRequired !== false && contentStatus === "brief",
    fullContentReviewReason: contentStatus === "brief" ? safeText(item.fullContentReviewReason || "Source supplied metadata or an excerpt without full-text syndication authorization") : null
  };
}

async function validateMediaUrl(url) {
  if (!url || !/^https:\/\//i.test(url) || /logo|placeholder|sprite|icon/i.test(url)) return false;
  for (const method of ["HEAD", "GET"]) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(url, {
        method,
        redirect: "follow",
        signal: controller.signal,
        headers: method === "GET"
          ? { Accept: "image/avif,image/webp,image/*", Range: "bytes=0-1023" }
          : { Accept: "image/avif,image/webp,image/*" }
      });
      const type = String(response.headers.get("content-type") || "").toLowerCase();
      if (response.ok && type.startsWith("image/")) {
        if (response.body) await response.body.cancel().catch(() => {});
        return true;
      }
      if (response.body) await response.body.cancel().catch(() => {});
    } catch (error) {
      // Some licensed image CDNs reject HEAD while serving GET normally.
    } finally {
      clearTimeout(timeout);
    }
  }
  return false;
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await mapper(items[index], index);
    }
  }));
  return results;
}

async function enrichArticlesWithMedia(client, articles, category, mediaBudget) {
  const candidates = articles.filter(article => !article.featuredMedia && article.identity);
  if (!candidates.length || mediaBudget.remaining <= 0) return articles;

  const existing = await client.query({
    text: `SELECT source_article_id FROM articles
      WHERE source_article_id = ANY($1::text[])
        AND (
          (image_url IS NOT NULL AND COALESCE(featured_media->>'approvalStatus', featured_media->>'approval_status', '') = 'approved')
          OR (jsonb_typeof(media) = 'array' AND jsonb_array_length(media) > 0)
        )`,
    values: [candidates.map(article => article.identity)]
  });
  const alreadyEnriched = new Set(existing.rows.map(row => String(row.source_article_id)));

  return mapWithConcurrency(articles, 4, async (article, index) => {
    if (article.featuredMedia || alreadyEnriched.has(String(article.identity)) || mediaBudget.remaining <= 0) return article;
    mediaBudget.remaining -= 1;
    const media = await newsTest.articleImage({
      title: article.title,
      contentSnippet: article.sourceDescription || article.summary
    }, category, article.district, index);
    if (!newsTest.editoriallyApprovedMedia(media)) return { ...article, mediaAudit: media };
    return {
      ...article,
      imageUrl: media.url,
      thumbnailUrl: media.thumbnailUrl || media.url,
      featuredMedia: media,
      mediaAudit: media
    };
  });
}

async function ingestCategory(client, category, getDatabase, mediaBudget) {
  category = newsTest.normalizeCategory(category);
  const result = await withRetry(async () => {
    const response = await fetchNews({ queryStringParameters: { cat: category, force: String(Date.now()), ingest: "1" } }, getDatabase);
    if (response.statusCode !== 200) throw new Error(`News API HTTP ${response.statusCode}`);
    const payload = JSON.parse(response.body || "{}");
    if (!Array.isArray(payload.items)) throw new Error("Malformed provider response");
    return payload;
  }, `category ${category}`);

  const provider = safeText(result.provider || "rss").slice(0, 80);
  const normalized = result.items.map(item => canonicalArticle(item, category, provider)).filter(Boolean);
  const enriched = await enrichArticlesWithMedia(client, normalized, category, mediaBudget);
  const articles = await mapWithConcurrency(enriched, 4, async article => {
    if (!article.imageUrl) return article;
    if (await validateMediaUrl(article.imageUrl)) return article;
    return { ...article, imageUrl: null, thumbnailUrl: null, featuredMedia: null, brokenMedia: true };
  });
  const counts = {
    fetched: result.items.length,
    inserted: 0,
    updated: 0,
    rejected: result.items.length - articles.length,
    withoutMedia: 0,
    brokenMedia: 0,
    mediaEnriched: articles.filter((article, index) => article.featuredMedia && !normalized[index]?.featuredMedia).length
  };

  for (const article of articles) {
    if (!article.imageUrl) counts.withoutMedia += 1;
    if (article.brokenMedia) counts.brokenMedia += 1;
    const query = await client.query({
      text: `INSERT INTO articles (
        slug, title, summary, source_description, body, category, state, district, status, author_id,
        image_url, thumbnail_url, media, featured_media, source_provider,
        source_article_id, source_url, source_name, source_published_at,
        published_at, ingested_at, last_seen_at, created_at, updated_at, content_status,
        full_content_review_required, full_content_review_reason
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,'published',$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16,$17,$18,$18,now(),now(),now(),now(),$19,$20,$21
      ) ON CONFLICT (source_provider, source_article_id)
        WHERE source_provider IS NOT NULL AND source_article_id IS NOT NULL
      DO UPDATE SET
        title=EXCLUDED.title,
        summary=COALESCE(NULLIF(EXCLUDED.summary, ''), articles.summary),
        source_description=COALESCE(NULLIF(EXCLUDED.source_description, ''), articles.source_description),
        body=CASE
          WHEN articles.content_status IN ('licensed_full_text','newsroom_full_text') AND EXCLUDED.content_status='brief' THEN articles.body
          ELSE EXCLUDED.body
        END,
        content_status=CASE
          WHEN articles.content_status IN ('licensed_full_text','newsroom_full_text') AND EXCLUDED.content_status='brief' THEN articles.content_status
          ELSE EXCLUDED.content_status
        END,
        full_content_review_required=CASE
          WHEN articles.content_status IN ('licensed_full_text','newsroom_full_text') AND EXCLUDED.content_status='brief' THEN false
          ELSE EXCLUDED.full_content_review_required
        END,
        full_content_review_reason=CASE
          WHEN articles.content_status IN ('licensed_full_text','newsroom_full_text') AND EXCLUDED.content_status='brief' THEN NULL
          ELSE EXCLUDED.full_content_review_reason
        END,
        category=CASE WHEN articles.category='latest' THEN EXCLUDED.category WHEN EXCLUDED.category='latest' THEN articles.category ELSE EXCLUDED.category END,
        state=COALESCE(EXCLUDED.state, articles.state), district=COALESCE(EXCLUDED.district, articles.district),
        source_url=EXCLUDED.source_url, source_name=EXCLUDED.source_name,
        source_published_at=EXCLUDED.source_published_at, published_at=EXCLUDED.published_at,
        image_url=CASE WHEN EXCLUDED.featured_media IS NOT NULL THEN EXCLUDED.image_url WHEN COALESCE(articles.featured_media->>'approvalStatus',articles.featured_media->>'approval_status','')='approved' THEN articles.image_url ELSE NULL END,
        thumbnail_url=CASE WHEN EXCLUDED.featured_media IS NOT NULL THEN EXCLUDED.thumbnail_url WHEN COALESCE(articles.featured_media->>'approvalStatus',articles.featured_media->>'approval_status','')='approved' THEN articles.thumbnail_url ELSE NULL END,
        media=CASE
          WHEN EXCLUDED.featured_media IS NOT NULL THEN EXCLUDED.media
          WHEN jsonb_typeof(EXCLUDED.media)='array' AND jsonb_array_length(EXCLUDED.media)>0 THEN EXCLUDED.media
          ELSE articles.media
        END,
        featured_media=CASE WHEN EXCLUDED.featured_media IS NOT NULL THEN EXCLUDED.featured_media WHEN COALESCE(articles.featured_media->>'approvalStatus',articles.featured_media->>'approval_status','')='approved' THEN articles.featured_media ELSE NULL END,
        last_seen_at=now(), updated_at=now()
      RETURNING (xmax = 0) AS inserted`,
      values: [
        article.slug, article.title, article.summary, article.sourceDescription, article.body, article.category,
        article.state, article.district, article.authorId, article.imageUrl,
        article.thumbnailUrl, JSON.stringify(article.mediaAudit ? [article.mediaAudit] : article.featuredMedia ? [article.featuredMedia] : []),
        JSON.stringify(article.featuredMedia), provider, article.identity, article.sourceUrl,
        article.sourceName, article.publishedAt, article.contentStatus,
        article.fullContentReviewRequired, article.fullContentReviewReason
      ]
    });
    if (query.rows[0]?.inserted) counts.inserted += 1;
    else counts.updated += 1;
  }
  return { provider, counts };
}

exports.handler = async function handler(getDatabase, categoryOverride = null) {
  const startedAt = Date.now();
  let connection;
  try {
    connection = getDatabase();
  } catch (error) {
    return { statusCode: 503, body: JSON.stringify({ status: "database-unavailable", message: error.message }) };
  }
  const client = await connection.pool.connect();
  const categories = safeText(process.env.NEWS_INGEST_CATEGORIES).split(",").map(value => value.trim()).filter(Boolean);
  const selected = Array.isArray(categoryOverride) && categoryOverride.length
    ? categoryOverride.map(newsTest.normalizeCategory).filter((value, index, values) => values.indexOf(value) === index)
    : (categories.length ? categories : DEFAULT_CATEGORIES);
  const errors = [];
  const totals = { fetched: 0, inserted: 0, updated: 0, rejected: 0, withoutMedia: 0, brokenMedia: 0, mediaEnriched: 0 };
  const requestedMediaBudget = Number(process.env.NEWS_INGEST_MEDIA_BUDGET || DEFAULT_MEDIA_ENRICH_BUDGET);
  const mediaBudget = {
    initial: Math.max(0, Math.min(24, Number.isFinite(requestedMediaBudget) ? requestedMediaBudget : DEFAULT_MEDIA_ENRICH_BUDGET)),
    remaining: 0
  };
  mediaBudget.remaining = mediaBudget.initial;
  let runId;
  let transactionOpen = false;
  let pausedDuringRun = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const lock = await client.query("SELECT pg_try_advisory_xact_lock($1) AS acquired", [LOCK_ID]);
    if (!lock.rows[0]?.acquired) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return { statusCode: 202, body: JSON.stringify({ status: "skipped", reason: "ingestion-already-running" }) };
    }
    if (!(await feedsEnabled(client))) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return { statusCode: 200, body: JSON.stringify({ status: "paused", reason: "feed-ingestion-disabled", categories: selected, totals }) };
    }
    const run = await client.query("INSERT INTO ingestion_runs (provider, status, categories) VALUES ($1, 'running', $2::jsonb) RETURNING id", ["newsneta-feed-pipeline", JSON.stringify(selected)]);
    runId = run.rows[0].id;

    const queue = [...selected];
    const requestedConcurrency = Number(process.env.NEWS_INGEST_CONCURRENCY || 2);
    const concurrency = Math.max(1, Math.min(3, Number.isFinite(requestedConcurrency) ? requestedConcurrency : 2));
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (queue.length) {
        if (!(await feedsEnabled(client))) {
          pausedDuringRun = true;
          queue.length = 0;
          break;
        }
        const category = queue.shift();
        try {
          const result = await ingestCategory(client, category, getDatabase, mediaBudget);
          for (const key of Object.keys(totals)) totals[key] += result.counts[key] || 0;
        } catch (error) {
          errors.push({ category, message: error.message, at: new Date().toISOString() });
        }
      }
    }));

    const status = pausedDuringRun
      ? "paused"
      : errors.length === selected.length
      ? "failed"
      : errors.length
        ? "partial"
        : totals.inserted === 0
          ? "success-no-new-articles"
          : "success";
    const durationMs = Date.now() - startedAt;
    await client.query({
      text: `UPDATE ingestion_runs SET status=$1, finished_at=now(), duration_ms=$2,
        articles_fetched=$3, articles_inserted=$4, articles_updated=$5,
        articles_rejected=$6, errors=$7::jsonb, metadata=$8::jsonb WHERE id=$9`,
      values: [status, durationMs, totals.fetched, totals.inserted, totals.updated, totals.rejected, JSON.stringify(errors), JSON.stringify({ withoutMedia: totals.withoutMedia, brokenMedia: totals.brokenMedia, mediaEnriched: totals.mediaEnriched, mediaBudget: mediaBudget.initial, mediaBudgetUsed: mediaBudget.initial - mediaBudget.remaining }), runId]
    });
    await client.query("COMMIT");
    transactionOpen = false;
    return { statusCode: status === "failed" ? 502 : 200, body: JSON.stringify({ status, reason: pausedDuringRun ? "feed-ingestion-disabled" : undefined, durationMs, categories: selected, totals, errors }) };
  } catch (error) {
    if (transactionOpen) {
      await client.query("ROLLBACK").catch(() => {});
      transactionOpen = false;
    }
    if (runId) await client.query("UPDATE ingestion_runs SET status='failed', finished_at=now(), duration_ms=$1, errors=$2::jsonb WHERE id=$3", [Date.now() - startedAt, JSON.stringify([{ message: error.message }]), runId]).catch(() => {});
    return { statusCode: 500, body: JSON.stringify({ status: "failed", message: error.message }) };
  } finally {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
};

exports._test = { canonicalArticle, enrichArticlesWithMedia, slugFor, stableHash, validateMediaUrl };
