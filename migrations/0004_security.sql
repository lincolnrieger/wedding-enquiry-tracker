-- Security layers: audit log, soft delete, session idle timeout, sign-in protection, two-step sign-in.
-- Runs automatically once (when the audit_log table doesn't exist yet).

-- Admin actions, newest first in Admin settings → Activity log. Never holds couples' details.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  user_name TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

-- Failed sign-ins by network address, to stop password guessing spread across many accounts.
CREATE TABLE IF NOT EXISTS login_failures (
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_failures_ip ON login_failures(ip, at);

-- Second step of sign-in for people with an authenticator app.
CREATE TABLE IF NOT EXISTS login_challenges (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

-- Soft delete: deleted enquiries can be restored for 30 days.
ALTER TABLE enquiries ADD COLUMN deleted_at TEXT;
ALTER TABLE enquiries ADD COLUMN deleted_by INTEGER;
-- Set when contact details were removed by the data-retention setting.
ALTER TABLE enquiries ADD COLUMN scrubbed_at TEXT;
CREATE INDEX IF NOT EXISTS idx_enquiries_deleted ON enquiries(deleted_at);

-- Sign out after 8 hours without activity.
ALTER TABLE sessions ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0;

-- Two-step sign-in (authenticator app). The secret is encrypted; recovery codes are stored as hashes.
ALTER TABLE users ADD COLUMN totp_secret TEXT;
ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN totp_last_step INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN recovery_codes TEXT NOT NULL DEFAULT '[]';

INSERT OR IGNORE INTO settings (key, value) VALUES ('retention_months', '0');
