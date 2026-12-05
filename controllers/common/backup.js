"use strict";

/**
 * Автоматичні резервні копії бази (ведучий процес, щодня о BACKUP_HOUR).
 *
 * mysqldump таблиць з префіксом системи (--single-transaction: без блокування роботи) → gzip → BACKUP_DIR/gc-YYYYMMDD-HHMMSS.sql.gz;
 * пароль передається через середовище (MYSQL_PWD), не в командному рядку. Після запису копія перевіряється:
 * архів читається повністю (цілісність gzip) і закінчується рядком "-- Dump completed" — обірвана копія вважається помилкою.
 * Старші за BACKUP_RETENTION_DAYS копії видаляються (остання вдала — ніколи). Стан — BACKUP_DIR/status.json
 * (для /readyz і "Стан системи"); помилка — сповіщення групі Адміністратор.
 * Без mysqldump на сервері — копія пропускається з поясненням у стані.
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const DIR = path.resolve(process.env.BACKUP_DIR || path.join(__dirname, "..", "..", "storage", "backups"));
const STATUS = path.join(DIR, "status.json");
const enabled = () => String(process.env.BACKUP_ENABLED || "true").toLowerCase() !== "false";
const hour = () => Math.min(23, Math.max(0, parseInt(process.env.BACKUP_HOUR, 10) || 3));
const retention = () => Math.max(1, parseInt(process.env.BACKUP_RETENTION_DAYS, 10) || 14);

function status() {
	try {
		return JSON.parse(fs.readFileSync(STATUS, "utf8"));
	} catch {
		return null;
	}
}
function writeStatus(s) {
	try {
		fs.mkdirSync(DIR, { recursive: true });
		fs.writeFileSync(STATUS, JSON.stringify(s, null, 2));
	} catch (e) {
		logging.error(e);
	}
}

/** Повна перевірка архіву: розпаковується до кінця, останній рядок — "-- Dump completed" */
function verify(file) {
	return new Promise((resolve) => {
		let tail = "";
		const s = fs.createReadStream(file).pipe(zlib.createGunzip());
		s.on("data", (b) => (tail = (tail + b.toString("utf8")).slice(-400)));
		s.on("error", (e) => resolve({ ok: false, error: "gzip: " + e.message }));
		s.on("end", () => resolve(/-- Dump completed/.test(tail) ? { ok: true } : { ok: false, error: "dump is incomplete (no \"Dump completed\" footer)" }));
	});
}

async function tables() {
	const [rows] = await pool.query("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND LEFT(TABLE_NAME, CHAR_LENGTH(?)) = ? ORDER BY TABLE_NAME", [P, P]);
	return rows.map((r) => r.t);
}

/**
 * Копія з повтором: MariaDB / старий mysqldump не знають --set-gtid-purged, а користувач бази без прав
 * на процедури не може зробити --routines — тоді повтор без цих параметрів (у журнал — попередження).
 */
async function dump(file, list) {
	const drop = new Set();
	for (let i = 0; i < 3; i++) {
		try {
			return await dumpOnce(file, list, drop);
		} catch (e) {
			const m = String(e.message || "");
			if (!drop.has("gtid") && /set-gtid-purged|unknown variable|unknown option/i.test(m)) drop.add("gtid");
			else if (!drop.has("routines") && /routines|PROCEDURE|FUNCTION|PROCESS privilege|SHOW_ROUTINE|mysql\.proc/i.test(m)) drop.add("routines");
			else throw e;
			logging.warn({ module: "backup", drop: [...drop] }, "mysqldump retry: " + m.slice(0, 200));
		}
	}
	throw new Error("mysqldump failed");
}

function dumpOnce(file, list, drop) {
	return new Promise((resolve, reject) => {
		const socket = String(process.env.DB_HOST || "").startsWith("/");
		const args = [
			"--single-transaction",
			"--quick",
			...(drop.has("routines") ? [] : ["--routines"]),
			"--triggers",
			"--no-tablespaces",
			"--default-character-set=utf8mb4",
			...(drop.has("gtid") ? [] : ["--set-gtid-purged=OFF"]),
			...(socket ? ["--socket=" + process.env.DB_HOST] : ["--host=" + (process.env.DB_HOST || "127.0.0.1"), "--port=" + (process.env.DB_PORT || 3306)]),
			"--user=" + process.env.DB_USER,
			process.env.DB_NAME,
			...list,
		];
		const child = spawn(process.env.MYSQLDUMP_PATH || "mysqldump", args, { env: { ...process.env, MYSQL_PWD: process.env.DB_PASSWORD || "" } });
		const out = fs.createWriteStream(file, { mode: 0o600 });
		let err = "";
		child.stderr.on("data", (b) => (err = (err + b.toString()).slice(-2000)));
		child.on("error", (e) => reject(e.code === "ENOENT" ? Object.assign(new Error("mysqldump is not installed (set MYSQLDUMP_PATH)"), { code: "NO_MYSQLDUMP" }) : e));
		child.stdout.pipe(zlib.createGzip({ level: 6 })).pipe(out);
		out.on("finish", () => (child.exitCode === 0 || child.exitCode === null ? resolve() : reject(new Error(err.trim() || "mysqldump exit " + child.exitCode))));
		child.on("close", (code) => {
			if (code !== 0) reject(new Error(err.replace(/Warning: .*\n?/g, "").trim() || "mysqldump exit " + code));
		});
	});
}

/** Видалити копії старші за термін (остання вдала лишається завжди) */
function prune(keep) {
	const limit = Date.now() - retention() * 86400000;
	for (const f of fs.readdirSync(DIR)) {
		if (!/^gc-\d{8}-\d{6}\.sql\.gz$/.test(f) || f === keep) continue;
		const full = path.join(DIR, f);
		try {
			if (fs.statSync(full).mtimeMs < limit) fs.rmSync(full);
		} catch {
			// файл уже видалили
		}
	}
}

async function notifyFailure(error) {
	await require("../notifications")
		.notify({ type: "system.backup_failed", channels: ["inapp", "email"], audience: { group: 1 }, priority: 9, key: "backup_failed_" + new Date().toISOString().slice(0, 10), payload: { title: require("../../config/i18n/i18n").__({ phrase: "backup.failed", locale: process.env.APP_LOCALE || "uk" }), name: "Growth Contour", message: String(error).slice(0, 300), url: "/settings/system/" } })
		.catch((e) => logging.error(e));
}

/** Одна резервна копія зараз: { ok, file, size, ms } або { ok: false, error } */
async function run() {
	const started = Date.now();
	const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
	const file = path.join(DIR, `gc-${stamp}.sql.gz`);
	const prev = status() || {};
	try {
		fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
		const list = await tables();
		if (!list.length) throw new Error("no tables with prefix " + P);
		await dump(file, list);
		const v = await verify(file);
		if (!v.ok) throw new Error(v.error);
		const size = fs.statSync(file).size;
		const s = { ok: true, last_ok_at: new Date().toISOString(), last_file: path.basename(file), size, tables: list.length, ms: Date.now() - started, last_error: null, last_run_at: new Date().toISOString() };
		writeStatus(s);
		prune(path.basename(file));
		logging.info({ module: "backup", file: s.last_file, size, ms: s.ms }, "database backup created");
		return s;
	} catch (e) {
		fs.rmSync(file, { force: true });
		const s = { ...prev, ok: false, last_error: e.message, last_run_at: new Date().toISOString() };
		writeStatus(s);
		logging.error({ module: "backup", err: e }, "database backup failed");
		if (e.code !== "NO_MYSQLDUMP" || !prev.no_mysqldump_notified) await notifyFailure(e.message);
		if (e.code === "NO_MYSQLDUMP") writeStatus({ ...s, no_mysqldump_notified: true });
		return s;
	}
}

/** Щогодини з cron: о BACKUP_HOUR — копія, якщо сьогодні ще не було вдалої */
async function tick() {
	if (!enabled() || new Date().getHours() !== hour()) return;
	const s = status();
	if (s && s.last_run_at && new Date(s.last_run_at).toDateString() === new Date().toDateString()) return;
	await run();
}

module.exports = { run, tick, status, verify, DIR };