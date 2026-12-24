"use strict";

/**
 * Нумерація без пропусків (етап L3): лічильники номерів документів і проводок за організацією.
 *
 *   <prefix>numbering_sequences  — послідовність: code (тип документа: journal, invoice …), організація (0 — для всіх),
 *                                  формат, скидання (never / year / month / day), назва
 *   <prefix>numbering_counters   — останній номер послідовності за ключем періоду ('' / '2026' / '2026-03' / '2026-03-15')
 *
 * Формат: {N} або {N:6} — номер з доповненням нулями, {Y} — рік, {y} — два знаки року, {M} — місяць, {D} — день,
 *   {ORG} — код організації. Наприклад "JE-{Y}-{N:6}" → JE-2026-000001.
 *
 * Без пропусків: next(conn, …) бере лічильник з SELECT … FOR UPDATE у транзакції документа — якщо документ
 * не збережено (ROLLBACK), номер не витрачається. Викликати лише всередині транзакції, що створює документ.
 *
 *   const n = await numbering.next(conn, "journal", { id_organization: 1, date: "2026-03-15" });  → { number, value }
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const T = { s: `\`${P}numbering_sequences\``, c: `\`${P}numbering_counters\``, org: `\`${P}organizations\`` };
const RESETS = ["never", "year", "month", "day"];
const CODE_RE = /^[a-z][a-z0-9_.]{1,47}$/;
const FORMAT_RE = /\{N(?::(\d{1,2}))?\}/;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));

function periodKey(reset, date) {
	if (reset === "year") return date.slice(0, 4);
	if (reset === "month") return date.slice(0, 7);
	if (reset === "day") return date.slice(0, 10);
	return "";
}
function render(format, value, date, orgCode) {
	return String(format)
		.replace(/\{N(?::(\d{1,2}))?\}/g, (m, pad) => String(value).padStart(Number(pad) || 0, "0"))
		.replace(/\{Y\}/g, date.slice(0, 4))
		.replace(/\{y\}/g, date.slice(2, 4))
		.replace(/\{M\}/g, date.slice(5, 7))
		.replace(/\{D\}/g, date.slice(8, 10))
		.replace(/\{ORG\}/g, orgCode || "");
}
function checkFormat(format) {
	const f = String(format || "").trim();
	if (!f || f.length > 64 || !FORMAT_RE.test(f)) throw httpErr(400, "periods.e.format");
	return f;
}

async function orgCode(q, idOrg) {
	if (!idOrg) return "";
	const [[o]] = await q.query(`SELECT code FROM ${T.org} WHERE id = ?`, [idOrg]);
	return (o && o.code) || String(idOrg);
}

/** Послідовність організації, загальна або нова типова (загальна) */
async function sequenceFor(q, code, idOrg) {
	const [rows] = await q.query(`SELECT * FROM ${T.s} WHERE code = ? AND id_organization IN (?, 0) ORDER BY id_organization = 0 LIMIT 1`, [code, idOrg || 0]);
	if (rows[0]) return rows[0];
	await q.query(`INSERT IGNORE INTO ${T.s} (code, id_organization, name, format, reset_period, active, date_add, date_edit) VALUES (?, 0, ?, ?, 'year', 1, NOW(), NOW())`, [
		code,
		code,
		`${code.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6) || "N"}-{Y}-{N:6}`,
	]);
	const [[s]] = await q.query(`SELECT * FROM ${T.s} WHERE code = ? AND id_organization = 0`, [code]);
	return s;
}

/** Наступний номер у транзакції conn (без пропусків) */
async function next(conn, code, { id_organization = null, date = null } = {}) {
	if (!CODE_RE.test(code)) throw new Error("numbering: bad code " + code);
	const d = isDate(date) ? date : new Date().toISOString().slice(0, 10);
	const s = await sequenceFor(conn, code, id_organization);
	if (!s.active) throw httpErr(400, "periods.e.sequence_inactive");
	const key = periodKey(s.reset_period, d);
	await conn.query(`INSERT IGNORE INTO ${T.c} (id_sequence, period_key, \`last_value\`) VALUES (?, ?, 0)`, [s.id, key]);
	const [[c]] = await conn.query(`SELECT \`last_value\` FROM ${T.c} WHERE id_sequence = ? AND period_key = ? FOR UPDATE`, [s.id, key]);
	const value = Number(c.last_value) + 1;
	await conn.query(`UPDATE ${T.c} SET \`last_value\` = ? WHERE id_sequence = ? AND period_key = ?`, [value, s.id, key]);
	return { number: render(s.format, value, d, await orgCode(conn, id_organization)), value, id_sequence: Number(s.id), period_key: key };
}

/**
 * Скільки номерів видано за період дати: { last, like, re } — останній номер, маска LIKE і вираз, що дістає значення з номера.
 * null — послідовності ще немає. Для контролю пропусків (controllers/accounting/integrity.js).
 */
async function issued(code, idOrg, date) {
	const [[s]] = await pool.query(`SELECT * FROM ${T.s} WHERE code = ? AND id_organization IN (?, 0) ORDER BY id_organization = 0 LIMIT 1`, [code, idOrg || 0]);
	if (!s) return null;
	const [[c]] = await pool.query(`SELECT \`last_value\` FROM ${T.c} WHERE id_sequence = ? AND period_key = ?`, [s.id, periodKey(s.reset_period, date)]);
	return { last: c ? Number(c.last_value) : 0, ...masks(s.format, s.reset_period, date) };
}
/** Частини дати, спільні для періоду лічильника, підставляються; решта — будь-які цифри; код організації — будь-який (лічильник може бути спільним) */
function masks(format, reset, date) {
	const depth = { never: 0, year: 1, month: 2, day: 3 }[reset] || 0;
	const at = { Y: [1, date.slice(0, 4)], y: [1, date.slice(2, 4)], M: [2, date.slice(5, 7)], D: [3, date.slice(8, 10)] };
	let like = "";
	let re = "";
	let seen = false;
	for (const part of String(format).split(/(\{(?:N(?::\d{1,2})?|Y|y|M|D|ORG)\})/)) {
		const m = /^\{(N|Y|y|M|D|ORG)/.exec(part);
		if (!m) ((like += part.replace(/[%_\\]/g, "\\$&")), (re += part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		else if (m[1] === "N") ((like += "%"), (re += seen ? "\\d+" : "(\\d+)"), (seen = true));
		else if (m[1] === "ORG") ((like += "%"), (re += ".*?"));
		else if (at[m[1]][0] <= depth) ((like += at[m[1]][1]), (re += at[m[1]][1]));
		else ((like += "_".repeat(at[m[1]][1].length)), (re += `\\d{${at[m[1]][1].length}}`));
	}
	return { like, re: new RegExp(`^${re}$`) };
}

/* ═══ Керування ═══ */
async function list() {
	const [rows] = await pool.query(
		`SELECT s.*, o.name_short AS organization FROM ${T.s} s LEFT JOIN ${T.org} o ON o.id = s.id_organization ORDER BY s.code, s.id_organization <> 0, o.name_short`
	);
	const today = new Date().toISOString().slice(0, 10);
	const out = [];
	for (const s of rows) {
		const key = periodKey(s.reset_period, today);
		const [[c]] = await pool.query(`SELECT \`last_value\` FROM ${T.c} WHERE id_sequence = ? AND period_key = ?`, [s.id, key]);
		const last = c ? Number(c.last_value) : 0;
		out.push({
			id: Number(s.id),
			code: s.code,
			name: s.name,
			id_organization: s.id_organization ? Number(s.id_organization) : null,
			organization: s.organization || null,
			format: s.format,
			reset: s.reset_period,
			active: !!s.active,
			last,
			next_preview: render(s.format, last + 1, today, await orgCode(pool, s.id_organization)),
		});
	}
	return { rows: out };
}

async function save(id, b) {
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "periods.e.name");
	const format = checkFormat(b.format);
	const reset = RESETS.includes(b.reset) ? b.reset : "year";
	const row = { name, format, reset_period: reset, active: b.active === false ? 0 : 1 };
	if (id) {
		const [[s]] = await pool.query(`SELECT id FROM ${T.s} WHERE id = ?`, [Number(id)]);
		if (!s) throw httpErr(404, "periods.e.not_found");
		await pool.query(`UPDATE ${T.s} SET ?, date_edit = NOW() WHERE id = ?`, [row, s.id]);
	} else {
		const code = String(b.code || "").trim().toLowerCase();
		if (!CODE_RE.test(code)) throw httpErr(400, "periods.e.sequence_code");
		const idOrg = Number(b.id_organization) || 0;
		const [[dup]] = await pool.query(`SELECT id FROM ${T.s} WHERE code = ? AND id_organization = ?`, [code, idOrg]);
		if (dup) throw httpErr(409, "periods.e.sequence_duplicate");
		const [r] = await pool.query(`INSERT INTO ${T.s} SET ?, code = ?, id_organization = ?, date_add = NOW(), date_edit = NOW()`, [row, code, idOrg]);
		id = r.insertId;
	}
	// Встановити наступний номер поточного періоду (лише вперед — менші номери вже могли бути видані)
	if (b.next_value !== undefined && b.next_value !== null && b.next_value !== "") {
		const nv = parseInt(b.next_value, 10);
		if (!(nv >= 1 && nv <= 999999999)) throw httpErr(400, "periods.e.next_value");
		const [[s]] = await pool.query(`SELECT * FROM ${T.s} WHERE id = ?`, [Number(id)]);
		const key = periodKey(s.reset_period, new Date().toISOString().slice(0, 10));
		const conn = await pool.getConnection();
		try {
			await conn.beginTransaction();
			await conn.query(`INSERT IGNORE INTO ${T.c} (id_sequence, period_key, \`last_value\`) VALUES (?, ?, 0)`, [s.id, key]);
			const [[c]] = await conn.query(`SELECT \`last_value\` FROM ${T.c} WHERE id_sequence = ? AND period_key = ? FOR UPDATE`, [s.id, key]);
			if (nv - 1 < Number(c.last_value)) throw httpErr(400, "periods.e.next_back", { n: Number(c.last_value) + 1 });
			await conn.query(`UPDATE ${T.c} SET \`last_value\` = ? WHERE id_sequence = ? AND period_key = ?`, [nv - 1, s.id, key]);
			await conn.commit();
		} catch (e) {
			await conn.rollback().catch(() => {});
			throw e;
		} finally {
			conn.release();
		}
	}
	return { id: Number(id) };
}

async function remove(id) {
	const [[s]] = await pool.query(`SELECT s.id, (SELECT MAX(\`last_value\`) FROM ${T.c} c WHERE c.id_sequence = s.id) AS used FROM ${T.s} s WHERE s.id = ?`, [Number(id)]);
	if (!s) throw httpErr(404, "periods.e.not_found");
	if (Number(s.used) > 0) throw httpErr(400, "periods.e.sequence_used");
	await pool.query(`DELETE FROM ${T.s} WHERE id = ?`, [s.id]);
	return {};
}

module.exports = { RESETS, issued, masks, next, render, periodKey, list, save, remove };
