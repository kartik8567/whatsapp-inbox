// Users and sessions. Passwords: bcrypt (cost 12). Sessions: a random 256-bit token in an HttpOnly cookie;
// only its SHA-256 is stored, so a database leak doesn't leak live sessions.
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { badRequest, conflict } from '../lib/errors.js';

export const SESSION_COOKIE = 'wainbox_session';
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export const hashPassword = (pw) => bcrypt.hash(pw, 12);

export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10 || pw.length > 200) throw badRequest('Passwords need 10 to 200 characters.');
}

export async function createUser(db, { email, name, role = 'agent', password }) {
  validatePassword(password);
  const hash = await hashPassword(password);
  const { rows } = await db.query(
    `INSERT INTO users (email, name, role, password_hash) VALUES ($1, $2, $3, $4)
     ON CONFLICT ((lower(email))) DO NOTHING RETURNING id, email, name, role, created_at`,
    [email.trim().toLowerCase(), name.trim(), role, hash],
  );
  if (!rows[0]) throw conflict('A user with that email already exists.', 'exists');
  return rows[0];
}

/** Returns the user when the email + password match; always spends the same bcrypt time. */
export async function checkLogin(db, email, password) {
  const { rows } = await db.query('SELECT * FROM users WHERE lower(email) = lower($1)', [String(email || '').trim()]);
  const u = rows[0];
  const ok = await bcrypt.compare(String(password || ''), u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok || u.disabled) return null;
  await db.query('UPDATE users SET last_login_at = now() WHERE id = $1', [u.id]);
  return u;
}

export async function createSession(db, userId, { ttlDays, ip, userAgent }) {
  const token = randomBytes(32).toString('base64url');
  await db.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at, ip, user_agent) VALUES ($1, $2, now() + ($3 || ' days')::interval, $4, $5)`,
    [sha256(token), userId, String(ttlDays), ip || null, String(userAgent || '').slice(0, 200)],
  );
  return token;
}

export async function findSession(db, token) {
  if (!token || token.length > 100) return null;
  const { rows } = await db.query(
    `SELECT s.token_hash, s.last_seen_at, u.id, u.email, u.name, u.role
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND NOT u.disabled`,
    [sha256(token)],
  );
  const s = rows[0];
  if (s && Date.now() - new Date(s.last_seen_at).getTime() > 5 * 60_000) {
    db.query('UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1', [s.token_hash]).catch(() => {});
  }
  return s ? { id: s.id, email: s.email, name: s.name, role: s.role, tokenHash: s.token_hash } : null;
}

export const deleteSession = (db, token) => db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(String(token || ''))]);
export const hashToken = sha256;
