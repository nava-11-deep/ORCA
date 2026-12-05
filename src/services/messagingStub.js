/**
 * Queue-only messaging adapter. Real WhatsApp delivery is performed by each
 * member's local bot worker; this module must never mark messages as sent.
 */
const db = require("../db");

async function processQueuedMessages(clientOrCampaignId, maybeCampaignId) {
  const isClient = typeof clientOrCampaignId === "object" && typeof clientOrCampaignId.query === "function";
  const client = isClient ? clientOrCampaignId : db;
  const campaignId = isClient ? maybeCampaignId : clientOrCampaignId;
  const result = await client.query(
    `SELECT COUNT(*)::int AS count FROM orca.campaign_messages WHERE campaign_id = $1 AND status = 'queued'`,
    [campaignId]
  );
  return { deliveredCount: 0, failedCount: 0, queuedCount: result.rows[0].count, total: result.rows[0].count };
}

module.exports = { processQueuedMessages };
