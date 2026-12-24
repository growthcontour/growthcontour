"use strict";

/**
 * Черга масових дій з прогресом (замовлення, клієнти, ліди; товари мають власну — products_bulk_jobs).
 *
 * Маршрут перевіряє права й параметри, фіксує набір записів і викликає start(): відповідь — одразу { job: { id } },
 * обробка — у фоні шматками (chunk) з паузою, після кожного шматка в базі оновлюються лічильники. Сторінка
 * (gcJobs у views/partials/script.ejs) показує панель прогресу внизу екрана й опитує /api/jobs/<id>/ — панель
 * переживає перехід на іншу сторінку; задачі, що ще йдуть, підтягуються на будь-якій сторінці.
 * Скасування — між шматками. Перезапуск сервера посеред обробки (5 хвилин без руху): "перервано" (без повтору,
 * бо частина записів уже змінена — людина бачить, скільки встигло, і за потреби запускає ще раз).
 * Таблиця створюється сама: <prefix>common_jobs; завершені старші 30 днів прибираються.
 */
const os = require("os");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const T = `${P}common_jobs`;
const PAUSE_MS = Math.max(0, parseInt(process.env.BULK_PAUSE_MS, 10) || 100);
const OWNER = `${os.hostname()}:${process.pid}`;
const SKIPPED_MAX = 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const parse = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};

let ready = null;
function ensureSchema() {
	if (!ready)
		ready = (async () => {
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  type VARCHAR(48) NOT NULL,
			  title VARCHAR(255) NOT NULL DEFAULT '',
			  id_user INT UNSIGNED NOT NULL,
			  status VARCHAR(12) NOT NULL DEFAULT 'running' COMMENT 'running / done / error / canceled / interrupted',
			  total INT UNSIGNED NOT NULL DEFAULT 0,
			  processed INT UNSIGNED NOT NULL DEFAULT 0,
			  changed INT UNSIGNED NOT NULL DEFAULT 0,
			  skipped INT UNSIGNED NOT NULL DEFAULT 0,
			  result JSON NULL,
			  error VARCHAR(1000) NULL,
			  cancel TINYINT(1) NOT NULL DEFAULT 0,
			  owner VARCHAR(128) NOT NULL DEFAULT '',
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_user (id_user, status, date_add),
			  KEY idx_status (status, date_edit)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
		})().catch((e) => {
			ready = null;
			throw e;
		});
	return ready;
}

/**
 * Запуск задачі.
 *   req    — для автора й перекладу помилок;
 *   type   — тип ("orders.status", "clients.bulk"…), title — підпис у панелі прогресу;
 *   items  — зафіксований набір (id чи рядки);
 *   chunk  — записів за крок;
 *   work(part) → { changed, skipped (число або масив), extra } — обробка одного шматка;
 *   finish(summary) — після останнього шматка (аудит, сповіщення).
 */
async function start(req, { type, title, items, chunk = 100, work, finish }) {
	await ensureSchema();
	const list = Array.isArray(items) ? items : [];
	const idUser = req.user.userId || req.user.id;
	const [r] = await pool.query(`INSERT INTO ${T} (type, title, id_user, status, total, owner, date_add, date_edit) VALUES (?, ?, ?, 'running', ?, ?, NOW(), NOW())`, [type, String(title || "").slice(0, 255), idUser, list.length, OWNER]);
	const id = r.insertId;
	const t = (k, v) => (typeof req.__ === "function" ? req.__(k, v || {}) : k);

	setImmediate(async () => {
		const sum = { changed: 0, skipped: 0, skippedList: [], extra: {} };
		let processed = 0;
		try {
			for (let i = 0; i < list.length; i += chunk) {
				const [[st]] = await pool.query(`SELECT cancel FROM ${T} WHERE id = ?`, [id]);
				if (st && st.cancel) {
					await save(id, "canceled", processed, sum);
					return;
				}
				const part = list.slice(i, i + chunk);
				const res = (await work(part)) || {};
				processed += part.length;
				sum.changed += Number(res.changed) || 0;
				if (Array.isArray(res.skipped)) {
					sum.skipped += res.skipped.length;
					if (sum.skippedList.length < SKIPPED_MAX) sum.skippedList.push(...res.skipped.slice(0, SKIPPED_MAX - sum.skippedList.length));
				} else sum.skipped += Number(res.skipped) || 0;
				if (res.extra) Object.assign(sum.extra, res.extra);
				await pool.query(`UPDATE ${T} SET processed = ?, changed = ?, skipped = ?, date_edit = NOW() WHERE id = ?`, [processed, sum.changed, sum.skipped, id]);
				if (i + chunk < list.length && PAUSE_MS) await sleep(PAUSE_MS);
			}
			if (finish) await Promise.resolve(finish(sum)).catch((e) => logging.error(e));
			await save(id, "done", processed, sum);
		} catch (e) {
			if (!e.status) logging.error(e);
			await save(id, "error", processed, sum, e.status ? t(e.message, e.params) : t("jobs.error_server")).catch((x) => logging.error(x));
		}
	});
	return { id, total: list.length };
}

async function save(id, status, processed, sum, error) {
	const result = { changed: sum.changed, skipped: sum.skippedList.length ? sum.skippedList : sum.skipped, ...sum.extra };
	await pool.query(`UPDATE ${T} SET status = ?, processed = ?, changed = ?, skipped = ?, result = ?, error = ?, date_edit = NOW() WHERE id = ?`, [status, processed, sum.changed, sum.skipped, JSON.stringify(result), error || null, id]);
}

// Задача, що 5 хвилин не подавала ознак життя (сервер перезапустився посеред обробки), — перервано
const STALE = () => pool.query(`UPDATE ${T} SET status = 'interrupted', date_edit = NOW() WHERE status = 'running' AND date_edit < NOW() - INTERVAL 5 MINUTE`);

const view = (r) => ({
	id: r.id,
	type: r.type,
	title: r.title,
	status: r.status,
	total: r.total,
	processed: r.processed,
	changed: r.changed,
	skipped: r.skipped,
	percent: r.total ? Math.min(100, Math.round((r.processed / r.total) * 100)) : 100,
	result: parse(r.result, null),
	error: r.error,
});

/** Стан задачі (лише автора) */
async function get(req, id) {
	await ensureSchema();
	await STALE();
	const [[r]] = await pool.query(`SELECT * FROM ${T} WHERE id = ? AND id_user = ?`, [Number(id) || 0, req.user.userId || req.user.id]);
	if (!r) throw httpErr(404, "jobs.not_found");
	return view(r);
}

/** Задачі автора, що ще йдуть (і щойно завершені — щоб панель показала підсумок) */
async function active(req) {
	await ensureSchema();
	await STALE();
	const [rows] = await pool.query(`SELECT * FROM ${T} WHERE id_user = ? AND (status = 'running' OR date_edit >= NOW() - INTERVAL 10 SECOND) ORDER BY id DESC LIMIT 10`, [req.user.userId || req.user.id]);
	return rows.map(view);
}

async function cancel(req, id) {
	await ensureSchema();
	const [r] = await pool.query(`UPDATE ${T} SET cancel = 1 WHERE id = ? AND id_user = ? AND status = 'running'`, [Number(id) || 0, req.user.userId || req.user.id]);
	return { ok: r.affectedRows > 0 };
}

async function prune(days = 30) {
	await ensureSchema();
	await pool.query(`DELETE FROM ${T} WHERE status <> 'running' AND date_edit < NOW() - INTERVAL ? DAY`, [days]);
}

module.exports = { start, get, active, cancel, prune };
