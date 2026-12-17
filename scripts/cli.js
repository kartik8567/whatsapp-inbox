// Admin command line, the replacement for the functions that used to be run by hand in the Apps Script editor.
//   npm run cli -- create-user <email> "<name>" <agent|admin>       (password from the PASSWORD env variable)
//   npm run cli -- set-password <email>                             (password from PASSWORD)
//   npm run cli -- disable-user <email>
//   npm run cli -- campaigns
//   npm run cli -- campaign-preview <id> | campaign-start <id> | campaign-stop <id> | campaign-retry-limited <id>
//   npm run cli -- templates-sync
//   npm run cli -- journeys <off|test|live> [testNumber]
//   npm run cli -- profile-photo <file.png|jpg>
//   npm run cli -- jobs
import { readFileSync } from 'node:fs';
import { buildContext } from '../src/context.js';
import { createUser, hashPassword, validatePassword } from '../src/domain/auth.js';
import { previewCampaign, retryLimited, startCampaign, stopCampaign } from '../src/domain/campaigns.js';
import { setJourneyMode } from '../src/domain/journeys.js';
import { syncTemplates } from '../src/domain/templates.js';

const [cmd, ...args] = process.argv.slice(2);
const ctx = buildContext('cli', {});
const print = (x) => console.log(typeof x === 'string' ? x : JSON.stringify(x, null, 2));
const password = () => {
  const pw = process.env.PASSWORD;
  if (!pw) throw new Error('Set the PASSWORD environment variable (it is not taken as an argument, so it stays out of shell history).');
  validatePassword(pw);
  return pw;
};

const commands = {
  'create-user': async ([email, name, role = 'agent']) => print(await createUser(ctx.db, { email, name, role, password: password() })),
  'set-password': async ([email]) => {
    const { rowCount } = await ctx.db.query('UPDATE users SET password_hash = $2 WHERE lower(email) = lower($1)', [email, await hashPassword(password())]);
    await ctx.db.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE lower(email) = lower($1))', [email]);
    print(rowCount ? 'password changed; their sessions were signed out' : 'no such user');
  },
  'disable-user': async ([email]) => {
    const { rowCount } = await ctx.db.query('UPDATE users SET disabled = true WHERE lower(email) = lower($1)', [email]);
    await ctx.db.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE lower(email) = lower($1))', [email]);
    print(rowCount ? 'disabled' : 'no such user');
  },
  campaigns: async () => print((await ctx.db.query('SELECT id, key, kind, status, template_name, first_sent_at FROM campaigns ORDER BY id')).rows),
  'campaign-preview': async ([id]) => print(await previewCampaign(ctx, Number(id))),
  'campaign-start': async ([id]) => print(await startCampaign(ctx, Number(id))),
  'campaign-stop': async ([id]) => print(await stopCampaign(ctx, Number(id))),
  'campaign-retry-limited': async ([id]) => print(await retryLimited(ctx, Number(id))),
  'templates-sync': async () => print(await syncTemplates(ctx)),
  journeys: async ([mode, testTo]) => print(await setJourneyMode(ctx, { mode, testTo })),
  'profile-photo': async ([file]) => {
    const bytes = readFileSync(file);
    const type = /\.png$/i.test(file) ? 'image/png' : 'image/jpeg';
    const handle = await ctx.wa.uploadForHandle(bytes, type);
    print(await ctx.wa.updateBusinessProfile({ profile_picture_handle: handle }));
  },
  jobs: async () => print((await ctx.db.query('SELECT queue, status, count(*)::int AS n FROM jobs GROUP BY 1, 2 ORDER BY 1, 2')).rows),
};

try {
  if (!commands[cmd]) {
    print(readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
    process.exitCode = cmd ? 1 : 0;
  } else {
    await commands[cmd](args);
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await ctx.db.end();
}
