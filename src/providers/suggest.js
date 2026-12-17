// Suggested replies for incoming messages (the original drafted them with Claude in a sheet column).
// Default: a rule-based drafter that needs no network. With ANTHROPIC_API_KEY set: the Claude Messages API.
import { firstName } from '../lib/phone.js';
import { intentOf } from '../lib/intents.js';

export function createSuggester(env, { brand }, log, { fetchImpl = fetch } = {}) {
  const rules = createRuleSuggester(brand);
  if (!env.ANTHROPIC_API_KEY) return rules;
  return {
    kind: 'anthropic',
    async suggest(ctx) {
      try {
        const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
          body: JSON.stringify({
            model: env.SUGGEST_MODEL,
            max_tokens: 300,
            system: `You draft WhatsApp replies for the team at ${brand.name} (${brand.website}). Write one short, warm reply ` +
              '(25-70 words) in the language the person used. Use WhatsApp *bold* sparingly. Never invent prices, dates or promises; ' +
              'offer a call when you are unsure. Reply with the message text only.',
            messages: [{ role: 'user', content: `Contact: ${ctx.name || 'unknown'}\nConversation (oldest first):\n${ctx.transcript}\n\nDraft our next reply.` }],
          }),
          signal: AbortSignal.timeout(20_000),
        });
        const data = await res.json();
        const text = data?.content?.find((c) => c.type === 'text')?.text?.trim();
        if (!res.ok || !text) throw new Error(data?.error?.message || `status ${res.status}`);
        return text.slice(0, 1000);
      } catch (err) {
        log.warn({ err: err.message }, 'suggestion via API failed; using the rule-based draft');
        return rules.suggest(ctx);
      }
    },
  };
}

export function createRuleSuggester(brand) {
  return {
    kind: 'rules',
    async suggest({ name, lastText }) {
      const first = firstName(name);
      const t = String(lastText || '').toLowerCase();
      if (intentOf(t) === 'stop') return '';
      if (/fee|price|cost|how much|emi|instal|discount|pay/.test(t)) return `Hi ${first}! Happy to help with fees 🙂 The full fee breakdown and instalment options are on our course page. Can I give you a quick call to walk you through it? 📞`;
      if (/date|start|batch|cohort|when|schedule|timing|weekend/.test(t)) return `Hi ${first}! The next cohorts and start dates are listed here 👉 ${brand.website}/courses. Would weekday evenings or weekends suit you better?`;
      if (/certif|job|placement|career|salary|interview/.test(t)) return `Great question, ${first}! Our courses end with a portfolio project and career support sessions. Shall I share a couple of past student projects with you?`;
      if (/thank|thanks|ok|okay|great|cool|👍/.test(t)) return `You're welcome, ${first}! 🙏 Let me know if there's anything else I can help with.`;
      if (/call|phone|speak|talk|advisor/.test(t)) return `Sure ${first}! 📞 What time works best for a quick call today or tomorrow?`;
      if (intentOf(t) === 'hello') return `Hi ${first}! 👋 Thanks for messaging *${brand.name}*. Which course are you interested in?`;
      return `Hi ${first}! Thanks for your message 🙏 Let me check and get back to you shortly. Is there a good time for a quick call?`;
    },
  };
}
