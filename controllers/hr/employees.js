"use strict";

/**
 * Картка працівника: особа, трудові відносини, історія умов, документи. Умови змінюються лише наказами (orders.js).
 * Персональні поля (PRIVATE_FIELDS), оплата й медичні документи — лише з правом hr.private.
 */
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const db = require("./db");
const time = require("./time");
const providers = require("./providers");
const { pool, T, D, httpErr, isDate, ymd, assertOrg, allowedOf, userId, text, decimal, fullName, seal, open, print } = db;

const KINDS = ["main", "external", "internal", "civil"];
const CATEGORIES = ["contract", "identity", "education", "medical", "other"];
const STORAGE = path.join(__dirname, "..", "..", "storage", "hr");
const TMP = path.join(STORAGE, "tmp");
const MAX_SIZE = 25 * 1024 * 1024;
const MAX_FILES = 100;
const SAFE_NAME = /^[a-f0-9]{32}(\.[a-z0-9]{1,8})?$/;
const ensureDirs = () => fsp.mkdir(TMP, { recursive: true, mode: 0o750 });

/** Працівник доступний, якщо він працював в одній з організацій користувача або ще ніде не оформлений */
async function assertEmployee(req, id, q = pool) {
	const [[e]] = await q.query(`SELECT * FROM ${T.e} WHERE id = ?`, [Number(id)]);
	if (!e) throw httpErr(404, "hr.e.not_found");
	const a = allowedOf(req);
	if (a) {
		const [m] = await q.query(`SELECT id_organization FROM ${T.m} WHERE id_employee = ?`, [e.id]);
		if (m.length && !m.some((x) => a.includes(Number(x.id_organization)))) throw httpErr(403, "hr.e.forbidden");
	}
	return e;
}

/** Працівники організації: чинні на сьогодні; all — і звільнені; також ще не оформлені */
async function list(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	const now = db.today();
	const [rows] = await pool.query(
		`SELECT m.*, e.last_name, e.first_name, e.patronymic, e.phone, e.email FROM ${T.m} m JOIN ${T.e} e ON e.id = m.id_employee
		  WHERE m.id_organization = ?${b.all ? "" : " AND (m.date_end IS NULL OR m.date_end >= ?)"} ORDER BY e.last_name, e.first_name, m.id`,
		b.all ? [idOrg] : [idOrg, now]
	);
	const [cond] = rows.length
		? await pool.query(
				`SELECT c.*, p.name AS position, d.name AS department FROM ${T.c} c LEFT JOIN ${T.pos} p ON p.id = c.id_position LEFT JOIN ${T.d} d ON d.id = c.id_department WHERE c.id_employment IN (?) ORDER BY c.date_from, c.id`,
				[rows.map((r) => r.id)]
			)
		: [[]];
	// Чинні умови; для майбутнього прийняття — перші
	const at = new Map();
	for (const c of cond) if (ymd(c.date_from) <= now || !at.has(Number(c.id_employment))) at.set(Number(c.id_employment), c);
	const [free] = await pool.query(`SELECT id, last_name, first_name, patronymic, phone, email FROM ${T.e} e WHERE NOT EXISTS (SELECT 1 FROM ${T.m} m WHERE m.id_employee = e.id) ORDER BY last_name, first_name`);
	const priv = db.isPrivate(req);
	const out = rows.map((r) => {
		const c = at.get(Number(r.id)) || {};
		const end = ymd(r.date_end);
		return {
			id: Number(r.id_employee), id_employment: Number(r.id), name: fullName(r), number: r.number, kind: r.kind, position: c.position || "", department: c.department || "", rate: c.rate ? D(c.rate).toString() : "", date_start: ymd(r.date_start), date_end: end,
			phone: r.phone || "", email: r.email || "", status: end && end < now ? "dismissed" : ymd(r.date_start) > now ? "planned" : "active", ...(priv && c.pay_kind ? { pay_kind: c.pay_kind, pay_amount: D(c.pay_amount).toFixed(2), currency: c.currency } : {}),
		};
	});
	return { rows: out, free: free.map((e) => ({ id: Number(e.id), name: fullName(e), phone: e.phone || "", email: e.email || "" })) };
}
/** Статистика на дату: чисельність, прийнято і звільнено за рік, плинність */
async function stats(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	const y = Number(b.year);
	if (!(y >= 2000 && y <= 2100)) throw httpErr(400, "hr.e.period");
	const [rows] = await pool.query(`SELECT kind, date_start, date_end FROM ${T.m} WHERE id_organization = ? AND kind <> 'civil'`, [idOrg]);
	const months = [];
	for (let i = 1; i <= 12; i++) {
		const from = `${y}-${String(i).padStart(2, "0")}-01`;
		if (from > db.today()) break;
		// Поточний місяць — станом на сьогодні
		const to = db.monthEnd(from.slice(0, 7)) > db.today() ? db.today() : db.monthEnd(from.slice(0, 7));
		const in_ = (d) => d && ymd(d) >= from && ymd(d) <= to;
		months.push({ period: from.slice(0, 7), hired: rows.filter((r) => in_(r.date_start)).length, left: rows.filter((r) => in_(r.date_end)).length, end: rows.filter((r) => ymd(r.date_start) <= to && (!r.date_end || ymd(r.date_end) > to)).length });
	}
	const left = months.reduce((s, m) => s + m.left, 0);
	const avg = months.length ? months.reduce((s, m) => s + m.end, 0) / months.length : 0;
	return { months, hired: months.reduce((s, m) => s + m.hired, 0), left, turnover: avg ? D(left).times(100).div(avg, 1).toFixed(1) : "0.0" };
}

async function get(req, id) {
	const e = await assertEmployee(req, id);
	const priv = db.isPrivate(req);
	const allow = allowedOf(req);
	const [ms] = await pool.query(`SELECT m.*, o.name_short AS organization FROM ${T.m} m JOIN ${T.org} o ON o.id = m.id_organization WHERE m.id_employee = ? ORDER BY m.date_start DESC, m.id DESC`, [e.id]);
	const mine = ms.filter((m) => !allow || allow.includes(Number(m.id_organization)));
	const ids = mine.map((m) => m.id);
	const [cond] = ids.length
		? await pool.query(
				`SELECT c.*, p.name AS position, d.name AS department, s.name AS schedule, o.number AS order_number, o.date_doc, g.last_name, g.first_name, g.patronymic
				   FROM ${T.c} c LEFT JOIN ${T.pos} p ON p.id = c.id_position LEFT JOIN ${T.d} d ON d.id = c.id_department LEFT JOIN ${T.sch} s ON s.id = c.id_schedule LEFT JOIN ${T.o} o ON o.id = c.id_order LEFT JOIN ${T.e} g ON g.id = c.id_manager
				  WHERE c.id_employment IN (?) ORDER BY c.date_from DESC, c.id DESC`,
				[ids]
			)
		: [[]];
	const [abs] = ids.length ? await pool.query(`SELECT * FROM ${T.a} WHERE id_employment IN (?)`, [ids]) : [[]];
	const employments = [];
	for (const m of mine) {
		const p = await providers.forOrg(m.id_organization);
		const x = { ...m, date_start: ymd(m.date_start), date_end: ymd(m.date_end), vacation_opening_date: ymd(m.vacation_opening_date) };
		employments.push({
			id: Number(m.id), id_organization: Number(m.id_organization), organization: m.organization, number: m.number, kind: m.kind, date_start: x.date_start, date_end: x.date_end, term_to: ymd(m.term_to), probation_to: ymd(m.probation_to), liable: !!m.liable, end_reason: m.end_reason || "",
			vacation_days: D(m.vacation_days).toString(), vacation_opening: D(m.vacation_opening).toString(), vacation_opening_date: x.vacation_opening_date,
			balance: await time.balance(x, abs.filter((a) => a.id_employment === m.id).map(time.absenceOf), p, db.today()),
			conditions: cond
				.filter((c) => c.id_employment === m.id)
				.map((c) => {
					const v = time.conditionOf(c);
					if (!priv) (delete v.pay_amount, delete v.pay_kind);
					return { ...v, rate: D(v.rate).toString(), position: c.position || "", department: c.department || "", schedule: c.schedule || "", manager: c.last_name ? fullName(c) : "", order: `${c.order_number || ""}`, order_date: ymd(c.date_doc) };
				}),
		});
	}
	return {
		item: {
			id: Number(e.id), id_user: e.id_user ? Number(e.id_user) : null, last_name: e.last_name, first_name: e.first_name, patronymic: e.patronymic || "", name: fullName(e), gender: Number(e.gender), phone: e.phone || "", email: e.email || "", note: e.note || "", employments,
			...(priv ? { birth_date: ymd(e.birth_date), citizenship: e.citizenship || "", tax_id: open(e.tax_id), iban: open(e.iban), bank_name: e.bank_name || "", address: e.address || "" } : {}),
		},
	};
}

async function save(req, b) {
	const row = { last_name: text(b.last_name, 100), first_name: text(b.first_name, 100), patronymic: text(b.patronymic, 100), gender: [1, 2].includes(Number(b.gender)) ? Number(b.gender) : 0, phone: text(b.phone, 32), email: text(b.email, 255), note: text(b.note, 1000), id_user: Number(b.id_user) || null };
	if (!row.last_name || !row.first_name) throw httpErr(400, "hr.e.name");
	if (b.id) await assertEmployee(req, b.id);
	// Поля без права не змінюються, навіть якщо надіслані
	if (db.can(req, "edit", db.PRIVATE)) {
		if (b.birth_date && (!isDate(b.birth_date) || b.birth_date > db.today())) throw httpErr(400, "hr.e.dates");
		const taxId = String(b.tax_id || "").replace(/\s/g, "").slice(0, 32);
		const iban = String(b.iban || "").replace(/\s/g, "").toUpperCase();
		if (iban && !require("../clients/accounting").ibanValid(iban)) throw httpErr(400, "hr.e.iban");
		const country = String(b.citizenship || "").trim().toUpperCase();
		if (country && !/^[A-Z]{2}$/.test(country)) throw httpErr(400, "hr.e.citizenship");
		Object.assign(row, { birth_date: b.birth_date || null, citizenship: country || null, tax_id: seal(taxId), tax_id_hash: print(taxId), iban: seal(iban), bank_name: text(b.bank_name, 255), address: text(b.address, 500) });
	}
	const dup = (e) => {
		throw e.code === "ER_DUP_ENTRY" ? httpErr(409, /uq_user/.test(e.message) ? "hr.e.user_used" : "hr.e.tax_id_used") : e;
	};
	if (b.id) {
		await pool.query(`UPDATE ${T.e} SET ?, date_edit = NOW() WHERE id = ?`, [row, Number(b.id)]).catch(dup);
		return get(req, b.id);
	}
	const [r] = await pool.query(`INSERT INTO ${T.e} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...row, id_user_add: userId(req) }]).catch(dup);
	return get(req, r.insertId);
}
/** Дані трудових відносин, що не потребують наказу: норма й вхідний залишок відпустки, матеріальна відповідальність */
async function saveEmployment(req, b) {
	const m = await time.employmentOf(req, pool, b.id);
	if (b.vacation_opening_date && !isDate(b.vacation_opening_date)) throw httpErr(400, "hr.e.dates");
	const s = String(b.vacation_opening || "0").replace(",", ".");
	if (!/^-?\d{1,4}(\.\d{1,2})?$/.test(s)) throw httpErr(400, "hr.e.number");
	await pool.query(`UPDATE ${T.m} SET vacation_days = ?, vacation_opening = ?, vacation_opening_date = ?, liable = ? WHERE id = ?`, [decimal(b.vacation_days, 2, "366") || "0", b.vacation_opening_date ? s : "0", b.vacation_opening_date || null, b.liable ? 1 : 0, m.id]);
	return get(req, m.id_employee);
}
/** Видалити можна лише того, кого ще не оформлено */
async function remove(req, id) {
	const e = await assertEmployee(req, id);
	const [[x]] = await pool.query(`SELECT 1 AS x FROM ${T.o} WHERE id_employee = ? LIMIT 1`, [e.id]);
	if (x) throw httpErr(409, "hr.e.has_orders");
	const [files] = await pool.query(`SELECT file FROM ${T.f} WHERE id_employee = ?`, [e.id]);
	await pool.query(`DELETE FROM ${T.e} WHERE id = ?`, [e.id]);
	for (const f of files) if (SAFE_NAME.test(f.file)) await fsp.unlink(path.join(STORAGE, f.file)).catch(() => {});
	return {};
}

/* ═══ Документи ═══ */
async function files(req, id) {
	const e = await assertEmployee(req, id);
	const [rows] = await pool.query(`SELECT * FROM ${T.f} WHERE id_employee = ?${db.isPrivate(req) ? "" : " AND category NOT IN ('medical', 'identity')"} ORDER BY id DESC`, [e.id]);
	return { rows: rows.map((f) => ({ id: Number(f.id), category: f.category, name: f.original_name, size: Number(f.size), note: f.note || "", date: ymd(f.date_add) })) };
}
const closed = (req, category, action) => ["medical", "identity"].includes(category) && !db.can(req, action, db.PRIVATE);
async function addFile(req, id, tmp, f) {
	try {
		const e = await assertEmployee(req, id);
		const category = CATEGORIES.includes(f.category) ? f.category : "other";
		if (closed(req, category, "edit")) throw httpErr(403, "hr.e.forbidden");
		const [[n]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.f} WHERE id_employee = ?`, [e.id]);
		if (Number(n.n) >= MAX_FILES) throw httpErr(409, "hr.e.files_limit", { n: MAX_FILES });
		const ext = (path.extname(String(f.name || "")).toLowerCase().match(/^\.[a-z0-9]{1,8}$/) || [""])[0];
		const file = crypto.randomBytes(16).toString("hex") + ext;
		await fsp.rename(tmp, path.join(STORAGE, file));
		await pool.query(`INSERT INTO ${T.f} SET ?, date_add = NOW()`, [{ id_employee: e.id, category, file, original_name: String(f.name || "file").slice(0, 255), size: Number(f.size) || 0, note: text(f.note, 500), id_user: userId(req) }]);
		return {};
	} catch (e) {
		await fsp.unlink(tmp).catch(() => {});
		throw e;
	}
}
async function fileRow(req, id, fid, action) {
	const e = await assertEmployee(req, id);
	const [[f]] = await pool.query(`SELECT * FROM ${T.f} WHERE id = ? AND id_employee = ?`, [Number(fid), e.id]);
	if (!f || !SAFE_NAME.test(f.file)) throw httpErr(404, "hr.e.not_found");
	if (closed(req, f.category, action)) throw httpErr(403, "hr.e.forbidden");
	return f;
}
async function streamFile(req, id, fid, res) {
	const f = await fileRow(req, id, fid, "view");
	const p = path.join(STORAGE, f.file);
	const st = await fsp.stat(p).catch(() => {
		throw httpErr(404, "hr.e.not_found");
	});
	const name = encodeURIComponent(f.original_name);
	res.setHeader("Content-Type", "application/octet-stream");
	res.setHeader("Content-Length", st.size);
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Cache-Control", "private, no-store");
	res.setHeader("Content-Disposition", `attachment; filename="${name}"; filename*=UTF-8''${name}`);
	await pipeline(fs.createReadStream(p), res);
}
async function removeFile(req, id, fid) {
	const f = await fileRow(req, id, fid, "delete");
	await pool.query(`DELETE FROM ${T.f} WHERE id = ?`, [f.id]);
	await fsp.unlink(path.join(STORAGE, f.file)).catch(() => {});
	return files(req, id);
}

module.exports = { KINDS, CATEGORIES, TMP, MAX_SIZE, ensureDirs, assertEmployee, list, stats, get, save, saveEmployment, remove, files, addFile, streamFile, removeFile };
