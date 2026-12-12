"use strict";
/**
 * Перевірка цілісності системи — щодня (ведучий процес) і за кнопкою в "Стан системи".
 *
 * Файли: відбитки файлів на сервері порівнюються з integrity.json (створюється перед випуском,
 * і зберігається в git):
 *   modified   — файл змінено;
 *   missing    — файл зі списку відсутній;
 *   unexpected — у теках коду (controllers, routes, views…) є .js / .ejs, якого немає в списку.
 * База: таблиці, колонки, індекси й зовнішні ключі — проти database.sql (core/schema/schema.js compareSchema).
 *
 * Результат — storage/integrity.json.status (читають вкладка, моніторинг, /metrics); нові проблеми — подія
 * integrity_failed у журналі безпеки й оповіщення моніторингу ("Цілісність").
 */
const fs = require("fs");
const path = require("path");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const { ROOT, MANIFEST, hashFile, walkCode } = require("../../helpers/integrity-files");

const P = config.get("configDatabase").prefix;
const STATUS = path.join(ROOT, "storage", "integrity-status.json");
const LIMIT = 500; // скільки назв файлів зберігати в кожному списку

let running = null;

function status() {
	try {
		return JSON.parse(fs.readFileSync(STATUS, "utf8"));
	} catch {
		return null;
	}
}
function save(s) {
	try {
		fs.mkdirSync(path.dirname(STATUS), { recursive: true });
		fs.writeFileSync(STATUS, JSON.stringify(s, null, 2));
	} catch (e) {
		logging.error(e);
	}
}

function checkFiles() {
	let manifest;
	try {
		manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
	} catch {
		return { manifest: false, files: { checked: 0, modified: [], missing: [], unexpected: [] } };
	}
	const list = manifest.files || {};
	const modified = [];
	const missing = [];
	let checked = 0;
	for (const [rel, hash] of Object.entries(list)) {
		const abs = path.join(ROOT, rel);
		// Шлях зі списку не може вести за межі системи
		if (!abs.startsWith(ROOT + path.sep)) continue;
		checked++;
		let h;
		try {
			h = hashFile(abs);
		} catch {
			missing.push(rel);
			continue;
		}
		if (h !== hash) modified.push(rel);
	}
	const unexpected = walkCode().filter((rel) => !Object.prototype.hasOwnProperty.call(list, rel));
	return {
		manifest: true,
		version: manifest.version || "",
		generated_at: manifest.generated_at || null,
		files: { checked, modified: modified.slice(0, LIMIT), missing: missing.slice(0, LIMIT), unexpected: unexpected.slice(0, LIMIT), total: modified.length + missing.length + unexpected.length },
	};
}

async function checkDb() {
	const { parseSchema, compareSchema, sqlPrefix, withPrefix } = require("../../core/schema/schema");
	const file = path.join(ROOT, "database.sql");
	if (!fs.existsSync(file)) return { errors: ["database.sql not found"], warnings: [] };
	const text = fs.readFileSync(file, "utf8");
	const sql = withPrefix(text, sqlPrefix(text), P);
	const conn = await pool.getConnection();
	try {
		const r = await compareSchema(conn, P, parseSchema(sql));
		return { errors: r.errors.slice(0, LIMIT), warnings: r.warnings.slice(0, LIMIT) };
	} finally {
		conn.release();
	}
}

/**
 * Запустити перевірку. opts.source — schedule | manual; opts.req — для журналу безпеки при ручному запуску.
 * Одночасно виконується лише одна перевірка в процесі.
 */
function run(opts = {}) {
	if (running) return running;
	running = (async () => {
		const t0 = Date.now();
		const prev = status();
		const f = checkFiles();
		let db;
		try {
			db = await checkDb();
		} catch (e) {
			logging.error(e);
			db = { errors: ["schema check failed: " + e.message], warnings: [] };
		}
		const problems = (f.files.total || 0) + db.errors.length + (f.manifest ? 0 : 1);
		const s = { at: new Date().toISOString(), ms: Date.now() - t0, source: opts.source || "manual", manifest: f.manifest, version: f.version || "", generated_at: f.generated_at || null, files: f.files, db, problems, ok: problems === 0 };
		save(s);
		// Нова проблема (раніше все було добре або проблем стало більше) — журнал безпеки й оповіщення
		if (problems && (!prev || (prev.problems || 0) < problems)) {
			await require("../security/log")
				.record(opts.req || null, "integrity_failed", { files_modified: f.files.modified.length, files_missing: f.files.missing.length, files_unexpected: f.files.unexpected.length, db_errors: db.errors.length, manifest: f.manifest }, opts.req ? {} : { id_user: null, ip: "" })
				.catch(() => {});
		}
		return s;
	})().finally(() => {
		running = null;
	});
	return running;
}

module.exports = { run, status, STATUS };
