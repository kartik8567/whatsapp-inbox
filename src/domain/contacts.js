export async function upsertContact(db, { waId, name = null, profileName = null, who = null }) {
  const { rows } = await db.query(
    `INSERT INTO contacts (wa_id, name, profile_name, who) VALUES ($1, $2, $3, $4)
     ON CONFLICT (wa_id) DO UPDATE SET
       profile_name = COALESCE(EXCLUDED.profile_name, contacts.profile_name),
       name = COALESCE(contacts.name, EXCLUDED.name),
       who = COALESCE(contacts.who, EXCLUDED.who),
       updated_at = now()
     RETURNING *`,
    [waId, name || null, profileName || null, who || null],
  );
  return rows[0];
}

export async function ensureConversation(db, contactId) {
  const { rows } = await db.query(
    `INSERT INTO conversations (contact_id) VALUES ($1)
     ON CONFLICT (contact_id) DO UPDATE SET contact_id = EXCLUDED.contact_id
     RETURNING *`,
    [contactId],
  );
  return rows[0];
}

/** Campaign that "owns" a contact reply: the message they replied to, else the latest campaign they got before writing. */
export async function creditFor(db, { contactId, contextWamid, at }) {
  if (contextWamid) {
    const { rows } = await db.query('SELECT campaign_id FROM messages WHERE wamid = $1 AND campaign_id IS NOT NULL', [contextWamid]);
    if (rows[0]) return { campaignId: rows[0].campaign_id, how: 'Replied to that message' };
  }
  const { rows } = await db.query(
    `SELECT campaign_id FROM messages
     WHERE contact_id = $1 AND direction = 'out' AND campaign_id IS NOT NULL AND created_at <= $2
     ORDER BY created_at DESC LIMIT 1`,
    [contactId, at],
  );
  return rows[0] ? { campaignId: rows[0].campaign_id, how: 'Latest campaign they got before writing' } : { campaignId: null, how: null };
}
