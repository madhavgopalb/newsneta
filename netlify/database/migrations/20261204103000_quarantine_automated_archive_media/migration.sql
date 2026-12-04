-- A resolver-level policy is not article-specific human approval. Preserve the
-- candidate metadata, but stop publishing legacy Commons matches that used the
-- old automated approval statement.
UPDATE articles
SET featured_media = jsonb_set(
      jsonb_set(
        jsonb_set(featured_media, '{approvalStatus}', '"pending"'::jsonb, true),
        '{requiresReview}', 'true'::jsonb, true
      ),
      '{relevanceEvidence,humanConfirmed}', 'false'::jsonb, true
    ),
    content_revision = COALESCE(content_revision, 0) + 1,
    updated_at = now()
WHERE source_provider <> 'newsneta-cms'
  AND lower(COALESCE(featured_media->>'source', '')) = 'wikimedia commons'
  AND lower(COALESCE(featured_media->>'imageType', featured_media->>'image_type', '')) = 'archive'
  AND COALESCE(
    featured_media->'relevanceEvidence'->>'statement',
    featured_media->'relevance_evidence'->>'statement',
    ''
  ) = 'NewsNeta editor approved the licensed Commons resolver; this file photo met the configured subject relevance threshold';
