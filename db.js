const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

// DATA_DIR permet de placer la base sur un disque persistant (ex. /data en hébergement).
const DEFAULT_DB_PATH = path.join(process.env.DATA_DIR || __dirname, "tip_tracker.db");

const DEFAULT_PREFS = {
  currency: "EUR",
  tipPercent: 10,
  roundUp: false,
};

const VALID_CURRENCIES = new Set(["EUR", "MAD", "USD"]);

const DEFAULT_SERVANTS = [
  "Youssef Amrani",
  "Salma Bennani",
  "Karim Idrissi",
  "Nadia Tazi",
  "Omar Mansouri",
  "Amina Berrada",
];

/**
 * Initialise et retourne la connexion SQLite avec schéma 3NF et index.
 *
 * @param {string} [dbPath]
 */
function createDatabase(dbPath = DEFAULT_DB_PATH) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA journal_mode = WAL;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS servants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(100) NOT NULL UNIQUE COLLATE NOCASE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_preferences (
      key VARCHAR(50) PRIMARY KEY,
      value VARCHAR(100) NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tips_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      servant_id INTEGER NOT NULL,
      bill_amount DECIMAL(10, 2) NOT NULL,
      tip_percent DECIMAL(5, 2) NOT NULL,
      tip_amount DECIMAL(10, 2) NOT NULL,
      grand_total DECIMAL(10, 2) NOT NULL,
      people_count INTEGER NOT NULL,
      currency VARCHAR(3) NOT NULL,
      round_up INTEGER NOT NULL DEFAULT 0,
      is_preference_registered INTEGER NOT NULL DEFAULT 0,
      taken_at TEXT NOT NULL,
      FOREIGN KEY (servant_id) REFERENCES servants(id) ON DELETE RESTRICT
    );

    CREATE INDEX IF NOT EXISTS idx_tips_log_taken_at ON tips_log(taken_at);
    CREATE INDEX IF NOT EXISTS idx_tips_log_servant_id ON tips_log(servant_id);
  `);

  // --- Authentification des serveurs (migration non destructive) ---
  const servantCols = db.prepare("PRAGMA table_info(servants)").all().map((c) => c.name);
  if (!servantCols.includes("pin_hash")) db.exec("ALTER TABLE servants ADD COLUMN pin_hash TEXT");
  if (!servantCols.includes("pin_salt")) db.exec("ALTER TABLE servants ADD COLUMN pin_salt TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      servant_id INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY (servant_id) REFERENCES servants(id) ON DELETE CASCADE
    );
  `);

  const SESSION_HOURS = 12;
  const MAX_ATTEMPTS = 5;
  const LOCK_MS = 60_000;
  const attempts = new Map();
  const hashPin = (pin, salt) => crypto.scryptSync(pin, salt, 32).toString("hex");
  const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

  const upsertPrefStmt = db.prepare(`
    INSERT INTO app_preferences (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `);

  const now = new Date().toISOString();
  const existingCount = db.prepare("SELECT COUNT(*) AS cnt FROM app_preferences").get().cnt;
  if (existingCount === 0) {
    upsertPrefStmt.run("currency", DEFAULT_PREFS.currency, now);
    upsertPrefStmt.run("tipPercent", String(DEFAULT_PREFS.tipPercent), now);
    upsertPrefStmt.run("roundUp", String(DEFAULT_PREFS.roundUp), now);
  }

  const existingServantsSeeded = db
    .prepare("SELECT value FROM app_preferences WHERE key = ?")
    .get("defaultServantsSeeded");
  if (!existingServantsSeeded) {
    const insertServantStmt = db.prepare("INSERT OR IGNORE INTO servants (name, created_at) VALUES (?, ?)");
    for (const servantName of DEFAULT_SERVANTS) {
      insertServantStmt.run(servantName, now);
    }
    upsertPrefStmt.run("defaultServantsSeeded", "true", now);
  }

  function getPreferences() {
    const rows = db.prepare("SELECT key, value FROM app_preferences").all();
    const prefs = { ...DEFAULT_PREFS };
    for (const row of rows) {
      if (row.key === "currency" && VALID_CURRENCIES.has(row.value)) {
        prefs.currency = row.value;
      } else if (row.key === "tipPercent") {
        const num = Number(row.value);
        if (Number.isFinite(num) && num >= 0 && num <= 100) {
          prefs.tipPercent = num;
        }
      } else if (row.key === "roundUp") {
        prefs.roundUp = row.value === "true";
      }
    }
    return prefs;
  }

  function savePreferences(input) {
    const current = getPreferences();
    const next = {
      currency: VALID_CURRENCIES.has(input.currency) ? input.currency : current.currency,
      tipPercent:
        Number.isFinite(Number(input.tipPercent)) &&
        Number(input.tipPercent) >= 0 &&
        Number(input.tipPercent) <= 100
          ? Number(input.tipPercent)
          : current.tipPercent,
      roundUp: typeof input.roundUp === "boolean" ? input.roundUp : current.roundUp,
    };

    const timestamp = new Date().toISOString();
    upsertPrefStmt.run("currency", next.currency, timestamp);
    upsertPrefStmt.run("tipPercent", String(next.tipPercent), timestamp);
    upsertPrefStmt.run("roundUp", String(next.roundUp), timestamp);
    return next;
  }

  function getOrCreateServant(rawName) {
    const cleanName = String(rawName || "").trim().replace(/\s+/g, " ");
    if (!cleanName || cleanName.length > 100) {
      throw new Error("Nom du serveur invalide.");
    }

    const existing = db.prepare("SELECT id, name FROM servants WHERE name = ?").get(cleanName);
    if (existing) return existing;

    const timestamp = new Date().toISOString();
    const result = db
      .prepare("INSERT INTO servants (name, created_at) VALUES (?, ?)")
      .run(cleanName, timestamp);
    return { id: Number(result.lastInsertRowid), name: cleanName };
  }

  function listServants() {
    return db.prepare("SELECT id, name, created_at AS createdAt, (pin_hash IS NOT NULL) AS hasPin FROM servants ORDER BY name ASC").all().map((r) => ({ ...r, hasPin: Boolean(r.hasPin) }));
  }

  function addTipEntry(payload) {
    const servant = getOrCreateServant(payload.servantName);
    const billAmount = Number(payload.billAmount);
    const tipPercent = Number(payload.tipPercent);
    const tipAmount = Number(payload.tipAmount);
    const grandTotal = Number(payload.grandTotal);
    const peopleCount = Number(payload.peopleCount);
    const currency = VALID_CURRENCIES.has(payload.currency) ? payload.currency : "EUR";
    const roundUp = payload.roundUp ? 1 : 0;
    const isPrefRegistered = payload.isPreferenceRegistered ? 1 : 0;
    const takenAt = new Date().toISOString();

    if (
      !Number.isFinite(billAmount) ||
      billAmount <= 0 ||
      !Number.isFinite(tipPercent) ||
      tipPercent < 0 ||
      tipPercent > 100 ||
      !Number.isFinite(tipAmount) ||
      tipAmount < 0 ||
      !Number.isFinite(grandTotal) ||
      grandTotal <= 0 ||
      !Number.isInteger(peopleCount) ||
      peopleCount < 1
    ) {
      throw new Error("Valeurs de calcul invalides.");
    }

    if (isPrefRegistered) {
      savePreferences({ currency, tipPercent, roundUp: Boolean(roundUp) });
    }

    const insertResult = db
      .prepare(`
        INSERT INTO tips_log (
          servant_id,
          bill_amount,
          tip_percent,
          tip_amount,
          grand_total,
          people_count,
          currency,
          round_up,
          is_preference_registered,
          taken_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        servant.id,
        billAmount,
        tipPercent,
        tipAmount,
        grandTotal,
        peopleCount,
        currency,
        roundUp,
        isPrefRegistered,
        takenAt
      );

    return {
      id: Number(insertResult.lastInsertRowid),
      servantName: servant.name,
      billAmount,
      tipPercent,
      tipAmount,
      grandTotal,
      peopleCount,
      currency,
      roundUp: Boolean(roundUp),
      isPreferenceRegistered: Boolean(isPrefRegistered),
      takenAt,
    };
  }

  function listTips(limit = 30) {
    const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 200);
    return db
      .prepare(`
        SELECT
          t.id,
          s.name AS servantName,
          t.bill_amount AS billAmount,
          t.tip_percent AS tipPercent,
          t.tip_amount AS tipAmount,
          t.grand_total AS grandTotal,
          t.people_count AS peopleCount,
          t.currency,
          t.round_up AS roundUp,
          t.is_preference_registered AS isPreferenceRegistered,
          t.taken_at AS takenAt
        FROM tips_log t
        INNER JOIN servants s ON s.id = t.servant_id
        ORDER BY t.taken_at DESC, t.id DESC
        LIMIT ?
      `)
      .all(safeLimit)
      .map((row) => ({
        ...row,
        roundUp: Boolean(row.roundUp),
        isPreferenceRegistered: Boolean(row.isPreferenceRegistered),
      }));
  }

  function deleteTip(id) {
    const result = db.prepare("DELETE FROM tips_log WHERE id = ?").run(Number(id));
    return result.changes > 0;
  }

  function getMonthlySummary(monthStr) {
    const targetMonth = /^\d{4}-\d{2}$/.test(monthStr || "")
      ? monthStr
      : new Date().toISOString().slice(0, 7);

    const totalsByCurrency = db
      .prepare(`
        SELECT
          currency,
          ROUND(SUM(tip_amount), 2) AS totalTips,
          ROUND(SUM(bill_amount), 2) AS totalBills,
          COUNT(*) AS entriesCount,
          COUNT(DISTINCT servant_id) AS activeServantsCount
        FROM tips_log
        WHERE strftime('%Y-%m', taken_at) = ?
        GROUP BY currency
        ORDER BY currency ASC
      `)
      .all(targetMonth);

    const byServant = db
      .prepare(`
        SELECT
          s.id AS servantId,
          s.name AS servantName,
          t.currency,
          ROUND(SUM(t.tip_amount), 2) AS collectedTips,
          COUNT(*) AS additionsCount
        FROM tips_log t
        INNER JOIN servants s ON s.id = t.servant_id
        WHERE strftime('%Y-%m', t.taken_at) = ?
        GROUP BY s.id, t.currency
        ORDER BY s.name ASC, t.currency ASC
      `)
      .all(targetMonth);

    const allServants = listServants();

    return {
      month: targetMonth,
      totalRegisteredServants: allServants.length,
      allServants,
      totalsByCurrency,
      byServant,
    };
  }

  /**
   * Connexion d'un serveur. Premier accès : le code PIN saisi est enregistré (activation).
   */
  function login(servantId, pin) {
    const id = Number(servantId);
    const pinStr = String(pin || "");
    if (!/^\d{4,8}$/.test(pinStr)) throw new Error("Le code PIN doit contenir 4 à 8 chiffres.");

    const servant = db.prepare("SELECT id, name, pin_hash, pin_salt FROM servants WHERE id = ?").get(id);
    if (!servant) throw new Error("Serveur introuvable.");

    const state = attempts.get(id) || { count: 0, lockedUntil: 0 };
    if (state.lockedUntil > Date.now()) throw new Error("Trop d'essais. Réessayez dans une minute.");

    let activated = false;
    if (!servant.pin_hash) {
      const salt = crypto.randomBytes(16).toString("hex");
      db.prepare("UPDATE servants SET pin_hash = ?, pin_salt = ? WHERE id = ?").run(hashPin(pinStr, salt), salt, id);
      activated = true;
    } else {
      const expected = Buffer.from(servant.pin_hash, "hex");
      const given = Buffer.from(hashPin(pinStr, servant.pin_salt), "hex");
      if (!crypto.timingSafeEqual(expected, given)) {
        state.count += 1;
        if (state.count >= MAX_ATTEMPTS) {
          state.count = 0;
          state.lockedUntil = Date.now() + LOCK_MS;
        }
        attempts.set(id, state);
        throw new Error("Code PIN incorrect.");
      }
    }
    attempts.delete(id);

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600_000).toISOString();
    db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(new Date().toISOString());
    db.prepare("INSERT INTO sessions (token_hash, servant_id, expires_at) VALUES (?, ?, ?)").run(hashToken(token), id, expiresAt);
    return { token, activated, servant: { id: servant.id, name: servant.name }, maxAgeSeconds: SESSION_HOURS * 3600 };
  }

  function registerServant(name, pin) {
    const servant = getOrCreateServant(name);
    return login(servant.id, pin);
  }

  function getSession(token) {
    if (!token) return null;
    const row = db
      .prepare(`SELECT s.id, s.name FROM sessions x INNER JOIN servants s ON s.id = x.servant_id
                WHERE x.token_hash = ? AND x.expires_at > ?`)
      .get(hashToken(token), new Date().toISOString());
    return row ? { id: row.id, name: row.name } : null;
  }

  function logout(token) {
    if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
  }

  function normalizeMonth(monthStr) {
    return /^\d{4}-\d{2}$/.test(monthStr || "") ? monthStr : new Date().toISOString().slice(0, 7);
  }

  /** Classement du mois par devise (on ne mélange jamais les devises). */
  function getTopEarners(monthStr) {
    const month = normalizeMonth(monthStr);
    const rows = db
      .prepare(`
        SELECT s.id AS servantId, s.name AS servantName, t.currency,
               ROUND(SUM(t.tip_amount), 2) AS total, COUNT(*) AS count
        FROM tips_log t INNER JOIN servants s ON s.id = t.servant_id
        WHERE strftime('%Y-%m', t.taken_at) = ?
        GROUP BY s.id, t.currency
        ORDER BY t.currency ASC, total DESC, s.name ASC
      `)
      .all(month);
    const byCurrency = new Map();
    for (const r of rows) {
      if (!byCurrency.has(r.currency)) byCurrency.set(r.currency, []);
      byCurrency.get(r.currency).push(r);
    }
    const ranking = [...byCurrency.entries()]
      .map(([currency, list]) => ({ currency, entries: list.length, top: list.slice(0, 3) }))
      .sort((a, b) => b.top.reduce((n, x) => n + x.count, 0) - a.top.reduce((n, x) => n + x.count, 0));
    return { month, ranking };
  }

  /** Pourboires reçus par un serveur authentifié sur le mois. */
  function getServantMonth(servantId, monthStr) {
    const month = normalizeMonth(monthStr);
    const totals = db
      .prepare(`
        SELECT currency, ROUND(SUM(tip_amount), 2) AS total, COUNT(*) AS count
        FROM tips_log WHERE servant_id = ? AND strftime('%Y-%m', taken_at) = ?
        GROUP BY currency ORDER BY currency ASC
      `)
      .all(Number(servantId), month);
    return { month, totals };
  }

  return {
    db,
    login,
    registerServant,
    getSession,
    logout,
    getTopEarners,
    getServantMonth,
    getPreferences,
    savePreferences,
    listServants,
    addTipEntry,
    listTips,
    deleteTip,
    getMonthlySummary,
    close: () => db.close(),
  };
}

module.exports = { createDatabase, VALID_CURRENCIES };
