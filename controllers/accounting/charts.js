"use strict";

/**
 * Плани рахунків і виміри (субконто) — етап L2 облікового ядра. Ядро не знає жодного національного плану:
 * плани ставлять пакети країн (registerTemplate) або шаблон ядра "Generic IFRS" (templates/generic-ifrs.js).
 *
 *   <prefix>accounting_charts               — план: code, назви, країна, стандарт, пакет, контроль кореспонденцій
 *   <prefix>accounting_accounts             — рахунок: code, батьківський, type (asset / liability / equity / income / expense /
 *                                             off_balance), kind (active / passive / active_passive), валютний, кількісний,
 *                                             забалансовий (type off_balance), діє; рахунок з підрахунками — груповий (без проводок)
 *   <prefix>accounting_accounts_dimensions  — до 5 вимірів рахунку: slot 1..5, тип, обов'язковий
 *   <prefix>accounting_correspondences      — дозволені кореспонденції плану: маски Дт / Кт ("36*", "70?", "*")
 *   <prefix>accounting_dimension_types      — типи вимірів: system (з ядра, назви в локалях) або власні;
 *                                             kind reference (сутність системи), list (свої значення), document (документ-підстава)
 *   <prefix>accounting_dimension_values     — значення вимірів типу list
 *   <prefix>organizations.id_accounting_chart — робочий план організації
 *
 * Для модулів: resolve(typeCode, ids, lang) → Map(id → назва); search(typeCode, q, lang) — значення для вибору;
 * accountByCode(idChart, code); chartOf(idOrganization); registerTemplate(tpl) — пакет країни; install(code) — план з шаблону.
 *
 * Право accounting.charts: view — перегляд; add — нові плани / рахунки / виміри; edit — зміна; delete — видалення.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const T = {
	ch: `\`${P}accounting_charts\``,
	acc: `\`${P}accounting_accounts\``,
	ad: `\`${P}accounting_accounts_dimensions\``,
	cor: `\`${P}accounting_correspondences\``,
	dt: `\`${P}accounting_dimension_types\``,
	dv: `\`${P}accounting_dimension_values\``,
	org: `\`${P}organizations\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const TYPES = ["asset", "liability", "equity", "income", "expense", "off_balance"];
const KINDS = ["active", "passive", "active_passive"];
const KIND_OF_TYPE = { asset: "active", liability: "passive", equity: "passive", income: "passive", expense: "active", off_balance: "active" };
const DIM_KINDS = ["reference", "list", "document"];
const MAX_DIMS = 5;
const CODE_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,15}$/;
const CHART_CODE_RE = /^[a-z][a-z0-9_]{1,31}$/;
const DIM_CODE_RE = /^[a-z][a-z0-9_]{1,31}$/;
const MASK_RE = /^[0-9A-Za-z._*?-]{1,16}$/;

/* ═══ Права ═══ */
const PAGE = "accounting.charts";
const PAGE_NAMES = { en: "Charts of accounts", uk: "Плани рахунків", de: "Kontenpläne", es: "Planes de cuentas", fr: "Plans comptables", it: "Piani dei conti", pl: "Plany kont", nl: "Rekeningschema's", pt: "Planos de contas", ja: "勘定科目表", ko: "계정과목표", zh: "会计科目表" };

/* ═══ Системні типи вимірів ═══ (назви — локалі charts.dim.<code>) */
const SYSTEM_DIMS = [
	{ code: "client", kind: "reference", sort: 10 },
	{ code: "supplier", kind: "reference", sort: 20 },
	{ code: "contract", kind: "reference", sort: 30 },
	{ code: "document", kind: "document", sort: 40 },
	{ code: "order", kind: "reference", sort: 45 },
	{ code: "warehouse", kind: "reference", sort: 50 },
	{ code: "product", kind: "reference", sort: 60 },
	{ code: "employee", kind: "reference", sort: 70 },
	{ code: "department", kind: "reference", sort: 80 },
	{ code: "project", kind: "reference", sort: 90 },
	{ code: "deal", kind: "reference", sort: 95 },
	{ code: "money_account", kind: "reference", sort: 100 },
	{ code: "cashflow_item", kind: "reference", sort: 110 },
	{ code: "tax", kind: "list", sort: 120 },
];

/** Довідники системи для вимірів reference: names(ids) і search(q) */
const langId = async (lang) => {
	const [[l]] = await pool.query(`SELECT id FROM \`${P}languages\` WHERE iso = ? LIMIT 1`, [lang || "en"]).catch(() => [[null]]);
	return l ? l.id : 1;
};
const like = (q) => `%${String(q || "").replace(/[%_\\]/g, "\\$&")}%`;
const RESOLVERS = {
	client: { sql: `SELECT id, display_name AS name FROM \`${P}clients\``, search: "display_name" },
	supplier: { sql: `SELECT id, name FROM \`${P}products_suppliers\``, search: "name" },
	contract: { sql: `SELECT id, CONCAT(number, IF(title IS NULL OR title = '', '', CONCAT(' · ', title))) AS name FROM \`${P}contracts\``, search: "number" },
	order: { sql: `SELECT id, COALESCE(reference, CONCAT('#', id)) AS name FROM \`${P}orders\``, search: "reference" },
	warehouse: { sql: `SELECT id, name FROM \`${P}products_warehouses\``, search: "name" },
	employee: { sql: `SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM \`${P}users\``, search: "CONCAT_WS(' ', first_name, last_name)" },
	department: { sql: `SELECT id, name FROM \`${P}company_departments\``, search: "name" },
	project: { sql: `SELECT id, name FROM \`${P}projects\``, search: "name" },
	deal: { sql: `SELECT id, title AS name FROM \`${P}deals\``, search: "title" },
	money_account: { sql: `SELECT id, name FROM \`${P}money_accounts\``, search: "name" },
	cashflow_item: { sql: `SELECT id, name FROM \`${P}money_cashflow_items\``, search: "name" },
	product: {
		custom: true,
		names: async (ids, lang) => {
			const lid = await langId(lang);
			const [rows] = await pool.query(
				`SELECT p.id, COALESCE(d.name, d0.name, CONCAT('#', p.id)) AS name FROM \`${P}products\` p
				   LEFT JOIN \`${P}products_description\` d ON d.id_product = p.id AND d.id_lang = ?
				   LEFT JOIN \`${P}products_description\` d0 ON d0.id_product = p.id AND d0.id_lang = (SELECT MIN(id_lang) FROM \`${P}products_description\` x WHERE x.id_product = p.id)
				  WHERE p.id IN (?)`,
				[lid, ids]
			);
			return rows;
		},
		search: async (q, lang) => {
			const lid = await langId(lang);
			const [rows] = await pool.query(
				`SELECT p.id, d.name FROM \`${P}products\` p JOIN \`${P}products_description\` d ON d.id_product = p.id AND d.id_lang = ?
				  WHERE d.name LIKE ? OR p.id = ? ORDER BY d.name LIMIT 30`,
				[lid, like(q), Number(q) || 0]
			);
			return rows;
		},
	},
};

let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./params").ready();
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) {
				const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
				await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 2)`, [PAGE, parent ? parent.id : null]);
				[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
				if (page) {
					const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
					for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
					await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
					try {
						require("../authorization/authorization").invalidatePermissions();
					} catch {}
				}
			}
			// Системні типи вимірів
			for (const d of SYSTEM_DIMS)
				await pool.query(`INSERT INTO ${T.dt} (code, kind, is_system, name, sort_order, active, date_add) VALUES (?, ?, 1, ?, ?, 1, NOW()) ON DUPLICATE KEY UPDATE is_system = 1, kind = VALUES(kind)`, [d.code, d.kind, d.code, d.sort]);
		})().catch((e) => {
			pageReady = null;
			throw e;
		});
	return pageReady;
}

/* ═══ Шаблони планів ═══ */
const TEMPLATES = new Map();
function registerTemplate(tpl) {
	if (!tpl || !CHART_CODE_RE.test(tpl.code) || !Array.isArray(tpl.accounts)) throw new Error("Bad chart template");
	TEMPLATES.set(tpl.code, tpl);
}
registerTemplate(require("./templates/generic-ifrs"));
const pickName = (names, lang, fallback) => (names && (names[lang] || names.en)) || fallback || "";
function templates(lang) {
	return [...TEMPLATES.values()].map((t) => ({ code: t.code, name: pickName(t.names, lang, t.code), country: t.country || "", standard: t.standard || "", package: t.package || null, accounts: t.accounts.length }));
}

/** Додати до встановленого плану рахунки його шаблону, яких ще немає; план без шаблону не змінюється */
async function installMissing(idChart, lang = "en") {
	const [[c]] = await pool.query(`SELECT code FROM ${T.ch} WHERE id = ?`, [Number(idChart)]);
	return c && TEMPLATES.has(c.code) ? install(c.code, lang, { onlyNew: true }) : null;
}

/**
 * Створити або оновити план з шаблону: нові рахунки додаються, наявні (за кодом) оновлюються назвами й ознаками.
 * onlyNew — лише додати рахунки, яких ще немає (оновлення пакета країни не чіпає налаштувань наявних рахунків).
 */
async function install(code, lang = "en", { onlyNew = false } = {}) {
	await ready();
	const tpl = TEMPLATES.get(code);
	if (!tpl) throw httpErr(404, "charts.e.template");
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(
			`INSERT INTO ${T.ch} (code, name, names, country, standard, package, check_correspondence, active, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW())
			 ON DUPLICATE KEY UPDATE names = VALUES(names), standard = VALUES(standard), package = VALUES(package), date_edit = NOW()`,
			[tpl.code, pickName(tpl.names, lang, tpl.code), JSON.stringify(tpl.names || {}), tpl.country || "", tpl.standard || null, tpl.package || "core", tpl.correspondences && tpl.correspondences.length ? 1 : 0]
		);
		const [[chart]] = await conn.query(`SELECT id FROM ${T.ch} WHERE code = ?`, [tpl.code]);
		const [dims] = await conn.query(`SELECT id, code FROM ${T.dt}`);
		const dimId = new Map(dims.map((d) => [d.code, Number(d.id)]));
		const ids = new Map();
		let n = 0;
		for (const [i, a] of tpl.accounts.entries()) {
			const type = TYPES.includes(a.type) ? a.type : "asset";
			const parent = a.parent ? ids.get(a.parent) || null : null;
			if (onlyNew) {
				const [[have]] = await conn.query(`SELECT id FROM ${T.acc} WHERE id_chart = ? AND code = ?`, [chart.id, a.code]);
				if (have) {
					ids.set(a.code, Number(have.id));
					continue;
				}
			}
			await conn.query(
				`INSERT INTO ${T.acc} (id_chart, code, id_parent, name, names, type, kind, currency_tracking, quantity_tracking, active, package, sort_order, date_add, date_edit)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NOW(), NOW())
				 ON DUPLICATE KEY UPDATE id_parent = VALUES(id_parent), names = VALUES(names), type = VALUES(type), kind = VALUES(kind),
				   currency_tracking = VALUES(currency_tracking), quantity_tracking = VALUES(quantity_tracking), package = VALUES(package), date_edit = NOW()`,
				[chart.id, a.code, parent, pickName(a.names, lang, a.code), JSON.stringify(a.names || {}), type, KINDS.includes(a.kind) ? a.kind : KIND_OF_TYPE[type], a.currency ? 1 : 0, a.quantity ? 1 : 0, tpl.package || "core", (i + 1) * 10]
			);
			const [[row]] = await conn.query(`SELECT id FROM ${T.acc} WHERE id_chart = ? AND code = ?`, [chart.id, a.code]);
			ids.set(a.code, Number(row.id));
			await conn.query(`DELETE FROM ${T.ad} WHERE id_account = ?`, [row.id]);
			const list = (a.dims || []).map((d) => (typeof d === "string" ? { type: d } : d)).filter((d) => dimId.has(d.type)).slice(0, MAX_DIMS);
			for (const [s, d] of list.entries()) await conn.query(`INSERT INTO ${T.ad} (id_account, slot, id_type, required) VALUES (?, ?, ?, ?)`, [row.id, s + 1, dimId.get(d.type), d.required ? 1 : 0]);
			n++;
		}
		for (const c of tpl.correspondences || [])
			await conn.query(`INSERT IGNORE INTO ${T.cor} (id_chart, dt_mask, ct_mask, note) VALUES (?, ?, ?, ?)`, [chart.id, c.dt, c.ct, c.note || null]);
		await conn.commit();
		return { id: Number(chart.id), accounts: n };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/* ═══ Плани ═══ */
function parseJson(v) {
	if (!v) return null;
	if (typeof v === "object") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		return null;
	}
}

async function charts(lang = "en") {
	await ready();
	const [rows] = await pool.query(
		`SELECT c.*, (SELECT COUNT(*) FROM ${T.acc} a WHERE a.id_chart = c.id) AS n_accounts FROM ${T.ch} c ORDER BY c.active DESC, c.name`
	);
	const [orgs] = await pool.query(`SELECT id, name_short, id_accounting_chart FROM ${T.org} ORDER BY name_short`);
	return {
		rows: rows.map((c) => ({
			id: Number(c.id),
			code: c.code,
			name: pickName(parseJson(c.names), lang, c.name),
			own_name: c.name,
			country: c.country || "",
			standard: c.standard || "",
			package: c.package || null,
			check_correspondence: !!c.check_correspondence,
			active: !!c.active,
			n_accounts: Number(c.n_accounts) || 0,
			organizations: orgs.filter((o) => Number(o.id_accounting_chart) === Number(c.id)).map((o) => ({ id: Number(o.id), name: o.name_short })),
		})),
		organizations: orgs.map((o) => ({ id: Number(o.id), name: o.name_short, id_chart: o.id_accounting_chart ? Number(o.id_accounting_chart) : null })),
		templates: templates(lang),
	};
}

async function getChart(id) {
	const [[c]] = await pool.query(`SELECT * FROM ${T.ch} WHERE id = ?`, [Number(id)]);
	if (!c) throw httpErr(404, "charts.e.not_found");
	return c;
}

async function saveChart(id, b) {
	await ready();
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "charts.e.name");
	const country = String(b.country || "").trim().toUpperCase();
	if (country && !/^[A-Z]{2}$/.test(country)) throw httpErr(400, "charts.e.country");
	const row = { name, country, standard: String(b.standard || "").trim().slice(0, 32) || null, check_correspondence: b.check_correspondence ? 1 : 0, active: b.active === false ? 0 : 1 };
	if (id) {
		const c = await getChart(id);
		// Назва пакетного плану — у names; власна назва перекриває мову користувача
		if (c.package) {
			const names = parseJson(c.names) || {};
			if (b.lang) names[b.lang] = name;
			row.names = JSON.stringify(names);
		}
		await pool.query(`UPDATE ${T.ch} SET ?, date_edit = NOW() WHERE id = ?`, [row, c.id]);
	} else {
		const code = String(b.code || "").trim().toLowerCase();
		if (!CHART_CODE_RE.test(code)) throw httpErr(400, "charts.e.chart_code");
		const [[dup]] = await pool.query(`SELECT id FROM ${T.ch} WHERE code = ?`, [code]);
		if (dup) throw httpErr(409, "charts.e.chart_duplicate");
		const [r] = await pool.query(`INSERT INTO ${T.ch} SET ?, code = ?, date_add = NOW(), date_edit = NOW()`, [row, code]);
		id = r.insertId;
	}
	if (Array.isArray(b.organizations)) {
		const want = b.organizations.map(Number).filter(Boolean);
		await pool.query(`UPDATE ${T.org} SET id_accounting_chart = NULL WHERE id_accounting_chart = ?${want.length ? " AND id NOT IN (?)" : ""}`, want.length ? [id, want] : [id]);
		if (want.length) await pool.query(`UPDATE ${T.org} SET id_accounting_chart = ? WHERE id IN (?)`, [id, want]);
	}
	return { id: Number(id) };
}

async function removeChart(id) {
	const c = await getChart(id);
	const [[used]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.org} WHERE id_accounting_chart = ?`, [c.id]);
	if (Number(used.n)) throw httpErr(400, "charts.e.chart_used");
	await pool.query(`UPDATE ${T.acc} SET id_parent = NULL WHERE id_chart = ?`, [c.id]); // зв'язки батько-нащадок не блокують каскад
	await pool.query(`DELETE FROM ${T.ch} WHERE id = ?`, [c.id]);
	return {};
}

/** Робочий план організації (або null) */
async function chartOf(idOrganization) {
	const [[o]] = await pool.query(`SELECT id_accounting_chart FROM ${T.org} WHERE id = ?`, [Number(idOrganization) || 0]);
	return o && o.id_accounting_chart ? Number(o.id_accounting_chart) : null;
}

/* ═══ Рахунки ═══ */
async function dimTypes(lang = "en", i18n = null) {
	await ready();
	const [rows] = await pool.query(`SELECT t.*, (SELECT COUNT(*) FROM ${T.dv} v WHERE v.id_type = t.id) AS n_values FROM ${T.dt} t ORDER BY t.is_system DESC, t.sort_order, t.name`);
	return rows.map((t) => ({
		id: Number(t.id),
		code: t.code,
		kind: t.kind,
		is_system: !!t.is_system,
		name: t.is_system && i18n ? i18n(`charts.dim.${t.code}`) : pickName(parseJson(t.names), lang, t.name),
		own_name: t.name,
		active: !!t.active,
		n_values: Number(t.n_values) || 0,
		searchable: t.kind === "list" || !!RESOLVERS[t.code],
	}));
}

async function accounts(idChart, lang = "en") {
	await ready();
	const c = await getChart(idChart);
	const [rows] = await pool.query(`SELECT a.* FROM ${T.acc} a WHERE a.id_chart = ? ORDER BY a.code`, [c.id]);
	const [dims] = await pool.query(`SELECT d.id_account, d.slot, d.id_type, d.required FROM ${T.ad} d JOIN ${T.acc} a ON a.id = d.id_account WHERE a.id_chart = ? ORDER BY d.id_account, d.slot`, [c.id]);
	const byAcc = new Map();
	dims.forEach((d) => {
		if (!byAcc.has(Number(d.id_account))) byAcc.set(Number(d.id_account), []);
		byAcc.get(Number(d.id_account)).push({ slot: d.slot, id_type: Number(d.id_type), required: !!d.required });
	});
	const parents = new Set(rows.filter((r) => r.id_parent).map((r) => Number(r.id_parent)));
	const [cor] = await pool.query(`SELECT id, dt_mask, ct_mask, note FROM ${T.cor} WHERE id_chart = ? ORDER BY dt_mask, ct_mask`, [c.id]);
	return {
		chart: { id: Number(c.id), code: c.code, name: pickName(parseJson(c.names), lang, c.name), package: c.package || null, check_correspondence: !!c.check_correspondence },
		rows: rows.map((a) => ({
			id: Number(a.id),
			code: a.code,
			id_parent: a.id_parent ? Number(a.id_parent) : null,
			name: pickName(parseJson(a.names), lang, a.name),
			type: a.type,
			kind: a.kind,
			currency: !!a.currency_tracking,
			quantity: !!a.quantity_tracking,
			off_balance: a.type === "off_balance",
			active: !!a.active,
			group: parents.has(Number(a.id)),
			package: a.package || null,
			note: a.note || "",
			dims: byAcc.get(Number(a.id)) || [],
		})),
		correspondences: cor.map((x) => ({ id: Number(x.id), dt: x.dt_mask, ct: x.ct_mask, note: x.note || "" })),
	};
}

async function getAccount(id) {
	const [[a]] = await pool.query(`SELECT * FROM ${T.acc} WHERE id = ?`, [Number(id)]);
	if (!a) throw httpErr(404, "charts.e.not_found");
	return a;
}

async function saveAccount(id, b, lang = "en") {
	await ready();
	const cur = id ? await getAccount(id) : null;
	const idChart = cur ? Number(cur.id_chart) : Number(b.id_chart);
	await getChart(idChart);
	const code = String(b.code || "").trim();
	if (!CODE_RE.test(code)) throw httpErr(400, "charts.e.code");
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "charts.e.name");
	if (!TYPES.includes(b.type)) throw httpErr(400, "charts.e.type");
	const kind = KINDS.includes(b.kind) ? b.kind : KIND_OF_TYPE[b.type];
	const [[dup]] = await pool.query(`SELECT id FROM ${T.acc} WHERE id_chart = ? AND code = ? AND id <> ?`, [idChart, code, Number(id) || 0]);
	if (dup) throw httpErr(409, "charts.e.duplicate");
	let idParent = Number(b.id_parent) || null;
	if (idParent) {
		const p = await getAccount(idParent);
		if (Number(p.id_chart) !== idChart) throw httpErr(400, "charts.e.parent");
		// Без циклів: батько не може бути цим рахунком чи його нащадком
		for (let x = p, guard = 0; x && guard < 50; guard++) {
			if (id && Number(x.id) === Number(id)) throw httpErr(400, "charts.e.parent_cycle");
			x = x.id_parent ? await getAccount(x.id_parent) : null;
		}
	}
	if (cur && cur.package && cur.code !== code) throw httpErr(400, "charts.e.package_code");
	const dims = Array.isArray(b.dims) ? b.dims.filter((d) => Number(d.id_type)) : [];
	if (dims.length > MAX_DIMS) throw httpErr(400, "charts.e.dims_max", { n: MAX_DIMS });
	if (new Set(dims.map((d) => Number(d.id_type))).size !== dims.length) throw httpErr(400, "charts.e.dims_duplicate");
	if (dims.length) {
		const [ok] = await pool.query(`SELECT id FROM ${T.dt} WHERE id IN (?)`, [dims.map((d) => Number(d.id_type))]);
		if (ok.length !== dims.length) throw httpErr(400, "charts.e.dims_type");
	}
	const row = {
		code,
		id_parent: idParent,
		type: b.type,
		kind,
		currency_tracking: b.currency ? 1 : 0,
		quantity_tracking: b.quantity ? 1 : 0,
		active: b.active === false ? 0 : 1,
		note: String(b.note || "").trim().slice(0, 1000) || null,
	};
	// Назва: для пакетного рахунку — у names мовою користувача (оновлення пакета не перетре власну назву іншими мовами)
	if (cur && cur.package) {
		const names = parseJson(cur.names) || {};
		names[lang] = name;
		row.names = JSON.stringify(names);
	} else row.name = name;
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		if (cur) await conn.query(`UPDATE ${T.acc} SET ?, date_edit = NOW() WHERE id = ?`, [row, cur.id]);
		else {
			const [[mx]] = await conn.query(`SELECT COALESCE(MAX(sort_order), 0) AS m FROM ${T.acc} WHERE id_chart = ?`, [idChart]);
			const [r] = await conn.query(`INSERT INTO ${T.acc} SET ?, id_chart = ?, name = ?, sort_order = ?, date_add = NOW(), date_edit = NOW()`, [row, idChart, name, Number(mx.m) + 10]);
			id = r.insertId;
		}
		await conn.query(`DELETE FROM ${T.ad} WHERE id_account = ?`, [Number(id)]);
		for (const [s, d] of dims.entries()) await conn.query(`INSERT INTO ${T.ad} (id_account, slot, id_type, required) VALUES (?, ?, ?, ?)`, [Number(id), s + 1, Number(d.id_type), d.required ? 1 : 0]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { id: Number(id) };
}

async function removeAccount(id) {
	const a = await getAccount(id);
	if (a.package) throw httpErr(400, "charts.e.package_delete");
	const [[ch]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.acc} WHERE id_parent = ?`, [a.id]);
	if (Number(ch.n)) throw httpErr(400, "charts.e.has_children");
	await pool.query(`DELETE FROM ${T.acc} WHERE id = ?`, [a.id]);
	return {};
}

async function accountByCode(idChart, code) {
	const [[a]] = await pool.query(`SELECT * FROM ${T.acc} WHERE id_chart = ? AND code = ?`, [Number(idChart), String(code)]);
	return a || null;
}

/* ═══ Кореспонденції ═══ */
async function saveCorrespondence(b) {
	await getChart(b.id_chart);
	const dt = String(b.dt || "").trim();
	const ct = String(b.ct || "").trim();
	if (!MASK_RE.test(dt) || !MASK_RE.test(ct)) throw httpErr(400, "charts.e.mask");
	await pool.query(`INSERT IGNORE INTO ${T.cor} (id_chart, dt_mask, ct_mask, note) VALUES (?, ?, ?, ?)`, [Number(b.id_chart), dt, ct, String(b.note || "").trim().slice(0, 255) || null]);
	return {};
}
async function removeCorrespondence(id) {
	await pool.query(`DELETE FROM ${T.cor} WHERE id = ?`, [Number(id)]);
	return {};
}
const maskRe = (m) => new RegExp("^" + m.replace(/[.+^${}()|[\]\\-]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
/** Чи дозволена кореспонденція (якщо контроль плану вимкнено — завжди так) */
async function isAllowed(idChart, dtCode, ctCode) {
	const c = await getChart(idChart);
	if (!c.check_correspondence) return true;
	const [rows] = await pool.query(`SELECT dt_mask, ct_mask FROM ${T.cor} WHERE id_chart = ?`, [c.id]);
	return rows.some((r) => maskRe(r.dt_mask).test(String(dtCode)) && maskRe(r.ct_mask).test(String(ctCode)));
}

/* ═══ Типи вимірів і значення ═══ */
async function saveDimType(id, b) {
	await ready();
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "charts.e.name");
	if (id) {
		const [[t]] = await pool.query(`SELECT * FROM ${T.dt} WHERE id = ?`, [Number(id)]);
		if (!t) throw httpErr(404, "charts.e.not_found");
		if (t.is_system) throw httpErr(400, "charts.e.dim_system");
		await pool.query(`UPDATE ${T.dt} SET name = ?, active = ? WHERE id = ?`, [name, b.active === false ? 0 : 1, t.id]);
		return { id: Number(t.id) };
	}
	const code = String(b.code || "").trim().toLowerCase();
	if (!DIM_CODE_RE.test(code)) throw httpErr(400, "charts.e.dim_code");
	const [[dup]] = await pool.query(`SELECT id FROM ${T.dt} WHERE code = ?`, [code]);
	if (dup) throw httpErr(409, "charts.e.dim_duplicate");
	const [r] = await pool.query(`INSERT INTO ${T.dt} (code, kind, is_system, name, sort_order, active, date_add) VALUES (?, 'list', 0, ?, 1000, 1, NOW())`, [code, name]);
	return { id: Number(r.insertId) };
}
async function removeDimType(id) {
	const [[t]] = await pool.query(`SELECT * FROM ${T.dt} WHERE id = ?`, [Number(id)]);
	if (!t) throw httpErr(404, "charts.e.not_found");
	if (t.is_system) throw httpErr(400, "charts.e.dim_system");
	const [[used]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.ad} WHERE id_type = ?`, [t.id]);
	if (Number(used.n)) throw httpErr(400, "charts.e.dim_used");
	await pool.query(`DELETE FROM ${T.dt} WHERE id = ?`, [t.id]);
	return {};
}
async function dimValues(idType) {
	const [rows] = await pool.query(`SELECT id, code, name, active FROM ${T.dv} WHERE id_type = ? ORDER BY name LIMIT 5000`, [Number(idType)]);
	return { rows: rows.map((v) => ({ id: Number(v.id), code: v.code || "", name: v.name, active: !!v.active })) };
}
async function saveDimValue(b) {
	const [[t]] = await pool.query(`SELECT * FROM ${T.dt} WHERE id = ?`, [Number(b.id_type)]);
	if (!t || t.kind !== "list") throw httpErr(400, "charts.e.dim_list");
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "charts.e.name");
	const code = String(b.code || "").trim().slice(0, 64) || null;
	if (b.id) await pool.query(`UPDATE ${T.dv} SET code = ?, name = ?, active = ? WHERE id = ? AND id_type = ?`, [code, name, b.active === false ? 0 : 1, Number(b.id), t.id]);
	else await pool.query(`INSERT INTO ${T.dv} (id_type, code, name, active) VALUES (?, ?, ?, 1)`, [t.id, code, name]);
	return {};
}
async function removeDimValue(id) {
	await pool.query(`DELETE FROM ${T.dv} WHERE id = ?`, [Number(id)]);
	return {};
}

/** Назви значень виміру: Map(id → name) */
async function resolve(typeCode, ids, lang = "en") {
	const list = [...new Set((ids || []).map(Number).filter(Boolean))];
	const out = new Map();
	if (!list.length) return out;
	const r = RESOLVERS[typeCode];
	let rows = [];
	if (r && r.custom) rows = await r.names(list, lang);
	else if (r) rows = (await pool.query(`SELECT * FROM (${r.sql}) x WHERE x.id IN (?)`, [list]))[0];
	else rows = (await pool.query(`SELECT v.id, v.name FROM ${T.dv} v JOIN ${T.dt} t ON t.id = v.id_type WHERE t.code = ? AND v.id IN (?)`, [typeCode, list]))[0];
	rows.forEach((x) => out.set(Number(x.id), x.name || `#${x.id}`));
	return out;
}
/** Пошук значень виміру для вибору: [{ id, name }] */
async function search(typeCode, q, lang = "en") {
	const r = RESOLVERS[typeCode];
	let rows;
	if (r && r.custom) rows = await r.search(q, lang);
	else if (r) rows = (await pool.query(`${r.sql} WHERE ${r.search} LIKE ? OR id = ? ORDER BY 2 LIMIT 30`, [like(q), Number(q) || 0]))[0];
	else rows = (await pool.query(`SELECT v.id, v.name FROM ${T.dv} v JOIN ${T.dt} t ON t.id = v.id_type WHERE t.code = ? AND v.active = 1 AND (v.name LIKE ? OR v.code LIKE ?) ORDER BY v.name LIMIT 30`, [typeCode, like(q), like(q)]))[0];
	return rows.map((x) => ({ id: Number(x.id), name: x.name || `#${x.id}` }));
}

module.exports = {
	TYPES, KINDS, DIM_KINDS, MAX_DIMS, ready, registerTemplate, templates, templatesRaw: () => [...TEMPLATES.values()], install, installMissing,
	charts, saveChart, removeChart, chartOf, accounts, saveAccount, removeAccount, accountByCode,
	saveCorrespondence, removeCorrespondence, isAllowed,
	dimTypes, saveDimType, removeDimType, dimValues, saveDimValue, removeDimValue, resolve, search,
};
