"use strict";

/**
 * Облікові дані контрагента (розділ 7.1 специфікації обліку).
 *
 *   <prefix>clients_tax_status     — податковий статус з датами: платник ПДВ (так / ні) і номер платника ПДВ,
 *                                    податковий режим (коди з пакета країни, напр. UA: загальна, єдиний податок 1–4 груп),
 *                                    країна податкового резидентства, джерело і дата перевірки, примітка.
 *                                    Документи беруть статус на дату операції (statusAt): напр. податкова накладна
 *                                    покупцю, який на дату продажу не був платником ПДВ, складається на неплатника.
 *   <prefix>clients_bank_accounts  — банківські рахунки контрагента: номер (IBAN), банк, код банку, валюта, основний, активний.
 *                                    Однаковий IBAN в іншого контрагента — кандидат у дублікати (Клієнти → Дублікати).
 *
 *   <prefix>clients_roles          — ролі контрагента в обліку: покупець, постачальник, перевізник, підрядник, орендодавець,
 *                                    орендар, агент (комісіонер), принципал (комітент). Роль "постачальник" ставиться
 *                                    автоматично, коли картку постачальника каталогу пов'язано з контрагентом
 *                                    (products_suppliers.id_client): один контрагент — і покупець, і постачальник.
 *   <prefix>clients_risk_flags     — ризикові ознаки як індикатор для людини (без автоматичних висновків): код ознаки,
 *                                    рівень, з якої дати, примітка, хто додав; зняття ознаки зберігає історію (resolved_at).
 *
 * Пакет країни реєструє податкові режими своєї країни: registerTaxRegimes(country, [{ code, names: { en, uk, … } }])
 * і власні ризикові ознаки: registerRiskFlags(country, [{ code, names }]) (напр. UA — ризиковий платник за СМКОР).
 * Поле "Платник ПДВ" комерційних умов клієнта (clients_commercial.vat_payer) — значення статусу на сьогодні.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const T = {
	ts: `\`${P}clients_tax_status\``,
	ba: `\`${P}clients_bank_accounts\``,
	cl: `\`${P}clients\``,
	com: `\`${P}clients_commercial\``,
	ro: `\`${P}clients_roles\``,
	rf: `\`${P}clients_risk_flags\``,
	sup: `\`${P}products_suppliers\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars, params: vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const SOURCES = ["manual", "registry", "document", "import"];
const MAX_ROWS = 100;

/* ═══ Податкові режими пакетів країн ═══ */
const REGIMES = new Map(); // country → [{ code, names }]
function registerTaxRegimes(country, list) {
	const c = String(country || "").toUpperCase();
	if (!/^[A-Z]{2}$/.test(c) || !Array.isArray(list)) throw new Error("clients.registerTaxRegimes: country, list");
	for (const r of list) if (!/^[a-z][a-z0-9_]{0,31}$/.test(String(r.code || "")) || !r.names || !r.names.en) throw new Error("clients.registerTaxRegimes: { code, names.en }");
	REGIMES.set(c, list.map((r) => ({ code: r.code, names: r.names })));
}
/** Режими для вибору: { country: [{ code, name }] } мовою lang */
function regimes(lang) {
	const out = {};
	for (const [c, list] of REGIMES) out[c] = list.map((r) => ({ code: r.code, name: r.names[lang] || r.names.en }));
	return out;
}

/* ═══ Податковий статус ═══ */
function statusRow(r) {
	return {
		id: Number(r.id),
		date_from: ymd(r.date_from),
		date_to: ymd(r.date_to),
		vat_payer: !!r.vat_payer,
		vat_number: r.vat_number || "",
		regime: r.regime || "",
		tax_country: r.tax_country || "",
		source: r.source,
		date_checked: ymd(r.date_checked),
		note: r.note || "",
	};
}
async function statuses(idClient) {
	const [rows] = await pool.query(`SELECT * FROM ${T.ts} WHERE id_client = ? ORDER BY date_from IS NULL, date_from DESC, id DESC`, [Number(idClient)]);
	return rows.map(statusRow);
}

/**
 * Статус контрагента на дату: { vat_payer, vat_number, regime, tax_country, date_checked, source } або null (статус не
 * вказано — документи діють як раніше, напр. за наявністю номера платника ПДВ у реквізитах).
 */
async function statusAt(idClient, date) {
	if (!Number(idClient)) return null;
	const d = isDate(date) ? date : new Date().toISOString().slice(0, 10);
	const [[r]] = await pool.query(
		`SELECT * FROM ${T.ts} WHERE id_client = ? AND (date_from IS NULL OR date_from <= ?) AND (date_to IS NULL OR date_to >= ?) ORDER BY date_from IS NULL, date_from DESC, id DESC LIMIT 1`,
		[Number(idClient), d, d]
	);
	return r ? statusRow(r) : null;
}

/** Перевірити рядки статусу: дати, без перетину періодів, режим з довідника країни (якщо пакет його має) */
function cleanStatuses(list, clientCountry) {
	const out = [];
	for (const s of (Array.isArray(list) ? list : []).slice(0, MAX_ROWS)) {
		const r = {
			date_from: isDate(s.date_from) ? s.date_from : null,
			date_to: isDate(s.date_to) ? s.date_to : null,
			vat_payer: s.vat_payer === true || s.vat_payer === 1 || s.vat_payer === "1" ? 1 : 0,
			vat_number: String(s.vat_number || "").replace(/\s+/g, "").toUpperCase().slice(0, 32) || null,
			regime: String(s.regime || "").trim().slice(0, 32) || null,
			tax_country: /^[A-Za-z]{2}$/.test(String(s.tax_country || "")) ? String(s.tax_country).toUpperCase() : null,
			source: SOURCES.includes(s.source) ? s.source : "manual",
			date_checked: isDate(s.date_checked) ? s.date_checked : null,
			note: String(s.note || "").trim().slice(0, 500) || null,
		};
		if (r.date_from && r.date_to && r.date_to < r.date_from) throw httpErr(400, "clients.tax.e.dates");
		if (r.vat_payer && !r.vat_number) throw httpErr(400, "clients.tax.e.vat_number");
		const country = r.tax_country || clientCountry;
		if (r.regime && country && REGIMES.has(country) && !REGIMES.get(country).some((x) => x.code === r.regime)) throw httpErr(400, "clients.tax.e.regime", { code: r.regime });
		out.push(r);
	}
	const lo = (x) => x.date_from || "0000-00-00";
	const hi = (x) => x.date_to || "9999-12-31";
	for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) if (lo(out[i]) <= hi(out[j]) && lo(out[j]) <= hi(out[i])) throw httpErr(400, "clients.tax.e.overlap");
	return out;
}

/** Замінити статуси контрагента; оновлює ознаку "Платник ПДВ" комерційних умов значенням на сьогодні */
async function saveStatuses(idClient, list, idUser) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[c]] = await conn.query(`SELECT id, country FROM ${T.cl} WHERE id = ? AND deleted_at IS NULL AND id_merged_into IS NULL FOR UPDATE`, [Number(idClient)]);
		if (!c) throw httpErr(404, "clients.errors.client_not_found");
		const rows = cleanStatuses(list, c.country ? String(c.country).toUpperCase() : null);
		await conn.query(`DELETE FROM ${T.ts} WHERE id_client = ?`, [c.id]);
		if (rows.length)
			await conn.query(`INSERT INTO ${T.ts} (id_client, date_from, date_to, vat_payer, vat_number, regime, tax_country, source, date_checked, note, id_user, date_add, date_edit) VALUES ?`, [
				rows.map((r) => [c.id, r.date_from, r.date_to, r.vat_payer, r.vat_number, r.regime, r.tax_country, r.source, r.date_checked, r.note, idUser || null, new Date(), new Date()]),
			]);
		const today = new Date().toISOString().slice(0, 10);
		const now = rows.find((r) => (r.date_from || "0000-00-00") <= today && (r.date_to || "9999-12-31") >= today);
		if (now)
			await conn.query(`INSERT INTO ${T.com} (id_client, vat_payer, date_edit) VALUES (?, ?, NOW()) ON DUPLICATE KEY UPDATE vat_payer = VALUES(vat_payer), date_edit = NOW()`, [c.id, now.vat_payer]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { rows: await statuses(idClient) };
}

/** Контрагенти, статус яких не перевірявся days днів (або не вказаний) серед переданих id — для контролю ризиків */
async function stale(ids, days, date) {
	const list = [...new Set((ids || []).map(Number).filter(Boolean))];
	if (!list.length) return [];
	const d = isDate(date) ? date : new Date().toISOString().slice(0, 10);
	const [rows] = await pool.query(
		`SELECT c.id, c.display_name, s.date_checked FROM ${T.cl} c
		   LEFT JOIN ${T.ts} s ON s.id_client = c.id AND (s.date_from IS NULL OR s.date_from <= ?) AND (s.date_to IS NULL OR s.date_to >= ?)
		  WHERE c.id IN (?) AND (s.id IS NULL OR s.date_checked IS NULL OR s.date_checked < DATE_SUB(?, INTERVAL ? DAY))`,
		[d, d, list, d, Number(days) || 90]
	);
	return rows.map((r) => ({ id: Number(r.id), name: r.display_name, date_checked: ymd(r.date_checked) }));
}

/* ═══ Банківські рахунки ═══ */
const normIban = (v) => String(v || "").replace(/\s+/g, "").toUpperCase();
/** Контрольна сума IBAN (ISO 13616, mod 97) — для номерів, що мають вигляд IBAN */
function ibanValid(v) {
	const s = normIban(v);
	if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
	const r = s.slice(4) + s.slice(0, 4);
	let m = 0;
	for (const ch of r) {
		const n = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
		for (const d of n) m = (m * 10 + Number(d)) % 97;
	}
	return m === 1;
}
async function banks(idClient) {
	const [rows] = await pool.query(`SELECT * FROM ${T.ba} WHERE id_client = ? ORDER BY is_default DESC, active DESC, id`, [Number(idClient)]);
	return rows.map((r) => ({ id: Number(r.id), account_number: r.account_number, bank_name: r.bank_name || "", bank_code: r.bank_code || "", currency: r.currency || "", is_default: !!r.is_default, active: !!r.active, note: r.note || "" }));
}

/**
 * Замінити рахунки контрагента. Номер у форматі IBAN перевіряється контрольною сумою; основний — один на валюту.
 * Повертає { rows, duplicates: [{ id_client, display_name, account_number }] } — інші контрагенти з тим самим номером
 * (вони потрапляють у кандидати дублікатів).
 */
async function saveBanks(idClient, list) {
	const clean = [];
	for (const a of (Array.isArray(list) ? list : []).slice(0, 50)) {
		const num = normIban(a.account_number);
		if (!num) continue;
		if (num.length > 64) throw httpErr(400, "clients.tax.e.account", { value: num.slice(0, 20) });
		if (/^[A-Z]{2}\d{2}/.test(num) && num.length >= 15 && !ibanValid(num)) throw httpErr(400, "clients.tax.e.iban", { value: num });
		if (clean.some((x) => x.account_number === num)) throw httpErr(400, "clients.tax.e.account_dup", { value: num });
		clean.push({
			id: Number(a.id) || 0,
			account_number: num,
			bank_name: String(a.bank_name || "").trim().slice(0, 255) || null,
			bank_code: String(a.bank_code || "").replace(/\s+/g, "").toUpperCase().slice(0, 32) || null,
			currency: /^[A-Za-z]{3}$/.test(String(a.currency || "")) ? String(a.currency).toUpperCase() : null,
			is_default: a.is_default ? 1 : 0,
			active: a.active === false || a.active === 0 || a.active === "0" ? 0 : 1,
			note: String(a.note || "").trim().slice(0, 255) || null,
		});
	}
	const seen = new Set();
	for (const a of clean) {
		const k = a.currency || "";
		if (!a.is_default) continue;
		if (seen.has(k)) a.is_default = 0;
		else seen.add(k);
	}
	const conn = await pool.getConnection();
	let duplicates = [];
	try {
		await conn.beginTransaction();
		const [[c]] = await conn.query(`SELECT id FROM ${T.cl} WHERE id = ? AND deleted_at IS NULL AND id_merged_into IS NULL FOR UPDATE`, [Number(idClient)]);
		if (!c) throw httpErr(404, "clients.errors.client_not_found");
		const keep = clean.filter((a) => a.id).map((a) => a.id);
		await conn.query(`DELETE FROM ${T.ba} WHERE id_client = ?${keep.length ? " AND id NOT IN (?)" : ""}`, keep.length ? [c.id, keep] : [c.id]);
		const cols = ["account_number", "bank_name", "bank_code", "currency", "is_default", "active", "note"];
		for (const a of clean) {
			if (a.id) {
				const [u] = await conn.query(`UPDATE ${T.ba} SET ${cols.map((k) => `${k} = ?`).join(", ")}, date_edit = NOW() WHERE id = ? AND id_client = ?`, [...cols.map((k) => a[k]), a.id, c.id]);
				if (u.affectedRows) continue;
			}
			await conn.query(`INSERT INTO ${T.ba} (id_client, ${cols.join(", ")}, date_add, date_edit) VALUES (?, ${cols.map(() => "?").join(", ")}, NOW(), NOW())`, [c.id, ...cols.map((k) => a[k])]);
		}
		if (clean.length) {
			[duplicates] = await conn.query(
				`SELECT DISTINCT b.id_client, cl.display_name, b.account_number FROM ${T.ba} b JOIN ${T.cl} cl ON cl.id = b.id_client
				  WHERE b.account_number IN (?) AND b.id_client <> ? AND cl.deleted_at IS NULL AND cl.id_merged_into IS NULL LIMIT 20`,
				[clean.map((a) => a.account_number), c.id]
			);
			if (duplicates.length) await require("./matcher").saveCandidates(conn, c.id, duplicates.map((d) => ({ id_client: Number(d.id_client), score: 80, reasons: ["same_iban"] })));
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { rows: await banks(idClient), duplicates: duplicates.map((d) => ({ id_client: Number(d.id_client), display_name: d.display_name, account_number: d.account_number })) };
}

/* ═══ Ролі контрагента ═══ */
const ROLES = ["customer", "supplier", "carrier", "contractor", "landlord", "tenant", "agent", "principal"];
async function roles(idClient, conn) {
	const [rows] = await (conn || pool).query(`SELECT role FROM ${T.ro} WHERE id_client = ?`, [Number(idClient)]);
	return ROLES.filter((r) => rows.some((x) => x.role === r));
}
function cleanRoles(list) {
	return ROLES.filter((r) => (Array.isArray(list) ? list : []).includes(r));
}
/** Замінити ролі; "постачальник" лишається, поки з контрагентом пов'язана картка постачальника каталогу */
async function saveRoles(idClient, list) {
	const want = cleanRoles(list);
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[c]] = await conn.query(`SELECT id FROM ${T.cl} WHERE id = ? AND deleted_at IS NULL AND id_merged_into IS NULL FOR UPDATE`, [Number(idClient)]);
		if (!c) throw httpErr(404, "clients.errors.client_not_found");
		const [[linked]] = await conn.query(`SELECT COUNT(*) AS n FROM ${T.sup} WHERE id_client = ? AND deleted_at IS NULL`, [c.id]);
		if (Number(linked.n) && !want.includes("supplier")) want.push("supplier");
		await conn.query(`DELETE FROM ${T.ro} WHERE id_client = ?${want.length ? " AND role NOT IN (?)" : ""}`, want.length ? [c.id, want] : [c.id]);
		if (want.length) await conn.query(`INSERT IGNORE INTO ${T.ro} (id_client, role, date_add) VALUES ?`, [want.map((r) => [c.id, r, new Date()])]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { roles: await roles(idClient) };
}
/** Додати роль (напр. "supplier" під час зв'язку з карткою постачальника); conn — у транзакції викликача */
async function addRole(conn, idClient, role) {
	if (!ROLES.includes(role) || !Number(idClient)) return;
	await (conn || pool).query(`INSERT IGNORE INTO ${T.ro} (id_client, role, date_add) VALUES (?, ?, NOW())`, [Number(idClient), role]);
}
/** Картки постачальників каталогу, пов'язані з контрагентом */
async function suppliersOf(idClient) {
	const [rows] = await pool.query(`SELECT id, code, name, status FROM ${T.sup} WHERE id_client = ? AND deleted_at IS NULL ORDER BY name`, [Number(idClient)]);
	return rows.map((r) => ({ id: Number(r.id), code: r.code || "", name: r.name, status: !!r.status }));
}

/* ═══ Ризикові ознаки ═══ */
const RISK_CODES = ["new_company", "vat_cancelled", "tax_debt", "sanctions", "court_cases", "mass_address", "bad_payment", "other"];
const RISK_LEVELS = ["info", "warning", "danger"];
const PACK_RISKS = new Map(); // country → [{ code, names }]
function registerRiskFlags(country, list) {
	const c = String(country || "").toUpperCase();
	if (!/^[A-Z]{2}$/.test(c) || !Array.isArray(list)) throw new Error("clients.registerRiskFlags: country, list");
	for (const r of list) if (!/^[a-z][a-z0-9_]{0,31}$/.test(String(r.code || "")) || RISK_CODES.includes(r.code) || !r.names || !r.names.en) throw new Error("clients.registerRiskFlags: { code, names.en }");
	PACK_RISKS.set(c, list.map((r) => ({ code: r.code, names: r.names })));
}
/** Ознаки пакетів для вибору: [{ code, name, country }] мовою lang (назви ядра — у локалях clients.tax.risk.*) */
function packRisks(lang) {
	const out = [];
	for (const [country, list] of PACK_RISKS) for (const r of list) out.push({ code: r.code, name: r.names[lang] || r.names.en, country });
	return out;
}
const riskKnown = (code) => RISK_CODES.includes(code) || [...PACK_RISKS.values()].some((l) => l.some((r) => r.code === code));
function flagRow(r) {
	return {
		id: Number(r.id),
		code: r.code,
		level: r.level,
		date_from: ymd(r.date_from),
		note: r.note || "",
		source: r.source,
		active: !r.resolved_at,
		resolved_at: r.resolved_at ? ymd(r.resolved_at) : null,
		date_add: ymd(r.date_add),
	};
}
async function flags(idClient) {
	const [rows] = await pool.query(`SELECT * FROM ${T.rf} WHERE id_client = ? ORDER BY resolved_at IS NOT NULL, FIELD(level, 'danger', 'warning', 'info'), id DESC`, [Number(idClient)]);
	return rows.map(flagRow);
}
function cleanFlags(list) {
	const out = [];
	for (const f of (Array.isArray(list) ? list : []).slice(0, MAX_ROWS)) {
		const code = String(f.code || "").trim();
		if (!riskKnown(code)) throw httpErr(400, "clients.tax.e.risk_code", { code: code.slice(0, 32) });
		const note = String(f.note || "").trim().slice(0, 500) || null;
		if (code === "other" && !note) throw httpErr(400, "clients.tax.e.risk_note");
		out.push({
			id: Number(f.id) || 0,
			code,
			level: RISK_LEVELS.includes(f.level) ? f.level : "warning",
			date_from: isDate(f.date_from) ? f.date_from : null,
			note,
			source: SOURCES.includes(f.source) ? f.source : "manual",
			active: !(f.active === false || f.active === 0 || f.active === "0"),
		});
	}
	const seen = new Set();
	for (const f of out) {
		if (!f.active) continue;
		if (seen.has(f.code)) throw httpErr(400, "clients.tax.e.risk_dup", { code: f.code });
		seen.add(f.code);
	}
	return out;
}
/** Зберегти ознаки: нові додаються, зняті (active = false) отримують дату зняття, прибрані з переліку видаляються */
async function saveFlags(idClient, list, idUser) {
	const clean = cleanFlags(list);
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[c]] = await conn.query(`SELECT id FROM ${T.cl} WHERE id = ? AND deleted_at IS NULL AND id_merged_into IS NULL FOR UPDATE`, [Number(idClient)]);
		if (!c) throw httpErr(404, "clients.errors.client_not_found");
		const keep = clean.filter((f) => f.id).map((f) => f.id);
		await conn.query(`DELETE FROM ${T.rf} WHERE id_client = ?${keep.length ? " AND id NOT IN (?)" : ""}`, keep.length ? [c.id, keep] : [c.id]);
		for (const f of clean) {
			if (f.id) {
				const [u] = await conn.query(
					`UPDATE ${T.rf} SET code = ?, level = ?, date_from = ?, note = ?, source = ?,
					        resolved_at = IF(?, NULL, COALESCE(resolved_at, NOW())), id_user_resolved = IF(?, NULL, COALESCE(id_user_resolved, ?)), date_edit = NOW()
					  WHERE id = ? AND id_client = ?`,
					[f.code, f.level, f.date_from, f.note, f.source, f.active ? 1 : 0, f.active ? 1 : 0, idUser || null, f.id, c.id]
				);
				if (u.affectedRows) continue;
			}
			await conn.query(
				`INSERT INTO ${T.rf} (id_client, code, level, date_from, note, source, id_user, resolved_at, id_user_resolved, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
				[c.id, f.code, f.level, f.date_from, f.note, f.source, idUser || null, f.active ? null : new Date(), f.active ? null : idUser || null]
			);
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { rows: await flags(idClient) };
}
/** Діючі ознаки рівнів levels серед переданих контрагентів — для контролю ризиків і попереджень у документах */
async function activeFlags(ids, levels) {
	const list = [...new Set((ids || []).map(Number).filter(Boolean))];
	if (!list.length) return [];
	const lv = (levels || RISK_LEVELS).filter((l) => RISK_LEVELS.includes(l));
	const [rows] = await pool.query(
		`SELECT f.id_client, c.display_name, f.code, f.level FROM ${T.rf} f JOIN ${T.cl} c ON c.id = f.id_client
		  WHERE f.id_client IN (?) AND f.resolved_at IS NULL AND f.level IN (?) ORDER BY FIELD(f.level, 'danger', 'warning', 'info')`,
		[list, lv]
	);
	return rows.map((r) => ({ id: Number(r.id_client), name: r.display_name, code: r.code, level: r.level }));
}

module.exports = {
	SOURCES,
	ROLES,
	RISK_CODES,
	RISK_LEVELS,
	registerTaxRegimes,
	regimes,
	statuses,
	statusAt,
	saveStatuses,
	cleanStatuses,
	stale,
	banks,
	saveBanks,
	ibanValid,
	roles,
	saveRoles,
	addRole,
	suppliersOf,
	registerRiskFlags,
	packRisks,
	flags,
	saveFlags,
	cleanFlags,
	activeFlags,
	_test: { cleanStatuses, cleanRoles, cleanFlags },
};
