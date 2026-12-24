"use strict";

/**
 * Ремонти й технічне обслуговування ОЗ, документи і фото картки.
 *
 *   <prefix>fa_repairs — роботи за активом: вид (maintenance — ТО, repair — ремонт), що зробити, планова дата, відповідальний,
 *                        виконавець (постачальник), вартість, дата виконання; period_months — періодичність: після виконання
 *                        створюється наступна робота через стільки місяців від дати виконання; стан planned → done, cancelled
 *   <prefix>fa_files   — файли картки: документи, фото; сховище storage/assets (поза public)
 *
 * Ремонт і ТО підтримують об'єкт у робочому стані — їхня вартість іде у витрати періоду за призначенням активу
 * (провайдер fa_repair, вид документа fa_repair). Роботи, що збільшують майбутні вигоди, — документ руху "Модернізація"
 * (assets.js), який збільшує первісну вартість.
 *
 * Щодня (daily): нагадування відповідальному за 3 дні, у день робіт і щотижня про прострочені.
 * Право accounting.assets: view — перегляд; add — планування; edit — виконання, файли; delete — скасування, видалення файлів.
 */
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { a: `\`${P}fa_assets\``, r: `\`${P}fa_repairs\``, f: `\`${P}fa_files\``, u: `\`${P}users\``, s: `\`${P}products_suppliers\``, org: `\`${P}organizations\`` };
const KINDS = ["maintenance", "repair"];
const STATUSES = ["planned", "done", "cancelled"];
const STORAGE = path.join(__dirname, "..", "..", "storage", "assets");
const TMP = path.join(STORAGE, "tmp");
const MAX_SIZE = 25 * 1024 * 1024;
const MAX_FILES = 100;
const DAY = 86400000;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const userId = (req) => Number(req && req.user && (req.user.userId || req.user.id)) || null;
const assets = () => require("./assets");
const ensureDirs = () => fsp.mkdir(TMP, { recursive: true, mode: 0o750 });

/** Дата через n місяців; 31 січня + 1 місяць — останній день лютого */
function plusMonths(date, n) {
	const [y, m, d] = date.split("-").map(Number);
	const last = new Date(Date.UTC(y, m - 1 + n + 1, 0));
	return `${last.getUTCFullYear()}-${String(last.getUTCMonth() + 1).padStart(2, "0")}-${String(Math.min(d, last.getUTCDate())).padStart(2, "0")}`;
}

async function assetOf(req, q, id, lock = false) {
	const [[a]] = await q.query(`SELECT * FROM ${T.a} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id)]);
	if (!a) throw httpErr(404, "fa.e.not_found");
	assets().assertOrg(req, a.id_organization);
	return a;
}
async function tx(fn) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const r = await fn(conn);
		await conn.commit();
		return r;
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/* ═══ Ремонти й ТО ═══ */
const row = (r) => ({
	id: Number(r.id), id_asset: Number(r.id_asset), code: r.code, name: r.name, kind: r.kind, title: r.title, date_plan: ymd(r.date_plan), date_done: ymd(r.date_done), status: r.status,
	id_supplier: r.id_supplier ? Number(r.id_supplier) : null, supplier: r.supplier || "", id_responsible: r.id_responsible ? Number(r.id_responsible) : null, responsible: r.responsible || "",
	amount: r.amount == null ? null : String(r.amount), period_months: r.period_months ? Number(r.period_months) : null, note: r.note || "",
});
/** Роботи: усі (за організацією, станом) або одного активу */
async function list(req, f = {}) {
	const where = ["1 = 1"];
	const params = [];
	if (f.id_asset) (where.push("r.id_asset = ?"), params.push(Number(f.id_asset)));
	if (f.id_organization) (where.push("a.id_organization = ?"), params.push(Number(f.id_organization)));
	if (STATUSES.includes(f.status)) (where.push("r.status = ?"), params.push(f.status));
	const oc = assets().orgClause(req, "a.id_organization");
	const [rows] = await pool.query(
		`SELECT r.*, a.code, a.name, s.name AS supplier, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS responsible
		   FROM ${T.r} r JOIN ${T.a} a ON a.id = r.id_asset LEFT JOIN ${T.s} s ON s.id = r.id_supplier LEFT JOIN ${T.u} u ON u.id = r.id_responsible
		  WHERE ${where.join(" AND ")}${oc.sql} ORDER BY r.status = 'planned' DESC, IF(r.status = 'planned', r.date_plan, NULL), COALESCE(r.date_done, r.date_plan) DESC, r.id DESC LIMIT 1000`,
		[...params, ...oc.params]
	);
	return { rows: rows.map(row) };
}

function clean(b) {
	if (!KINDS.includes(b.kind)) throw httpErr(400, "fa.e.repair_kind");
	const title = String(b.title || "").trim().slice(0, 255);
	if (!title) throw httpErr(400, "fa.e.repair_title");
	if (!isDate(b.date_plan)) throw httpErr(400, "fa.e.date");
	const period = parseInt(b.period_months, 10) || null;
	if (period !== null && (period < 1 || period > 120)) throw httpErr(400, "fa.e.repair_period");
	return { kind: b.kind, title, date_plan: b.date_plan, id_supplier: Number(b.id_supplier) || null, id_responsible: Number(b.id_responsible) || null, period_months: period, note: String(b.note || "").trim().slice(0, 1000) || null };
}
/** Запланувати роботу або змінити заплановану */
async function save(req, b) {
	const v = clean(b);
	return tx(async (conn) => {
		if (b.id) {
			const [[r]] = await conn.query(`SELECT * FROM ${T.r} WHERE id = ? FOR UPDATE`, [Number(b.id)]);
			if (!r) throw httpErr(404, "fa.e.not_found");
			await assetOf(req, conn, r.id_asset);
			if (r.status !== "planned") throw httpErr(409, "fa.e.repair_status");
			await conn.query(`UPDATE ${T.r} SET ?, date_edit = NOW() WHERE id = ?`, [v, r.id]);
			return { id: Number(r.id) };
		}
		const a = await assetOf(req, conn, b.id_asset);
		if (a.status === "disposed") throw httpErr(409, "fa.e.disposed");
		const [r] = await conn.query(`INSERT INTO ${T.r} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...v, id_asset: a.id, status: "planned", id_user: userId(req) }]);
		return { id: Number(r.insertId) };
	});
}

/** Роботу виконано: дата, вартість, виконавець; за періодичністю — наступна робота */
async function complete(req, b) {
	if (!isDate(b.date)) throw httpErr(400, "fa.e.date");
	const s = String(b.amount == null ? "" : b.amount).replace(",", ".").trim();
	if (s && (!money.isNumeric(s) || money.D(s).sign() < 0)) throw httpErr(400, "fa.e.amount");
	const amount = s ? money.D(s).round(2) : money.D(0);
	return tx(async (conn) => {
		const [[r]] = await conn.query(`SELECT * FROM ${T.r} WHERE id = ? FOR UPDATE`, [Number(b.id)]);
		if (!r) throw httpErr(404, "fa.e.not_found");
		const a = await assetOf(req, conn, r.id_asset);
		if (r.status !== "planned") throw httpErr(409, "fa.e.repair_status");
		if (amount.sign() > 0) await require("./periods").assertOpen(req, a.id_organization, b.date);
		await conn.query(`UPDATE ${T.r} SET status = 'done', date_done = ?, amount = ?, id_supplier = ?, note = ?, date_edit = NOW() WHERE id = ?`, [
			b.date, amount.toString(), Number(b.id_supplier) || r.id_supplier || null, String(b.note || r.note || "").trim().slice(0, 1000) || null, r.id,
		]);
		let next = null;
		if (r.period_months && a.status !== "disposed") {
			next = plusMonths(b.date, Number(r.period_months));
			await conn.query(`INSERT INTO ${T.r} SET ?, date_add = NOW(), date_edit = NOW()`, [
				{ id_asset: r.id_asset, kind: r.kind, title: r.title, date_plan: next, id_supplier: r.id_supplier, id_responsible: r.id_responsible, period_months: r.period_months, id_prev: r.id, status: "planned", id_user: userId(req) },
			]);
		}
		await require("./posting").enqueue(conn, "fa_repair", r.id);
		return { id: Number(r.id), next };
	});
}
/** Скасувати: заплановану — знімається з плану; виконану — сторно витрат, а створена за нею наступна знімається */
async function cancel(req, id) {
	return tx(async (conn) => {
		const [[r]] = await conn.query(`SELECT * FROM ${T.r} WHERE id = ? FOR UPDATE`, [Number(id)]);
		if (!r || r.status === "cancelled") throw httpErr(404, "fa.e.not_found");
		const a = await assetOf(req, conn, r.id_asset);
		if (r.status === "done") {
			if (money.D(r.amount || 0).sign() > 0) await require("./periods").assertOpen(req, a.id_organization, ymd(r.date_done));
			await conn.query(`UPDATE ${T.r} SET status = 'cancelled', date_edit = NOW() WHERE id_prev = ? AND status = 'planned'`, [r.id]);
		}
		await conn.query(`UPDATE ${T.r} SET status = 'cancelled', date_edit = NOW() WHERE id = ?`, [r.id]);
		await require("./posting").enqueue(conn, "fa_repair", r.id);
		return {};
	});
}

/** Нагадувати: за 3 дні, у день робіт, далі — раз на 7 днів прострочення */
function remindOn(plan, day) {
	const late = Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${plan}T00:00:00Z`)) / DAY);
	return late === -3 || (late >= 0 && late % 7 === 0);
}
async function daily() {
	const day = require("../finance/settlements").today();
	const [rows] = await pool.query(
		`SELECT r.*, a.code, a.name, a.id_employee FROM ${T.r} r JOIN ${T.a} a ON a.id = r.id_asset WHERE r.status = 'planned' AND r.date_plan <= DATE_ADD(?, INTERVAL 3 DAY) AND a.status <> 'disposed'`,
		[day]
	);
	const t = (k, v) => require("../../config/i18n/i18n").__({ phrase: k, locale: process.env.APP_LOCALE || "uk" }, v);
	let sent = 0;
	for (const r of rows) {
		const plan = ymd(r.date_plan);
		const user = Number(r.id_responsible || r.id_employee) || null;
		if (!user || !remindOn(plan, day)) continue;
		await require("../notifications").notify({
			type: "finance", channels: ["inapp", "webpush"], audience: { user }, key: `fa_repair_${r.id}_${day}`, priority: 5,
			payload: { title: t(plan < day ? "fa.care.n_late" : "fa.care.n_plan", { date: plan }), message: `${r.code} · ${r.name}: ${r.title}`, url: "/finance/assets/#care", date: new Date().toISOString() },
		});
		sent++;
	}
	return { sent };
}

/* ═══ Файли картки ═══ */
const SAFE_NAME = /^[a-f0-9]{32}(\.[a-z0-9]{1,8})?$/;
// Показуються в браузері лише растрові зображення (SVG може містити сценарії)
const IMAGES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };
async function files(req, idAsset) {
	const a = await assetOf(req, pool, idAsset);
	const [rows] = await pool.query(
		`SELECT f.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user FROM ${T.f} f LEFT JOIN ${T.u} u ON u.id = f.id_user WHERE f.id_asset = ? ORDER BY f.id DESC`,
		[a.id]
	);
	return { rows: rows.map((f) => ({ id: Number(f.id), name: f.original_name, size: Number(f.size), note: f.note || "", user: f.user || "", date: f.date_add, image: !!IMAGES[path.extname(f.file)] })) };
}
async function addFile(req, idAsset, tmpPath, original, mime, size, note) {
	try {
		const a = await assetOf(req, pool, idAsset);
		const [[n]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.f} WHERE id_asset = ?`, [a.id]);
		if (Number(n.n) >= MAX_FILES) throw httpErr(409, "fa.e.files_limit", { n: MAX_FILES });
		const ext = (path.extname(String(original || "")).toLowerCase().match(/^\.[a-z0-9]{1,8}$/) || [""])[0];
		const file = crypto.randomBytes(16).toString("hex") + ext;
		await fsp.rename(tmpPath, path.join(STORAGE, file));
		await pool.query(`INSERT INTO ${T.f} SET ?, date_add = NOW()`, [
			{ id_asset: a.id, file, original_name: String(original || "file").slice(0, 255), mime: String(mime || "application/octet-stream").slice(0, 127), size: Number(size) || 0, note: String(note || "").trim().slice(0, 255) || null, id_user: userId(req) },
		]);
		return { ok: true };
	} catch (e) {
		await fsp.unlink(tmpPath).catch(() => {});
		throw e;
	}
}
async function fileRow(req, idAsset, idFile) {
	await assetOf(req, pool, idAsset);
	const [[f]] = await pool.query(`SELECT * FROM ${T.f} WHERE id = ? AND id_asset = ?`, [Number(idFile), Number(idAsset)]);
	if (!f || !SAFE_NAME.test(f.file)) throw httpErr(404, "fa.e.not_found");
	return f;
}
async function streamFile(req, idAsset, idFile, res, { view = false } = {}) {
	const f = await fileRow(req, idAsset, idFile);
	const p = path.join(STORAGE, f.file);
	await fsp.access(p).catch(() => {
		throw httpErr(404, "fa.e.file_missing");
	});
	const image = IMAGES[path.extname(f.file)];
	const name = encodeURIComponent(f.original_name);
	res.setHeader("Content-Type", image || "application/octet-stream");
	res.setHeader("Content-Length", f.size);
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
	res.setHeader("Cache-Control", "private, no-store");
	res.setHeader("Content-Disposition", `${view && image ? "inline" : "attachment"}; filename="${name}"; filename*=UTF-8''${name}`);
	await pipeline(fs.createReadStream(p), res);
}
async function removeFile(req, idAsset, idFile) {
	const f = await fileRow(req, idAsset, idFile);
	await pool.query(`DELETE FROM ${T.f} WHERE id = ?`, [f.id]);
	await fsp.unlink(path.join(STORAGE, f.file)).catch(() => {});
	return {};
}
/** Чернетку картки видаляють разом з її файлами (рядки прибирає зовнішній ключ) */
async function filesOf(q, idAsset) {
	const [rows] = await q.query(`SELECT file FROM ${T.f} WHERE id_asset = ?`, [Number(idAsset)]);
	return rows.map((f) => f.file).filter((f) => SAFE_NAME.test(f));
}
const unlinkAll = (names) => Promise.all(names.map((n) => fsp.unlink(path.join(STORAGE, n)).catch(() => {})));

/* ═══ Провайдер проведень ═══ */
require("./posting").registerProvider("fa_repair", {
	docTypes: ["fa_repair"],
	async load(id) {
		const [[r]] = await pool.query(`SELECT * FROM ${T.r} WHERE id = ?`, [Number(id)]);
		if (!r || r.status !== "done" || money.D(r.amount || 0).sign() <= 0) return [];
		const [[a]] = await pool.query(`SELECT * FROM ${T.a} WHERE id = ?`, [r.id_asset]);
		if (!a) return [];
		const d = ymd(r.date_done);
		return [
			{
				doc_type: "fa_repair", ref: String(r.id), id_organization: Number(a.id_organization), date: d, date_doc: d, description: `${a.code} · ${a.name} · ${r.title}`,
				vars: { asset: assets().assetVars(a, (await assets().chartOf(a.id_organization)).map), repair: { id: Number(r.id), kind: r.kind, title: r.title, amount: String(r.amount), supplier: Number(r.id_supplier) || null } },
			},
		];
	},
	async list(from, to, idOrg) {
		const [rows] = await pool.query(
			`SELECT r.id FROM ${T.r} r JOIN ${T.a} a ON a.id = r.id_asset WHERE r.date_done >= ? AND r.date_done <= ?${idOrg ? " AND a.id_organization = ?" : ""}`,
			idOrg ? [from, to, idOrg] : [from, to]
		);
		return rows.map((r) => Number(r.id));
	},
});

module.exports = { KINDS, STATUSES, TMP, MAX_SIZE, ensureDirs, plusMonths, remindOn, list, save, complete, cancel, daily, files, addFile, streamFile, removeFile, filesOf, unlinkAll };
