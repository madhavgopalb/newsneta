async function getFeedControl(client, { forUpdate = false } = {}) {
  const result = await client.query(`SELECT id,enabled,updated_by,updated_by_role,updated_at
    FROM feed_control WHERE id=1${forUpdate ? " FOR UPDATE" : ""}`);
  return result.rows[0] || { id: 1, enabled: true, updated_by: null, updated_by_role: null, updated_at: null };
}

async function feedsEnabled(client) {
  return (await getFeedControl(client)).enabled !== false;
}

module.exports = { feedsEnabled, getFeedControl };
