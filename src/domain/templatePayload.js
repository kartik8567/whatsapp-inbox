// Builds the `template` message body from a stored template definition: header media, body variables
// ({{1}}…{{n}}) and dynamic URL button suffixes. Ported from the journey sender (jrSendOne_).
export function bodyText(components) {
  return (components || []).find((c) => c.type === 'BODY')?.text || '';
}

export const bodyParamCount = (components) =>
  Math.max(0, ...(bodyText(components).match(/\{\{(\d+)\}\}/g) || []).map((x) => Number(x.replace(/\D/g, ''))));

export function renderBody(components, vars) {
  return bodyText(components).replace(/\{\{(\d+)\}\}/g, (_, n) => String(vars[Number(n) - 1] ?? ''));
}

export function buildTemplatePayload({ to, template, vars = [], mediaUrl = null, buttons = [] }) {
  const comps = [];
  let b = 0;
  for (const c of template.components || []) {
    if (c.type === 'HEADER' && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(c.format) && mediaUrl) {
      const kind = c.format.toLowerCase();
      comps.push({ type: 'header', parameters: [{ type: kind, [kind]: { link: mediaUrl } }] });
    }
    if (c.type === 'BODY') {
      const n = bodyParamCount([c]);
      if (n) comps.push({ type: 'body', parameters: vars.slice(0, n).map((x) => ({ type: 'text', text: String(x) })) });
    }
    if (c.type === 'BUTTONS') {
      (c.buttons || []).forEach((x, i) => {
        if (x.type === 'URL' && /\{\{1\}\}/.test(x.url || '')) {
          comps.push({ type: 'button', sub_type: 'url', index: String(i), parameters: [{ type: 'text', text: String(buttons[b++] ?? '') }] });
        }
      });
    }
  }
  return { to, type: 'template', template: { name: template.name, language: { code: template.language || 'en' }, components: comps } };
}
