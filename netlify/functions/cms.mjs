import crypto from "node:crypto";
import { getDatabase } from "@netlify/database";
import { getStore } from "@netlify/blobs";
import auth from "../lib/cms-auth.js";

const json = (status, body) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const bearer = request => String(request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
const clean = (value, max = 20000) => String(value || "").replace(/\0/g, "").trim().slice(0, max);
const slugify = value => clean(value, 220).toLowerCase().replace(/[^a-z0-9\u0c00-\u0c7f]+/gu, "-").replace(/^-|-$/g, "").slice(0, 200);
const session = request => auth.verifySession(bearer(request), process.env.CMS_SESSION_SECRET);
const allowedMime = new Set(["image/jpeg", "image/png", "image/webp", "image/avif", "video/mp4", "video/quicktime", "video/webm"]);
const videoUploadLimit = Math.min(250, Math.max(10, Number(process.env.NEWSNETA_VIDEO_MAX_MB) || 100)) * 1024 * 1024;
const maxUpload = mime => mime.startsWith("video/") ? videoUploadLimit : 8 * 1024 * 1024;
const allowedImageMime = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);
const summaryFromBody = value => {
  const text = clean(value, 100000).replace(/\s+/g, " ");
  if (!text) return "";
  const sentences = text.match(/[^.!?।]+[.!?।]?/gu) || [text];
  return sentences.slice(0, 2).map(sentence => sentence.trim()).join(" ").trim().slice(0, 420);
};
const publishHash = data => crypto.createHash("sha256").update(JSON.stringify({
  headline: clean(data.headline || data.title, 500),
  body: clean(data.body, 100000),
  category: clean(data.category, 80),
  state: clean(data.state, 80),
  district: clean(data.district, 120),
  featuredMediaId: clean(data.featuredMediaId, 80),
  scheduledAt: clean(data.scheduledAt, 80),
  breaking: Boolean(data.breaking)
})).digest("hex");

async function validVideoSignature(file) {
  const bytes = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (file.type === "video/webm") return bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  if (file.type === "video/mp4" || file.type === "video/quicktime") {
    return bytes.length >= 12 && String.fromCharCode(...bytes.slice(4, 8)) === "ftyp";
  }
  return false;
}

async function listArticles(pool, user) {
  const reporterClause = user.role === "reporter" ? " AND author_id=$1" : "";
  const result = await pool.query({
    text: `SELECT id, slug, title AS headline, english_title, summary, body, category, state, district,
      status, author_id AS reporter, reviewer_id AS reviewer, publisher_id AS admin,
      image_url AS image, thumbnail_url AS thumbnail, social_image_url, thumbnail_metadata, image_alt, media, featured_media,
      tags, is_breaking, is_top_story, scheduled_at, published_at, content_revision, content_status,
      last_editor_id, created_at, updated_at
      FROM articles
      WHERE source_provider='newsneta-cms'
      ${reporterClause}
      ORDER BY updated_at DESC LIMIT 250`,
    values: user.role === "reporter" ? [user.id] : []
  });
  return result.rows;
}

async function validateRemoteImage(value) {
  let url;
  try { url = new URL(clean(value, 2000)); } catch { throw Object.assign(new Error("Thumbnail URL is invalid"), { status: 400 }); }
  if (url.protocol !== "https:") throw Object.assign(new Error("Thumbnail URL must use HTTPS"), { status: 400 });
  for (const method of ["HEAD", "GET"]) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(url, { method, redirect: "follow", signal: controller.signal, headers: { Accept: "image/avif,image/webp,image/*" } });
      const mime = String(response.headers.get("content-type") || "").split(";")[0].toLowerCase();
      if (response.ok && allowedImageMime.has(mime)) {
        if (response.body) await response.body.cancel().catch(() => {});
        return { url: response.url || url.href, mimeType: mime };
      }
      if (response.body) await response.body.cancel().catch(() => {});
    } catch {
      // Some image CDNs reject HEAD; GET is the controlled fallback.
    } finally { clearTimeout(timeout); }
  }
  throw Object.assign(new Error("Thumbnail URL is unavailable or is not a supported image"), { status: 400 });
}

async function editPublishedArticle(pool, user, data) {
  if (user.role !== "admin") throw Object.assign(new Error("Only an Admin can edit a published article"), { status: 403 });
  const id = clean(data.id, 80);
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw Object.assign(new Error("A valid article ID is required"), { status: 400 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query({ text: "SELECT * FROM articles WHERE id=$1 AND source_provider='newsneta-cms' AND status='published' FOR UPDATE", values: [id] });
    const article = found.rows[0];
    if (!article) throw Object.assign(new Error("Published newsroom article not found"), { status: 404 });
    const headline = clean(data.headline || data.title, 500);
    const body = clean(data.body, 100000);
    const category = clean(data.category, 80).toLowerCase();
    const editNote = clean(data.editNote, 4000);
    if (!headline || !body || !category) throw Object.assign(new Error("Headline, full description and category are required"), { status: 400 });
    if (!editNote) throw Object.assign(new Error("A revision note is required for published article edits"), { status: 400 });
    const state = clean(data.state, 80) || null;
    const district = clean(data.district, 120) || null;
    const regional = ["telangana", "ap"].includes(category);
    if (regional && (!state || !district)) throw Object.assign(new Error("State and district are required for regional news"), { status: 400 });

    let thumbnailUrl = article.thumbnail_url;
    let thumbnailMetadata = article.thumbnail_metadata || {};
    if (clean(data.thumbnailUrl, 2000) && clean(data.thumbnailUrl, 2000) !== article.thumbnail_url) {
      const statement = clean(data.thumbnailRelevanceEvidence, 4000);
      const source = clean(data.thumbnailSource, 1000);
      const license = clean(data.thumbnailLicense, 1000);
      if (!data.thumbnailRightsConfirmed || !statement || !source || !license) throw Object.assign(new Error("Thumbnail source, rights, license and article relevance are required"), { status: 409 });
      const verified = await validateRemoteImage(data.thumbnailUrl);
      thumbnailUrl = verified.url;
      thumbnailMetadata = { source, license, relevanceEvidence: { statement, humanConfirmed: true }, rightsConfirmed: true, mimeType: verified.mimeType, verifiedAt: new Date().toISOString() };
    }
    const socialImageUrl = clean(data.socialImageUrl, 2000) || thumbnailUrl || article.image_url;
    await client.query({
      text: `INSERT INTO article_revisions (article_id,revision_number,snapshot,edited_by,edit_note)
        VALUES ($1,$2,$3::jsonb,$4,$5)`,
      values: [article.id, article.content_revision || 1, JSON.stringify(article), user.id, editNote]
    });
    const updated = await client.query({
      text: `UPDATE articles SET title=$1, english_title=$2, summary=$3, body=$4, category=$5, state=$6, district=$7,
        thumbnail_url=$8, social_image_url=$9, thumbnail_metadata=$10::jsonb, image_alt=$11, tags=$12::jsonb,
        is_breaking=$13, last_editor_id=$14, content_revision=COALESCE(content_revision,0)+1, updated_at=now()
        WHERE id=$15 RETURNING *`,
      values: [headline, clean(data.englishTitle, 500) || article.english_title, clean(data.summary, 4000) || summaryFromBody(body), body,
        category, state, district, thumbnailUrl, socialImageUrl, JSON.stringify(thumbnailMetadata), clean(data.altText, 500) || article.image_alt,
        JSON.stringify(Array.isArray(data.tags) ? data.tags : clean(data.tags, 1000).split(",").map(tag => tag.trim()).filter(Boolean)), Boolean(data.breaking), user.id, article.id]
    });
    await client.query({
      text: `INSERT INTO article_workflow (article_id,from_status,to_status,action,comments,actor_id,actor_role)
        VALUES ($1,'published','published','Admin updated published article',$2,$3,'admin')`,
      values: [article.id, editNote, user.id]
    });
    await client.query("COMMIT");
    return updated.rows[0];
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function saveArticle(pool, user, data) {
  if (!["reporter", "admin"].includes(user.role)) throw Object.assign(new Error("Role cannot edit articles"), { status: 403 });
  const headline = clean(data.headline || data.title, 500);
  const body = clean(data.body, 100000);
  const category = clean(data.category, 80).toLowerCase();
  if (!headline || !body || !category) throw Object.assign(new Error("Headline, body and category are required"), { status: 400 });
  const suppliedId = /^[0-9a-f-]{36}$/i.test(clean(data.id, 80)) ? clean(data.id, 80) : null;
  const existing = suppliedId
    ? await pool.query({ text: "SELECT id, slug, status, author_id, source_provider FROM articles WHERE id=$1 LIMIT 1", values: [suppliedId] })
    : { rows: [] };
  const current = existing.rows[0] || null;
  if (current && current.source_provider !== "newsneta-cms") throw Object.assign(new Error("Only newsroom-owned articles can be edited in Studio"), { status: 403 });
  if (current && user.role === "reporter" && current.author_id !== user.id) throw Object.assign(new Error("Reporter cannot edit another reporter's article"), { status: 403 });
  if (current && user.role === "reporter" && !["draft", "changes_requested"].includes(current.status)) throw Object.assign(new Error("Article must be returned to draft before reporter editing"), { status: 409 });
  if (current?.status === "published") throw Object.assign(new Error("Published articles must use the audited edit endpoint"), { status: 409 });
  const baseSlug = slugify(data.slug || headline);
  let slug = current?.slug || baseSlug;
  if (!current) {
    const collision = await pool.query({ text: "SELECT id FROM articles WHERE slug=$1 LIMIT 1", values: [baseSlug] });
    if (collision.rows[0]) slug = `${baseSlug.slice(0, 80)}-${crypto.randomUUID().slice(0, 8)}`;
  }

  let media = null;
  let posterMedia = null;
  if (data.featuredMediaId) {
    const found = await pool.query({ text: "SELECT * FROM media_assets WHERE id=$1 AND uploaded_by=$2 LIMIT 1", values: [data.featuredMediaId, user.id] });
    media = found.rows[0] || null;
    if (!media) throw Object.assign(new Error("Featured media was not found or is not owned by this user"), { status: 403 });
    const evidence = clean(data.relevanceEvidence, 4000);
    const imageType = ["reporter_photo", "event_photo", "illustration"].includes(clean(data.imageType, 40)) ? clean(data.imageType, 40) : "reporter_photo";
    const updatedMedia = await pool.query({
      text: `UPDATE media_assets SET image_type=$1, relevance_evidence=$2::jsonb, rights_confirmed=$3,
        caption=COALESCE(NULLIF($4,''),caption), alt_text=COALESCE(NULLIF($5,''),alt_text),
        source=COALESCE(NULLIF($6,''),source), copyright_owner=COALESCE(NULLIF($7,''),copyright_owner),
        license=COALESCE(NULLIF($8,''),license), updated_at=now()
        WHERE id=$9 AND uploaded_by=$10 RETURNING *`,
      values: [imageType, JSON.stringify({ statement: evidence, humanConfirmed: Boolean(evidence) }), Boolean(data.rightsConfirmed),
        clean(data.mediaCaption, 2000) || clean(data.headline, 500), clean(data.altText, 1000) || clean(data.headline, 500),
        clean(data.mediaSource, 1000), clean(data.copyrightOwner, 1000), clean(data.mediaLicense, 1000), media.id, user.id]
    });
    media = updatedMedia.rows[0] || media;
  }
  if (data.posterMediaId) {
    const poster = await pool.query({ text: "SELECT * FROM media_assets WHERE id=$1 AND uploaded_by=$2 AND mime_type LIKE 'image/%' LIMIT 1", values: [data.posterMediaId, user.id] });
    posterMedia = poster.rows[0] || null;
    if (!posterMedia) throw Object.assign(new Error("Video poster was not found or is not owned by this user"), { status: 403 });
    const evidence = clean(data.relevanceEvidence, 4000);
    const updatedPoster = await pool.query({
      text: `UPDATE media_assets SET image_type='event_photo', relevance_evidence=$1::jsonb, rights_confirmed=$2,
        caption=COALESCE(NULLIF($3,''),caption), alt_text=COALESCE(NULLIF($4,''),alt_text),
        source=COALESCE(NULLIF($5,''),source), copyright_owner=COALESCE(NULLIF($6,''),copyright_owner),
        license=COALESCE(NULLIF($7,''),license), updated_at=now()
        WHERE id=$8 AND uploaded_by=$9 RETURNING *`,
      values: [JSON.stringify({ statement: evidence, humanConfirmed: Boolean(evidence) }), Boolean(data.rightsConfirmed),
        clean(data.mediaCaption, 2000) || clean(data.headline, 500), clean(data.altText, 1000) || clean(data.headline, 500),
        clean(data.mediaSource, 1000), clean(data.copyrightOwner, 1000), clean(data.mediaLicense, 1000), posterMedia.id, user.id]
    });
    posterMedia = updatedPoster.rows[0] || posterMedia;
  }
  const featured = media ? {
    id: media.id, url: media.public_url, thumbnailUrl: media.mime_type.startsWith("video/") ? (posterMedia?.public_url || clean(data.posterUrl, 2000) || null) : media.public_url, posterMediaId: posterMedia?.id || null, mimeType: media.mime_type,
    storageKey: media.storage_key,
    caption: media.caption, altText: media.alt_text, source: media.source, copyrightOwner: media.copyright_owner,
    license: media.license, imageType: media.image_type || "reporter_photo", relevanceScore: media.status === "approved" ? 100 : 80,
    approvalStatus: media.status || "pending", requiresReview: media.status !== "approved", rightsConfirmed: Boolean(media.rights_confirmed),
    relevanceEvidence: media.relevance_evidence || {}, durationSeconds: Number(media.relevance_evidence?.durationSeconds || data.durationSeconds || 0), originalUrl: media.original_url || media.public_url
  } : null;
  const values = [headline, clean(data.englishTitle, 500) || null, clean(data.summary, 4000) || summaryFromBody(body), body,
    category, clean(data.state, 80) || null, clean(data.district, 120) || null,
    media?.mime_type?.startsWith("video/") ? (clean(data.posterUrl, 2000) || null) : (media?.public_url || null), media?.alt_text || clean(data.altText, 500) || null,
    featured ? JSON.stringify([featured]) : "[]", featured ? JSON.stringify(featured) : "{}",
    JSON.stringify(Array.isArray(data.tags) ? data.tags.map(tag => clean(tag, 80)).filter(Boolean) : clean(data.tags, 500).split(",").map(tag => tag.trim()).filter(Boolean)),
    Boolean(data.breaking), Boolean(data.topStory)];
  const result = current ? await pool.query({
    text: `UPDATE articles SET title=$1, english_title=$2, summary=$3, body=$4, category=$5, state=$6, district=$7,
      image_url=COALESCE($8,image_url), thumbnail_url=COALESCE($8,thumbnail_url), image_alt=COALESCE($9,image_alt),
      media=COALESCE($10::jsonb,media), featured_media=COALESCE($11::jsonb,featured_media), tags=$12::jsonb,
      is_breaking=$13, is_top_story=$14, content_status='newsroom_full_text', content_revision=content_revision+1, updated_at=now()
      WHERE id=$15 AND source_provider='newsneta-cms' RETURNING *`,
    values: [...values, current.id]
  }) : await pool.query({
    text: `INSERT INTO articles (slug,title,english_title,summary,body,category,state,district,status,author_id,
      image_url,thumbnail_url,image_alt,media,featured_media,tags,is_breaking,is_top_story,source_provider,source_article_id,content_revision,content_status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft',$9,$10,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16,'newsneta-cms',$1,1,'newsroom_full_text')
      RETURNING *`,
    values: [slug, ...values.slice(0, 7), user.id, ...values.slice(7)]
  });
  if (media) await pool.query({ text: "UPDATE media_assets SET article_id=$1, updated_at=now() WHERE id=$2", values: [result.rows[0].id, media.id] });
  if (posterMedia) await pool.query({ text: "UPDATE media_assets SET article_id=$1, updated_at=now() WHERE id=$2", values: [result.rows[0].id, posterMedia.id] });
  return result.rows[0];
}

function validatePublication(data, article, media) {
  if (!article?.title || !article?.body || !article?.category) throw Object.assign(new Error("Headline, full description and category are required"), { status: 400 });
  const regional = ["telangana", "ap"].includes(String(article.category).toLowerCase()) || ["Telangana", "Andhra Pradesh"].includes(article.state);
  if (regional && (!article.state || !article.district)) throw Object.assign(new Error("State and district are required for regional news"), { status: 400 });
  if (media) {
    const missing = [["caption", media.caption], ["alt text", media.alt_text], ["source", media.source], ["copyright owner", media.copyright_owner], ["usage rights", media.license]].filter(([, value]) => !clean(value)).map(([label]) => label);
    if (missing.length) throw Object.assign(new Error(`Media verification is incomplete: ${missing.join(", ")}`), { status: 409 });
    if (!media.rights_confirmed) throw Object.assign(new Error("Media publication rights must be explicitly confirmed"), { status: 409 });
    const evidence = media.relevance_evidence?.statement || "";
    if (!clean(evidence, 4000) || media.relevance_evidence?.humanConfirmed !== true) throw Object.assign(new Error("Explain why the selected media belongs to this article"), { status: 409 });
  }
  if (data.scheduledAt) {
    const scheduled = new Date(data.scheduledAt);
    if (Number.isNaN(scheduled.getTime()) || scheduled.getTime() <= Date.now()) throw Object.assign(new Error("Scheduled publication must be in the future"), { status: 400 });
  }
}

async function directAdminPublish(pool, user, data, idempotencyKey) {
  if (user.role !== "admin") throw Object.assign(new Error("Only an Admin can publish directly"), { status: 403 });
  const key = clean(idempotencyKey, 160);
  if (!/^[a-zA-Z0-9:_-]{16,160}$/.test(key)) throw Object.assign(new Error("A valid idempotency key is required"), { status: 400 });
  const requestHash = publishHash(data);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const prior = await client.query({
      text: `SELECT article_id, request_hash FROM cms_publish_requests WHERE idempotency_key=$1 AND actor_id=$2 LIMIT 1`,
      values: [key, user.id]
    });
    if (prior.rows[0]) {
      if (prior.rows[0].request_hash !== requestHash) throw Object.assign(new Error("Idempotency key was already used for different content"), { status: 409 });
      const existing = await client.query({ text: "SELECT * FROM articles WHERE id=$1 LIMIT 1", values: [prior.rows[0].article_id] });
      await client.query("COMMIT");
      return { article: existing.rows[0], replayed: true };
    }

    const saved = await saveArticle(client, user, data);
    let media = null;
    if (saved.featured_media?.id) {
      const found = await client.query({ text: "SELECT * FROM media_assets WHERE id=$1 AND uploaded_by=$2 FOR UPDATE", values: [saved.featured_media.id, user.id] });
      media = found.rows[0] || null;
      if (!media) throw Object.assign(new Error("Featured media ownership could not be verified"), { status: 403 });
    }
    validatePublication(data, saved, media);
    if (media) {
      await client.query({ text: "UPDATE media_assets SET status='approved', approved_by=$1, updated_at=now() WHERE id=$2", values: [user.id, media.id] });
      if (saved.featured_media?.posterMediaId) await client.query({ text: "UPDATE media_assets SET status='approved', approved_by=$1, updated_at=now() WHERE id=$2 AND article_id=$3", values: [user.id, saved.featured_media.posterMediaId, saved.id] });
      await client.query({
        text: `UPDATE articles SET featured_media=jsonb_set(jsonb_set(jsonb_set(featured_media,'{approvalStatus}','\"approved\"'::jsonb),'{requiresReview}','false'::jsonb),'{rightsConfirmed}','true'::jsonb),
          media=jsonb_build_array(jsonb_set(jsonb_set(jsonb_set(featured_media,'{approvalStatus}','\"approved\"'::jsonb),'{requiresReview}','false'::jsonb),'{rightsConfirmed}','true'::jsonb)) WHERE id=$1`,
        values: [saved.id]
      });
    }
    const scheduled = Boolean(data.scheduledAt);
    const nextStatus = scheduled ? "scheduled" : "published";
    const updated = await client.query({
      text: `UPDATE articles SET status=$1::varchar, reviewer_id=$2, publisher_id=$2, approved_at=now(),
        scheduled_at=$3, published_at=CASE WHEN $1::varchar='published' THEN now() ELSE NULL END,
        source_notes=$4, is_breaking=$5, content_revision=content_revision+1, updated_at=now()
        WHERE id=$6 AND source_provider='newsneta-cms' RETURNING *`,
      values: [nextStatus, user.id, scheduled ? new Date(data.scheduledAt) : null, clean(data.sourceNotes, 8000) || null, Boolean(data.breaking), saved.id]
    });
    await client.query({
      text: `INSERT INTO article_workflow (article_id,from_status,to_status,action,comments,actor_id,actor_role)
        VALUES ($1,$2,$3,$4,$5,$6,'admin')`,
      values: [saved.id, saved.status, nextStatus, scheduled ? "Admin scheduled publication" : "Admin direct publish", clean(data.sourceNotes, 4000) || "Admin validated, approved and published in one transaction.", user.id]
    });
    await client.query({
      text: `INSERT INTO cms_publish_requests (idempotency_key,actor_id,request_hash,article_id) VALUES ($1,$2,$3,$4)`,
      values: [key, user.id, requestHash, saved.id]
    });
    await client.query("COMMIT");
    return { article: updated.rows[0], replayed: false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function saveArticleTransaction(pool, user, data) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const article = await saveArticle(client, user, data);
    await client.query("COMMIT");
    return article;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function transitionArticle(pool, user, data) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query({ text: "SELECT * FROM articles WHERE id=$1 AND source_provider='newsneta-cms' FOR UPDATE", values: [data.id] });
    const article = found.rows[0];
    if (!article) throw Object.assign(new Error("Article not found"), { status: 404 });
    const to = clean(data.to, 40);
    if (!auth.transitionAllowed(user.role, article.status, to)) throw Object.assign(new Error(`Invalid ${user.role} transition from ${article.status} to ${to}`), { status: 409 });
    if (to === "reviewer_approved" && article.featured_media?.id) {
      const media = await client.query({ text: "SELECT caption, alt_text, source, copyright_owner, license, rights_confirmed, relevance_evidence FROM media_assets WHERE id=$1 FOR UPDATE", values: [article.featured_media.id] });
      const asset = media.rows[0];
      if (!asset || !asset.caption || !asset.alt_text || !asset.source || !asset.copyright_owner || !asset.license || !asset.rights_confirmed || !asset.relevance_evidence?.humanConfirmed) throw Object.assign(new Error("Media rights, relevance evidence, caption and alt text are required before approval"), { status: 409 });
      await client.query({ text: "UPDATE media_assets SET status='approved', approved_by=$1, updated_at=now() WHERE id=$2", values: [user.id, article.featured_media.id] });
      if (article.featured_media?.posterMediaId) await client.query({ text: "UPDATE media_assets SET status='approved', approved_by=$1, updated_at=now() WHERE id=$2 AND article_id=$3", values: [user.id, article.featured_media.posterMediaId, article.id] });
      await client.query({ text: `UPDATE articles SET featured_media=jsonb_set(jsonb_set(jsonb_set(featured_media,'{approvalStatus}','\"approved\"'::jsonb),'{requiresReview}','false'::jsonb),'{rightsConfirmed}','true'::jsonb), media=jsonb_build_array(jsonb_set(jsonb_set(jsonb_set(featured_media,'{approvalStatus}','\"approved\"'::jsonb),'{requiresReview}','false'::jsonb),'{rightsConfirmed}','true'::jsonb)) WHERE id=$1`, values: [article.id] });
    }
    const publishedAt = to === "published" ? "now()" : "published_at";
    const result = await client.query({
      text: `UPDATE articles SET status=$1, reviewer_id=CASE WHEN $2='reviewer' THEN $3 ELSE reviewer_id END,
        publisher_id=CASE WHEN $2='admin' THEN $3 ELSE publisher_id END, published_at=${publishedAt},
        content_revision=content_revision+1, updated_at=now() WHERE id=$4 RETURNING *`,
      values: [to, user.role, user.id, article.id]
    });
    await client.query({ text: `INSERT INTO article_workflow (article_id,from_status,to_status,action,comments,actor_id,actor_role)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, values: [article.id, article.status, to, clean(data.action, 120) || `Transition to ${to}`, clean(data.comments, 4000) || null, user.id, user.role] });
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function uploadMedia(request, pool, user) {
  if (!["reporter", "admin"].includes(user.role)) throw Object.assign(new Error("Role cannot upload media"), { status: 403 });
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) throw Object.assign(new Error("A media file is required"), { status: 400 });
  if (!allowedMime.has(file.type) || file.size > maxUpload(file.type)) throw Object.assign(new Error("Unsupported media type or file size"), { status: 400 });
  if (file.type.startsWith("video/") && !(await validVideoSignature(file))) throw Object.assign(new Error("Video file signature does not match MP4, MOV or WebM"), { status: 400 });
  const extension = clean(file.name, 180).split(".").pop()?.toLowerCase().replace(/[^a-z0-9]/g, "") || "bin";
  const key = `${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${extension}`;
  const store = getStore({ name: "newsneta-media", consistency: "strong" });
  await store.set(key, file, { metadata: { contentType: file.type, fileName: file.name, uploadedBy: user.id } });
  const publicUrl = `${new URL(request.url).origin}/.netlify/functions/media?key=${encodeURIComponent(key)}`;
  const inserted = await pool.query({
    text: `INSERT INTO media_assets (storage_key,public_url,original_url,mime_type,file_name,file_size,caption,alt_text,source,copyright_owner,license,image_type,relevance_evidence,rights_confirmed,uploaded_by)
      VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14) RETURNING *`,
    values: [key, publicUrl, file.type, clean(file.name, 500), file.size, clean(form.get("caption"), 2000) || null,
      clean(form.get("altText"), 1000) || null, clean(form.get("source"), 1000) || null,
      clean(form.get("copyrightOwner"), 1000) || null, clean(form.get("license"), 1000) || null,
      ["reporter_photo", "event_photo", "illustration"].includes(clean(form.get("imageType"), 40)) ? clean(form.get("imageType"), 40) : "reporter_photo",
      JSON.stringify({ statement: clean(form.get("relevanceEvidence"), 4000), humanConfirmed: Boolean(clean(form.get("relevanceEvidence"), 4000)), durationSeconds: Math.max(0, Math.min(180, Number(form.get("durationSeconds")) || 0)), processingStatus: "ready" }),
      String(form.get("rightsConfirmed")) === "true", user.id]
  });
  return inserted.rows[0];
}

export default async function handler(request) {
  try {
    const url = new URL(request.url);
    const action = url.searchParams.get("action") || (request.method === "GET" ? "list" : "save");
    if (action === "login") {
      const data = await request.json();
      const user = auth.authenticateCredentials(data.email, data.password, data.role, process.env);
      if (!user) return json(401, { status: "unauthorized" });
      return json(200, { status: "ok", user, token: auth.signSession(user, process.env.CMS_SESSION_SECRET) });
    }
    const user = session(request);
    if (!user) return json(401, { status: "unauthorized" });
    const { pool } = getDatabase();
    if (request.method === "GET" && action === "list") return json(200, { status: "ok", items: await listArticles(pool, user) });
    if (action === "upload") return json(201, { status: "ok", media: await uploadMedia(request, pool, user) });
    const data = await request.json();
    if (action === "save") return json(200, { status: "ok", article: await saveArticleTransaction(pool, user, data) });
    if (action === "edit-published") return json(200, { status: "ok", article: await editPublishedArticle(pool, user, data) });
    if (action === "publish-now" || action === "schedule") {
      const result = await directAdminPublish(pool, user, data, request.headers.get("Idempotency-Key") || data.idempotencyKey);
      return json(200, { status: "ok", ...result });
    }
    if (action === "transition") return json(200, { status: "ok", article: await transitionArticle(pool, user, data) });
    if (action === "delete") {
      if (user.role !== "admin") return json(403, { status: "forbidden" });
      const deleted = await pool.query({ text: "UPDATE articles SET status='deleted', content_revision=COALESCE(content_revision,0)+1, updated_at=now() WHERE id=$1 AND source_provider='newsneta-cms' RETURNING id", values: [data.id] });
      return deleted.rows.length ? json(200, { status: "ok" }) : json(404, { status: "not-found" });
    }
    return json(404, { status: "not-found" });
  } catch (error) {
    console.error(JSON.stringify({ code: "CMS_REQUEST_FAILED", message: error.message, timestamp: new Date().toISOString() }));
    return json(error.status || 500, { status: "error", message: error.status ? error.message : "CMS request failed" });
  }
}

export { directAdminPublish, editPublishedArticle, saveArticleTransaction, summaryFromBody, validVideoSignature, validatePublication, validateRemoteImage };
