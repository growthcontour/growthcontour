"use strict";

/**
 * Податковий рушій (етап L6 облікового ядра). Ядро не знає жодної країни: податки, ставки й правила ставлять пакети
 * країн (install) або користувач.
 *
 *   <prefix>tax_taxes          — податок: code, країна, вид (indirect / withholding / direct / other), база (ціна без / з
 *                                податком), подія (invoice / shipment / payment / first_event), округлення (line / document,
 *                                знаків, режим), чи відшкодовується вхідний, рахунки для проводок (коди)
 *   <prefix>tax_rates          — ставка податку: code, вид (percent / fixed / formula / zero / exempt / out_of_scope), значення:
 *                                param_code (нормативний параметр з датами, L1) або value, formula (helpers/formula)
 *   <prefix>tax_groups         — група ставок (податкова категорія): одна або кілька ставок, compound — податок на податок
 *   <prefix>tax_groups_items
 *   <prefix>tax_rules          — визначення групи: напрям (sale / purchase), організація, податковий клас товару, країна
 *                                контрагента ('' — будь-яка, '=' — та сама, що в організації, '!' — інша, ISO), вид
 *                                контрагента (business / person), дати, пріоритет → група, reverse charge
 *   <prefix>tax_profiles       — реєстрація організації платником податку: номер, дати, звітний період; без діючого профілю
 *                                податок не нараховується
 *   <prefix>tax_register       — податковий регістр: рядки вихідного / вхідного податку за документами (база, сума, ставка,
 *                                дата податкової події, звітний період, контрагент, reverse charge, правило)
 *
 * Для модулів і пакетів:
 *   await tax.calculate({ id_organization, direction, date, currency, prices_include_tax, party: { country, kind },
 *     lines: [{ key, amount, qty, tax_class }] })  → { lines: [{ key, base, taxes: [...], tax, gross }], totals, by_rate }
 *   tax.registerDeterminer(async (ctx) → { id_group, reverse_charge } | null)  — правила пакета країни перед правилами ядра
 *   await tax.record(sourceType, sourceId, [{ ref, id_organization, direction, date, party, currency, k, calc }])
 *   await tax.install(package, { taxes, groups, rules })
 *
 * Право accounting.taxes: view; add / edit — довідники, профілі, правила; delete — видалення.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");
const formula = require("../../helpers/formula");

const P = config.get("configDatabase").prefix;
const T = {
	tx: `\`${P}tax_taxes\``,
	rt: `\`${P}tax_rates\``,
	gr: `\`${P}tax_groups\``,
	gi: `\`${P}tax_groups_items\``,
	ru: `\`${P}tax_rules\``,
	pr: `\`${P}tax_profiles\``,
	rg: `\`${P}tax_register\``,
	org: `\`${P}organizations\``,
	tc: `\`${P}products_tax_classes\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const D = money.D;
const CODE_RE = /^[A-Z][A-Z0-9_]{0,31}$/;
const KINDS = ["indirect", "withholding", "direct", "other"];
const EVENTS = ["invoice", "shipment", "payment", "first_event"];
const RATE_KINDS = ["percent", "fixed", "formula", "zero", "exempt", "out_of_scope"];
const ROUNDING = ["line", "document"];
const DIRECTIONS = ["sale", "purchase"];

/* ═══ Права ═══ */
const PAGE = "accounting.taxes";
const PAGE_NAMES = { en: "Taxes", uk: "Податки", de: "Steuern", es: "Impuestos", fr: "Taxes", it: "Imposte", pl: "Podatki", nl: "Belastingen", pt: "Impostos", ja: "税金", ko: "세금", zh: "税费" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./params").ready();
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 7)`, [PAGE, parent ? parent.id : null]);
			[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
			await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
			try {
				require("../authorization/authorization").invalidatePermissions();
			} catch {}
		})().catch((e) => {
			pageReady = null;
			throw e;
		});
	return pageReady;
}

const parseJson = (v) => {
	if (!v) return null;
	if (typeof v === "object") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		return null;
	}
};
const nameOf = (r, lang) => {
	const n = parseJson(r.names);
	return (n && (n[lang] || n.en)) || r.name;
};

/* ═══ Довідники ═══ */
async function catalog(lang = "en") {
	await ready();
	const [taxes] = await pool.query(`SELECT * FROM ${T.tx} ORDER BY country, code`);
	const [rates] = await pool.query(`SELECT * FROM ${T.rt} ORDER BY id_tax, sort_order, code`);
	const [groups] = await pool.query(`SELECT * FROM ${T.gr} ORDER BY country, code`);
	const [items] = await pool.query(`SELECT * FROM ${T.gi} ORDER BY id_group, sort_order`);
	const [classes] = await pool.query(`SELECT c.id, c.code, c.rate, COALESCE(d.name, c.code) AS name FROM ${T.tc} c LEFT JOIN \`${P}products_tax_classes_description\` d ON d.id_tax_class = c.id AND d.id_lang = (SELECT id FROM \`${P}languages\` WHERE iso = ? LIMIT 1) ORDER BY c.sort_order, c.code`, [lang]).catch(() => [[]]);
	return {
		taxes: taxes.map((t) => ({
			id: Number(t.id),
			code: t.code,
			country: t.country || "",
			name: nameOf(t, lang),
			kind: t.kind,
			base_rule: t.base_rule,
			event_rule: t.event_rule,
			rounding: t.rounding,
			round_dp: t.round_dp == null ? null : Number(t.round_dp),
			round_mode: t.round_mode,
			recoverable: !!t.recoverable,
			account_output: t.account_output || "",
			account_input: t.account_input || "",
			active: !!t.active,
			package: t.package || null,
		})),
		rates: rates.map((r) => ({ id: Number(r.id), id_tax: Number(r.id_tax), code: r.code, name: nameOf(r, lang), kind: r.kind, param_code: r.param_code || "", value: r.value == null ? "" : String(r.value), formula: r.formula || "", active: !!r.active, package: r.package || null })),
		groups: groups.map((g) => ({ id: Number(g.id), code: g.code, country: g.country || "", name: nameOf(g, lang), active: !!g.active, package: g.package || null, items: items.filter((i) => Number(i.id_group) === Number(g.id)).map((i) => ({ id_rate: Number(i.id_rate), compound: !!i.compound })) })),
		classes: classes.map((c) => ({ id: Number(c.id), code: c.code, name: c.name, rate: String(c.rate) })),
	};
}

async function saveTax(id, b, lang = "en") {
	await ready();
	const code = String(b.code || "").trim().toUpperCase();
	if (!CODE_RE.test(code)) throw httpErr(400, "taxes.e.code");
	const country = String(b.country || "").trim().toUpperCase();
	if (country && !/^[A-Z]{2}$/.test(country)) throw httpErr(400, "taxes.e.country");
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "taxes.e.name");
	const row = {
		code,
		country,
		kind: KINDS.includes(b.kind) ? b.kind : "indirect",
		base_rule: b.base_rule === "gross" ? "gross" : "net",
		event_rule: EVENTS.includes(b.event_rule) ? b.event_rule : "invoice",
		rounding: ROUNDING.includes(b.rounding) ? b.rounding : "line",
		round_dp: b.round_dp === "" || b.round_dp == null ? null : Math.max(0, Math.min(6, parseInt(b.round_dp, 10) || 0)),
		round_mode: money.MODES.includes(b.round_mode) ? b.round_mode : "half_up",
		recoverable: b.recoverable === false ? 0 : 1,
		account_output: String(b.account_output || "").trim().slice(0, 16) || null,
		account_input: String(b.account_input || "").trim().slice(0, 16) || null,
		active: b.active === false ? 0 : 1,
	};
	const [[dup]] = await pool.query(`SELECT id FROM ${T.tx} WHERE code = ? AND country = ? AND id <> ?`, [code, country, Number(id) || 0]);
	if (dup) throw httpErr(409, "taxes.e.duplicate");
	if (id) {
		const [[cur]] = await pool.query(`SELECT * FROM ${T.tx} WHERE id = ?`, [Number(id)]);
		if (!cur) throw httpErr(404, "taxes.e.not_found");
		if (cur.package && (cur.code !== code || (cur.country || "") !== country)) throw httpErr(400, "taxes.e.package");
		if (cur.package) {
			const n = parseJson(cur.names) || {};
			n[lang] = name;
			row.names = JSON.stringify(n);
		} else row.name = name;
		await pool.query(`UPDATE ${T.tx} SET ?, date_edit = NOW() WHERE id = ?`, [row, cur.id]);
		return { id: Number(cur.id) };
	}
	const [r] = await pool.query(`INSERT INTO ${T.tx} SET ?, name = ?, date_add = NOW(), date_edit = NOW()`, [row, name]);
	return { id: Number(r.insertId) };
}

async function saveRate(id, b, lang = "en") {
	const [[tx]] = await pool.query(`SELECT id FROM ${T.tx} WHERE id = ?`, [Number(b.id_tax)]);
	if (!tx) throw httpErr(400, "taxes.e.tax");
	const code = String(b.code || "").trim().toUpperCase();
	if (!CODE_RE.test(code)) throw httpErr(400, "taxes.e.code");
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "taxes.e.name");
	const kind = RATE_KINDS.includes(b.kind) ? b.kind : "percent";
	const row = { id_tax: tx.id, code, kind, param_code: null, value: null, formula: null, active: b.active === false ? 0 : 1, sort_order: parseInt(b.sort_order, 10) || 0 };
	if (kind === "percent" || kind === "fixed") {
		const pc = String(b.param_code || "").trim().toUpperCase();
		const v = String(b.value == null ? "" : b.value).trim().replace(",", ".");
		if (pc) row.param_code = pc;
		else if (money.isNumeric(v)) row.value = D(v).toString();
		else throw httpErr(400, "taxes.e.rate_value");
	}
	if (kind === "formula") {
		const f = String(b.formula || "").trim();
		try {
			formula.compile(f);
		} catch (e) {
			throw httpErr(400, "taxes.e.formula", { message: e.message });
		}
		row.formula = f;
	}
	const [[dup]] = await pool.query(`SELECT id FROM ${T.rt} WHERE id_tax = ? AND code = ? AND id <> ?`, [tx.id, code, Number(id) || 0]);
	if (dup) throw httpErr(409, "taxes.e.duplicate");
	if (id) {
		const [[cur]] = await pool.query(`SELECT * FROM ${T.rt} WHERE id = ?`, [Number(id)]);
		if (!cur) throw httpErr(404, "taxes.e.not_found");
		if (cur.package) {
			const n = parseJson(cur.names) || {};
			n[lang] = name;
			row.names = JSON.stringify(n);
		} else row.name = name;
		await pool.query(`UPDATE ${T.rt} SET ? WHERE id = ?`, [row, cur.id]);
		return { id: Number(cur.id) };
	}
	const [r] = await pool.query(`INSERT INTO ${T.rt} SET ?, name = ?`, [row, name]);
	return { id: Number(r.insertId) };
}

async function saveGroup(id, b, lang = "en") {
	const code = String(b.code || "").trim().toUpperCase();
	if (!CODE_RE.test(code)) throw httpErr(400, "taxes.e.code");
	const country = String(b.country || "").trim().toUpperCase();
	if (country && !/^[A-Z]{2}$/.test(country)) throw httpErr(400, "taxes.e.country");
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "taxes.e.name");
	const items = Array.isArray(b.items) ? b.items.filter((i) => Number(i.id_rate)) : [];
	if (items.length) {
		const [ok] = await pool.query(`SELECT id FROM ${T.rt} WHERE id IN (?)`, [items.map((i) => Number(i.id_rate))]);
		if (ok.length !== new Set(items.map((i) => Number(i.id_rate))).size) throw httpErr(400, "taxes.e.rate");
	}
	const [[dup]] = await pool.query(`SELECT id FROM ${T.gr} WHERE code = ? AND country = ? AND id <> ?`, [code, country, Number(id) || 0]);
	if (dup) throw httpErr(409, "taxes.e.duplicate");
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		if (id) {
			const [[cur]] = await conn.query(`SELECT * FROM ${T.gr} WHERE id = ?`, [Number(id)]);
			if (!cur) throw httpErr(404, "taxes.e.not_found");
			const row = { code, country, active: b.active === false ? 0 : 1 };
			if (cur.package) {
				const n = parseJson(cur.names) || {};
				n[lang] = name;
				row.names = JSON.stringify(n);
			} else row.name = name;
			await conn.query(`UPDATE ${T.gr} SET ? WHERE id = ?`, [row, cur.id]);
		} else {
			const [r] = await conn.query(`INSERT INTO ${T.gr} (code, country, name, active) VALUES (?, ?, ?, ?)`, [code, country, name, b.active === false ? 0 : 1]);
			id = r.insertId;
		}
		await conn.query(`DELETE FROM ${T.gi} WHERE id_group = ?`, [Number(id)]);
		for (const [i, it] of items.entries()) await conn.query(`INSERT INTO ${T.gi} (id_group, id_rate, compound, sort_order) VALUES (?, ?, ?, ?)`, [Number(id), Number(it.id_rate), it.compound ? 1 : 0, i]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { id: Number(id) };
}

async function removeEntity(kind, id) {
	const table = { tax: T.tx, rate: T.rt, group: T.gr, rule: T.ru, profile: T.pr }[kind];
	if (!table) throw httpErr(400, "taxes.e.not_found");
	const [[r]] = await pool.query(`SELECT * FROM ${table} WHERE id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "taxes.e.not_found");
	if (r.package) throw httpErr(400, "taxes.e.package_delete");
	if (kind === "tax" || kind === "rate") {
		const [[used]] = await pool.query(`SELECT 1 AS x FROM ${T.rg} WHERE ${kind === "tax" ? "id_tax" : "id_rate"} = ? LIMIT 1`, [r.id]);
		if (used) throw httpErr(400, "taxes.e.used");
	}
	await pool.query(`DELETE FROM ${table} WHERE id = ?`, [r.id]);
	return {};
}

/* ═══ Правила визначення ═══ */
async function rules(lang = "en") {
	const [rows] = await pool.query(
		`SELECT r.*, g.code AS group_code, g.name AS group_name, g.names AS group_names, o.name_short AS organization FROM ${T.ru} r JOIN ${T.gr} g ON g.id = r.id_group LEFT JOIN ${T.org} o ON o.id = r.id_organization ORDER BY r.priority, r.id`
	);
	return rows.map((r) => ({
		id: Number(r.id),
		direction: r.direction,
		id_organization: r.id_organization ? Number(r.id_organization) : null,
		organization: r.organization || null,
		tax_class: r.tax_class || "",
		party_country: r.party_country || "",
		party_kind: r.party_kind,
		date_from: ymd(r.date_from),
		date_to: ymd(r.date_to),
		priority: Number(r.priority),
		id_group: Number(r.id_group),
		group: nameOf({ name: r.group_name, names: r.group_names }, lang) || r.group_code,
		reverse_charge: !!r.reverse_charge,
		active: !!r.active,
		note: r.note || "",
		package: r.package || null,
	}));
}
async function saveRule(id, b) {
	if (!DIRECTIONS.includes(b.direction)) throw httpErr(400, "taxes.e.direction");
	const [[g]] = await pool.query(`SELECT id FROM ${T.gr} WHERE id = ?`, [Number(b.id_group)]);
	if (!g) throw httpErr(400, "taxes.e.group");
	const pc = String(b.party_country || "").trim().toUpperCase();
	if (pc && !["=", "!"].includes(pc) && !/^[A-Z]{2}$/.test(pc)) throw httpErr(400, "taxes.e.country");
	if ((b.date_from && !isDate(b.date_from)) || (b.date_to && !isDate(b.date_to))) throw httpErr(400, "taxes.e.date");
	const row = {
		direction: b.direction,
		id_organization: Number(b.id_organization) || null,
		tax_class: String(b.tax_class || "").trim().slice(0, 32) || null,
		party_country: pc,
		party_kind: ["business", "person"].includes(b.party_kind) ? b.party_kind : "any",
		date_from: b.date_from || null,
		date_to: b.date_to || null,
		priority: parseInt(b.priority, 10) || 100,
		id_group: g.id,
		reverse_charge: b.reverse_charge ? 1 : 0,
		active: b.active === false ? 0 : 1,
		note: String(b.note || "").trim().slice(0, 500) || null,
	};
	if (id) {
		await pool.query(`UPDATE ${T.ru} SET ? WHERE id = ?`, [row, Number(id)]);
		return { id: Number(id) };
	}
	const [r] = await pool.query(`INSERT INTO ${T.ru} SET ?`, [row]);
	return { id: Number(r.insertId) };
}

/* ═══ Профілі ═══ */
async function profiles(idOrg) {
	const [rows] = await pool.query(
		`SELECT p.*, t.code AS tax_code, t.name AS tax_name, t.names AS tax_names, o.name_short AS organization FROM ${T.pr} p JOIN ${T.tx} t ON t.id = p.id_tax JOIN ${T.org} o ON o.id = p.id_organization
		  ${idOrg ? "WHERE p.id_organization = ?" : ""} ORDER BY o.name_short, t.code, p.date_from`,
		idOrg ? [Number(idOrg)] : []
	);
	return rows.map((p) => ({
		id: Number(p.id),
		id_organization: Number(p.id_organization),
		organization: p.organization,
		id_tax: Number(p.id_tax),
		tax: p.tax_code,
		registered: !!p.registered,
		reg_number: p.reg_number || "",
		date_from: ymd(p.date_from),
		date_to: ymd(p.date_to),
		period: p.period,
		note: p.note || "",
		benefits: linesOut(p.benefits, BENEFIT_COLS),
		budget_accounts: linesOut(p.budget_accounts, BUDGET_COLS),
		declarations: p.declarations || "",
		legal_source: p.legal_source || "",
		rule_version: p.rule_version || "",
		date_checked: ymd(p.date_checked),
		id_user_responsible: p.id_user_responsible ? Number(p.id_user_responsible) : null,
	}));
}
/*
 * Пільги і бюджетні рахунки профілю — рядки "поле | поле | …" (по одному на рядок) у формі, у базі — JSON:
 *   пільга: код | назва | підтвердний документ | діє з | діє до
 *   рахунок: призначення | рахунок (IBAN) | отримувач | код отримувача | код класифікації доходів
 */
const BENEFIT_COLS = ["code", "name", "document", "date_from", "date_to"];
const BUDGET_COLS = ["purpose", "account", "recipient", "recipient_code", "budget_code"];
function linesIn(text, cols, err) {
	const out = [];
	for (const raw of String(text || "").split(/\r?\n/).slice(0, 50)) {
		if (!raw.trim()) continue;
		const parts = raw.split("|").map((x) => x.trim());
		if (parts.length > cols.length) throw httpErr(400, err, { line: raw.slice(0, 60) });
		const o = {};
		cols.forEach((c, i) => (o[c] = String(parts[i] || "").slice(0, 255)));
		for (const c of ["date_from", "date_to"]) if (o[c] !== undefined && o[c] && !isDate(o[c])) throw httpErr(400, err, { line: raw.slice(0, 60) });
		out.push(o);
	}
	return out;
}
function linesOut(json, cols) {
	let list = json;
	if (typeof json === "string") {
		try {
			list = JSON.parse(json);
		} catch {
			list = [];
		}
	}
	return (Array.isArray(list) ? list : []).map((o) => cols.map((c) => o[c] || "").join(" | ").replace(/( \| )+$/, "")).join("\n");
}
async function saveProfile(req, id, b) {
	const idOrg = Number(b.id_organization);
	const a = req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null;
	if (a && !a.includes(idOrg)) throw httpErr(403, "taxes.e.forbidden");
	const [[o]] = await pool.query(`SELECT id FROM ${T.org} WHERE id = ?`, [idOrg]);
	if (!o) throw httpErr(400, "taxes.e.organization");
	const [[t]] = await pool.query(`SELECT id FROM ${T.tx} WHERE id = ?`, [Number(b.id_tax)]);
	if (!t) throw httpErr(400, "taxes.e.tax");
	if (!isDate(b.date_from) || (b.date_to && (!isDate(b.date_to) || b.date_to < b.date_from))) throw httpErr(400, "taxes.e.date");
	const [[overlap]] = await pool.query(
		`SELECT id FROM ${T.pr} WHERE id_organization = ? AND id_tax = ? AND id <> ? AND date_from <= ? AND (date_to IS NULL OR date_to >= ?)`,
		[idOrg, t.id, Number(id) || 0, b.date_to || "9999-12-31", b.date_from]
	);
	if (overlap) throw httpErr(409, "taxes.e.profile_overlap");
	const row = {
		id_organization: idOrg,
		id_tax: t.id,
		registered: b.registered === false ? 0 : 1,
		reg_number: String(b.reg_number || "").trim().slice(0, 64) || null,
		date_from: b.date_from,
		date_to: b.date_to || null,
		period: ["month", "quarter", "year"].includes(b.period) ? b.period : "month",
		note: String(b.note || "").trim().slice(0, 500) || null,
		benefits: JSON.stringify(linesIn(b.benefits, BENEFIT_COLS, "taxes.e.benefits")),
		budget_accounts: JSON.stringify(linesIn(b.budget_accounts, BUDGET_COLS, "taxes.e.budget_accounts")),
		declarations: String(b.declarations || "").trim().slice(0, 1000) || null,
		legal_source: String(b.legal_source || "").trim().slice(0, 500) || null,
		rule_version: String(b.rule_version || "").trim().slice(0, 64) || null,
		date_checked: isDate(b.date_checked) ? b.date_checked : null,
		id_user_responsible: null,
	};
	if (Number(b.id_user_responsible)) {
		const [[u]] = await pool.query(`SELECT id FROM \`${P}users\` WHERE id = ?`, [Number(b.id_user_responsible)]);
		if (!u) throw httpErr(400, "taxes.e.user");
		row.id_user_responsible = Number(u.id);
	}
	if (id) await pool.query(`UPDATE ${T.pr} SET ?, date_edit = NOW() WHERE id = ?`, [row, Number(id)]);
	else id = (await pool.query(`INSERT INTO ${T.pr} SET ?, date_add = NOW(), date_edit = NOW()`, [row]))[0].insertId;
	return { id: Number(id) };
}

/* ═══ Розрахунок ═══ */
const DETERMINERS = [];
const registerDeterminer = (fn) => DETERMINERS.push(fn);

async function orgInfo(idOrg) {
	const [[o]] = await pool.query(`SELECT id, country, base_currency FROM ${T.org} WHERE id = ?`, [Number(idOrg) || 0]);
	return o || null;
}
/** Група податків для рядка */
async function determine(ctx) {
	for (const fn of DETERMINERS) {
		const r = await fn(ctx);
		if (r && r.id_group) return r;
	}
	const [rows] = await pool.query(
		`SELECT id_group, reverse_charge, id AS id_rule, priority FROM ${T.ru} WHERE active = 1 AND direction = ? AND (id_organization IS NULL OR id_organization = ?)
		   AND (tax_class IS NULL OR tax_class = ?) AND (date_from IS NULL OR date_from <= ?) AND (date_to IS NULL OR date_to >= ?)
		   AND (party_kind = 'any' OR party_kind = ?)
		   AND (party_country = '' OR (party_country = '=' AND ? = ?) OR (party_country = '!' AND ? <> ? AND ? <> '') OR party_country = ?)
		 ORDER BY priority, (id_organization IS NULL), (tax_class IS NULL), id LIMIT 1`,
		[ctx.direction, ctx.id_organization, ctx.tax_class || "", ctx.date, ctx.date, ctx.party.kind || "any", ctx.party.country || ctx.org_country, ctx.org_country, ctx.party.country || ctx.org_country, ctx.org_country, ctx.party.country || "", ctx.party.country || ""]
	);
	return rows[0] ? { id_group: Number(rows[0].id_group), reverse_charge: !!rows[0].reverse_charge, rule: `R${rows[0].id_rule}` } : null;
}

let cache = null;
async function loadAll() {
	if (cache && Date.now() - cache.at < 60000) return cache;
	const [taxes] = await pool.query(`SELECT * FROM ${T.tx} WHERE active = 1`);
	const [rates] = await pool.query(`SELECT * FROM ${T.rt} WHERE active = 1`);
	const [items] = await pool.query(`SELECT * FROM ${T.gi} ORDER BY id_group, sort_order`);
	cache = { at: Date.now(), taxes: new Map(taxes.map((t) => [Number(t.id), t])), rates: new Map(rates.map((r) => [Number(r.id), r])), items };
	return cache;
}
const invalidate = () => (cache = null);

async function profileActive(idOrg, idTax, date) {
	const [[p]] = await pool.query(`SELECT registered FROM ${T.pr} WHERE id_organization = ? AND id_tax = ? AND date_from <= ? AND (date_to IS NULL OR date_to >= ?) LIMIT 1`, [idOrg, idTax, date, date]);
	return !!(p && p.registered);
}

/** Значення ставки на дату */
async function rateValue(rate, ctx) {
	if (rate.param_code) {
		const v = await require("./params").value(rate.param_code, { date: ctx.date, id_organization: ctx.id_organization });
		if (v === undefined || v === null) throw httpErr(400, "taxes.e.param_missing", { code: rate.param_code, date: ctx.date });
		return D(v);
	}
	return D(rate.value || 0);
}

/**
 * Розрахунок податків. b: { id_organization, direction, date, currency, prices_include_tax, party: { country, kind },
 * lines: [{ key, amount, qty, tax_class }] }
 */
async function calculate(b) {
	await ready();
	const o = await orgInfo(b.id_organization);
	if (!o) throw httpErr(400, "taxes.e.organization");
	const date = isDate(b.date) ? b.date : new Date().toISOString().slice(0, 10);
	const direction = DIRECTIONS.includes(b.direction) ? b.direction : "sale";
	const currency = /^[A-Z]{3}$/.test(String(b.currency || "")) ? b.currency : o.base_currency;
	const party = { country: String((b.party && b.party.country) || "").toUpperCase(), kind: (b.party && b.party.kind) || "any" };
	const all = await loadAll();
	const profileCache = new Map();
	const active = async (idTax) => {
		if (!profileCache.has(idTax)) profileCache.set(idTax, await profileActive(o.id, idTax, date));
		return profileCache.get(idTax);
	};
	const out = [];
	const byRate = new Map();
	for (const [i, l] of (b.lines || []).entries()) {
		const amount = D(l.amount || 0);
		const qty = D(l.qty == null || l.qty === "" ? 1 : l.qty);
		const ctx = { id_organization: o.id, org_country: String(o.country || "").toUpperCase(), direction, date, party, tax_class: l.tax_class == null ? "" : String(l.tax_class), line: l };
		const det = await determine(ctx);
		const line = { key: l.key == null ? String(i + 1) : String(l.key), amount: amount.toString(), base: amount.toString(), taxes: [], tax: "0", gross: amount.toString(), rule: det ? det.rule || "package" : null };
		if (!det) {
			out.push(line);
			continue;
		}
		const items = all.items.filter((x) => Number(x.id_group) === det.id_group);
		const rs = [];
		for (const it of items) {
			const r = all.rates.get(Number(it.id_rate));
			if (!r) continue;
			const t = all.taxes.get(Number(r.id_tax));
			if (!t || !(await active(t.id))) continue;
			rs.push({ r, t, compound: !!it.compound });
		}
		// База: якщо ціни з податком — виділяємо суму відсоткових ставок (без складних)
		const inclusive = b.prices_include_tax === undefined ? rs.some((x) => x.t.base_rule === "gross") : !!b.prices_include_tax;
		let base = amount;
		if (inclusive) {
			let pct = D(0);
			let fixed = D(0);
			for (const x of rs) {
				if (x.r.kind === "percent" && !x.compound) pct = pct.plus(await rateValue(x.r, ctx));
				if (x.r.kind === "fixed") fixed = fixed.plus((await rateValue(x.r, ctx)).times(qty));
			}
			base = amount.minus(fixed).times(100).div(D(100).plus(pct), 10);
		}
		let running = D(0);
		for (const x of rs) {
			let value = null;
			let amt = D(0);
			if (x.r.kind === "percent") {
				value = await rateValue(x.r, ctx);
				amt = (x.compound ? base.plus(running) : base).times(value).div(100, 10);
			} else if (x.r.kind === "fixed") {
				value = await rateValue(x.r, ctx);
				amt = value.times(qty);
			} else if (x.r.kind === "formula") {
				const res = await require("./params").evaluate(x.r.formula, { base: base.toString(), qty: qty.toString(), amount: amount.toString(), running: running.toString() }, { date, id_organization: o.id });
				amt = D(formula.toJson(res) || 0);
			}
			const dp = x.t.round_dp == null ? money.decimalsOf(currency) : Number(x.t.round_dp);
			const rounded = x.t.rounding === "line" ? amt.round(dp, x.t.round_mode || "half_up") : amt;
			running = running.plus(rounded);
			const rc = !!det.reverse_charge && x.t.kind === "indirect";
			line.taxes.push({ id_tax: Number(x.t.id), tax: x.t.code, id_rate: Number(x.r.id), rate: x.r.code, kind: x.r.kind, rate_value: value == null ? null : value.toString(), base: base.round(10).trim().toString(), amount: rounded.toString(), reverse_charge: rc, rounding: x.t.rounding, dp });
			const k = `${x.t.id}:${x.r.id}:${rc ? 1 : 0}`;
			if (!byRate.has(k)) byRate.set(k, { id_tax: Number(x.t.id), tax: x.t.code, id_rate: Number(x.r.id), rate: x.r.code, kind: x.r.kind, rate_value: value == null ? null : value.toString(), reverse_charge: rc, base: D(0), amount: D(0), dp, mode: x.t.round_mode || "half_up", doc: x.t.rounding === "document" });
			const br = byRate.get(k);
			br.base = br.base.plus(base);
			br.amount = br.amount.plus(rounded);
		}
		const charged = line.taxes.filter((t) => !t.reverse_charge).reduce((s, t) => s.plus(t.amount), D(0));
		line.base = base.round(money.decimalsOf(currency)).toString();
		line.tax = charged.toString();
		line.gross = inclusive ? amount.toString() : base.plus(charged).round(money.decimalsOf(currency)).toString();
		out.push(line);
	}
	// Округлення "по документу": підсумок за ставкою округлюється, різниця — у найбільший рядок
	for (const br of byRate.values()) {
		if (!br.doc) continue;
		const target = br.amount.round(br.dp, br.mode);
		let diff = target.minus(br.amount);
		const ls = out.flatMap((l) => l.taxes.filter((t) => t.id_rate === br.id_rate && t.reverse_charge === br.reverse_charge).map((t) => ({ l, t })));
		ls.forEach(({ t }) => (t.amount = D(t.amount).round(br.dp, br.mode).toString()));
		const sum = ls.reduce((s, x) => s.plus(x.t.amount), D(0));
		diff = target.minus(sum);
		if (!diff.isZero() && ls.length) {
			const big = ls.reduce((m, x) => (D(x.t.amount).abs().gt(D(m.t.amount).abs()) ? x : m));
			big.t.amount = D(big.t.amount).plus(diff).toString();
		}
		br.amount = target;
		for (const { l } of ls) {
			const charged = l.taxes.filter((t) => !t.reverse_charge).reduce((s, t) => s.plus(t.amount), D(0));
			l.tax = charged.toString();
		}
	}
	const dp = money.decimalsOf(currency);
	let tb = D(0);
	let tt = D(0);
	let tg = D(0);
	out.forEach((l) => ((tb = tb.plus(l.base)), (tt = tt.plus(l.tax)), (tg = tg.plus(l.gross))));
	return {
		date,
		direction,
		currency,
		lines: out,
		totals: { base: tb.toFixed(dp), tax: tt.toFixed(dp), gross: tg.toFixed(dp) },
		by_rate: [...byRate.values()].map((x) => ({ id_tax: x.id_tax, tax: x.tax, id_rate: x.id_rate, rate: x.rate, kind: x.kind, rate_value: x.rate_value, reverse_charge: x.reverse_charge, base: x.base.toFixed(dp), amount: x.amount.toFixed(x.dp) })),
	};
}

/* ═══ Податковий регістр ═══ */
/**
 * Записати рядки регістру документа (замінює попередні рядки цього джерела).
 * docs: [{ ref, id_organization, direction ('output' | 'input'), date, party: { type, id, country }, currency, k (курс до
 * основної), sign (1 / −1 — повернення), calc (результат calculate) }]
 */
async function record(sourceType, sourceId, docs, q = pool) {
	await q.query(`DELETE FROM ${T.rg} WHERE source_type = ? AND source_id = ?`, [sourceType, Number(sourceId)]);
	for (const d of docs || []) {
		if (!d.calc) continue;
		const sign = d.sign === -1 ? -1 : 1;
		const k = D(d.k || 1);
		for (const l of d.calc.lines)
			for (const t of l.taxes) {
				const base = D(t.base).times(sign);
				const amt = D(t.amount).times(sign);
				await q.query(
					`INSERT INTO ${T.rg} (id_organization, id_tax, id_rate, direction, source_type, source_id, doc_ref, line_key, date_event, period, base, amount, currency, base_base, amount_base,
					   rate_value, reverse_charge, party_type, id_party, party_country, rule_ref, date_add)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
					[
						d.id_organization,
						t.id_tax,
						t.id_rate,
						d.direction,
						sourceType,
						Number(sourceId),
						String(d.ref).slice(0, 128),
						String(l.key).slice(0, 64),
						d.date,
						d.date.slice(0, 7),
						base.round(4).toString(),
						amt.round(4).toString(),
						d.currency,
						base.times(k).round(4).toString(),
						amt.times(k).round(4).toString(),
						t.rate_value,
						t.reverse_charge ? 1 : 0,
						(d.party && d.party.type) || null,
						(d.party && d.party.id) || null,
						(d.party && d.party.country) || null,
						l.rule || null,
					]
				);
			}
	}
}

/** Регістр: зведення за податком і ставкою за період + рядки */
async function register(req, f = {}, lang = "en") {
	await ready();
	const where = ["1 = 1"];
	const params = [];
	const a = req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null;
	if (a) {
		if (!a.length) return { summary: [], rows: [] };
		where.push("r.id_organization IN (?)");
		params.push(a);
	}
	if (Number(f.id_organization)) (where.push("r.id_organization = ?"), params.push(Number(f.id_organization)));
	if (isDate(f.from)) (where.push("r.date_event >= ?"), params.push(f.from));
	if (isDate(f.to)) (where.push("r.date_event <= ?"), params.push(f.to));
	if (["output", "input"].includes(f.direction)) (where.push("r.direction = ?"), params.push(f.direction));
	if (Number(f.id_tax)) (where.push("r.id_tax = ?"), params.push(Number(f.id_tax)));
	const [summary] = await pool.query(
		`SELECT r.direction, t.code AS tax, rt.code AS rate, rt.kind, r.rate_value, r.reverse_charge, SUM(r.base_base) AS base, SUM(r.amount_base) AS amount, COUNT(DISTINCT r.source_type, r.source_id) AS docs
		   FROM ${T.rg} r JOIN ${T.tx} t ON t.id = r.id_tax JOIN ${T.rt} rt ON rt.id = r.id_rate WHERE ${where.join(" AND ")}
		  GROUP BY r.direction, t.code, rt.code, rt.kind, r.rate_value, r.reverse_charge ORDER BY r.direction DESC, t.code, rt.code`,
		params
	);
	const [rows] = await pool.query(
		`SELECT r.source_type, r.source_id, r.doc_ref, r.direction, r.date_event, t.code AS tax, rt.code AS rate, SUM(r.base) AS base, SUM(r.amount) AS amount, r.currency, SUM(r.amount_base) AS amount_base, MAX(r.reverse_charge) AS reverse_charge
		   FROM ${T.rg} r JOIN ${T.tx} t ON t.id = r.id_tax JOIN ${T.rt} rt ON rt.id = r.id_rate WHERE ${where.join(" AND ")}
		  GROUP BY r.source_type, r.source_id, r.doc_ref, r.direction, r.date_event, t.code, rt.code, r.currency ORDER BY r.date_event DESC, r.source_id DESC LIMIT 1000`,
		params
	);
	return {
		summary: summary.map((s) => ({ ...s, rate_value: s.rate_value == null ? null : String(s.rate_value), base: String(s.base), amount: String(s.amount), reverse_charge: !!s.reverse_charge, docs: Number(s.docs) })),
		rows: rows.map((r) => ({ ...r, source_id: String(r.source_id), date_event: ymd(r.date_event), base: String(r.base), amount: String(r.amount), amount_base: String(r.amount_base), reverse_charge: !!r.reverse_charge })),
	};
}

/* ═══ Пакети країн ═══ */
async function install(pkg, data) {
	await ready();
	const ids = { tax: new Map(), rate: new Map(), group: new Map() };
	for (const t of data.taxes || []) {
		const country = String(t.country || "").toUpperCase();
		await pool.query(
			`INSERT INTO ${T.tx} (code, country, name, names, kind, base_rule, event_rule, rounding, round_dp, round_mode, recoverable, account_output, account_input, active, package, date_add, date_edit)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NOW(), NOW())
			 ON DUPLICATE KEY UPDATE names = VALUES(names), kind = VALUES(kind), base_rule = VALUES(base_rule), event_rule = VALUES(event_rule), rounding = VALUES(rounding),
			   round_dp = VALUES(round_dp), round_mode = VALUES(round_mode), recoverable = VALUES(recoverable), package = VALUES(package), date_edit = NOW()`,
			[t.code, country, (t.names && t.names.en) || t.code, JSON.stringify(t.names || {}), t.kind || "indirect", t.base_rule || "net", t.event_rule || "invoice", t.rounding || "line", t.round_dp == null ? null : t.round_dp, t.round_mode || "half_up", t.recoverable === false ? 0 : 1, t.account_output || null, t.account_input || null, pkg]
		);
		const [[row]] = await pool.query(`SELECT id FROM ${T.tx} WHERE code = ? AND country = ?`, [t.code, country]);
		ids.tax.set(t.code, row.id);
		for (const r of t.rates || []) {
			await pool.query(
				`INSERT INTO ${T.rt} (id_tax, code, name, names, kind, param_code, value, formula, active, sort_order, package) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
				 ON DUPLICATE KEY UPDATE names = VALUES(names), kind = VALUES(kind), param_code = VALUES(param_code), value = VALUES(value), formula = VALUES(formula), package = VALUES(package)`,
				[row.id, r.code, (r.names && r.names.en) || r.code, JSON.stringify(r.names || {}), r.kind || "percent", r.param_code || null, r.value == null ? null : String(r.value), r.formula || null, r.sort_order || 0, pkg]
			);
			const [[rr]] = await pool.query(`SELECT id FROM ${T.rt} WHERE id_tax = ? AND code = ?`, [row.id, r.code]);
			ids.rate.set(`${t.code}.${r.code}`, rr.id);
		}
	}
	for (const g of data.groups || []) {
		const country = String(g.country || "").toUpperCase();
		await pool.query(`INSERT INTO ${T.gr} (code, country, name, names, active, package) VALUES (?, ?, ?, ?, 1, ?) ON DUPLICATE KEY UPDATE names = VALUES(names), package = VALUES(package)`, [
			g.code,
			country,
			(g.names && g.names.en) || g.code,
			JSON.stringify(g.names || {}),
			pkg,
		]);
		const [[row]] = await pool.query(`SELECT id FROM ${T.gr} WHERE code = ? AND country = ?`, [g.code, country]);
		ids.group.set(g.code, row.id);
		await pool.query(`DELETE FROM ${T.gi} WHERE id_group = ?`, [row.id]);
		for (const [i, it] of (g.rates || []).entries()) if (ids.rate.has(it.rate)) await pool.query(`INSERT INTO ${T.gi} (id_group, id_rate, compound, sort_order) VALUES (?, ?, ?, ?)`, [row.id, ids.rate.get(it.rate), it.compound ? 1 : 0, i]);
	}
	for (const r of data.rules || []) {
		if (!ids.group.has(r.group)) continue;
		await pool.query(`DELETE FROM ${T.ru} WHERE package = ? AND note = ?`, [pkg, r.key || null]);
		await pool.query(`INSERT INTO ${T.ru} (direction, tax_class, party_country, party_kind, priority, id_group, reverse_charge, active, note, package) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`, [
			r.direction,
			r.tax_class || null,
			r.party_country || "",
			r.party_kind || "any",
			r.priority || 100,
			ids.group.get(r.group),
			r.reverse_charge ? 1 : 0,
			r.key || null,
			pkg,
		]);
	}
	invalidate();
}

module.exports = {
	KINDS, EVENTS, RATE_KINDS, ROUNDING, DIRECTIONS, ready, catalog, saveTax, saveRate, saveGroup, removeEntity, rules, saveRule, profiles, saveProfile,
	registerDeterminer, determine, calculate, record, register, install, invalidate,
};
