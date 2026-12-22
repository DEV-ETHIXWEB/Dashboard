'use strict';

const { Pool } = require('pg');
const { createHash } = require('crypto');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { SCHEMAS, toSnake, toCamel, isWritableField } = require('./schemas');

const DB_DRIVER =
  process.env.DB_DRIVER ||
  (!process.env.DATABASE_URL && process.env.FIREBASE_SERVICE_ACCOUNT_JSON ? 'firestore' : 'postgres');

// Query-string keys through which a connection string sets TLS. pg parses the URL
// and lets those values OVERRIDE the `ssl` object passed to the Pool (for example
// `sslmode=require` becomes `ssl: {}`), which would silently drop the CA below.
const URL_SSL_KEYS = new Set(['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslnegotiation', 'uselibpqcompat']);

function stripSslParams(connectionString) {
  // Split after the last "@" so a "?" inside the password is never treated as the query.
  const q = connectionString.indexOf('?', connectionString.lastIndexOf('@') + 1);
  if (q === -1) return connectionString;
  const kept = connectionString
    .slice(q + 1)
    .split('&')
    .filter((pair) => {
      if (!pair) return false;
      let key = pair.split('=')[0];
      try { key = decodeURIComponent(key); } catch { /* keep the raw key */ }
      return !URL_SSL_KEYS.has(key.toLowerCase());
    });
  return connectionString.slice(0, q) + (kept.length ? `?${kept.join('&')}` : '');
}

// TLS for hosted Postgres. Supabase's pooler presents a certificate signed by
// Supabase's own CA, which is not in Node's default trust store, so verification
// needs that CA supplied via PG_CA_CERT (PEM text; literal "\n" sequences are
// accepted so it fits in a one-line env var). Without it the connection stays
// encrypted but the server certificate is NOT verified, which is open to
// man-in-the-middle on the network path; a warning is logged once at startup.
function sslConfig(isLocal) {
  if (isLocal) return false;
  const ca = (process.env.PG_CA_CERT || '').replace(/\\n/g, '\n').trim();
  if (ca) return { rejectUnauthorized: true, ca };
  console.warn(
    '[db] PG_CA_CERT is not set: Postgres TLS is encrypted but the server certificate is not verified. ' +
      'Set PG_CA_CERT to your database CA certificate (see .env.example) to turn verification on.'
  );
  return { rejectUnauthorized: false };
}

let pool;
function getPool() {
  if (!pool) {
    let connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('DATABASE_URL is not set. See .env.example / README for setup steps.');
    }

    const isLocal = /@(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(connectionString);
    const ssl = sslConfig(isLocal);
    // Only when verifying: keep any sslmode=... in DATABASE_URL from replacing the CA config.
    if (ssl && ssl.rejectUnauthorized) connectionString = stripSslParams(connectionString);

    pool = new Pool({
      connectionString,
      ssl,
      max: Number(process.env.PG_POOL_MAX || 5),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });

    pool.on('error', (err) => {
      console.error('[db] idle client error (connection dropped, pool recovers):', err.message);
    });
  }
  return pool;
}

function rowToCamel(row, collection) {
  if (!row) return null;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[toCamel(k)] = v;
  }
  if ('meta' in out && typeof out.meta === 'string') {
    try { out.meta = JSON.parse(out.meta); } catch { /* leave as-is */ }
  }
  if ('allowedPages' in out && typeof out.allowedPages === 'string') {
    try { out.allowedPages = JSON.parse(out.allowedPages); } catch { out.allowedPages = null; }
  }
  if ('createdAt' in out && typeof out.createdAt === 'object' && out.createdAt instanceof Date) {
    out.createdAt = out.createdAt.toISOString();
  }
  // The queued message's own fields. Stored as JSON text because its shape
  // differs per channel, and handed back as an object so callers never have to
  // remember to parse it. A row whose payload will not parse is handed back
  // with payload null; utils/outbox.js fails that row rather than guessing.
  if (collection === 'outbox' && typeof out.payload === 'string') {
    try { out.payload = JSON.parse(out.payload); } catch { out.payload = null; }
  }
  // What a membership event carries beyond its type: the plan chosen, the
  // trigger an upsell fired on, the reason a plan was cancelled. Stored as
  // JSON text because the shape differs per event type and none of it is ever
  // queried; handed back as an object so no caller has to remember to parse
  // it. An unreadable blob reads as "no detail" rather than failing the row --
  // this is an analytics trail, and losing one event's detail must never stop
  // somebody reading their own billing page.
  if (collection === 'membership_events' && typeof out.metadata === 'string') {
    try { out.metadata = JSON.parse(out.metadata); } catch { out.metadata = null; }
  }
  if (collection === 'sessions') {
    if ('expiresAt' in out) out.expiresAt = Number(out.expiresAt);
    if ('createdAt' in out) out.createdAt = Number(out.createdAt);
  }
  if ('amount' in out && out.amount !== null) out.amount = Number(out.amount);
  // `pg` hands NUMERIC back as a string so no precision is lost in transit.
  // Every one of these is money or a count that gets compared and arithmetic
  // done on it -- `'51.30' > 29` is false and `'1' + 1` is '11', so a string
  // here is a wrong answer rather than a type annoyance.
  for (const key of [
    'amountUsd', 'creditUsd', 'creditAppliedUsd', 'creditCarriedUsd', 'bonusDays',
    'period', 'count', 'extraCount', 'nonUpdateCount', 'deferredCount',
    'upsellDismissStreak',
  ]) {
    if (key in out && out[key] !== null && out[key] !== undefined) out[key] = Number(out[key]);
  }
  if ('sizeBytes' in out && out.sizeBytes !== null) out.sizeBytes = Number(out.sizeBytes);
  if ('passwordExpiresAt' in out && out.passwordExpiresAt !== null) out.passwordExpiresAt = Number(out.passwordExpiresAt);
  // `pg` hands BIGINT back as a string so no precision is lost on the way out.
  // Every one of these is an epoch-millisecond stamp that callers compare with
  // Date.now(), and a string compares false against every number there.
  for (const key of [
    'passwordChangedAt', 'passwordResetAt', 'avatarUpdatedAt',
    'scheduledAt', 'lastAttemptAt', 'claimedAt', 'sentAt', 'consumedAt',
    'nextAttemptAt', 'lastEventAt',
  ]) {
    if (key in out && out[key] !== null && out[key] !== undefined) out[key] = Number(out[key]);
  }
  // `cancelled_at` is the one name two kinds of column answer to, so it cannot
  // be coerced by name alone. credential_deliveries stores an epoch
  // millisecond BIGINT; subscriptions and queued_requests store an ISO string,
  // and running Number() over one of those produces NaN -- which then reads as
  // a truthy "yes, cancelled" at every call site that checks the field, while
  // printing as "NaN" on a billing page.
  if (collection === 'credential_deliveries'
    && 'cancelledAt' in out && out.cancelledAt !== null && out.cancelledAt !== undefined) {
    out.cancelledAt = Number(out.cancelledAt);
  }
  if (collection === 'password_tokens' && 'expiresAt' in out && out.expiresAt !== null) {
    out.expiresAt = Number(out.expiresAt);
  }
  if ('width' in out && out.width !== null) out.width = Number(out.width);
  if ('height' in out && out.height !== null) out.height = Number(out.height);
  if ('responseDueAt' in out && out.responseDueAt !== null) out.responseDueAt = Number(out.responseDueAt);
  if ('firstResponseAt' in out && out.firstResponseAt !== null) out.firstResponseAt = Number(out.firstResponseAt);
  if ('resolvedNotifiedAt' in out && out.resolvedNotifiedAt !== null) out.resolvedNotifiedAt = Number(out.resolvedNotifiedAt);
  return out;
}

function objToSnakeEntries(collection, obj) {
  const entries = [];
  for (const [k, v] of Object.entries(obj)) {
    // Canonical camelCase only. See isWritableField in db/schemas.js: accepting
    // `is_super_admin` as a synonym of `isSuperAdmin` is what let a route guard
    // written against one spelling be walked around with the other.
    if (!isWritableField(collection, k)) continue;
    const snakeKey = toSnake(k);
    let value = v;
    if (k === 'meta' && value !== null && typeof value === 'object') value = JSON.stringify(value);
    if (k === 'allowedPages' && Array.isArray(value)) value = JSON.stringify(value);
    if (k === 'payload' && value !== null && typeof value === 'object') value = JSON.stringify(value);
    // A membership event's detail blob. Firestore stores the object as it is;
    // this column is TEXT, so it goes in as JSON and comes back out parsed by
    // rowToCamel, and callers on either driver read the same object.
    if (k === 'metadata' && value !== null && typeof value === 'object') value = JSON.stringify(value);
    entries.push([snakeKey, value]);
  }
  return entries;
}

const pgDb = {
  async all(collection) {
    const res = await getPool().query(`SELECT * FROM ${collection}`);
    return res.rows.map((row) => rowToCamel(row, collection));
  },
  async find(collection, id) {
    const res = await getPool().query(`SELECT * FROM ${collection} WHERE id = $1`, [id]);
    return rowToCamel(res.rows[0], collection) || null;
  },
  async filter(collection, predicate) {
    const rows = await pgDb.all(collection);
    return rows.filter(predicate);
  },
  /**
   * The same question as `filter`, asked of the database instead of of the
   * whole table in memory.
   *
   * `filter` reads every row in the collection and throws away the ones that
   * do not match. That is fine for a table with a hundred rows in it and
   * ruinous for one with fifty thousand: a client opening their tickets page
   * was reading the entire ticket table of every client in the workspace to
   * find their own two. On Firestore it is worse than slow, because every one
   * of those documents is billed.
   *
   * So: equality criteria become a WHERE clause against indexed columns, and
   * `limit` becomes a LIMIT rather than a `.slice()` after the fact.
   *
   * Column names come from the same gate the writes use, so a caller cannot
   * reach a column that is not in the schema and cannot smuggle SQL through a
   * key. Values are always parameters.
   */
  async where(collection, criteria = {}, {
    limit = null, orderBy = null, direction = 'desc', select = null,
  } = {}) {
    const clauses = [];
    const values = [];

    for (const [key, value] of Object.entries(criteria)) {
      if (!isWritableField(collection, key)) {
        throw new Error(`db.where: ${collection}.${key} is not a column`);
      }
      const col = toSnake(key);
      // `= NULL` matches nothing in SQL, which would silently return an empty
      // list rather than the rows the caller meant.
      if (value === null) { clauses.push(`${col} IS NULL`); continue; }
      values.push(value);
      clauses.push(`${col} = $${values.length}`);
    }

    /**
     * The columns to read, when the caller only wants some of them.
     *
     * `SELECT *` is the right default for a row somebody is about to use, and
     * exactly wrong for a listing: the documents list read every report's
     * base64 contents -- up to 4MB each, all of them, out of the database and
     * through this process -- in order to print a column of file names. The
     * caller names what it needs and the bytes stay where they are.
     *
     * The id always comes back whether it was asked for or not, because every
     * caller needs something to key a row on.
     */
    let columns = '*';
    if (Array.isArray(select) && select.length) {
      const wanted = ['id', ...select.filter((f) => f !== 'id')];
      for (const field of wanted) {
        if (!isWritableField(collection, field) && field !== 'id') {
          throw new Error(`db.where: ${collection}.${field} is not a column`);
        }
      }
      columns = wanted.map((f) => toSnake(f)).join(', ');
    }

    let sql = `SELECT ${columns} FROM ${collection}`;
    if (clauses.length) sql += ` WHERE ${clauses.join(' AND ')}`;
    if (orderBy) {
      if (!isWritableField(collection, orderBy)) {
        throw new Error(`db.where: ${collection}.${orderBy} is not a column`);
      }
      // NULLS LAST so a row with no timestamp sorts as the oldest thing there
      // is rather than as the newest, which is what Postgres does by default
      // on a DESC sort and is never what a "newest first" list wants.
      sql += ` ORDER BY ${toSnake(orderBy)} ${direction === 'asc' ? 'ASC' : 'DESC'}`
        + `${direction === 'asc' ? ' NULLS FIRST' : ' NULLS LAST'}`;
    }
    if (limit != null) {
      values.push(Number(limit));
      sql += ` LIMIT $${values.length}`;
    }

    const res = await getPool().query(sql, values);
    return res.rows.map((row) => rowToCamel(row, collection));
  },
  async recent(collection, limit = 100) {
    const res = await getPool().query(`SELECT * FROM ${collection} ORDER BY created_at DESC LIMIT $1`, [limit]);
    return res.rows.map((row) => rowToCamel(row, collection));
  },
  async insert(collection, obj) {
    const row = { id: obj.id || uuidv4(), ...obj };
    const entries = objToSnakeEntries(collection, row);
    const cols = entries.map(([k]) => k);
    const placeholders = entries.map((_, i) => `$${i + 1}`);
    const values = entries.map(([, v]) => v);
    const res = await getPool().query(
      `INSERT INTO ${collection} (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`,
      values
    );
    return rowToCamel(res.rows[0], collection);
  },
  async update(collection, id, patch) {
    const entries = objToSnakeEntries(collection, patch).filter(([k]) => k !== 'id');
    if (entries.length === 0) return pgDb.find(collection, id);
    const setClause = entries.map(([k], i) => `${k} = $${i + 1}`).join(', ');
    const values = entries.map(([, v]) => v);
    const res = await getPool().query(
      `UPDATE ${collection} SET ${setClause} WHERE id = $${entries.length + 1} RETURNING *`,
      [...values, id]
    );
    return rowToCamel(res.rows[0], collection) || null;
  },
  async remove(collection, id) {
    const res = await getPool().query(`DELETE FROM ${collection} WHERE id = $1`, [id]);
    return res.rowCount > 0;
  },
  async removeWhere(collection, predicate) {
    const rows = await pgDb.filter(collection, predicate);
    for (const row of rows) await pgDb.remove(collection, row.id);
    return rows.length;
  },
  async incrementIfBelow(collection, id, field, max) {
    const col = toSnake(field);
    const res = await getPool().query(
      `UPDATE ${collection} SET ${col} = ${col} + 1 WHERE id = $1 AND ${col} < $2 RETURNING *`,
      [id, max]
    );
    return rowToCamel(res.rows[0], collection) || null;
  },
  async pruneExpiredOtps() {
    await getPool().query(`DELETE FROM otp_codes WHERE expires_at < $1`, [Date.now()]);
  },
  async invalidateUserOtps(userId) {
    await getPool().query(`DELETE FROM otp_codes WHERE user_id = $1 AND consumed = FALSE`, [userId]);
  },
  async pruneExpiredLoginLinks() {
    await getPool().query(`DELETE FROM login_links WHERE expires_at < $1`, [Date.now()]);
  },
  async invalidateUserLoginLinks(userId) {
    await getPool().query(`DELETE FROM login_links WHERE user_id = $1 AND consumed = FALSE`, [userId]);
  },
  /**
   * Mark a link used, but only if it was not already. The UPDATE ... WHERE
   * consumed = FALSE is the whole single-use guarantee: two clicks arriving at
   * once means one of them gets no row back and is rejected.
   */
  async consumeLoginLink(id) {
    const res = await getPool().query(
      `UPDATE login_links SET consumed = TRUE WHERE id = $1 AND consumed = FALSE RETURNING *`,
      [id]
    );
    return rowToCamel(res.rows[0], 'login_links') || null;
  },
  /**
   * Same single-use guarantee as consumeLoginLink, for a password-setup link.
   * Two people opening the same reset email at once means exactly one of them
   * gets a row back; the other is told the link has been used.
   */
  async consumePasswordToken(id) {
    const res = await getPool().query(
      `UPDATE password_tokens SET consumed = TRUE, consumed_at = $2
         WHERE id = $1 AND consumed = FALSE RETURNING *`,
      [id, Date.now()]
    );
    return rowToCamel(res.rows[0], 'password_tokens') || null;
  },
  async pruneExpiredPasswordTokens() {
    await getPool().query(`DELETE FROM password_tokens WHERE expires_at < $1`, [Date.now()]);
  },
  /** Drop every unused token for one account -- a newer link supersedes them. */
  async invalidateUserPasswordTokens(userId, purpose = null) {
    if (purpose) {
      await getPool().query(
        `DELETE FROM password_tokens WHERE user_id = $1 AND purpose = $2 AND consumed = FALSE`,
        [userId, purpose]
      );
      return;
    }
    await getPool().query(`DELETE FROM password_tokens WHERE user_id = $1 AND consumed = FALSE`, [userId]);
  },
  /**
   * Take ownership of a scheduled delivery, once.
   *
   * This is the whole duplicate-email guarantee. Two app instances sweeping at
   * the same moment -- two serverless invocations, a timer and a manual run --
   * both see the same due row; the UPDATE ... WHERE status = 'scheduled' means
   * only one of them gets it back, and only that one sends.
   */
  async claimCredentialDelivery(id) {
    const res = await getPool().query(
      `UPDATE credential_deliveries
          SET status = 'sending', claimed_at = $2, attempts = attempts + 1, last_attempt_at = $2
        WHERE id = $1 AND status = 'scheduled' RETURNING *`,
      [id, Date.now()]
    );
    return rowToCamel(res.rows[0], 'credential_deliveries') || null;
  },
  /**
   * Hand a stuck delivery back to the queue.
   *
   * A claim that never reached a conclusion -- the process died mid-send -- would
   * otherwise sit in 'sending' forever and never be retried by anyone.
   */
  async releaseStaleCredentialClaims(olderThanMs) {
    const res = await getPool().query(
      `UPDATE credential_deliveries SET status = 'scheduled', claimed_at = NULL
        WHERE status = 'sending' AND claimed_at < $1 RETURNING *`,
      [Date.now() - olderThanMs]
    );
    return res.rows.map((row) => rowToCamel(row, 'credential_deliveries'));
  },
  /**
   * Take the one outbound text an SMS task is allowed, once.
   *
   * The `@send` handler used to read `sent_at`, then draft and send -- and the
   * gap between the read and the write is a thread fetch plus a model call,
   * which is seconds. Two admins typing `@send` in that window are two
   * different Slack events with two different ids, so the retry ledger does
   * not see them as duplicates and both passed the check. The WHERE clause is
   * what makes "one text per task" true rather than likely: only the caller
   * that gets a row back is allowed to send.
   *
   * Claimed before the slow work rather than after it, so the loser of the
   * race finds the task already taken instead of both drafting in parallel.
   * `releaseTaskSend` is the other half -- a claim that did not become a text
   * has to go back, or the task could never be sent again.
   */
  async claimTaskSend(id, at) {
    const res = await getPool().query(
      `UPDATE sms_tasks SET sent_at = $2, updated_at = $2
        WHERE id = $1 AND sent_at IS NULL RETURNING *`,
      [id, at]
    );
    return rowToCamel(res.rows[0], 'sms_tasks') || null;
  },
  /** Hand back a send claim that failed, so `@send` can be tried again. */
  async releaseTaskSend(id) {
    const res = await getPool().query(
      `UPDATE sms_tasks SET sent_at = NULL, updated_at = $2 WHERE id = $1 RETURNING *`,
      [id, new Date().toISOString()]
    );
    return rowToCamel(res.rows[0], 'sms_tasks') || null;
  },
  /**
   * Queued messages that are due, oldest first.
   *
   * Its own method rather than a `filter` predicate because the sweep runs
   * every minute: reading the whole outbox each time to find the handful of
   * rows that are due would make the queue slower the longer it has been
   * working. idx_outbox_due is on (status, next_attempt_at), which is exactly
   * this query.
   */
  async dueOutboxMessages(now, limit = 50) {
    const res = await getPool().query(
      `SELECT * FROM outbox WHERE status = 'queued' AND next_attempt_at <= $1
        ORDER BY next_attempt_at ASC LIMIT $2`,
      [now, limit]
    );
    return res.rows.map((row) => rowToCamel(row, 'outbox'));
  },
  /**
   * Take ownership of one queued message, once.
   *
   * The same guarantee as claimCredentialDelivery above, and for the same
   * reason: a Vercel cron and a request-driven sweep can run at the same
   * moment, both see this row, and only the one that gets it back may send.
   * Without it, "at least once" delivery becomes "sometimes twice", which for
   * an email to a client is worse than late.
   */
  /**
   * Move a row from one status to another, and say whether this caller is the
   * one that moved it.
   *
   * The same compare-and-set the outbox claim below uses, for the same
   * reason: `read the status, decide, then write` is not a decision at all
   * when two requests run it at once. Both read `pending_payment`, both
   * decide the payment needs confirming, and both go on to do the work.
   *
   * On a subscription that means two "payment confirmed" events, two audit
   * entries and two sets of side effects for one payment -- which is the kind
   * of thing that is invisible on a quiet afternoon and happens the first
   * time two admins are told the money has landed, or somebody's connection
   * retries the request.
   *
   * Returns the updated row to the single winner and null to everybody else.
   */
  async claimStatus(collection, id, fromStatus, patch = {}) {
    const entries = objToSnakeEntries(collection, { ...patch });
    const sets = entries.map(([k], i) => `${k} = $${i + 3}`);
    const values = entries.map(([, v]) => v);
    const res = await getPool().query(
      `UPDATE ${collection} SET ${sets.join(', ')}
        WHERE id = $1 AND status = $2 RETURNING *`,
      [id, fromStatus, ...values],
    );
    return rowToCamel(res.rows[0], collection) || null;
  },
  /**
   * The same compare-and-set for a row with no status column: move it only if
   * the named field is still empty, and say whether this caller is the one
   * that moved it.
   *
   * `claimStatus` cannot help a held update request, because what marks one as
   * dealt with is a timestamp rather than a status. Releasing one was a read
   * followed by a write, so two instances running the sweep at the same moment
   * both saw `released_at` empty and both turned the same held request into a
   * ticket -- one request, two tickets, and two of the client's updates spent.
   *
   * Returns the updated row to the single winner and null to everybody else.
   */
  async claimField(collection, id, field, patch = {}) {
    const column = toSnake(field);
    const entries = objToSnakeEntries(collection, { ...patch });
    const sets = entries.map(([k], i) => `${k} = $${i + 2}`);
    const values = entries.map(([, v]) => v);
    const res = await getPool().query(
      `UPDATE ${collection} SET ${sets.join(', ')}
        WHERE id = $1 AND ${column} IS NULL RETURNING *`,
      [id, ...values],
    );
    return rowToCamel(res.rows[0], collection) || null;
  },
  /**
   * Mark a sign-in code used, and say whether this caller is the one that used
   * it.
   *
   * `UPDATE ... WHERE consumed IS NOT TRUE` rather than a plain write, for the
   * same reason every other claim in this file exists: reading a row, deciding
   * it is unused and then writing is not a decision when two requests run it
   * at once. Two correct submissions of the same code arriving together both
   * saw an unconsumed row and both opened a session -- which is one code
   * buying two sessions, and the second one is the interesting case.
   */
  async claimOtp(id) {
    const res = await getPool().query(
      `UPDATE otp_codes SET consumed = TRUE
        WHERE id = $1 AND consumed IS NOT TRUE RETURNING *`,
      [id],
    );
    return rowToCamel(res.rows[0], 'otp_codes') || null;
  },
  async claimOutboxMessage(id) {
    const now = Date.now();
    const res = await getPool().query(
      `UPDATE outbox
          SET status = 'sending', claimed_at = $2, attempts = attempts + 1, last_attempt_at = $2
        WHERE id = $1 AND status = 'queued' RETURNING *`,
      [id, now]
    );
    return rowToCamel(res.rows[0], 'outbox') || null;
  },
  /** Hand back a claim whose process died before it reached a conclusion. */
  async releaseStaleOutboxClaims(olderThanMs) {
    const res = await getPool().query(
      `UPDATE outbox SET status = 'queued', claimed_at = NULL
        WHERE status = 'sending' AND claimed_at < $1 RETURNING *`,
      [Date.now() - olderThanMs]
    );
    return res.rows.map((row) => rowToCamel(row, 'outbox'));
  },
  /** Throw away rows nobody is coming back for. Keeps failures for review. */
  async pruneOutbox(sentBefore) {
    const res = await getPool().query(
      `DELETE FROM outbox WHERE status = 'sent' AND sent_at < $1 RETURNING id`,
      [sentBefore]
    );
    return res.rows.length;
  },
};

const firestore = DB_DRIVER === 'firestore' ? require('./firestore') : null;
const db = firestore ? firestore.db : pgDb;

async function initSchema() {
  if (firestore) return firestore.initSchema();
  return initPostgresSchema();
}

async function initPostgresSchema() {
  const p = getPool();
  const statements = [
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
      role TEXT NOT NULL, company TEXT, password TEXT, google_id TEXT,
      two_factor_enabled BOOLEAN DEFAULT FALSE, two_factor_contact TEXT,
      password_expires_at BIGINT, allowed_pages TEXT,
      slack_channel_id TEXT, slack_channel_name TEXT,
      is_super_admin BOOLEAN DEFAULT FALSE,
      admin_trusted BOOLEAN DEFAULT FALSE, admin_trusted_at TEXT, admin_trusted_by TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT, client_id TEXT,
      assigned_pm_id TEXT, status TEXT, description TEXT, created_at TEXT,
      service TEXT, service_context TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, project_id TEXT, name TEXT NOT NULL, assignee_id TEXT,
      status TEXT, priority TEXT, due TEXT,
      clickup_task_id TEXT, clickup_task_url TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY, subject TEXT NOT NULL, category TEXT, client_id TEXT,
      assignee_id TEXT, status TEXT, description TEXT, created_at TEXT,
      clickup_task_id TEXT, clickup_task_url TEXT,
      progress INTEGER DEFAULT 0, stage TEXT,
      priority TEXT, response_due_at BIGINT, first_response_at BIGINT,
      slack_channel_id TEXT, slack_thread_ts TEXT, resolved_notified_at BIGINT
    )`,
    `CREATE TABLE IF NOT EXISTS ticket_updates (
      id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, author_id TEXT, kind TEXT NOT NULL,
      body TEXT, progress INTEGER, stage TEXT, target_user_id TEXT, status TEXT,
      created_at TEXT, resolved_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS ticket_collaborators (
      id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, user_id TEXT NOT NULL,
      added_by TEXT, created_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_ticket_updates_ticket ON ticket_updates(ticket_id)`,
    `CREATE INDEX IF NOT EXISTS idx_ticket_collaborators_ticket ON ticket_collaborators(ticket_id)`,
    // "My tickets" for a client and "my tickets" for an employee are the two
    // reads behind the busiest page in the dashboard, and both were answered
    // by reading every ticket in the workspace before db.where existed.
    `CREATE INDEX IF NOT EXISTS idx_tickets_client ON tickets(client_id)`,
    `CREATE INDEX IF NOT EXISTS idx_tickets_assignee ON tickets(assignee_id)`,
    // The other half of an employee's ticket list: which tickets they were
    // invited onto. Only the ticket_id side of this table was indexed, so the
    // lookup by person was a scan.
    `CREATE INDEX IF NOT EXISTS idx_ticket_collaborators_user ON ticket_collaborators(user_id)`,
    `CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY, user_id TEXT, message TEXT, type TEXT,
      read BOOLEAN DEFAULT FALSE, created_at TEXT
    )`,
    // The single hottest read in the application: every page the dashboard
    // renders asks for the signed-in person's notifications.
    `CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, user_id TEXT, csrf_token TEXT,
      created_at BIGINT, expires_at BIGINT, pending BOOLEAN DEFAULT FALSE,
      user_agent TEXT, ip_address TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS activity_log (
      id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, entity TEXT,
      entity_id TEXT, meta TEXT, created_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS domains (
      id TEXT PRIMARY KEY, client_id TEXT, domain_name TEXT NOT NULL, platform TEXT,
      hosting_provider TEXT, hosting_region TEXT, registrar TEXT, ssl_status TEXT,
      expires_at TEXT, auto_renew BOOLEAN DEFAULT FALSE, dns_status TEXT, notes TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY, client_id TEXT, name TEXT NOT NULL, category TEXT,
      storage_type TEXT DEFAULT 'database', drive_file_id TEXT, drive_link TEXT,
      content_base64 TEXT, mime_type TEXT, size_bytes BIGINT, uploaded_by TEXT, created_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS budget_items (
      id TEXT PRIMARY KEY, client_id TEXT, label TEXT NOT NULL, amount NUMERIC,
      color TEXT, month TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS billing (
      id TEXT PRIMARY KEY, client_id TEXT UNIQUE, stripe_customer_id TEXT,
      stripe_subscription_id TEXT, plan TEXT, status TEXT, updated_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY, client_id TEXT, stripe_customer_id TEXT,
      stripe_object_id TEXT UNIQUE, kind TEXT, description TEXT,
      amount NUMERIC, currency TEXT, status TEXT, paid_at TEXT,
      period_start TEXT, period_end TEXT, invoice_url TEXT, receipt_url TEXT,
      invoice_number TEXT, card_brand TEXT, card_last4 TEXT,
      failure_message TEXT, created_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_payments_client ON payments(client_id)`,
    `CREATE INDEX IF NOT EXISTS idx_payments_paid_at ON payments(paid_at DESC)`,
    `CREATE TABLE IF NOT EXISTS approval_requests (
      id TEXT PRIMARY KEY, action TEXT NOT NULL, summary TEXT, payload TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      requested_by TEXT, requested_at TEXT, expires_at BIGINT,
      decided_by TEXT, decided_at TEXT, decision_note TEXT,
      executed_at TEXT, execution_error TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests(status)`,
    `CREATE INDEX IF NOT EXISTS idx_approval_requests_requested_at ON approval_requests(requested_at DESC)`,
    `CREATE TABLE IF NOT EXISTS otp_codes (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, code TEXT NOT NULL, ip_address TEXT,
      created_at TEXT, expires_at BIGINT, consumed BOOLEAN DEFAULT FALSE, attempts INTEGER DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_otp_codes_user_id ON otp_codes(user_id)`,
    `CREATE TABLE IF NOT EXISTS recovery_codes (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, code_hash TEXT NOT NULL,
      created_at TEXT, used_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_recovery_codes_user_id ON recovery_codes(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_otp_codes_created_at ON otp_codes(created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS login_links (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, ip_address TEXT,
      created_at TEXT, expires_at BIGINT, consumed BOOLEAN DEFAULT FALSE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_login_links_user_id ON login_links(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_login_links_created_at ON login_links(created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS email_log (
      id TEXT PRIMARY KEY, to_emails TEXT, subject TEXT, template TEXT, status TEXT,
      transport TEXT, error TEXT, entity TEXT, entity_id TEXT, html TEXT, created_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_email_log_created_at ON email_log(created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS credential_deliveries (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'activation',
      status TEXT NOT NULL DEFAULT 'scheduled', scheduled_at BIGINT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, last_attempt_at BIGINT, last_error TEXT,
      claimed_at BIGINT, sent_at BIGINT, cancelled_at BIGINT,
      created_by TEXT, created_at TEXT, updated_at TEXT
    )`,
    // The sweep asks exactly one question -- "what is scheduled and due?" -- so
    // that is the index it gets.
    `CREATE INDEX IF NOT EXISTS idx_credential_deliveries_due ON credential_deliveries(status, scheduled_at)`,
    `CREATE INDEX IF NOT EXISTS idx_credential_deliveries_user ON credential_deliveries(user_id)`,
    // The outbound queue. See db/schemas.js for what a row means and
    // utils/outbox.js for what moves it along.
    `CREATE TABLE IF NOT EXISTS outbox (
      id TEXT PRIMARY KEY, channel TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued', dedupe_key TEXT, payload TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 5,
      next_attempt_at BIGINT NOT NULL,
      claimed_at BIGINT, last_attempt_at BIGINT, last_error TEXT,
      sent_at BIGINT, transport TEXT, entity TEXT, entity_id TEXT,
      created_at TEXT, updated_at TEXT
    )`,
    // The sweep's only query.
    `CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(status, next_attempt_at)`,
    // What makes "queue this once" true rather than likely. No WHERE clause
    // needed: Postgres counts NULLs as distinct from each other in a UNIQUE
    // index, so the many rows with no dedupe key never collide. A partial
    // index would say the same thing less portably -- pg-mem, which the test
    // suites run on, does not implement one.
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_dedupe ON outbox(dedupe_key)`,
    `CREATE INDEX IF NOT EXISTS idx_outbox_entity ON outbox(entity, entity_id)`,
    `CREATE TABLE IF NOT EXISTS password_tokens (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT 'reset',
      token_hash TEXT NOT NULL, ip_address TEXT, created_at TEXT, expires_at BIGINT,
      consumed BOOLEAN DEFAULT FALSE, consumed_at BIGINT, issued_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_password_tokens_user ON password_tokens(user_id, purpose)`,
    `CREATE INDEX IF NOT EXISTS idx_password_tokens_expires ON password_tokens(expires_at)`,
    // One row per account, enforced by the database rather than by whoever
    // remembers to check first: replacing a picture is an upsert, not a second
    // row that the reader then has to choose between.
    `CREATE TABLE IF NOT EXISTS user_avatars (
      id TEXT PRIMARY KEY, user_id TEXT UNIQUE NOT NULL,
      storage_type TEXT NOT NULL DEFAULT 'database',
      mime_type TEXT NOT NULL, size_bytes BIGINT, width INTEGER, height INTEGER,
      content_base64 TEXT, checksum TEXT, updated_at TEXT, updated_by TEXT
    )`,
    // Inbound client texts. `provider_sid` is UNIQUE because Twilio re-sends a
    // webhook whenever it does not get a prompt 200, and without the database
    // refusing the duplicate, one text would land in the inbox two or three
    // times. The insert treats that rejection as success -- see routes/sms.js.
    `CREATE TABLE IF NOT EXISTS sms_messages (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL DEFAULT 'twilio',
      provider_sid TEXT UNIQUE, channel TEXT NOT NULL DEFAULT 'sms',
      direction TEXT NOT NULL DEFAULT 'inbound',
      from_number TEXT, to_number TEXT, body TEXT,
      num_media INTEGER DEFAULT 0, media_json TEXT,
      client_id TEXT, status TEXT NOT NULL DEFAULT 'new',
      ai_summary TEXT, ai_intent TEXT, ai_priority TEXT, ai_category TEXT, ai_at BIGINT,
      ticket_id TEXT, created_at TEXT
    )`,
    // The inbox is read newest-first and filtered by status; the number lookup
    // is how an unlinked message finds its account once somebody adds a phone.
    `CREATE INDEX IF NOT EXISTS idx_sms_messages_created_at ON sms_messages(created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_sms_messages_status ON sms_messages(status, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_sms_messages_from ON sms_messages(from_number)`,
    // Phone <-> Slack thread routing for the SMS bridge. UNIQUE on phone_number
    // is the whole guarantee that two inbound texts from the same customer
    // arriving at once still land in one conversation rather than two.
    `CREATE TABLE IF NOT EXISTS sms_conversations (
      id TEXT PRIMARY KEY, phone_number TEXT UNIQUE NOT NULL, client_id TEXT,
      slack_channel_id TEXT, slack_thread_ts TEXT,
      created_at TEXT, updated_at TEXT
    )`,
    // The reverse lookup a Slack event needs: given the channel and thread a
    // reply was posted in, which conversation is it. Also doubles as the scope
    // check that keeps a reply in an unrelated thread from sending anything.
    `CREATE INDEX IF NOT EXISTS idx_sms_conversations_thread ON sms_conversations(slack_channel_id, slack_thread_ts)`,
    // Slack event ids already delivered, so a retried delivery is recognised
    // and dropped instead of sending a second SMS. Mirrors provider_sid above.
    `CREATE TABLE IF NOT EXISTS slack_events (
      id TEXT PRIMARY KEY, processed_at TEXT
    )`,
    // One task per unit of work. state is the whole state machine; the card's
    // ts is the thread every command for that task is typed into, so the
    // (channel, ts) index below is the lookup a Slack event does on every
    // message it sees in the channel.
    `CREATE TABLE IF NOT EXISTS sms_tasks (
      id TEXT PRIMARY KEY, conversation_id TEXT, phone_number TEXT,
      client_id TEXT, state TEXT NOT NULL DEFAULT 'NEW',
      priority TEXT, summary TEXT, original_body TEXT,
      slack_channel_id TEXT, slack_message_ts TEXT,
      accepted_by TEXT, accepted_at TEXT,
      owner_slack_id TEXT, assigned_at TEXT,
      sent_body TEXT, sent_at TEXT, sent_sid TEXT,
      closed_at TEXT, created_at TEXT, updated_at TEXT
    )`,
    `ALTER TABLE sms_tasks ADD COLUMN IF NOT EXISTS sent_sid TEXT`,
    // How a delivery status callback finds the task it belongs to.
    `CREATE INDEX IF NOT EXISTS idx_sms_tasks_sent_sid ON sms_tasks(sent_sid)`,
    `CREATE INDEX IF NOT EXISTS idx_sms_tasks_card ON sms_tasks(slack_channel_id, slack_message_ts)`,
    // "Is there already an open task for this number" runs on every inbound
    // text, and is the check that stops a chatty customer opening five cards.
    `CREATE INDEX IF NOT EXISTS idx_sms_tasks_open ON sms_tasks(conversation_id, state)`,
    // The batch record for a "send this to a list of clients" broadcast. The
    // sends themselves are ordinary sms_messages rows (broadcast_id links
    // them back here); this table exists only so the batch itself -- who sent
    // it, what it said, how many it went to -- has one place to live.
    `CREATE TABLE IF NOT EXISTS sms_broadcasts (
      id TEXT PRIMARY KEY, body TEXT NOT NULL, created_by TEXT,
      recipient_count INTEGER NOT NULL DEFAULT 0, created_at TEXT
    )`,

    // --- membership ---------------------------------------------------------
    // One row per plan a client has been put on, kept as a history: an upgrade
    // supersedes rather than overwrites, because the superseded row is what
    // the credit on the new one was worked out from. See db/schemas.js.
    `CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, plan_key TEXT NOT NULL,
      period INTEGER NOT NULL DEFAULT 1, amount_usd NUMERIC NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending_payment',
      credit_usd NUMERIC, previous_subscription_id TEXT,
      credit_applied_usd NUMERIC, credit_carried_usd NUMERIC, bonus_days INTEGER,
      starts_at TEXT,
      started_at TEXT, renews_at TEXT, cancelled_at TEXT,
      marked_paid_by TEXT, marked_paid_at TEXT,
      unlock_seen_at TEXT, confirmation_sent_at TEXT, renewal_reminder_sent_at TEXT,
      payment_details_sent_at TEXT, past_due_since TEXT, lapsed_at TEXT,
      cancel_reason TEXT, handover_requested_at TEXT,
      created_by TEXT, created_at TEXT, updated_at TEXT
    )`,
    // "What is this client on right now" runs on nearly every page a client
    // opens, so it must not be a scan of the whole history.
    `CREATE INDEX IF NOT EXISTS idx_subscriptions_client ON subscriptions(client_id, status)`,
    // A client cannot be on two plans at once, and this is the only place that
    // can actually promise it. Firestore has no conditional index, so
    // utils/subscriptions.js supersedes the old row inside the same operation
    // for both drivers -- this is the backstop that catches a bug in that code
    // on the deployment that runs Postgres, not a substitute for it.
    //
    // Skipped under pg-mem, which answers an ordinary `WHERE client_id = $1`
    // out of this partial index and so returns only the active rows -- see
    // scripts/dev-with-pgmem.js. Leaving it in place there would make every
    // subscription read in the test suite silently lose the pending,
    // scheduled and cancelled rows. The promise itself is still covered:
    // utils/subscriptions.js is what keeps it on both drivers, and
    // scripts/test-membership.js exercises that path.
    ...(process.env.PG_MEM ? [] : [`CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_one_active
       ON subscriptions(client_id) WHERE status = 'active'`]),
    // The renewal reminder sweep: which multi-month plans come up soon.
    `CREATE INDEX IF NOT EXISTS idx_subscriptions_renews ON subscriptions(renews_at)`,
    // A deployment that ran the first cut of this table has no starts_at, and
    // a scheduled downgrade cannot be recorded without one.
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS starts_at TEXT`,
    // The sweep that promotes a scheduled downgrade once the period it is
    // waiting on has run out.
    `CREATE INDEX IF NOT EXISTS idx_subscriptions_starts ON subscriptions(starts_at)`,
    // A deployment that ran the first cut of this table has none of the
    // renewal columns. Without them a paid period never ends: nothing records
    // that a plan went past due, nothing records when it lapsed, and a credit
    // bigger than the price it was spent on has nowhere to be carried.
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS credit_applied_usd NUMERIC`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS credit_carried_usd NUMERIC`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS bonus_days INTEGER`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS payment_details_sent_at TEXT`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS past_due_since TEXT`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS lapsed_at TEXT`,
    // The update allowance used in the current billing month. The id is
    // derived from client_id and period_start, so this primary key is what
    // stops two simultaneous requests creating two counters.
    `CREATE TABLE IF NOT EXISTS update_request_usage (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL,
      period_start TEXT NOT NULL, period_end TEXT,
      count INTEGER NOT NULL DEFAULT 0, extra_count INTEGER NOT NULL DEFAULT 0,
      non_update_count INTEGER NOT NULL DEFAULT 0, non_update_alerted_at TEXT,
      updated_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_update_usage_client ON update_request_usage(client_id)`,
    // The uncounted requests -- outages, billing queries, questions. Counted
    // because they are the categories a client declares for themselves, and
    // an improbable number of them in one month is something the team should
    // be told about rather than something nobody can see.
    `ALTER TABLE update_request_usage ADD COLUMN IF NOT EXISTS non_update_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE update_request_usage ADD COLUMN IF NOT EXISTS non_update_alerted_at TEXT`,
    // Requests a client saved until their allowance resets. Deliberately not
    // tickets: a ticket starts an SLA clock, and this has not been agreed to
    // as work yet. See db/schemas.js.
    `CREATE TABLE IF NOT EXISTS queued_requests (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL,
      subject TEXT NOT NULL, category TEXT, description TEXT, priority TEXT,
      release_at TEXT, released_at TEXT, ticket_id TEXT,
      cancelled_at TEXT, created_at TEXT,
      deferred_count INTEGER NOT NULL DEFAULT 0, deferred_at TEXT
    )`,
    // A request whose release date came round while the new month's allowance
    // was already spent is pushed to the month after rather than left to be
    // retried every minute for ever. The count is what the client is shown,
    // so "we are still holding this" has a number behind it.
    `ALTER TABLE queued_requests ADD COLUMN IF NOT EXISTS deferred_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE queued_requests ADD COLUMN IF NOT EXISTS deferred_at TEXT`,
    // The release sweep, and the client's own "what am I holding" list.
    `CREATE INDEX IF NOT EXISTS idx_queued_requests_due ON queued_requests(release_at)`,
    `CREATE INDEX IF NOT EXISTS idx_queued_requests_client ON queued_requests(client_id)`,
    // The record of work done on a site: backups, uptime, security, SEO,
    // performance, plugin updates and health checks, all the same shape. See
    // db/schemas.js for why this is one table and not seven.
    `CREATE TABLE IF NOT EXISTS site_records (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, kind TEXT NOT NULL,
      title TEXT NOT NULL, detail TEXT, status TEXT,
      occurred_at TEXT, meta TEXT, created_by TEXT, created_at TEXT
    )`,
    // The only query these are ever read by: one client, one panel, newest
    // first.
    `CREATE INDEX IF NOT EXISTS idx_site_records_panel
       ON site_records(client_id, kind, occurred_at DESC)`,
    // The funnel. Written on every modal shown, plan chosen, payment
    // confirmed, upsell shown, dismissed, snoozed, clicked and upgraded, so
    // the conversion and dismissal rates are a query rather than a guess.
    `CREATE TABLE IF NOT EXISTS membership_events (
      id TEXT PRIMARY KEY, client_id TEXT, type TEXT NOT NULL,
      metadata TEXT, actor_id TEXT, created_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_membership_events_client
       ON membership_events(client_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_membership_events_type ON membership_events(type)`,

    /**
     * The indexes the rest of the application was reading without.
     *
     * Every one of these backs a query the code already makes on every page
     * load, and without them each is a sequential scan of the whole table.
     * They cost nothing to add and they are the difference between a workspace
     * that stays fast as it fills up and one that does not.
     *
     * `sessions(user_id)` is read on every sign-out-others and every account
     * change. `activity_log(entity, entity_id)` is how a magic-link sign-in
     * finds its own issuing record -- which was a full scan of the busiest
     * append-only table in the application, on a sign-in. The `client_id`
     * indexes are the per-client portal reads.
     */
    `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_activity_entity ON activity_log(entity, entity_id)`,
    `CREATE INDEX IF NOT EXISTS idx_activity_actor ON activity_log(actor_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_projects_client ON projects(client_id)`,
    `CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id)`,
    `CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_id)`,
    `CREATE INDEX IF NOT EXISTS idx_domains_client ON domains(client_id)`,
    `CREATE INDEX IF NOT EXISTS idx_reports_client ON reports(client_id)`,
    `CREATE INDEX IF NOT EXISTS idx_budget_client ON budget_items(client_id)`,
    `CREATE INDEX IF NOT EXISTS idx_billing_client ON billing(client_id)`,
    `CREATE INDEX IF NOT EXISTS idx_billing_customer ON billing(stripe_customer_id)`,
    `CREATE INDEX IF NOT EXISTS idx_payments_client ON payments(client_id)`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_sms_messages_client ON sms_messages(client_id, created_at DESC)`,

    /**
     * One collaborator row per person per ticket.
     *
     * Nothing stopped the same person being added twice, which shows up as a
     * duplicate name in the sidebar and as two notifications for every update.
     * The constraint is also what makes "already invited" a refusal the
     * database can make rather than a check somebody has to remember.
     *
     * Skipped under pg-mem for the same reason as the partial index above: it
     * answers ordinary queries out of unique indexes and drops rows.
     */
    ...(process.env.PG_MEM ? [] : [
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_collaborators_unique
         ON ticket_collaborators(ticket_id, user_id)`,
    ]),
    `CREATE INDEX IF NOT EXISTS idx_ticket_collaborators_user ON ticket_collaborators(user_id)`,

    /**
     * Why there are no foreign keys here.
     *
     * The honest answer is that this schema has to be the same shape on two
     * drivers, and Firestore has no notion of one. A constraint that exists on
     * Postgres and not on Firestore is a guarantee the application cannot
     * make, which is worse than one it never claimed -- the code would be
     * written as though referential integrity held, and on half the
     * deployments it would not.
     *
     * So the integrity is kept where it can be kept on both: in the one
     * routine that performs each deletion. utils/userErasure.js and
     * utils/projectErasure.js are what stop a deleted account or project
     * leaving rows pointing at nothing, and each is called by both the direct
     * route and the approval queue so the two cannot drift. That was the real
     * bug the audit found -- not the missing constraint, but two delete paths
     * that did different amounts of work.
     *
     * If this ever runs on Postgres alone, add them. Until then, adding them
     * on one driver would make the schema a promise only half the deployments
     * keep.
     */
  ];
  const alterations = [
    /**
     * One account per address, whatever case it was typed in.
     *
     * The column's own UNIQUE constraint is case-sensitive, so a workspace
     * that predates addresses being stored lowercased can hold both
     * `Dev@example.com` and `dev@example.com` as separate accounts -- and the
     * lookup that signs people in matches on the lowercased value, so which
     * of the two they get is whichever the database hands back first.
     *
     * Skipped under pg-mem, which does not support an index on an expression.
     */
    ...(process.env.PG_MEM ? [] : [
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email))`,
    ]),
    // Stripe webhooks arrive out of order; this is what makes applying them
    // idempotent in time as well as in content. See routes/billing.js.
    `ALTER TABLE billing ADD COLUMN IF NOT EXISTS last_event_at BIGINT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT`,
    // An email change waiting on the new address to confirm it. See
    // db/schemas.js and routes/users.js.
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email_hash TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email_expires_at TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS two_factor_enabled BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS two_factor_contact TEXT`,
    `ALTER TABLE users ALTER COLUMN password DROP NOT NULL`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS password_expires_at BIGINT`,
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pending BOOLEAN DEFAULT FALSE`,
    // What the session list on somebody's own profile names each row with.
    // Sessions opened before this shipped simply read as an unknown device.
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_agent TEXT`,
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip_address TEXT`,
    `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS clickup_task_id TEXT`,
    `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS clickup_task_url TEXT`,
    `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS clickup_task_id TEXT`,
    `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS clickup_task_url TEXT`,
    `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS progress INTEGER DEFAULT 0`,
    `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS stage TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_pages TEXT`,
    `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS priority TEXT`,
    `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS response_due_at BIGINT`,
    `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS first_response_at BIGINT`,
    `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS slack_channel_id TEXT`,
    `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS slack_thread_ts TEXT`,
    `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS resolved_notified_at BIGINT`,
    // Which service a project delivers, and the details its launch email
    // needs. See db/schemas.js and utils/serviceLaunch.js.
    `ALTER TABLE projects ADD COLUMN IF NOT EXISTS service TEXT`,
    `ALTER TABLE projects ADD COLUMN IF NOT EXISTS service_context TEXT`,
    `ALTER TABLE billing ADD COLUMN IF NOT EXISTS currency TEXT`,
    `ALTER TABLE billing ADD COLUMN IF NOT EXISTS amount NUMERIC`,
    `ALTER TABLE billing ADD COLUMN IF NOT EXISTS interval TEXT`,
    `ALTER TABLE billing ADD COLUMN IF NOT EXISTS current_period_end TEXT`,
    `ALTER TABLE billing ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE billing ADD COLUMN IF NOT EXISTS card_brand TEXT`,
    `ALTER TABLE billing ADD COLUMN IF NOT EXISTS card_last4 TEXT`,
    `ALTER TABLE billing ADD COLUMN IF NOT EXISTS latest_invoice_url TEXT`,
    `ALTER TABLE billing ADD COLUMN IF NOT EXISTS synced_at TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_super_admin BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_trusted BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_trusted_at TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_trusted_by TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS slack_channel_id TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS slack_channel_name TEXT`,
    // The one payment intent behind a payment. Current Stripe API versions no
    // longer put `charge` on an invoice or `invoice` on a charge, so this is
    // what tells the mirror that an invoice and a charge are the same money and
    // must not both be counted. See utils/stripeSync.js.
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS stripe_payment_intent TEXT`,
    // The invoice a charge settled, where Stripe still reports it. A second
    // exact join for the same question: older rows were mirrored before the
    // payment intent was read off an invoice, so some pairs have no intent in
    // common and this is the only thing left that links them.
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS stripe_invoice_id TEXT`,
    // The monthly password policy. Separate from password_expires_at, which is
    // when the account itself stops working -- see the note in db/schemas.js.
    // The per-client email switch. Deliberately nullable with no default: NULL
    // is "this account was here before the switch existed, keep mailing it",
    // and a DEFAULT FALSE here would have muted every live client the moment
    // this migration ran. New clients are written with an explicit value.
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS mail_enabled BOOLEAN`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS mail_opt_outs TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS launch_email_sent_at TEXT`,
    // Nullable with no default, for the same reason as mail_enabled: NULL is
    // "this account predates the column, keep sending", and DEFAULT FALSE here
    // would have put every live client on manual the moment it ran.
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS mail_automatic BOOLEAN`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at BIGINT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS password_reset_required BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS password_reset_at BIGINT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_updated_at BIGINT`,
    // Where an inbound text is matched from. Nullable and unset for everyone
    // until an admin fills it in: a client who has never texted us simply has
    // no number here, and their messages arrive unlinked rather than not at all.
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`,
    // Twilio's own delivery outcome for an outbound send, added alongside the
    // Slack-reply bridge so a failed send is a visible row instead of a silent
    // 502 nobody can see again. Null on every row that predates this and on
    // every inbound message, which is exactly the "unknown" this represents.
    `ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS delivery_status TEXT`,
    `ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS delivery_error TEXT`,
    // Traces one broadcast send back to the batch it was part of. Null for
    // every row that predates broadcast, and for every non-broadcast send.
    `ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS broadcast_id TEXT`,
    // Beside the ALTER, not with the other indexes: the column does not exist
    // until this runs.
    `CREATE INDEX IF NOT EXISTS idx_sms_messages_broadcast ON sms_messages(broadcast_id)`,
    // Membership, on accounts that existed before it. Every one of these is
    // nullable and stays null, which is exactly the "has not happened yet"
    // these represent: a client who predates the feature has not been sent the
    // welcome email and has not seen the plans modal, and the first login
    // after this deploys is what sends and shows them. Nothing is backfilled,
    // because a backfilled timestamp would mean nobody ever gets either.
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome_email_sent_at TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS first_login_at TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS plans_modal_seen_at TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS upsell_snoozed_until TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS upsell_dismiss_streak INTEGER DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS upsell_last_shown_at TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS upsell_last_message TEXT`,
    // Existing accounts have no recorded password age, and an unknown age must
    // not read as "older than a month" -- that would demand a reset from every
    // person in the workspace on the morning this deploys. Their clock starts
    // now instead. Runs once in practice: after this, nothing writes a password
    // without stamping the time (see utils/passwordPolicy.js stampChange).
    `UPDATE users SET password_changed_at = :now WHERE password_changed_at IS NULL AND password IS NOT NULL`,
  ];
  // Everything above describes the schema; none of it has run yet.
  //
  // This function used to fire all ~80 statements at the database on every
  // boot, one await at a time. They are all `IF NOT EXISTS`, so on an
  // established workspace every one of them was a network round trip to be
  // told there was nothing to do -- and on a serverless platform, where a cold
  // boot happens whenever nobody has visited for a few minutes, that landed in
  // front of a real person waiting on the login screen. Measured against the
  // production database, the boot it gated took the better part of fifteen
  // seconds.
  //
  // The fingerprint is the schema itself, hashed. Add or change a statement
  // and it stops matching, so the migrations run again on the next boot; leave
  // the schema alone and the whole block costs two queries. Nothing has to be
  // bumped by hand, which is the failure mode of a version number somebody has
  // to remember to raise.
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([statements, alterations]))
    .digest('hex')
    .slice(0, 32);

  await p.query(`CREATE TABLE IF NOT EXISTS schema_state (
    fingerprint TEXT PRIMARY KEY, applied_at TEXT NOT NULL
  )`);
  const applied = await p.query('SELECT 1 FROM schema_state WHERE fingerprint = $1', [fingerprint]);
  if (applied.rowCount > 0) return;

  for (const sql of statements) await p.query(sql);

  // The stamp is substituted here rather than written into the statement text,
  // which would change the fingerprint on every boot and defeat the guard.
  const now = Date.now();
  for (const sql of alterations) {
    const stmt = sql.replace(':now', String(now));
    try {
      await p.query(stmt);
    } catch (err) {
      console.warn(`Schema migration skipped (${stmt}): ${err.message}`);
    }
  }

  // Written last, and only after a clean pass. A boot that threw part way
  // through leaves no marker, so the next one runs the migrations again rather
  // than assuming the schema is current. The alterations still swallow their
  // own failures exactly as they always did: an `ALTER` that cannot apply is
  // not a reason to re-run the other seventy-nine on every request forever.
  await p.query(
    `INSERT INTO schema_state (fingerprint, applied_at) VALUES ($1, $2)
      ON CONFLICT (fingerprint) DO NOTHING`,
    [fingerprint, new Date().toISOString()],
  );
}

function daysFromNow(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return d.toISOString();
}

/**
 * Whether the demo workspace may be created.
 *
 * The demo accounts carry passwords that are published in this file, so a
 * deployment that seeds them is readable by anyone who has read the repo. That
 * is fine for a laptop and never fine for a server, so it takes an explicit
 * opt-in AND a non-production environment -- either one alone is too easy to
 * set by accident.
 */
function demoDataEnabled() {
  return process.env.SEED_DEMO_DATA === 'true' && process.env.NODE_ENV !== 'production';
}

/**
 * Create the workspace's first super admin from the environment.
 *
 * A real deployment needs exactly one account to start with: someone who can
 * appoint everyone else. Naming it here rather than seeding a known one means
 * the first credential never exists in source control. Runs only on a genuinely
 * empty workspace, so it cannot resurrect or overwrite an account later.
 */
async function bootstrapSuperAdmin() {
  const email = String(process.env.SUPER_ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.SUPER_ADMIN_PASSWORD;
  if (!email || !password) return false;

  const user = await db.insert('users', {
    id: uuidv4(),
    name: process.env.SUPER_ADMIN_NAME || 'Super Admin',
    email,
    role: 'admin',
    password: bcrypt.hashSync(password, 10),
    passwordChangedAt: Date.now(),
    isSuperAdmin: true,
    adminTrusted: true,
    adminTrustedAt: new Date().toISOString(),
    adminTrustedBy: 'system',
  });
  console.log(`[seed] Created the first super admin: ${email}. Change this password on first sign-in, then remove SUPER_ADMIN_PASSWORD from the environment.`);

  // Every other administrator is handed backup codes at the moment they are
  // created, because POST /api/users issues them. This account is made here
  // instead, so it was skipping that and starting with none -- which is the
  // worst account in the workspace to have no way back into, since it is the
  // only one that exists when mail has never been tested on a fresh
  // deployment. Best-effort: a workspace with an administrator and no codes is
  // recoverable from the server console; one with no administrator is not.
  try {
    const recoveryCodes = require('../utils/recoveryCodes');
    const codes = await recoveryCodes.issueFor(user.id);
    console.log(
      `[seed] Backup sign-in codes for ${email} -- save these now, they are not shown again:\n`
        + codes.map((c) => `         ${c}`).join('\n'),
    );
  } catch (err) {
    console.warn(
      `[seed] Could not issue backup codes for ${email}: ${err.message}. `
        + 'Run `npm run admin:recovery -- issue <email> --yes` on the server to get a set.',
    );
  }

  return Boolean(user);
}

async function seed() {
  await initSchema();

  const hash = (pw) => bcrypt.hashSync(pw, 10);
  // The demo accounts are stamped with a password age so the policy has an
  // honest value to read; without it every seeded login looks never-changed.
  const seededAt = Date.now();
  const usersEmpty = (await db.all('users')).length === 0;

  // An empty workspace gets its first account from the environment, never from
  // the demo set below.
  if (usersEmpty) {
    const bootstrapped = await bootstrapSuperAdmin();
    if (bootstrapped) return;
  }

  if (!demoDataEnabled()) {
    if (usersEmpty) {
      console.warn(
        '[seed] No users, and no SUPER_ADMIN_EMAIL/SUPER_ADMIN_PASSWORD set. Nobody can sign in. ' +
          'Set both and restart, or set SEED_DEMO_DATA=true outside production for the demo workspace.',
      );
    }
    return;
  }

  if (usersEmpty) {
    await Promise.all([
      // Two admins from the start: this workspace is multi-admin by design, and
      // seeding a single one makes it look like an owner account that cannot
      // be shared. Both have identical powers.
      // The seeded workspace has one super admin and one ordinary admin, so the
      // approval flow is exercised the moment anyone tries it.
      db.insert('users', {
        id: 'u-admin', name: 'Admin User', email: 'admin@ethixweb.local', role: 'admin',
        password: hash('Admin#2026!'), passwordChangedAt: seededAt, isSuperAdmin: true, adminTrusted: true,
        adminTrustedAt: new Date().toISOString(), adminTrustedBy: 'system',
      }),
      db.insert('users', {
        id: 'u-admin-2', name: 'Priya Nair', email: 'priya.nair@ethixweb.local', role: 'admin',
        password: hash('Admin#2026!'), passwordChangedAt: seededAt, isSuperAdmin: false, adminTrusted: false,
      }),
      db.insert('users', { id: 'u-sales', name: 'Emily Turner', email: 'emily.turner@ethixweb.local', role: 'sales', password: hash('Sales#2026!'), passwordChangedAt: seededAt }),
      db.insert('users', { id: 'u-pm', name: 'Ryan Coleman', email: 'ryan.coleman@ethixweb.local', role: 'project_manager', password: hash('Manager#2026!'), passwordChangedAt: seededAt }),
      db.insert('users', { id: 'u-employee', name: 'Jordan Brooks', email: 'jordan.brooks@ethixweb.local', role: 'employee', password: hash('Staff#2026!'), passwordChangedAt: seededAt }),
      db.insert('users', { id: 'u-client', name: 'David Shaw', email: 'client@brightpath-retail.com', role: 'client', company: 'BrightPath Retail Co.', password: hash('Client#2026!'), passwordChangedAt: seededAt }),
    ]);
  }

  if ((await db.all('projects')).length === 0) {
    await Promise.all([
      db.insert('projects', { id: 'proj-1', name: 'BrightPath Website Redesign', type: 'Website', clientId: 'u-client', assignedPmId: 'u-pm', status: 'In Progress', description: 'Full marketing site redesign with new booking flow.', createdAt: new Date().toISOString() }),
      db.insert('projects', { id: 'proj-2', name: 'BrightPath Mobile App', type: 'Mobile App', clientId: 'u-client', assignedPmId: 'u-pm', status: 'On Track', description: 'iOS/Android app for loyalty rewards and in-store pickup.', createdAt: new Date().toISOString() }),
      db.insert('projects', { id: 'proj-3', name: 'Q3 Paid Social Campaign', type: 'Digital Marketing', clientId: 'u-client', assignedPmId: 'u-pm', status: 'On Track', description: 'Meta + Google Ads campaign for the fall product launch.', createdAt: new Date().toISOString() }),
    ]);
  }

  if ((await db.all('tasks')).length === 0) {
    await Promise.all([
      db.insert('tasks', { id: 'task-1', projectId: 'proj-1', name: 'Homepage hero redesign', assigneeId: 'u-employee', status: 'In Progress', priority: 'High', due: daysFromNow(5) }),
      db.insert('tasks', { id: 'task-2', projectId: 'proj-1', name: 'Booking flow wireframes', assigneeId: 'u-employee', status: 'To Do', priority: 'Medium', due: daysFromNow(10) }),
      db.insert('tasks', { id: 'task-3', projectId: 'proj-2', name: 'App store listing assets', assigneeId: 'u-employee', status: 'In Review', priority: 'High', due: daysFromNow(3) }),
      db.insert('tasks', { id: 'task-4', projectId: 'proj-3', name: 'Ad creative - carousel set', assigneeId: 'u-employee', status: 'Complete', priority: 'Low', due: daysFromNow(-2) }),
    ]);
  }

  if ((await db.all('tickets')).length === 0) {
    await Promise.all([
      db.insert('tickets', { id: 'ticket-1001', subject: 'Homepage CTA button not linking correctly', category: 'Website', clientId: 'u-client', assigneeId: 'u-employee', status: 'Open', createdAt: new Date().toISOString(), description: 'The "Book Now" button on mobile leads to a 404 page.' }),
      db.insert('tickets', { id: 'ticket-1002', subject: 'Request to add new landing page for fall promo', category: 'Marketing', clientId: 'u-client', assigneeId: 'u-pm', status: 'In Progress', createdAt: new Date().toISOString(), description: 'Need a dedicated landing page for the fall promo campaign.' }),
    ]);
  }

  if ((await db.all('notifications')).length === 0) {
    await Promise.all([
      db.insert('notifications', { id: uuidv4(), userId: 'u-employee', message: 'You were assigned a new task: "Homepage hero redesign"', type: 'task', read: false, createdAt: new Date().toISOString() }),
      db.insert('notifications', { id: uuidv4(), userId: 'u-pm', message: 'New ticket opened: "Homepage CTA button not linking correctly"', type: 'ticket', read: false, createdAt: new Date().toISOString() }),
      db.insert('notifications', { id: uuidv4(), userId: 'u-client', message: 'Your project "BrightPath Website Redesign" moved to In Progress', type: 'project', read: true, createdAt: new Date().toISOString() }),
    ]);
  }

  if ((await db.all('domains')).length === 0) {
    await Promise.all([
      db.insert('domains', {
        id: 'dom-1', clientId: 'u-client', domainName: 'brightpath-retail.com', platform: 'WordPress',
        hostingProvider: 'EthixWeb Managed Hosting', hostingRegion: 'Washington, D.C., USA (East)',
        registrar: 'Registered with EthixWeb', sslStatus: 'Valid', expiresAt: 'Aug 23, 2026',
        autoRenew: true, dnsStatus: 'Propagated', notes: 'Primary storefront domain.',
      }),
      db.insert('domains', {
        id: 'dom-2', clientId: 'u-client', domainName: 'shop.brightpath-retail.com', platform: 'Shopify',
        hostingProvider: 'Shopify', hostingRegion: 'Global CDN',
        registrar: 'Registered externally', sslStatus: 'Valid', expiresAt: 'Oct 4, 2026',
        autoRenew: true, dnsStatus: 'Propagated', notes: 'Online storefront subdomain.',
      }),
    ]);
  }

  if ((await db.all('reports')).length === 0) {
    await Promise.all([
      db.insert('reports', {
        id: 'rep-1', clientId: 'u-client', name: 'June Performance Report', category: 'Performance',
        storageType: 'database', mimeType: 'application/pdf', sizeBytes: 2100000,
        uploadedBy: 'u-pm', createdAt: new Date().toISOString(),
      }),
      db.insert('reports', {
        id: 'rep-2', clientId: 'u-client', name: 'SEO Audit - Q2 2026', category: 'SEO',
        storageType: 'database', mimeType: 'application/pdf', sizeBytes: 4600000,
        uploadedBy: 'u-pm', createdAt: new Date().toISOString(),
      }),
    ]);
  }

  if ((await db.all('budget_items')).length === 0) {
    const thisMonth = new Date().toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
    await Promise.all([
      db.insert('budget_items', { id: 'bud-1', clientId: 'u-client', label: 'Google Ads', amount: 3520, color: '#ff4438', month: thisMonth }),
      db.insert('budget_items', { id: 'bud-2', clientId: 'u-client', label: 'Local Services Ads', amount: 1600, color: '#ffb020', month: thisMonth }),
      db.insert('budget_items', { id: 'bud-3', clientId: 'u-client', label: 'Social Media Ads', amount: 1280, color: '#ff9d90', month: thisMonth }),
    ]);
  }
}

module.exports = { db, seed, initSchema, getPool, SCHEMAS, DB_DRIVER };
