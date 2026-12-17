// Instant replies to taps and common messages (ported from the webhook bot: same intents, same layout:
// bold key lines, emojis, reply buttons / a CTA link). Event details come from config/autoreply.json.
import { firstName } from '../lib/phone.js';

export function replyFor(intent, name, { event, brand }) {
  const first = firstName(name);
  const joinButton = { id: 'join', title: '📲 Send join link' };
  switch (intent) {
    case 'join':
      return {
        type: 'interactive',
        interactive: {
          type: 'cta_url',
          header: { type: 'image', image: { link: event.posterUrl } },
          body: { text: [`✅ *You're in, ${first}!*`, '', `🎓 *${event.name}*`, `📅 ${event.when}`, '', `🔑 Passcode: *${event.passcode}*`, '',
            "⏰ We'll remind you here *1 hour before*.", '📌 Pin this chat so the link is handy!'].join('\n') },
          footer: { text: brand.messageFooter },
          action: { name: 'cta_url', parameters: { display_text: 'Join the session', url: event.joinUrl } },
        },
      };
    case 'remind':
      return buttons([`Done ✅ We'll message you here at ${event.reminderAt} with your join link.`, '', 'Want it now? Tap below 👇'].join('\n'), [joinButton]);
    case 'advisor':
      return {
        type: 'interactive',
        interactive: {
          type: 'cta_url',
          body: { text: [`Sure! 🙌 An advisor from *${brand.shortName}* will message you shortly.`, '', "Can't wait? Chat with us now 👇"].join('\n') },
          action: { name: 'cta_url', parameters: { display_text: 'Chat with an advisor', url: event.advisorUrl } },
        },
      };
    case 'stop':
      return { type: 'text', text: { body: "You're unsubscribed ✅ You won't get any more updates from us." } };
    case 'hello':
      return buttons([`Hey ${first}! 👋`, '', `🚨 *${event.name}*`, `📅 ${event.when}`, '💻 *FREE* and online', '', 'Tap below to get your join link 👇'].join('\n'),
        [joinButton, { id: 'remind', title: '⏰ Remind me' }, { id: 'advisor', title: '💬 Talk to advisor' }]);
    default:
      return buttons(['Thanks for your message! 🙏 Our team will reply soon.', '', 'Meanwhile, tap below for your join link 👇'].join('\n'), [joinButton]);
  }
}

function buttons(text, list) {
  return {
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text },
      action: { buttons: list.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) },
    },
  };
}

/** Text shown in the chat for an outbound message we built. */
export function displayText(msg) {
  if (msg.type === 'text') return msg.text.body;
  const i = msg.interactive;
  const extra = i.type === 'cta_url' ? [`🔗 ${i.action.parameters.display_text}`] : (i.action.buttons || []).map((b) => `▫️ ${b.reply.title}`);
  return [i.body.text, '', ...extra].join('\n');
}
