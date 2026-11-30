// Wedding Enquiry Tracker — Cloudflare Worker API backed by D1.
// Static frontend lives in /public and is served by Workers Static Assets.

import initSql from '../migrations/0001_init.sql';
import invitesSql from '../migrations/0002_invites.sql';
import stageHistorySql from '../migrations/0003_stage_history.sql';
import securitySql from '../migrations/0004_security.sql';
import essentialSql from '../migrations/0005_essential_fields.sql';
import commonPasswordsText from './common-passwords.txt';

const SESSION_COOKIE = '__Host-wet_session';
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // absolute maximum
const SESSION_IDLE_MS = 8 * 60 * 60 * 1000; // signed out after 8 hours without activity
const SESSION_TOUCH_MS = 5 * 60 * 1000; // how often "last seen" is written
const PBKDF2_ITERATIONS = 100000; // Workers' maximum for PBKDF2
const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const IP_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_IP_FAILURES = 30; // failed sign-ins from one network address per 15 minutes, across all accounts
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const RESTORE_DAYS = 30;
const ADMIN_MIN_PASSWORD = 8;

const FIELD_TYPES = ['text', 'textarea', 'email', 'phone', 'number', 'date', 'select', 'checkbox', 'duration'];
const COMMON_PASSWORDS = new Set(commonPasswordsText.split('\n').map((p) => p.trim().toLowerCase()).filter(Boolean));

// Sent with every API response. Static files get the same set from public/_headers.
const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
};

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }
    try {
      // Never store plaintext: without the key the app refuses to run and says what to fix.
      // This is checked before anything touches the database, so a new, empty database stays
      // empty (ready for data to be imported) until the key is set.
      const keyProblem = await loadCipher(env);
      if (keyProblem) {
        if (url.pathname === '/api/setup' && request.method === 'GET') {
          return json({ needsSetup: false, appName: 'Wedding Enquiries', configError: keyProblem });
        }
        throw new HttpError(503, keyProblem, { code: 'config' });
      }
      await ensureSchema(env.DB);
      ctx?.waitUntil(maintenance(env.DB, false).catch((err) => console.error('maintenance', err)));
      return await route(request, env, url);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message, ...(err.extra || {}) }, err.status);
      console.error(err);
      return json({ error: 'Something went wrong on the server. Please try again.' }, 500);
    }
  },

  // Daily clean-up (see "triggers" in wrangler.jsonc), so it also runs on quiet days.
  async scheduled(event, env, ctx) {
    await ensureSchema(env.DB);
    if (await loadCipher(env)) return;
    ctx.waitUntil(maintenance(env.DB, true));
  },
};

// ---------------------------------------------------------------------------
// Encryption at rest. Enquiry details and notes are encrypted with AES-256-GCM before they
// reach the database, using a key held as a Worker secret (DATA_ENCRYPTION_KEY), never in the repo.
// Stored form: "v1.<key id>:<iv>:<ciphertext>" (base64). Rows written before encryption was
// switched on are plain JSON; they still read fine and are encrypted in the background.

const ENC_VERSION = 'v1';
let cipher = null; // { current: { id, key }, keys: Map<id, CryptoKey> }
let cipherSource = null;

async function importDataKey(text, name) {
  let raw;
  try {
    raw = unb64(String(text).trim());
  } catch {
    raw = null;
  }
  if (!raw || raw.length !== 32) {
    throw new Error(`${name} must be 32 random bytes written in base64 (44 characters). Create one with: openssl rand -base64 32`);
  }
  const id = (await sha256Bytes(raw)).slice(0, 8).replace(/[+/=]/g, 'x');
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { id, key };
}

// Returns a message for the admin when the key is missing or wrong, otherwise null.
async function loadCipher(env) {
  const source = `${env.DATA_ENCRYPTION_KEY || ''}|${env.DATA_ENCRYPTION_KEY_OLD || ''}`;
  if (cipher && cipherSource === source) return null;
  cipher = null;
  if (!env.DATA_ENCRYPTION_KEY) {
    return 'This app isn’t ready yet: the data encryption key hasn’t been set. An admin needs to add a secret called ' +
      'DATA_ENCRYPTION_KEY in Cloudflare (Workers & Pages → this app → Settings → Variables and secrets). See “Encryption key” in the README.';
  }
  try {
    const current = await importDataKey(env.DATA_ENCRYPTION_KEY, 'DATA_ENCRYPTION_KEY');
    const keys = new Map([[current.id, current.key]]);
    if (env.DATA_ENCRYPTION_KEY_OLD) {
      const old = await importDataKey(env.DATA_ENCRYPTION_KEY_OLD, 'DATA_ENCRYPTION_KEY_OLD');
      keys.set(old.id, old.key);
    }
    cipher = { current, keys };
    cipherSource = source;
    return null;
  } catch (err) {
    return `This app isn’t ready yet: ${err.message}`;
  }
}

const encPrefix = () => `${ENC_VERSION}.${cipher.current.id}:`;
const isCurrentCipher = (stored) => typeof stored === 'string' && stored.startsWith(encPrefix());

// `purpose` (e.g. "enquiries.data") is bound to the ciphertext, so a value can't be moved to another column.
async function encrypt(plaintext, purpose) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(purpose) }, cipher.current.key, enc.encode(plaintext));
  return `${encPrefix()}${b64(iv)}:${b64(new Uint8Array(ct))}`;
}

async function decrypt(stored, purpose) {
  if (typeof stored !== 'string' || !stored.startsWith(`${ENC_VERSION}.`)) return stored; // not encrypted yet
  const [head, iv, ct] = stored.split(':');
  const key = cipher.keys.get(head.slice(ENC_VERSION.length + 1));
  if (!key) throw new Error('Data was encrypted with a key that is no longer configured (set DATA_ENCRYPTION_KEY_OLD).');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: enc.encode(purpose) }, key, unb64(ct));
  return new TextDecoder().decode(pt);
}

const encryptData = (data) => encrypt(JSON.stringify(data), 'enquiries.data');
const decryptData = async (stored) => parseJson(await decrypt(stored, 'enquiries.data'), {});
const encryptMessage = (text) => encrypt(text, 'activity.message');
const decryptMessage = (stored) => decrypt(stored, 'activity.message');

// ---------------------------------------------------------------------------
// Background upkeep: encrypt rows that are still plaintext (or use an old key), purge enquiries
// deleted over 30 days ago, and apply the optional data-retention setting.

let lastMaintenance = 0;
let encryptionDone = false;

async function maintenance(db, force) {
  if (!encryptionDone) encryptionDone = await encryptExistingRows(db);
  if (!force && Date.now() - lastMaintenance < 60 * 60 * 1000) return;
  lastMaintenance = Date.now();
  // Check again every hour, e.g. after a database restore brought back older plaintext rows.
  encryptionDone = await encryptExistingRows(db);
  await purgeDeleted(db);
  await applyRetention(db);
  await db.batch([
    db.prepare('DELETE FROM login_failures WHERE at < ?').bind(Date.now() - IP_FAILURE_WINDOW_MS),
    db.prepare('DELETE FROM login_challenges WHERE expires_at < ?').bind(Date.now()),
    db.prepare('DELETE FROM sessions WHERE expires_at < ? OR last_seen < ?').bind(Date.now(), Date.now() - SESSION_IDLE_MS),
  ]);
}

// Re-encrypts up to a few thousand rows per run in batches of 100. Each update only applies if the row
// hasn't changed in the meantime, so it never overwrites someone's edit. Returns true when nothing is left.
async function encryptExistingRows(db) {
  const like = encPrefix() + '%';
  const jobs = [
    { table: 'enquiries', column: 'data', purpose: 'enquiries.data' },
    { table: 'activity', column: 'message', purpose: 'activity.message' },
  ];
  for (let round = 0; round < 30; round++) {
    let left = false;
    for (const job of jobs) {
      const { results } = await db.prepare(`SELECT id, ${job.column} AS v FROM ${job.table} WHERE ${job.column} NOT LIKE ? LIMIT 100`).bind(like).all();
      if (!results.length) continue;
      left = true;
      const statements = [];
      for (const row of results) {
        const plain = await decrypt(row.v, job.purpose);
        statements.push(db.prepare(`UPDATE ${job.table} SET ${job.column} = ? WHERE id = ? AND ${job.column} = ?`)
          .bind(await encrypt(plain, job.purpose), row.id, row.v));
      }
      await db.batch(statements);
    }
    if (!left) return true;
  }
  return false;
}

async function purgeDeleted(db) {
  const cutoff = `-${RESTORE_DAYS} days`;
  await db.batch([
    db.prepare("DELETE FROM activity WHERE enquiry_id IN (SELECT id FROM enquiries WHERE deleted_at < datetime('now', ?))").bind(cutoff),
    db.prepare("DELETE FROM enquiries WHERE deleted_at < datetime('now', ?)").bind(cutoff),
  ]);
}

// Australian Privacy Principle 11.2: don't keep personal information longer than needed. When an admin
// turns this on, lost enquiries untouched for N months lose names, emails, phones and notes; stats remain.
async function applyRetention(db) {
  const months = Number(await getSetting(db, 'retention_months', '0'));
  if (!(months > 0)) return;
  const fields = await loadFields(db, true);
  const contact = fields.filter((f) => f.type === 'email' || f.type === 'phone' || f.key === 'name');
  const titleField = fields.find((f) => !f.archived && f.type === 'text');
  const { results } = await db.prepare(
    `SELECT e.id, e.data FROM enquiries e JOIN stages s ON s.id = e.stage_id
     WHERE s.is_lost = 1 AND e.scrubbed_at IS NULL AND e.deleted_at IS NULL AND e.updated_at < datetime('now', ?) LIMIT 200`
  ).bind(`-${Math.floor(months)} months`).all();
  if (!results.length) return;
  const statements = [];
  for (const row of results) {
    const data = await decryptData(row.data);
    for (const f of contact) delete data[f.key];
    if (titleField) data[titleField.key] = `Enquiry #${row.id} (contact details removed)`;
    statements.push(
      db.prepare("UPDATE enquiries SET data = ?, scrubbed_at = datetime('now') WHERE id = ? AND data = ?").bind(await encryptData(data), row.id, row.data),
      db.prepare("DELETE FROM activity WHERE enquiry_id = ? AND kind = 'note'").bind(row.id),
      db.prepare("INSERT INTO activity (enquiry_id, user_id, kind, message) VALUES (?, NULL, 'updated', ?)")
        .bind(row.id, await encryptMessage(`Contact details and notes removed after ${months} months (data retention setting)`)),
    );
  }
  statements.push(db.prepare("INSERT INTO audit_log (user_name, action, detail) VALUES ('System', 'Data retention', ?)")
    .bind(`Removed contact details from ${results.length} lost enquiries older than ${months} months`));
  await db.batch(statements);
}

// ---------------------------------------------------------------------------
// Schema: each migration runs automatically the first time the app starts without its table.

// Each migration runs once: when its table (or table.column) doesn't exist yet.
const MIGRATIONS = [
  { file: '0001_init.sql', table: 'settings', sql: initSql },
  { file: '0002_invites.sql', table: 'invites', sql: invitesSql },
  { file: '0003_stage_history.sql', table: 'enquiries', column: 'stage_history', sql: stageHistorySql },
  { file: '0004_security.sql', table: 'audit_log', sql: securitySql },
  { file: '0005_essential_fields.sql', table: 'fields', column: 'essential', sql: essentialSql },
];

let schemaReady = null;

function sqlStatements(text) {
  return text
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((sql) => sql.replace(/\s+--[^'\n]*$/gm, '').trim())
    .filter(Boolean);
}

function ensureSchema(db) {
  schemaReady ??= (async () => {
    const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    const tables = new Set(results.map((r) => r.name));
    // Wrangler's own record of applied migrations. Recording ours here means `wrangler d1 migrations
    // apply` (used by `npm run deploy`) skips them instead of failing on columns that already exist.
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
         applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`
    ).run();
    for (const m of MIGRATIONS) {
      let present = false;
      if (m.column) {
        if (tables.has(m.table)) {
          const cols = await db.prepare('SELECT name FROM pragma_table_info(?)').bind(m.table).all();
          present = cols.results.some((c) => c.name === m.column);
        }
      } else present = tables.has(m.table);
      const record = db.prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)').bind(m.file);
      if (present) await record.run();
      else await db.batch([...sqlStatements(m.sql).map((sql) => db.prepare(sql)), record]);
      tables.add(m.table);
    }
  })().catch((err) => {
    schemaReady = null; // retry on the next request
    throw err;
  });
  return schemaReady;
}

// ---------------------------------------------------------------------------
// Routing

async function route(request, env, url) {
  const method = request.method;
  const parts = url.pathname.replace(/^\/api\//, '').replace(/\/$/, '').split('/');
  const db = env.DB;

  // Mutating requests must be JSON and come from this site's own pages. Together with
  // SameSite cookies, these block cross-site request forgery.
  if (method !== 'GET' && method !== 'HEAD') {
    const ct = request.headers.get('content-type') || '';
    if (!ct.includes('application/json')) throw new HttpError(415, 'Something went wrong sending that. Please reload the page and try again.');
    if (request.headers.get('origin') !== url.origin) throw new HttpError(403, 'This request didn’t come from the app. Please reload the page and try again.');
  }

  // Public routes
  if (parts[0] === 'setup' && parts.length === 1) {
    if (method === 'GET') return json({ needsSetup: await userCount(db) === 0, appName: await getAppName(db) });
    if (method === 'POST') return setup(request, db);
  }
  if (parts[0] === 'login' && method === 'POST') {
    if (parts[1] === 'verify') return verifyLoginCode(request, env, db);
    return login(request, env, db);
  }
  if (parts[0] === 'invite' && parts.length === 1) {
    if (method === 'GET') return readInvite(db, url.searchParams.get('token'));
    if (method === 'POST') return acceptInvite(request, db);
  }
  if (parts[0] === 'logout' && method === 'POST') return logout(request, db);

  // Everything else needs a signed-in user
  const user = await currentUser(request, db);
  if (!user) throw new HttpError(401, 'You’ve been signed out. Please sign in again.');

  if (parts[0] === 'me') {
    if (parts.length === 1 && method === 'GET') return json({ user: publicUser(user) });
    if (parts[1] === 'password' && method === 'PUT') return changeOwnPassword(request, db, user);
    if (parts[1] === 'logout-everywhere' && method === 'POST') return logoutEverywhere(db, user);
    if (parts[1] === 'totp') {
      requireAdmin(user);
      if (parts[2] === 'start' && method === 'POST') return startTotp(db, user);
      if (parts[2] === 'confirm' && method === 'POST') return confirmTotp(request, db, user);
      if (parts[2] === 'disable' && method === 'POST') return disableTotp(request, db, user);
    }
  }

  if (parts[0] === 'config' && method === 'GET') return json(await loadConfig(db, user));

  if (parts[0] === 'enquiries') {
    const id = parts[1] && parts[1] !== 'exported' ? toId(parts[1]) : null;
    if (parts[1] === 'exported' && method === 'POST') return recordExport(request, db, user);
    if (!id) {
      if (method === 'GET') return listEnquiries(db);
      if (method === 'POST') return createEnquiry(request, db, user);
    } else if (parts.length === 2) {
      if (method === 'GET') return getEnquiry(db, id);
      if (method === 'PUT') return updateEnquiry(request, db, user, id, false);
      if (method === 'PATCH') return updateEnquiry(request, db, user, id, true);
      if (method === 'DELETE') {
        requireAdmin(user);
        return deleteEnquiry(db, user, id);
      }
    } else if (parts[2] === 'activity' && method === 'GET') {
      return listActivity(db, id);
    } else if (parts[2] === 'notes' && method === 'POST') {
      return addNote(request, db, user, id);
    }
  }

  if (parts[0] === 'admin') {
    requireAdmin(user);
    const [, resource, sub] = parts;
    const id = sub && sub !== 'order' ? toId(sub) : null;

    if (resource === 'settings' && method === 'PUT') return updateSettings(request, db, user);
    if (resource === 'import' && method === 'POST') return importEnquiries(request, db, user);
    if (resource === 'audit' && method === 'GET') return listAudit(db, url);
    if (resource === 'deleted') {
      if (!sub && method === 'GET') return listDeleted(db);
      if (id && parts[3] === 'restore' && method === 'POST') return restoreEnquiry(db, user, id);
    }

    if (resource === 'fields') {
      if (sub === 'order' && method === 'PUT') return reorder(request, db, user, 'fields');
      if (!sub && method === 'POST') return createField(request, db, user);
      if (id && method === 'PUT') return updateField(request, db, user, id);
      if (id && method === 'DELETE') return archiveField(db, user, id);
    }

    if (resource === 'stages') {
      if (sub === 'order' && method === 'PUT') return reorder(request, db, user, 'stages');
      if (!sub && method === 'POST') return createStage(request, db, user);
      if (id && method === 'PUT') return updateStage(request, db, user, id);
      if (id && method === 'DELETE') return deleteStage(db, user, id, url);
    }

    if (resource === 'users') {
      if (!sub && method === 'GET') return listUsers(db);
      if (!sub && method === 'POST') return createUser(request, db, user, url);
      if (id && parts[3] === 'invite' && method === 'POST') return sendInvite(db, user, id, url);
      if (id && method === 'PUT') return updateUser(request, db, user, id);
    }
  }

  throw new HttpError(404, 'Not found.');
}

// ---------------------------------------------------------------------------
// Helpers

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS, ...headers },
  });
}

async function readJson(request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== 'object') throw new Error();
    return body;
  } catch {
    throw new HttpError(400, 'Something went wrong sending that. Please reload the page and try again.');
  }
}

function toId(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(404, 'We couldn’t find that. It may have been deleted. Please reload the page.');
  return n;
}

function str(value, max = 500) {
  if (value === undefined || value === null) return '';
  return String(value).trim().slice(0, max);
}

function requireAdmin(user) {
  if (user.role !== 'admin') throw new HttpError(403, 'Only admins can do that. Ask an admin for help.');
}

function publicUser(u) {
  return {
    id: u.id, name: u.name, email: u.email, role: u.role, active: !!u.active,
    pending: u.password_hash === '', twoStep: !!u.totp_enabled,
  };
}

function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

async function userCount(db) {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM users').first();
  return row.n;
}

async function getSetting(db, key, fallback) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : fallback;
}

const getAppName = (db) => getSetting(db, 'app_name', 'Wedding Enquiries');

// Admin actions for Admin settings → Activity log. Pass statements back so they can join a batch.
function auditStatement(db, user, action, detail = '') {
  return db.prepare('INSERT INTO audit_log (user_id, user_name, action, detail) VALUES (?, ?, ?, ?)')
    .bind(user?.id ?? null, user?.name ?? 'System', action, String(detail).slice(0, 2000));
}
const audit = (db, user, action, detail) => auditStatement(db, user, action, detail).run();

async function listAudit(db, url) {
  const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
  const { results } = await db.prepare('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT 100').bind(before).all();
  return json({ entries: results });
}

async function recordExport(request, db, user) {
  const body = await readJson(request);
  await audit(db, user, 'Exported enquiries', `${Math.max(0, Number(body.count) || 0)} enquiries downloaded as a CSV file`);
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Passwords & sessions

const enc = new TextEncoder();

function b64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(hash)}`;
}

async function verifyPassword(password, stored) {
  const [scheme, iter, salt, hash] = String(stored).split('$');
  if (scheme !== 'pbkdf2') {
    await pbkdf2(password, new Uint8Array(16), PBKDF2_ITERATIONS); // same timing as a real check
    return false;
  }
  const actual = await pbkdf2(password, unb64(salt), Number(iter));
  return timingSafeEqual(actual, unb64(hash));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const PASSWORD_HINT = 'Try three random words, like teapot-river-garden.';

// Kept easy on purpose: any length for staff, 8+ characters for admins, and never one of
// the 1,000 most common passwords.
function validatePassword(password, role) {
  if (typeof password !== 'string' || password.length === 0) throw new HttpError(400, 'Please enter a password.');
  if (password.length > 1000) throw new HttpError(400, 'That password is too long.');
  if (role === 'admin' && password.length < ADMIN_MIN_PASSWORD) {
    throw new HttpError(400, `Admin passwords need at least ${ADMIN_MIN_PASSWORD} characters. ${PASSWORD_HINT}`);
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) {
    throw new HttpError(400, `That password is one of the most common ones, so it’s easy to guess. ${PASSWORD_HINT}`);
  }
}

async function sha256Bytes(bytes) {
  return b64(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}
const sha256 = (text) => sha256Bytes(enc.encode(text));

function getCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

// "__Host-" means the browser only accepts it over HTTPS, for this exact site, with Path=/.
function sessionCookie(token, maxAgeSeconds) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function randomToken() {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  return b64(raw).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' })[c]);
}

// Every sign-in gets a brand-new random token (the old one, if any, is not reused).
async function startSession(db, userId) {
  const token = randomToken();
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires_at < ? OR last_seen < ?').bind(now, now - SESSION_IDLE_MS),
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, last_seen) VALUES (?, ?, ?, ?)')
      .bind(await sha256(token), userId, now + SESSION_TTL_MS, now),
  ]);
  return sessionCookie(token, SESSION_TTL_MS / 1000);
}

async function currentUser(request, db) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const now = Date.now();
  const tokenHash = await sha256(token);
  const row = await db
    .prepare(
      `SELECT u.*, s.last_seen AS session_last_seen FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND s.last_seen > ? AND u.active = 1`
    )
    .bind(tokenHash, now, now - SESSION_IDLE_MS)
    .first();
  if (!row) return null;
  // Using the app keeps you signed in; 8 hours without it signs you out.
  if (now - row.session_last_seen > SESSION_TOUCH_MS) {
    await db.prepare('UPDATE sessions SET last_seen = ? WHERE token_hash = ?').bind(now, tokenHash).run();
  }
  return row;
}

async function setup(request, db) {
  if ((await userCount(db)) > 0) throw new HttpError(409, 'Setup has already been completed.');
  const body = await readJson(request);
  const name = str(body.name, 100);
  const email = str(body.email, 200).toLowerCase();
  if (!name || !email.includes('@')) throw new HttpError(400, 'Please enter your name and a valid email address.');
  validatePassword(body.password, 'admin');
  const result = await db
    .prepare("INSERT INTO users (email, name, role, password_hash) VALUES (?, ?, 'admin', ?)")
    .bind(email, name, await hashPassword(body.password))
    .run();
  const cookie = await startSession(db, result.meta.last_row_id);
  return json({ ok: true }, 200, { 'set-cookie': cookie });
}

const clientIp = (request) => request.headers.get('cf-connecting-ip') || 'local';

// Limits failed sign-ins per network address, so guessing spread across many accounts is stopped too.
// Uses the Workers Rate Limiting binding (LOGIN_LIMITER) for bursts when it's configured, and a small
// D1 table for failures over 15 minutes.
async function checkIpLimit(request, env, db) {
  const ip = clientIp(request);
  const tooMany = new HttpError(429, 'Too many sign-in attempts from this network. Please wait 15 minutes and try again.');
  if (env.LOGIN_LIMITER) {
    const { success } = await env.LOGIN_LIMITER.limit({ key: ip });
    if (!success) throw tooMany;
  }
  const row = await db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE ip = ? AND at > ?').bind(ip, Date.now() - IP_FAILURE_WINDOW_MS).first();
  if (row.n >= MAX_IP_FAILURES) throw tooMany;
  return ip;
}

const recordIpFailure = (db, ip) => db.prepare('INSERT INTO login_failures (ip, at) VALUES (?, ?)').bind(ip, Date.now()).run();

async function login(request, env, db) {
  const ip = await checkIpLimit(request, env, db);
  const body = await readJson(request);
  const email = str(body.email, 200).toLowerCase();
  const password = typeof body.password === 'string' ? body.password : '';
  const user = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  // The same answer for unknown emails, wrong passwords and locked accounts, so nobody can
  // find out which emails have accounts.
  const genericError = new HttpError(401, 'That email and password don’t match. Check them and try again. After 5 wrong tries, sign-in pauses for 15 minutes.');

  const passwordOk = await verifyPassword(password, user?.password_hash ?? '');
  const locked = user && user.locked_until && user.locked_until > Date.now();
  if (!user || !user.active || locked || !passwordOk) {
    await recordIpFailure(db, ip);
    if (user && user.active && !locked && !passwordOk) {
      const failed = user.failed_logins + 1;
      const lockedUntil = failed >= MAX_FAILED_LOGINS ? Date.now() + LOCKOUT_MS : null;
      await db.prepare('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?')
        .bind(lockedUntil ? 0 : failed, lockedUntil, user.id).run();
    }
    throw genericError;
  }
  await db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').bind(user.id).run();

  if (user.totp_enabled) {
    // Password was right; now ask for the code from their authenticator app.
    const challenge = randomToken();
    await db.prepare('INSERT INTO login_challenges (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .bind(await sha256(challenge), user.id, Date.now() + CHALLENGE_TTL_MS).run();
    return json({ needsCode: true, challenge });
  }
  const cookie = await startSession(db, user.id);
  return json({ user: publicUser(user) }, 200, { 'set-cookie': cookie });
}

async function verifyLoginCode(request, env, db) {
  const ip = await checkIpLimit(request, env, db);
  const body = await readJson(request);
  const tokenHash = await sha256(String(body.challenge || ''));
  const row = await db.prepare(
    `SELECT u.*, c.attempts AS challenge_attempts FROM login_challenges c JOIN users u ON u.id = c.user_id
     WHERE c.token_hash = ? AND c.expires_at > ? AND u.active = 1`
  ).bind(tokenHash, Date.now()).first();
  if (!row) throw new HttpError(401, 'That took too long. Please sign in again.', { code: 'restart' });

  const ok = await checkTotpOrRecovery(db, row, String(body.code || ''));
  if (!ok) {
    await recordIpFailure(db, ip);
    if (row.challenge_attempts + 1 >= MAX_FAILED_LOGINS) {
      await db.prepare('DELETE FROM login_challenges WHERE token_hash = ?').bind(tokenHash).run();
      throw new HttpError(401, 'Too many wrong codes. Please sign in again.', { code: 'restart' });
    }
    await db.prepare('UPDATE login_challenges SET attempts = attempts + 1 WHERE token_hash = ?').bind(tokenHash).run();
    throw new HttpError(401, 'That code didn’t work. Check your authenticator app and type the 6 numbers it shows now.');
  }
  await db.prepare('DELETE FROM login_challenges WHERE token_hash = ?').bind(tokenHash).run();
  const cookie = await startSession(db, row.id);
  return json({ user: publicUser(row) }, 200, { 'set-cookie': cookie });
}

async function logout(request, db) {
  const token = getCookie(request, SESSION_COOKIE);
  if (token) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
  return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
}

// For shared venue computers: ends every session this person has, on every device.
async function logoutEverywhere(db, user) {
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();
  return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
}

async function changeOwnPassword(request, db, user) {
  const body = await readJson(request);
  if (!(await verifyPassword(String(body.current || ''), user.password_hash))) {
    throw new HttpError(400, 'Your current password isn’t right. Please try again.');
  }
  validatePassword(body.password, user.role);
  await db.batch([
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(body.password), user.id),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
  ]);
  const cookie = await startSession(db, user.id);
  return json({ ok: true }, 200, { 'set-cookie': cookie });
}

// ---------------------------------------------------------------------------
// Two-step sign-in (TOTP, RFC 6238): optional, for admins. Works with any authenticator app.

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32(bytes) {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function unbase32(text) {
  const clean = text.replace(/[\s=]/g, '').toUpperCase();
  let bits = 0, value = 0;
  const out = [];
  for (const c of clean) {
    value = (value << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function totpCode(secretBytes, step) {
  const counter = new Uint8Array(8);
  new DataView(counter.buffer).setUint32(4, step);
  const key = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counter));
  const o = mac[mac.length - 1] & 15;
  const n = ((mac[o] & 127) << 24) | (mac[o + 1] << 16) | (mac[o + 2] << 8) | mac[o + 3];
  return String(n % 1000000).padStart(6, '0');
}

// Accepts the code for now, 30 seconds ago or 30 seconds ahead (phone clocks drift). Each code works once.
async function matchTotp(secretB32, code, lastStep) {
  const digits = code.replace(/\D/g, '');
  if (digits.length !== 6) return null;
  const secret = unbase32(secretB32);
  const now = Math.floor(Date.now() / 30000);
  for (const step of [now, now - 1, now + 1]) {
    if (step <= lastStep) continue;
    if (timingSafeEqual(enc.encode(await totpCode(secret, step)), enc.encode(digits))) return step;
  }
  return null;
}

const normaliseRecovery = (code) => code.toLowerCase().replace(/[^a-z0-9]/g, '');

async function checkTotpOrRecovery(db, user, code) {
  const secret = await decrypt(user.totp_secret || '', 'users.totp_secret');
  const step = secret ? await matchTotp(secret, code, user.totp_last_step) : null;
  if (step !== null) {
    await db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').bind(step, user.id).run();
    return true;
  }
  // A recovery code (for when the phone is lost) works once.
  const hashes = parseJson(user.recovery_codes, []);
  const hash = await sha256(normaliseRecovery(code));
  if (normaliseRecovery(code).length >= 10 && hashes.includes(hash)) {
    await db.batch([
      db.prepare('UPDATE users SET recovery_codes = ? WHERE id = ?').bind(JSON.stringify(hashes.filter((h) => h !== hash)), user.id),
      auditStatement(db, user, 'Used a recovery code', `${user.name} signed in with a recovery code`),
    ]);
    return true;
  }
  return false;
}

async function startTotp(db, user) {
  const secret = base32(crypto.getRandomValues(new Uint8Array(20)));
  await db.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 0, totp_last_step = 0 WHERE id = ?')
    .bind(await encrypt(secret, 'users.totp_secret'), user.id).run();
  const appName = await getAppName(db);
  const label = encodeURIComponent(`${appName}:${user.email}`);
  const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(appName)}&algorithm=SHA1&digits=6&period=30`;
  return json({ secret, uri });
}

async function confirmTotp(request, db, user) {
  const body = await readJson(request);
  const secret = await decrypt(user.totp_secret || '', 'users.totp_secret');
  if (!secret) throw new HttpError(400, 'Please start setting up two-step sign-in again.');
  const step = await matchTotp(secret, String(body.code || ''), 0);
  if (step === null) throw new HttpError(400, 'That code didn’t work. Type the 6 numbers your authenticator app shows right now.');
  const codes = Array.from({ length: 10 }, () => {
    const raw = base32(crypto.getRandomValues(new Uint8Array(7))).slice(0, 10).toLowerCase();
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  const hashes = await Promise.all(codes.map((c) => sha256(normaliseRecovery(c))));
  await db.batch([
    db.prepare('UPDATE users SET totp_enabled = 1, totp_last_step = ?, recovery_codes = ? WHERE id = ?').bind(step, JSON.stringify(hashes), user.id),
    auditStatement(db, user, 'Two-step sign-in turned on', `For ${user.name}`),
  ]);
  return json({ recoveryCodes: codes });
}

async function disableTotp(request, db, user) {
  const body = await readJson(request);
  if (!(await verifyPassword(String(body.password || ''), user.password_hash))) {
    throw new HttpError(400, 'Your password isn’t right. Please try again.');
  }
  await db.batch([
    db.prepare("UPDATE users SET totp_enabled = 0, totp_secret = NULL, recovery_codes = '[]' WHERE id = ?").bind(user.id),
    auditStatement(db, user, 'Two-step sign-in turned off', `For ${user.name}`),
  ]);
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Invite / password links

async function createInvite(db, userId, url) {
  const user = await db.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first();
  if (!user) throw new HttpError(404, 'User not found.');
  const token = randomToken();
  await db.batch([
    db.prepare('DELETE FROM invites WHERE user_id = ? OR expires_at < ?').bind(userId, Date.now()),
    db.prepare('INSERT INTO invites (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .bind(await sha256(token), userId, Date.now() + INVITE_TTL_MS),
  ]);
  // The token goes after '#' so it is never sent to the server in request logs or referrers.
  return `${url.origin}/#invite=${token}`;
}

async function sendInvite(db, me, userId, url) {
  const target = await db.prepare('SELECT name, password_hash FROM users WHERE id = ?').bind(userId).first();
  if (!target) throw new HttpError(404, 'User not found.');
  const inviteUrl = await createInvite(db, userId, url);
  await audit(db, me, target.password_hash === '' ? 'Invite link made' : 'Password reset link made', `For ${target.name}`);
  return json({ inviteUrl });
}

async function findInvite(db, token) {
  if (!token) throw new HttpError(400, 'This link is missing its code.');
  const row = await db
    .prepare(
      `SELECT u.* FROM invites i JOIN users u ON u.id = i.user_id
       WHERE i.token_hash = ? AND i.expires_at > ? AND u.active = 1`
    )
    .bind(await sha256(token), Date.now())
    .first();
  if (!row) throw new HttpError(404, 'This link has expired or already been used. Ask an admin for a new one.');
  return row;
}

async function readInvite(db, token) {
  const user = await findInvite(db, token);
  return json({ name: user.name, email: user.email, isNew: user.password_hash === '', role: user.role });
}

async function acceptInvite(request, db) {
  const body = await readJson(request);
  const user = await findInvite(db, body.token);
  validatePassword(body.password, user.role);
  await db.batch([
    db.prepare('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?')
      .bind(await hashPassword(body.password), user.id),
    db.prepare('DELETE FROM invites WHERE user_id = ?').bind(user.id),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
  ]);
  const cookie = await startSession(db, user.id);
  return json({ ok: true }, 200, { 'set-cookie': cookie });
}

// ---------------------------------------------------------------------------
// Config (fields, stages, users for assignment)

function rowToField(row) {
  return {
    id: row.id,
    key: row.key,
    label: row.label,
    type: row.type,
    options: parseJson(row.options, []),
    config: parseJson(row.config, {}),
    section: row.section,
    required: !!row.required,
    essential: !!row.essential,
    show_in_list: !!row.show_in_list,
    position: row.position,
    archived: !!row.archived,
  };
}

function rowToStage(row) {
  return { id: row.id, name: row.name, color: row.color, position: row.position, is_won: !!row.is_won, is_lost: !!row.is_lost };
}

async function loadFields(db, includeArchived = false) {
  const sql = includeArchived
    ? 'SELECT * FROM fields ORDER BY archived, position, id'
    : 'SELECT * FROM fields WHERE archived = 0 ORDER BY position, id';
  const { results } = await db.prepare(sql).all();
  return results.map(rowToField);
}

async function loadStages(db) {
  const { results } = await db.prepare('SELECT * FROM stages ORDER BY position, id').all();
  return results.map(rowToStage);
}

async function loadConfig(db, user) {
  const [fields, stages, users, appName, retention] = await Promise.all([
    loadFields(db, user.role === 'admin'),
    loadStages(db),
    db.prepare('SELECT id, name, email, role, active FROM users ORDER BY name').all(),
    getAppName(db),
    getSetting(db, 'retention_months', '0'),
  ]);
  const config = { appName, fields, stages, users: users.results.map(publicUser), me: publicUser(user) };
  if (user.role === 'admin') config.settings = { retentionMonths: Number(retention) || 0 };
  return config;
}

async function updateSettings(request, db, user) {
  const body = await readJson(request);
  const statements = [];
  if ('appName' in body) {
    const appName = str(body.appName, 80);
    if (!appName) throw new HttpError(400, 'Please enter a name.');
    statements.push(db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('app_name', ?)").bind(appName),
      auditStatement(db, user, 'Settings changed', `App name: ${appName}`));
  }
  if ('retentionMonths' in body) {
    const months = Math.max(0, Math.min(120, Math.floor(Number(body.retentionMonths) || 0)));
    statements.push(db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('retention_months', ?)").bind(String(months)),
      auditStatement(db, user, 'Settings changed', months
        ? `Remove contact details from lost enquiries after ${months} months: on`
        : 'Remove contact details from lost enquiries: off'));
    lastMaintenance = 0; // apply the new setting on the next request
  }
  if (statements.length) await db.batch(statements);
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Enquiries

const ENQUIRY_SELECT = `
  SELECT e.*, cu.name AS created_by_name, uu.name AS updated_by_name
  FROM enquiries e
  LEFT JOIN users cu ON cu.id = e.created_by
  LEFT JOIN users uu ON uu.id = e.updated_by`;

async function rowToEnquiry(row) {
  return {
    id: row.id,
    stage_id: row.stage_id,
    assigned_to: row.assigned_to,
    data: await decryptData(row.data),
    stage_history: parseJson(row.stage_history, []),
    created_by_name: row.created_by_name,
    updated_by_name: row.updated_by_name,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function listEnquiries(db) {
  const { results } = await db.prepare(`${ENQUIRY_SELECT} WHERE e.deleted_at IS NULL ORDER BY e.created_at DESC, e.id DESC`).all();
  return json({ enquiries: await Promise.all(results.map(rowToEnquiry)) });
}

async function fetchEnquiry(db, id) {
  const row = await db.prepare(`${ENQUIRY_SELECT} WHERE e.id = ? AND e.deleted_at IS NULL`).bind(id).first();
  if (!row) throw new HttpError(404, 'We couldn’t find that enquiry. Someone may have deleted it.');
  return rowToEnquiry(row);
}

async function getEnquiry(db, id) {
  return json({ enquiry: await fetchEnquiry(db, id) });
}

// Coerce one submitted value to the shape its field type expects.
function cleanValue(field, value) {
  if (value === undefined || value === null || value === '') return null;
  switch (field.type) {
    case 'checkbox':
      return value === true || value === 'true' || value === 1;
    case 'number': {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new HttpError(400, `“${field.label}” needs to be a number, like 120.`);
      return n;
    }
    case 'date': {
      const s = String(value);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, `“${field.label}” needs to be a date.`);
      return s;
    }
    case 'select': {
      const s = str(value, 200);
      if (field.options.length && !field.options.includes(s)) {
        throw new HttpError(400, `“${s}” isn’t one of the choices for “${field.label}”. Please pick one from the list.`);
      }
      return s;
    }
    case 'textarea':
      return str(value, 10000) || null;
    case 'duration':
      return null; // computed in the browser from two date fields
    default:
      return str(value, 500) || null;
  }
}

function isEmpty(value) {
  return value === null || value === undefined || value === '' || value === false;
}

// Merge submitted data into existing data. Values for archived fields are kept untouched.
function mergeData(fields, existing, incoming, partial) {
  const data = { ...existing };
  for (const field of fields) {
    if (field.type === 'duration') continue;
    if (partial && !(field.key in incoming)) continue;
    const value = cleanValue(field, incoming[field.key]);
    if (value === null) delete data[field.key];
    else data[field.key] = value;
  }
  for (const field of fields) {
    if (field.required && isEmpty(data[field.key])) throw new HttpError(400, `Please fill in “${field.label}”.`);
  }
  return data;
}

function withStage(history, stageId) {
  const list = Array.isArray(history) ? history : [];
  return stageId && !list.includes(stageId) ? [...list, stageId] : list;
}

// Load everything an enquiry write needs in a single database round trip.
async function loadWriteContext(db, enquiryId) {
  const statements = [
    db.prepare('SELECT * FROM fields WHERE archived = 0 ORDER BY position, id'),
    db.prepare('SELECT id, name, position FROM stages ORDER BY position, id'),
    db.prepare('SELECT id, name FROM users'),
  ];
  if (enquiryId) statements.push(db.prepare(`${ENQUIRY_SELECT} WHERE e.id = ? AND e.deleted_at IS NULL`).bind(enquiryId));
  const [fields, stages, users, enquiry] = await db.batch(statements);
  const ctx = {
    fields: fields.results.map(rowToField),
    stages: stages.results,
    users: users.results,
  };
  if (enquiryId) {
    if (!enquiry.results.length) throw new HttpError(404, 'We couldn’t find that enquiry. Someone may have deleted it.');
    ctx.existing = await rowToEnquiry(enquiry.results[0]);
  }
  return ctx;
}

function pickStage(ctx, stageId) {
  if (stageId === null || stageId === undefined || stageId === '') return null;
  const stage = ctx.stages.find((s) => s.id === Number(stageId));
  if (!stage) throw new HttpError(400, 'That step no longer exists. Please reload the page and try again.');
  return stage.id;
}

function pickUser(ctx, userId) {
  if (userId === null || userId === undefined || userId === '') return null;
  const user = ctx.users.find((u) => u.id === Number(userId));
  if (!user) throw new HttpError(400, 'That person no longer has an account. Please reload the page and pick someone else.');
  return user.id;
}

async function resolveStage(db, stageId) {
  if (stageId === null || stageId === undefined || stageId === '') return null;
  const row = await db.prepare('SELECT id FROM stages WHERE id = ?').bind(Number(stageId)).first();
  if (!row) throw new HttpError(400, 'That step no longer exists. Please reload the page and try again.');
  return row.id;
}

async function createEnquiry(request, db, user) {
  const body = await readJson(request);
  const ctx = await loadWriteContext(db);
  const data = mergeData(ctx.fields, {}, body.data || {}, false);
  const stageId = pickStage(ctx, body.stage_id) ?? ctx.stages[0]?.id ?? null;
  const assignee = pickUser(ctx, body.assigned_to);
  // Insert the enquiry and its first history entry together (one round trip, one transaction).
  const [inserted] = await db.batch([
    db.prepare('INSERT INTO enquiries (stage_id, data, assigned_to, created_by, updated_by, stage_history) VALUES (?, ?, ?, ?, ?, ?) RETURNING *')
      .bind(stageId, await encryptData(data), assignee, user.id, user.id, JSON.stringify(stageId ? [stageId] : [])),
    db.prepare("INSERT INTO activity (enquiry_id, user_id, kind, message) VALUES (last_insert_rowid(), ?, 'created', ?)")
      .bind(user.id, await encryptMessage('Enquiry created')),
  ]);
  const row = inserted.results[0];
  return json({ enquiry: await rowToEnquiry({ ...row, created_by_name: user.name, updated_by_name: user.name }) }, 201);
}

function formatForLog(field, value) {
  if (value === undefined || value === null || value === '') return '(blank)';
  if (field.type === 'checkbox') return value ? 'ticked' : 'unticked';
  return String(value).length > 60 ? String(value).slice(0, 57) + '…' : String(value);
}

async function updateEnquiry(request, db, user, id, partial) {
  const body = await readJson(request);
  const ctx = await loadWriteContext(db, id);
  const { existing, fields } = ctx;
  const data = body.data ? mergeData(fields, existing.data, body.data, partial) : existing.data;
  const stageId = 'stage_id' in body ? pickStage(ctx, body.stage_id) : existing.stage_id;
  const assignee = 'assigned_to' in body ? pickUser(ctx, body.assigned_to) : existing.assigned_to;

  const changes = [];
  for (const field of fields) {
    if (field.type === 'duration') continue;
    const before = existing.data[field.key];
    const after = data[field.key];
    if ((before ?? null) !== (after ?? null) && !(isEmpty(before) && isEmpty(after))) {
      changes.push(`${field.label}: ${formatForLog(field, before)} → ${formatForLog(field, after)}`);
    }
  }
  if (stageId !== existing.stage_id) {
    const name = (sid) => ctx.stages.find((s) => s.id === sid)?.name || '(none)';
    changes.push(`Stage: ${name(existing.stage_id)} → ${name(stageId)}`);
  }
  if (assignee !== existing.assigned_to) {
    changes.push(`Assigned to: ${ctx.users.find((u) => u.id === assignee)?.name || '(nobody)'}`);
  }

  if (!changes.length) return json({ enquiry: existing });
  // Save the change and its history entry together (one round trip, one transaction).
  const [updated] = await db.batch([
    db.prepare(
      "UPDATE enquiries SET data = ?, stage_id = ?, assigned_to = ?, stage_history = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ? RETURNING *"
    ).bind(await encryptData(data), stageId, assignee, JSON.stringify(withStage(existing.stage_history, stageId)), user.id, id),
    db.prepare("INSERT INTO activity (enquiry_id, user_id, kind, message) VALUES (?, ?, 'updated', ?)")
      .bind(id, user.id, await encryptMessage(changes.join('\n'))),
  ]);
  const row = updated.results[0];
  return json({ enquiry: await rowToEnquiry({ ...row, created_by_name: existing.created_by_name, updated_by_name: user.name }) });
}

// Soft delete: the enquiry moves to Admin settings → Recently deleted and can be restored for 30 days.
async function deleteEnquiry(db, user, id) {
  await fetchEnquiry(db, id);
  await db.batch([
    db.prepare("UPDATE enquiries SET deleted_at = datetime('now'), deleted_by = ? WHERE id = ?").bind(user.id, id),
    auditStatement(db, user, 'Enquiry deleted', `Enquiry #${id} (can be restored for ${RESTORE_DAYS} days)`),
  ]);
  return json({ ok: true });
}

async function listDeleted(db) {
  const { results } = await db.prepare(
    `SELECT e.*, du.name AS deleted_by_name FROM enquiries e LEFT JOIN users du ON du.id = e.deleted_by
     WHERE e.deleted_at IS NOT NULL ORDER BY e.deleted_at DESC`
  ).all();
  const enquiries = await Promise.all(results.map(async (row) => ({
    ...(await rowToEnquiry(row)), deleted_at: row.deleted_at, deleted_by_name: row.deleted_by_name,
  })));
  return json({ enquiries, restoreDays: RESTORE_DAYS });
}

async function restoreEnquiry(db, user, id) {
  const row = await db.prepare('SELECT id FROM enquiries WHERE id = ? AND deleted_at IS NOT NULL').bind(id).first();
  if (!row) throw new HttpError(404, 'That enquiry can’t be restored. It may already be back, or it was deleted over 30 days ago.');
  await db.batch([
    db.prepare('UPDATE enquiries SET deleted_at = NULL, deleted_by = NULL WHERE id = ?').bind(id),
    db.prepare("INSERT INTO activity (enquiry_id, user_id, kind, message) VALUES (?, ?, 'updated', ?)").bind(id, user.id, await encryptMessage('Restored after being deleted')),
    auditStatement(db, user, 'Enquiry restored', `Enquiry #${id}`),
  ]);
  return json({ enquiry: await fetchEnquiry(db, id) });
}

async function logActivity(db, enquiryId, userId, kind, message) {
  await db
    .prepare('INSERT INTO activity (enquiry_id, user_id, kind, message) VALUES (?, ?, ?, ?)')
    .bind(enquiryId, userId, kind, await encryptMessage(message))
    .run();
}

async function listActivity(db, id) {
  const { results } = await db
    .prepare(
      `SELECT a.id, a.kind, a.message, a.created_at, u.name AS user_name
       FROM activity a LEFT JOIN users u ON u.id = a.user_id
       WHERE a.enquiry_id = ? ORDER BY a.created_at DESC, a.id DESC`
    )
    .bind(id)
    .all();
  for (const a of results) a.message = await decryptMessage(a.message);
  return json({ activity: results });
}

async function addNote(request, db, user, id) {
  await fetchEnquiry(db, id);
  const body = await readJson(request);
  const message = str(body.message, 5000);
  if (!message) throw new HttpError(400, 'Please type a note first.');
  await logActivity(db, id, user.id, 'note', message);
  return listActivity(db, id);
}

// ---------------------------------------------------------------------------
// Admin: import from a spreadsheet (CSV rows already parsed and column-mapped in the browser)

const MAX_IMPORT_ROWS = 200;

// Accepts 2027-03-06, 6/3/2027, 6-3-27, 6.3.2027 (day first, as in Australia).
function parseImportDate(raw) {
  const s = String(raw).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  let y, mo, d;
  if (m) [, y, mo, d] = m.map(Number);
  else if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/))) {
    [, d, mo, y] = m.map(Number);
    if (y < 100) y += 2000;
  } else return null;
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

// Turn one raw spreadsheet cell into a stored value. Returns undefined when it can't be converted.
function importValue(field, raw, newOptions) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  switch (field.type) {
    case 'date':
      return parseImportDate(s) ?? undefined;
    case 'number': {
      const n = Number(s.replace(/,/g, ''));
      return Number.isFinite(n) ? n : undefined;
    }
    case 'checkbox':
      return /^(y|yes|true|1|x|✓|✔|done|ticked)$/i.test(s) ? true : /^(n|no|false|0)$/i.test(s) ? false : undefined;
    case 'select': {
      // Reuse an existing option when it only differs by case/spacing ("Bride Book" = "Bridebook"),
      // otherwise add the new choice to the dropdown.
      const all = [...field.options, ...(newOptions.get(field.key) || [])];
      const match = all.find((o) => squash(o) === squash(s));
      if (match) return match;
      newOptions.set(field.key, [...(newOptions.get(field.key) || []), s.slice(0, 200)]);
      return s.slice(0, 200);
    }
    case 'textarea':
      return s.slice(0, 10000);
    default:
      return s.slice(0, 500);
  }
}

async function importEnquiries(request, db, user) {
  const body = await readJson(request);
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) throw new HttpError(400, 'Nothing to import.');
  if (rows.length > MAX_IMPORT_ROWS) throw new HttpError(400, `Send at most ${MAX_IMPORT_ROWS} rows at a time.`);

  const ctx = await loadWriteContext(db);
  const fields = ctx.fields.filter((f) => f.type !== 'duration');
  const notesField = fields.find((f) => f.type === 'textarea');
  const newOptions = new Map();
  const statements = [];

  for (const row of rows) {
    const raw = row && typeof row.data === 'object' && row.data ? row.data : {};
    const data = {};
    const leftovers = [];
    for (const field of fields) {
      if (!(field.key in raw)) continue;
      const value = importValue(field, raw[field.key], newOptions);
      if (value === undefined) leftovers.push(`${field.label}: ${String(raw[field.key]).trim()}`);
      else if (value !== null) data[field.key] = value;
    }
    // Anything that didn't fit its field (e.g. "50-60" guests) is kept in the notes rather than lost.
    if (leftovers.length && notesField) {
      data[notesField.key] = [data[notesField.key], ...leftovers].filter(Boolean).join('\n');
    }
    const stageName = squash(row.stage || '');
    const stage = (stageName && ctx.stages.find((s) => squash(s.name) === stageName)) || ctx.stages[0];
    statements.push(
      db.prepare('INSERT INTO enquiries (stage_id, data, created_by, updated_by, stage_history) VALUES (?, ?, ?, ?, ?)')
        .bind(stage ? stage.id : null, await encryptData(data), user.id, user.id, JSON.stringify(stage ? [stage.id] : [])),
      db.prepare("INSERT INTO activity (enquiry_id, user_id, kind, message) VALUES (last_insert_rowid(), ?, 'created', ?)")
        .bind(user.id, await encryptMessage('Imported from spreadsheet'))
    );
  }
  for (const [key, added] of newOptions) {
    const field = fields.find((f) => f.key === key);
    statements.push(db.prepare('UPDATE fields SET options = ? WHERE id = ?').bind(JSON.stringify([...field.options, ...added]), field.id));
  }
  statements.push(auditStatement(db, user, 'Imported enquiries', `${rows.length} enquiries from a spreadsheet`));
  await db.batch(statements);
  return json({ imported: rows.length, newOptions: Object.fromEntries(newOptions) });
}

// ---------------------------------------------------------------------------
// Admin: fields

function slugify(text) {
  return (
    String(text)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'field'
  );
}

function cleanFieldInput(body, existing = {}) {
  const label = str(body.label ?? existing.label, 100);
  if (!label) throw new HttpError(400, 'Field label is required.');
  const type = body.type ?? existing.type;
  if (!FIELD_TYPES.includes(type)) throw new HttpError(400, 'Unknown field type.');

  let options = [];
  if (type === 'select') {
    const raw = Array.isArray(body.options) ? body.options : existing.options || [];
    options = [...new Set(raw.map((o) => str(o, 200)).filter(Boolean))];
    if (!options.length) throw new HttpError(400, 'Dropdown fields need at least one option.');
  }

  let config = {};
  if (type === 'duration') {
    const cfg = body.config || existing.config || {};
    if (!cfg.from || !cfg.to) throw new HttpError(400, 'Choose the two date fields to measure between.');
    config = { from: str(cfg.from, 60), to: str(cfg.to, 60) };
  }

  return {
    label,
    type,
    options: JSON.stringify(options),
    config: JSON.stringify(config),
    section: str(body.section ?? existing.section, 60) || 'Details',
    required: (body.required ?? existing.required) ? 1 : 0,
    essential: (body.essential ?? existing.essential) ? 1 : 0,
    show_in_list: (body.show_in_list ?? existing.show_in_list) ? 1 : 0,
  };
}

async function createField(request, db, user) {
  const body = await readJson(request);
  const f = cleanFieldInput(body);
  const base = slugify(f.label);
  let key = base;
  for (let i = 2; await db.prepare('SELECT 1 FROM fields WHERE key = ?').bind(key).first(); i++) key = `${base}_${i}`;
  const max = await db.prepare('SELECT COALESCE(MAX(position), 0) AS p FROM fields').first();
  await db
    .prepare(
      `INSERT INTO fields (key, label, type, options, config, section, required, essential, show_in_list, position)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(key, f.label, f.type, f.options, f.config, f.section, f.required, f.essential, f.show_in_list, max.p + 1)
    .run();
  await audit(db, user, 'Field added', `“${f.label}” (${f.type})`);
  return json({ fields: await loadFields(db, true) }, 201);
}

async function updateField(request, db, user, id) {
  const body = await readJson(request);
  const row = await db.prepare('SELECT * FROM fields WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'Field not found.');
  const f = cleanFieldInput(body, rowToField(row));
  const archived = 'archived' in body ? (body.archived ? 1 : 0) : row.archived;
  await db
    .prepare(
      `UPDATE fields SET label = ?, type = ?, options = ?, config = ?, section = ?, required = ?, essential = ?, show_in_list = ?, archived = ?
       WHERE id = ?`
    )
    .bind(f.label, f.type, f.options, f.config, f.section, f.required, f.essential, f.show_in_list, archived, id)
    .run();
  const what = archived !== row.archived ? (archived ? 'Field removed' : 'Field restored') : 'Field changed';
  await audit(db, user, what, row.label === f.label ? `“${f.label}”` : `“${row.label}” renamed to “${f.label}”`);
  return json({ fields: await loadFields(db, true) });
}

// Fields are archived rather than deleted so historical answers are never lost.
async function archiveField(db, user, id) {
  const row = await db.prepare('SELECT label FROM fields WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'Field not found.');
  await db.batch([
    db.prepare('UPDATE fields SET archived = 1 WHERE id = ?').bind(id),
    auditStatement(db, user, 'Field removed', `“${row.label}” (saved answers kept)`),
  ]);
  return json({ fields: await loadFields(db, true) });
}

async function reorder(request, db, user, table) {
  const body = await readJson(request);
  if (!Array.isArray(body.ids)) throw new HttpError(400, 'Expected a list of ids.');
  const statements = body.ids.map((id, i) =>
    db.prepare(`UPDATE ${table} SET position = ? WHERE id = ?`).bind(i + 1, Number(id))
  );
  if (statements.length) await db.batch([...statements, auditStatement(db, user, table === 'fields' ? 'Fields reordered' : 'Stages reordered')]);
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Admin: stages

function cleanStageInput(body, existing = {}) {
  const name = str(body.name ?? existing.name, 60);
  if (!name) throw new HttpError(400, 'Stage name is required.');
  const color = str(body.color ?? existing.color, 7);
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new HttpError(400, 'Colour must look like #aabbcc.');
  return {
    name,
    color,
    is_won: (body.is_won ?? existing.is_won) ? 1 : 0,
    is_lost: (body.is_lost ?? existing.is_lost) ? 1 : 0,
  };
}

async function createStage(request, db, user) {
  const s = cleanStageInput(await readJson(request));
  const max = await db.prepare('SELECT COALESCE(MAX(position), 0) AS p FROM stages').first();
  await db
    .prepare('INSERT INTO stages (name, color, position, is_won, is_lost) VALUES (?, ?, ?, ?, ?)')
    .bind(s.name, s.color, max.p + 1, s.is_won, s.is_lost)
    .run();
  await audit(db, user, 'Stage added', `“${s.name}”`);
  return json({ stages: await loadStages(db) }, 201);
}

async function updateStage(request, db, user, id) {
  const row = await db.prepare('SELECT * FROM stages WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'Stage not found.');
  const s = cleanStageInput(await readJson(request), rowToStage(row));
  await db
    .prepare('UPDATE stages SET name = ?, color = ?, is_won = ?, is_lost = ? WHERE id = ?')
    .bind(s.name, s.color, s.is_won, s.is_lost, id)
    .run();
  await audit(db, user, 'Stage changed', row.name === s.name ? `“${s.name}”` : `“${row.name}” renamed to “${s.name}”`);
  return json({ stages: await loadStages(db) });
}

async function deleteStage(db, user, id, url) {
  const stage = await db.prepare('SELECT name FROM stages WHERE id = ?').bind(id).first();
  if (!stage) throw new HttpError(404, 'Stage not found.');
  const used = await db.prepare('SELECT COUNT(*) AS n FROM enquiries WHERE stage_id = ?').bind(id).first();
  const moveTo = url.searchParams.get('move_to');
  if (used.n > 0) {
    if (!moveTo) throw new HttpError(409, `${used.n} enquiries are in this stage. Choose where to move them.`);
    const target = await resolveStage(db, moveTo);
    if (target === id) throw new HttpError(400, 'Choose a different stage to move enquiries to.');
    await db
      .prepare(
        `UPDATE enquiries SET stage_id = ?,
           stage_history = CASE WHEN EXISTS (SELECT 1 FROM json_each(stage_history) WHERE value = ?)
             THEN stage_history ELSE json_insert(stage_history, '$[#]', ?) END
         WHERE stage_id = ?`
      )
      .bind(target, target, target, id)
      .run();
  }
  await db.batch([
    db.prepare('DELETE FROM stages WHERE id = ?').bind(id),
    auditStatement(db, user, 'Stage deleted', `“${stage.name}”${used.n ? ` (${used.n} enquiries moved)` : ''}`),
  ]);
  return json({ stages: await loadStages(db) });
}

// ---------------------------------------------------------------------------
// Admin: users

async function listUsers(db) {
  const { results } = await db.prepare('SELECT * FROM users ORDER BY active DESC, name').all();
  return json({ users: results.map(publicUser) });
}

async function createUser(request, db, me, url) {
  const body = await readJson(request);
  const name = str(body.name, 100);
  const email = str(body.email, 200).toLowerCase();
  const role = body.role === 'admin' ? 'admin' : 'staff';
  if (!name || !email.includes('@')) throw new HttpError(400, 'Name and a valid email are required.');
  // No password → the person sets their own via an invite link.
  const usePassword = typeof body.password === 'string' && body.password !== '';
  if (usePassword) validatePassword(body.password, role);
  if (await db.prepare('SELECT 1 FROM users WHERE email = ?').bind(email).first()) {
    throw new HttpError(409, 'Someone already has an account with that email.');
  }
  const result = await db
    .prepare('INSERT INTO users (email, name, role, password_hash) VALUES (?, ?, ?, ?)')
    .bind(email, name, role, usePassword ? await hashPassword(body.password) : '')
    .run();
  const inviteUrl = usePassword ? null : await createInvite(db, result.meta.last_row_id, url);
  await audit(db, me, 'Account added', `${name} (${role === 'admin' ? 'admin' : 'staff'})${inviteUrl ? ', invite link made' : ''}`);
  const { results } = await db.prepare('SELECT * FROM users ORDER BY active DESC, name').all();
  return json({ users: results.map(publicUser), inviteUrl });
}

async function updateUser(request, db, me, id) {
  const body = await readJson(request);
  const row = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'User not found.');

  const name = str(body.name ?? row.name, 100);
  const email = str(body.email ?? row.email, 200).toLowerCase();
  const role = (body.role ?? row.role) === 'admin' ? 'admin' : 'staff';
  const active = 'active' in body ? (body.active ? 1 : 0) : row.active;
  if (!name || !email.includes('@')) throw new HttpError(400, 'Name and a valid email are required.');

  if (id === me.id && (role !== 'admin' || !active)) {
    throw new HttpError(400, "You can't remove your own admin access or deactivate yourself.");
  }
  if (email !== row.email && (await db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').bind(email, id).first())) {
    throw new HttpError(409, 'Someone already has an account with that email.');
  }

  const statements = [
    db.prepare('UPDATE users SET name = ?, email = ?, role = ?, active = ? WHERE id = ?').bind(name, email, role, active, id),
  ];
  if (body.password) {
    validatePassword(body.password, role);
    statements.push(
      db.prepare('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?')
        .bind(await hashPassword(body.password), id)
    );
  }
  // For an admin who has lost their phone and recovery codes.
  if (body.resetTwoStep && row.totp_enabled) {
    statements.push(db.prepare("UPDATE users SET totp_enabled = 0, totp_secret = NULL, recovery_codes = '[]' WHERE id = ?").bind(id));
  }
  // Sign the user out everywhere when they lose access or get a new password.
  if (body.password || !active || role !== row.role || body.resetTwoStep) {
    statements.push(db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id));
  }
  const changes = [];
  if (name !== row.name) changes.push(`name “${row.name}” → “${name}”`);
  if (email !== row.email) changes.push('email changed');
  if (role !== row.role) changes.push(`role → ${role}`);
  if (active !== row.active) changes.push(active ? 'reactivated' : 'deactivated');
  if (body.password) changes.push('password set by admin');
  if (body.resetTwoStep && row.totp_enabled) changes.push('two-step sign-in reset');
  if (changes.length) {
    statements.push(auditStatement(db, me, active !== row.active && !active ? 'Account deactivated' : 'Account changed', `${row.name}: ${changes.join(', ')}`));
  }
  await db.batch(statements);
  return listUsers(db);
}
