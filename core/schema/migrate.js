"use strict";

/**
 * Оновлення бази при запуску (викликає ensure-env.js під GET_LOCK, до перевірки схеми).
 *
 * Порядок:
 * 1. Таблиця журналу `<P>schema_migrations` (створюється сама).
 * 2. Нова установка — усі файли migrations/ записуються як виконані: database.sql уже містить їхній результат.
 * 3. Версійні міграції migrations/*.sql | *.js, яких немає в журналі, — за назвою по порядку (до доповнення схеми).
 * 4. Доповнення схеми за database.sql — лише зміни без втрати даних:
 *    нові таблиці (з довідниками), нові колонки (на своєму місці), нові індекси й зовнішні ключі,
 *    розширення типу колонки (int → bigint, varchar(64) → varchar(255), decimal(10,2) → decimal(15,4), нові значення enum у кінці…), NOT NULL → NULL.
 *    Звуження типу, NULL → NOT NULL, перейменування й видалення — лише версійною міграцією.
 * 5. Новий database.sql (інша контрольна сума) — довідник сторінок прав і повні права групи Адміністратор на нові сторінки.
 * 6. Міграції *.post.sql | *.post.js — після доповнення схеми (наприклад, заповнити нову колонку).
 *
 * Міграція записується в журнал лише після успіху. MySQL виконує DDL без транзакцій,
 * тож міграція, що впала посередині, після виправлення має пройти повторно (перевіряй hasColumn / hasIndex у .js).
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { parseSchema, readDb, widens, normType } = require("./schema");

const FILE_RE = /^(\d{4,})[-_][A-Za-z0-9._-]+\.(sql|js)$/;
const SQL_KEY = "@database.sql";
// Довідники, які належать системі: оновлюються з кожним новим database.sql (INSERT IGNORE — наявні рядки не змінюються)
const SYSTEM_DICTS = ["users_permissions_pages", "users_permissions_pages_lang", "users_groups_permissions"];

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const q = (s) => "`" + String(s).replace(/`/g, "``") + "`";

/** Файли міграцій: [{ name, file, post, kind }] за назвою; невідомі назви .sql / .js — у bad */
function listMigrations(dir) {
	if (!dir || !fs.existsSync(dir)) return { files: [], bad: [] };
	const files = [];
	const bad = [];
	for (const name of fs.readdirSync(dir).sort()) {
		if (!/\.(sql|js)$/.test(name)) continue;
		if (!FILE_RE.test(name)) {
			bad.push(name);
			continue;
		}
		files.push({ name, file: path.join(dir, name), post: /\.post\.(sql|js)$/.test(name), kind: name.endsWith(".js") ? "js" : "sql" });
	}
	return { files, bad };
}

async function ensureJournal(conn, P) {
	await conn.query(
		`CREATE TABLE IF NOT EXISTS ${q(P + "schema_migrations")} (
		  \`name\` varchar(190) COLLATE utf8mb4_unicode_ci NOT NULL,
		  \`checksum\` char(64) COLLATE utf8mb4_unicode_ci NOT NULL,
		  \`applied_at\` datetime NOT NULL,
		  \`ms\` int unsigned NOT NULL DEFAULT '0',
		  PRIMARY KEY (\`name\`)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
	);
	const [rows] = await conn.query(`SELECT name, checksum FROM ${q(P + "schema_migrations")}`);
	return new Map(rows.map((r) => [r.name, r.checksum]));
}

const record = (conn, P, name, checksum, ms) =>
	conn.query(`INSERT INTO ${q(P + "schema_migrations")} (name, checksum, applied_at, ms) VALUES (?, ?, NOW(), ?) ON DUPLICATE KEY UPDATE checksum = VALUES(checksum), applied_at = VALUES(applied_at), ms = VALUES(ms)`, [
		name,
		checksum,
		Math.min(ms, 4294967295),
	]);

/** Помічники для міграцій .js */
function helpers(conn, P, log) {
	const query = async (sql, params) => (await conn.query(sql, params))[0];
	const one = async (sql, params) => Number((await query(sql, params))[0].n) > 0;
	return {
		conn,
		P,
		query,
		log,
		table: (name) => q(P + name),
		hasTable: (name) => one("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", [P + name]),
		hasColumn: (name, col) => one("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?", [P + name, col]),
		hasIndex: (name, idx) => one("SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?", [P + name, idx]),
		hasForeignKey: (name, fk) =>
			one("SELECT COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ? AND CONSTRAINT_TYPE = 'FOREIGN KEY'", [P + name, fk]),
	};
}

/** Виконати одну міграцію: .sql — з префіксом системи замість `prefix_; .js — module.exports = async (ctx) => {} або { up } */
async function runOne(conn, P, m, log) {
	const text = fs.readFileSync(m.file, "utf8");
	if (m.kind === "sql") {
		const sql = text.split("`prefix_").join("`" + P);
		if (sql.trim()) await conn.query(sql);
	} else {
		const mod = require(m.file);
		const fn = typeof mod === "function" ? mod : mod && typeof mod.up === "function" ? mod.up : null;
		if (!fn) throw new Error("module.exports must be an async function or { up }");
		await fn(helpers(conn, P, log));
	}
	return sha(text);
}

async function runPending(conn, P, list, applied, log) {
	const done = [];
	for (const m of list) {
		if (applied.has(m.name)) continue;
		const t = Date.now();
		let checksum;
		try {
			checksum = await runOne(conn, P, m, log);
		} catch (e) {
			const err = new Error(`${m.name}: ${e.code ? e.code + " " : ""}${e.sqlMessage || e.message}`);
			err.migration = m.name;
			err.done = done;
			throw err;
		}
		await record(conn, P, m.name, checksum, Date.now() - t);
		applied.set(m.name, checksum);
		done.push(m.name);
	}
	return done;
}

/** Виконати інструкції по одній; помилки — у failed */
async function each(conn, items, failed) {
	let ok = 0;
	for (const it of items) {
		try {
			await conn.query(it.sql);
			ok++;
			it.ok = true;
		} catch (e) {
			failed.push(`${it.what}: ${e.code ? e.code + " " : ""}${e.sqlMessage || e.message}`);
		}
	}
	return ok;
}

/**
 * Доповнення схеми за database.sql. expected — parseSchema(sql з префіксом системи), P — префікс.
 * Повертає { changes: [опис], failed: [опис: причина], skipped: [небезпечні відмінності, лишаються для перевірки] }.
 */
async function syncSchema(conn, expected, P) {
	const db = await readDb(conn, P);
	const changes = [];
	const failed = [];
	const skipped = [];

	// 1. Нові таблиці з їхніми довідниками (порядок створення не важливий — перевірка FK вимкнена лише на цей крок)
	const missing = [...expected.keys()].filter((t) => !db.columns.has(t));
	if (missing.length) {
		await conn.query("SET @gc_fk = @@FOREIGN_KEY_CHECKS, @gc_mode = @@SQL_MODE, FOREIGN_KEY_CHECKS = 0, SQL_MODE = CONCAT_WS(',', NULLIF(@@SQL_MODE, ''), 'NO_AUTO_VALUE_ON_ZERO')");
		try {
			for (const t of missing) {
				const def = expected.get(t);
				const items = [{ sql: def.create, what: `table ${t}` }];
				if ((await each(conn, items, failed)) !== 1) continue;
				const rows = def.inserts.map((sql, i) => ({ sql, what: `table ${t}: dictionary rows #${i + 1}` }));
				await each(conn, rows, failed);
				changes.push(`table ${t} created` + (def.inserts.length ? " with dictionary rows" : ""));
			}
		} finally {
			await conn.query("SET FOREIGN_KEY_CHECKS = @gc_fk, SQL_MODE = @gc_mode");
		}
	}

	// 2. Колонки, індекси — одним ALTER на таблицю; не вдалось — по одній зміні, щоб знайти причину
	const fkTodo = [];
	for (const [t, def] of expected) {
		const have = db.columns.get(t);
		if (!have) continue;
		const parts = [];
		let prev = null;
		for (const c of def.order) {
			const e = def.columns.get(c);
			const h = have.get(c);
			if (!h) {
				parts.push({ sql: `ADD COLUMN ${e.raw} ${prev === null ? "FIRST" : "AFTER " + q(prev)}`, what: `column ${t}.${c} added` });
			} else if (h.type !== e.type || h.nullable !== e.nullable) {
				const typeOk = widens(h.type, e.type);
				const nullOk = h.nullable === e.nullable || e.nullable;
				if (typeOk && nullOk) {
					const what = h.type !== e.type ? `column ${t}.${c}: ${h.type} → ${e.type}` : `column ${t}.${c}: NOT NULL → NULL`;
					parts.push({ sql: `MODIFY COLUMN ${e.raw}`, what });
				} else skipped.push(`column ${t}.${c}: ${h.type}${h.nullable ? " NULL" : " NOT NULL"} → ${normType(e.type)}${e.nullable ? " NULL" : " NOT NULL"}`);
			}
			prev = c;
		}
		for (const [i, e] of def.indexes) {
			if (!db.indexes.has(t + "." + i)) parts.push({ sql: `ADD ${e.raw}`, what: i === "PRIMARY" ? `primary key ${t} added` : `index ${t}.${i} added` });
		}
		for (const [f, e] of def.fks) {
			if (!db.foreign.has(t + "." + f)) fkTodo.push({ sql: `ALTER TABLE ${q(t)} ADD ${e.raw}`, what: `foreign key ${t}.${f} added` });
		}
		if (!parts.length) continue;
		try {
			await conn.query(`ALTER TABLE ${q(t)} ` + parts.map((p) => p.sql).join(", "));
			for (const p of parts) changes.push(p.what);
		} catch {
			const single = parts.map((p) => ({ sql: `ALTER TABLE ${q(t)} ${p.sql}`, what: p.what }));
			await each(conn, single, failed);
			for (const p of single) if (p.ok) changes.push(p.what);
		}
	}

	// 3. Зовнішні ключі — після всіх колонок і типів; перевірка FK увімкнена: рядки-сироти дають помилку, а не тихий ключ
	await each(conn, fkTodo, failed);
	for (const p of fkTodo) if (p.ok) changes.push(p.what);

	return { changes, failed, skipped };
}

/** Системні довідники з database.sql (сторінки прав, права Адміністратора): повертає кількість доданих рядків */
async function syncDictionaries(conn, expected, P, failed) {
	let added = 0;
	await conn.query("SET @gc_mode = @@SQL_MODE, SQL_MODE = CONCAT_WS(',', NULLIF(@@SQL_MODE, ''), 'NO_AUTO_VALUE_ON_ZERO')");
	try {
		for (const name of SYSTEM_DICTS) {
			const def = expected.get(P + name);
			if (!def) continue;
			for (const sql of def.inserts) {
				try {
					const [r] = await conn.query(sql);
					if (/^INSERT\s+IGNORE\b/i.test(sql)) added += Number(r.affectedRows || 0);
				} catch (e) {
					failed.push(`dictionary ${P + name}: ${e.code ? e.code + " " : ""}${e.sqlMessage || e.message}`);
				}
			}
		}
	} finally {
		await conn.query("SET SQL_MODE = @gc_mode");
	}
	return added;
}

/**
 * Оновлення бази. sql — database.sql уже з префіксом системи, sqlText — файл як є (для контрольної суми).
 * fresh — щойно встановлена база: лише журнал.
 * Повертає { migrations: [назви], changes, failed, skipped, dictionaries: кількість рядків, changed: [застосовані файли зі зміненим вмістом], bad: [неправильні назви] }.
 * Помилка версійної міграції — виняток (e.migration, e.done).
 */
async function upgrade({ conn, P, sql, sqlText, dir, fresh, log }) {
	const report = { migrations: [], changes: [], failed: [], skipped: [], dictionaries: 0, changed: [], bad: [] };
	const applied = await ensureJournal(conn, P);
	const { files, bad } = listMigrations(dir);
	report.bad = bad;
	const sqlSum = sha(sqlText);

	if (fresh) {
		for (const m of files) if (!applied.has(m.name)) await record(conn, P, m.name, sha(fs.readFileSync(m.file, "utf8")), 0);
		await record(conn, P, SQL_KEY, sqlSum, 0);
		return report;
	}

	for (const m of files) {
		if (applied.has(m.name) && applied.get(m.name) !== sha(fs.readFileSync(m.file, "utf8"))) report.changed.push(m.name);
	}

	const say = log || (() => {});
	report.migrations.push(...(await runPending(conn, P, files.filter((m) => !m.post), applied, say)));

	const expected = parseSchema(sql);
	const s = await syncSchema(conn, expected, P);
	report.changes = s.changes;
	report.failed = s.failed;
	report.skipped = s.skipped;

	if (expected.size && applied.get(SQL_KEY) !== sqlSum) {
		report.dictionaries = await syncDictionaries(conn, expected, P, report.failed);
	}

	report.migrations.push(...(await runPending(conn, P, files.filter((m) => m.post), applied, say)));
	// Сума database.sql — лише коли його застосовано повністю (SCHEMA_SYNC=off передає порожню схему)
	if (expected.size && !report.failed.length) await record(conn, P, SQL_KEY, sqlSum, 0);
	return report;
}

module.exports = { upgrade, syncSchema, listMigrations, widens, FILE_RE };