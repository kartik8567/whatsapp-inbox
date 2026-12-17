// Message templates: synced from the WhatsApp Business Account, submitted for review from here.
import { conflict } from '../lib/errors.js';

export async function syncTemplates(ctx) {
  const list = await ctx.wa.listTemplates();
  let n = 0;
  for (const t of list) {
    if (!t?.name || !/^[a-z0-9_]+$/.test(t.name)) continue;
    await ctx.db.query(
      `INSERT INTO templates (name, language, category, status, components, meta_id, rejected_reason, synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT (name, language) DO UPDATE SET category = EXCLUDED.category, status = EXCLUDED.status, components = EXCLUDED.components,
         meta_id = EXCLUDED.meta_id, rejected_reason = EXCLUDED.rejected_reason, synced_at = now(), updated_at = now()
       WHERE (templates.status, templates.components, templates.category) IS DISTINCT FROM (EXCLUDED.status, EXCLUDED.components, EXCLUDED.category)
          OR templates.synced_at IS NULL OR templates.synced_at < now() - interval '1 hour'`,
      [t.name, t.language || 'en', ['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(t.category) ? t.category : 'UTILITY',
        t.status || 'PENDING', JSON.stringify(t.components || []), t.id ? String(t.id) : null, t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null],
    );
    n++;
  }
  return { synced: n };
}

/** Submits a template for review. A media header gets an example handle uploaded first. Existing names are skipped. */
export async function submitTemplate(ctx, { name, language, category, components, headerExample }) {
  const local = await ctx.db.query('SELECT status FROM templates WHERE name = $1 AND language = $2', [name, language]);
  if (local.rows[0]) throw conflict(`Template ${name} already exists (${local.rows[0].status}).`, 'exists');
  const remote = (await ctx.wa.listTemplates()).find((t) => t.name === name && (t.language || 'en') === language);
  if (remote) throw conflict(`Template ${name} already exists at WhatsApp (${remote.status}).`, 'exists');
  const comps = structuredClone(components);
  const header = comps.find((c) => c.type === 'HEADER' && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(c.format));
  if (header && headerExample) {
    const handle = await ctx.wa.uploadForHandle(Buffer.from(headerExample.base64, 'base64'), headerExample.mimeType);
    header.example = { header_handle: [handle] };
  }
  const res = await ctx.wa.createTemplate({ name, language, category, components: comps });
  const { rows } = await ctx.db.query(
    `INSERT INTO templates (name, language, category, status, components, meta_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [name, language, category, res.status || 'PENDING', JSON.stringify(comps), res.id ? String(res.id) : null],
  );
  return rows[0];
}
