// Brand, messaging rules and auto-reply content: JSON files under config/, validated at startup.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (name) => JSON.parse(readFileSync(new URL(`../../config/${name}`, import.meta.url), 'utf8'));
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const digitsList = z.array(z.string().regex(/^\d{1,16}$/));

const brandSchema = z.object({
  name: z.string().min(1),
  shortName: z.string().min(1),
  portalName: z.string().min(1),
  chatsName: z.string().min(1),
  whatsappNumber: z.string().min(4),
  website: z.string().url(),
  contactEmail: z.string().email(),
  timezone: z.string().refine((tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }, 'unknown time zone'),
  timezoneLabel: z.string().min(1),
  logo: z.string().startsWith('/'),
  icons: z.object({ icon192: z.string(), icon512: z.string(), maskable512: z.string(), badge96: z.string() }),
  colors: z.object({ accent: hex, accentDark: hex, header: hex, headerDark: hex, background: hex }),
  testNumbers: digitsList,
  quickReplies: z.array(z.string().min(1)).max(30),
  messageFooter: z.string().max(60),
  locale: z.string().default('en-GB'),
  // Optional fallback names/descriptions for campaigns, keyed by template name: { tpl: { name, bio } }.
  campaignCatalog: z.record(z.string(), z.object({ name: z.string(), bio: z.string() })).default({}),
});

const messagingSchema = z.object({
  replyWindowHours: z.number().positive().max(72),
  marketingBlockedPrefixes: digitsList,
  restrictedPrefixes: digitsList,
  teamNumbers: digitsList,
  journeys: z.object({
    quietHoursStart: z.string().regex(/^\d{2}:\d{2}$/),
    quietHoursEnd: z.string().regex(/^\d{2}:\d{2}$/),
    anyTimeTemplates: z.array(z.string()),
    marketingGapHours: z.number().min(0),
    maxPerTick: z.number().int().positive(),
    defaultMaxAgeHours: z.number().positive(),
    maxAgeHours: z.record(z.string(), z.number().positive()),
  }),
  failureReasons: z.record(z.string(), z.string()),
});

const autoreplySchema = z.object({
  enabled: z.boolean(),
  otherCooldownMinutes: z.number().min(0),
  // Which intents get an instant reply. The original bot answered all six; the demo config answers button taps only.
  intents: z.array(z.enum(['join', 'remind', 'advisor', 'stop', 'hello', 'other'])).default(['join', 'remind', 'advisor', 'stop', 'hello', 'other']),
  event: z.object({
    name: z.string(), when: z.string(), reminderAt: z.string(), joinUrl: z.string().url(), passcode: z.string(),
    posterUrl: z.string().url(), pageUrl: z.string().url(), advisorUrl: z.string().url(), tag: z.string(),
  }),
});

export function loadFiles() {
  return {
    brand: brandSchema.parse(read('brand.json')),
    messaging: messagingSchema.parse(read('messaging.json')),
    autoreply: autoreplySchema.parse(read('autoreply.json')),
  };
}
