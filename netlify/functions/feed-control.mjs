import { getDatabase } from "@netlify/database";
import cmsAuth from "../lib/cms-auth.js";
import feedControl from "../lib/feed-control.js";

const { getFeedControl } = feedControl;
const json = (status, body) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const bearer = request => String(request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
const session = request => cmsAuth.verifySession(bearer(request), process.env.CMS_SESSION_SECRET);

function nextFiveMinuteRun(now = new Date()) {
  const next = new Date(now);
  next.setUTCSeconds(0, 0);
  next.setUTCMinutes(Math.floor(next.getUTCMinutes() / 5) * 5 + 5);
  return next.toISOString();
}

async function feedStatus(pool) {
  const [controlResult, latestResult, successResult, auditResult] = await Promise.all([
    pool.query("SELECT id,enabled,updated_by,updated_by_role,updated_at FROM feed_control WHERE id=1"),
    pool.query(`SELECT status,started_at,finished_at,duration_ms,articles_fetched,articles_inserted,articles_updated,errors
      FROM ingestion_runs ORDER BY started_at DESC LIMIT 1`),
    pool.query(`SELECT finished_at FROM ingestion_runs
      WHERE status IN ('success','success-no-new-articles','partial') AND finished_at IS NOT NULL
      ORDER BY finished_at DESC LIMIT 1`),
    pool.query(`SELECT enabled,action,actor_id,actor_role,created_at
      FROM feed_control_audit ORDER BY created_at DESC LIMIT 20`)
  ]);
  const control = controlResult.rows[0] || { enabled: true };
  return {
    enabled: control.enabled !== false,
    updatedBy: control.updated_by || null,
    updatedByRole: control.updated_by_role || null,
    updatedAt: control.updated_at || null,
    lastSuccessfulRefresh: successResult.rows[0]?.finished_at || null,
    nextScheduledRefresh: control.enabled === false ? null : nextFiveMinuteRun(),
    execution: latestResult.rows[0] || null,
    audit: auditResult.rows
  };
}

export default async function handler(request) {
  const user = session(request);
  if (user?.role !== "admin") return json(403, { status: "forbidden" });
  const { pool } = getDatabase();
  try {
    if (request.method === "GET") return json(200, { status: "ok", feed: await feedStatus(pool) });
    if (request.method !== "POST") return json(405, { status: "method-not-allowed" });
    const data = await request.json();
    if (typeof data.enabled !== "boolean") return json(400, { status: "invalid-request", message: "enabled must be true or false" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const current = await getFeedControl(client, { forUpdate: true });
      if (current.enabled !== data.enabled) {
        await client.query({
          text: `UPDATE feed_control SET enabled=$1,updated_by=$2,updated_by_role=$3,updated_at=now() WHERE id=1`,
          values: [data.enabled, user.email || user.id, user.role]
        });
        await client.query({
          text: `INSERT INTO feed_control_audit (enabled,action,actor_id,actor_role)
            VALUES ($1,$2,$3,$4)`,
          values: [data.enabled, data.enabled ? "resume-live-feeds" : "pause-live-feeds", user.id, user.role]
        });
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    return json(200, { status: "ok", feed: await feedStatus(pool) });
  } catch (error) {
    console.error(JSON.stringify({ code: "FEED_CONTROL_FAILED", message: error.message, timestamp: new Date().toISOString() }));
    return json(500, { status: "error", message: "Feed control is temporarily unavailable" });
  }
}

export { feedStatus, nextFiveMinuteRun };
