"use strict";

/**
 * Шаблони ролей (ACCOUNTING-SPEC 30.1): готові набори прав для груп користувачів.
 *
 * Шаблон — це початковий стан групи: після застосування права змінюють вручну, зв'язку з шаблоном немає.
 *   grants  — [шаблон slug, рівень]: "*" у кінці — усі сторінки з таким початком; рівень — букви v (перегляд), a (створення),
 *             e (зміна), d (видалення), "-" — немає доступу. Кожне наступне правило замінює попереднє для своїх сторінок.
 *   actions — права на дії (controllers/authorization/actions.js); "*" — усі.
 *   tfa     — обов'язкова двофакторна автентифікація (30.4: ролі бухгалтерії, підпису, персональних даних і адміністрування).
 *   orgs    — без призначених організацій доступу немає.
 *   scope   — кого варто обмежити касами або складами в картці користувача (підказка).
 *   admin   — застосувати може лише адміністратор: шаблон дає права на користувачів і групи.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const actions = require("./actions");
const scope = require("./access-scope");

const P = config.get("configDatabase").prefix;
const httpErr = (status, message) => Object.assign(new Error(message), { status });

// Те, що потрібно кожному працівнику: чат, структура компанії, погодження, у яких він учасник
const COMMON = [["chat", "vae"], ["company.structure", "v"], ["approvals", "v"]];
// Доступи, які не роздаються маскою: адміністрування, секрети, персональні дані
const CLOSED = [["users*", "-"], ["settings*", "-"], ["system*", "-"], ["projects.vault", "-"], ["hr.private", "-"]];
const ACCOUNTING = [
	["accounting*", "vae"], ["accounting.packs", "v"], ["accounting.params", "v"], ["accounting.policy", "v"], ["accounting.periods", "v"], ["accounting.charts", "v"], ["accounting.rules", "v"],
	["finance*", "vae"], ["finance.accounts", "v"], ["finance.budgets", "v"],
	["orders.list", "v"], ["orders.all", "v"], ["clients.list", "v"], ["clients.all", "v"], ["deals", "v"], ["deals.all", "v"],
	["products.list", "v"], ["products.stock", "vae"], ["products.cost", "v"], ["products.warehouses", "v"], ["products.suppliers", "vae"], ["products.requisitions", "v"], ["products.rfq", "v"],
	["reports", "vae"], ["settings.organizations", "v"], ["settings.rates", "vae"],
];

const TEMPLATES = [
	{ code: "owner", icon: "crown", tfa: true, admin: true, grants: [["*", "vaed"]], actions: "*" },
	{ code: "admin", icon: "user-gear", tfa: true, admin: true, grants: [...COMMON, ["users*", "vaed"], ["settings*", "vaed"], ["system*", "vaed"], ["company.structure", "vaed"], ["contact*", "vaed"], ["chat*", "vaed"], ["clients.settings", "vaed"], ["leads.settings", "vaed"], ["orders.settings", "vaed"], ["deals.settings", "vaed"], ["products.settings", "vaed"], ["mailing.settings", "vaed"]], actions: ["export", "print", "bulk"] },
	{ code: "director", icon: "user-tie", tfa: true, grants: [["*", "v"], ...CLOSED, ...COMMON, ["approvals", "vae"], ["finance.budgets", "vaed"], ["reports", "vaed"], ["analytics", "vaed"], ["orders*", "vae"], ["clients*", "vae"], ["leads*", "vae"], ["deals*", "vae"], ["projects*", "vae"], ["projects.vault", "-"]], actions: ["approve", "sign", "export", "print"] },
	{ code: "department_head", icon: "users", grants: [...COMMON, ["clients.list", "vae"], ["clients.all", "v"], ["leads.list", "vae"], ["leads.all", "v"], ["orders.list", "vae"], ["orders.all", "v"], ["deals", "vae"], ["deals.all", "v"], ["projects", "vaed"], ["projects.all", "v"], ["products.list", "v"], ["products.requisitions", "vae"], ["finance.budgets", "v"], ["analytics", "v"], ["reports", "vae"]], actions: ["approve", "export", "print", "bulk"] },
	{ code: "chief_accountant", icon: "scale-balanced", tfa: true, grants: [...ACCOUNTING, ...COMMON, ["approvals", "vae"], ["accounting*", "vaed"], ["finance*", "vaed"], ["hr*", "vaed"], ["settings.organizations", "vae"], ["settings.documents", "vae"], ["system.audit", "v"]], actions: ["approve", "post", "reverse", "reopen", "sign", "submit", "export", "print"] },
	{ code: "accountant", icon: "calculator", tfa: true, grants: [...ACCOUNTING, ...COMMON], actions: ["post", "reverse", "export", "print"] },
	{ code: "tax_specialist", icon: "file-invoice", tfa: true, grants: [...COMMON, ["accounting*", "v"], ["accounting.taxes", "vaed"], ["finance*", "v"], ["orders.list", "v"], ["orders.all", "v"], ["clients.list", "v"], ["clients.all", "v"], ["products.suppliers", "v"], ["reports", "vae"], ["settings.organizations", "v"]], actions: ["sign", "submit", "export", "print"] },
	{ code: "hr", icon: "id-card", tfa: true, grants: [...COMMON, ["hr*", "vaed"], ["hr.payroll", "v"], ["company.structure", "vaed"], ["reports", "v"]], actions: ["approve", "post", "reverse", "export", "print"] },
	{ code: "sales", icon: "handshake", grants: [...COMMON, ["clients.list", "vae"], ["leads.list", "vae"], ["orders.list", "vae"], ["deals", "vae"], ["contact*", "v"], ["products.list", "v"], ["products.stock", "v"], ["finance.contracts", "v"], ["support", "v"]], actions: ["sign", "print"] },
	{ code: "buyer", icon: "cart-shopping", grants: [...COMMON, ["products.list", "v"], ["products.suppliers", "vae"], ["products.requisitions", "vae"], ["products.rfq", "vae"], ["products.stock", "vae"], ["products.warehouses", "v"], ["products.cost", "v"], ["finance.bills", "vae"], ["finance.contracts", "vae"], ["reports", "v"]], actions: ["export", "print"] },
	{ code: "storekeeper", icon: "warehouse", scope: "warehouses", grants: [...COMMON, ["products.list", "v"], ["products.stock", "vae"], ["products.warehouses", "v"], ["products.requisitions", "va"], ["orders.list", "v"], ["orders.all", "v"]], actions: ["post", "print"] },
	{ code: "cashier", icon: "cash-register", scope: "accounts", grants: [...COMMON, ["finance.money", "va"], ["finance.fiscal", "v"], ["finance.accounts", "v"], ["finance.imprest", "va"], ["orders.list", "v"], ["orders.all", "v"], ["clients.list", "v"]], actions: ["print"] },
	{ code: "logistics", icon: "truck", scope: "warehouses", grants: [...COMMON, ["orders.list", "ve"], ["orders.all", "v"], ["products.list", "v"], ["products.stock", "vae"], ["products.warehouses", "v"], ["clients.list", "v"]], actions: ["post", "print", "bulk"] },
	{ code: "production", icon: "industry", scope: "warehouses", grants: [...COMMON, ["products.list", "v"], ["products.stock", "vae"], ["products.requisitions", "va"], ["projects", "ve"]], actions: ["post", "print"] },
	{ code: "service", icon: "screwdriver-wrench", grants: [...COMMON, ["support", "vae"], ["clients.list", "vae"], ["orders.list", "v"], ["orders.all", "v"], ["contact*", "v"], ["products.list", "v"], ["products.stock", "v"], ["projects", "ve"]], actions: ["print"] },
	{ code: "auditor", icon: "magnifying-glass-chart", tfa: true, grants: [["*", "v"], ...CLOSED, ["system.audit", "v"], ["settings.organizations", "v"], ["settings.rates", "v"], ["chat*", "-"], ["chat", "vae"], ["contact*", "-"], ["mailing*", "-"]], actions: ["export", "print"] },
	{ code: "external_accountant", icon: "user-lock", tfa: true, orgs: true, grants: [...ACCOUNTING, ["chat", "vae"], ["accounting.taxes", "vaed"], ["accounting.periods", "vae"], ["hr*", "vae"]], actions: ["post", "reverse", "submit", "export", "print"] },
];
const byCode = new Map(TEMPLATES.map((t) => [t.code, t]));

const match = (pattern, slug) => (pattern.endsWith("*") ? slug.startsWith(pattern.slice(0, -1)) : slug === pattern);
/** Права шаблону для наявних сторінок: Map(slug → { view, add, edit, delete }); сторінки без доступу не входять */
function resolve(t, slugs) {
	const out = new Map();
	const isAction = (s) => s.startsWith(actions.PREFIX);
	for (const slug of slugs) {
		if (slug === actions.PARENT.slug) continue;
		if (isAction(slug)) {
			if (t.actions === "*" || t.actions.includes(slug.slice(actions.PREFIX.length))) out.set(slug, { view: 1, add: 0, edit: 0, delete: 0 });
			continue;
		}
		let level = "-";
		for (const [pattern, l] of t.grants) if (match(pattern, slug)) level = l;
		if (level !== "-") out.set(slug, { view: 1, add: +level.includes("a"), edit: +level.includes("e"), delete: +level.includes("d") });
	}
	return out;
}

const isAdmin = async (idUser, q = pool) => (await q.query(`SELECT 1 AS x FROM \`${P}users_to_groups\` WHERE id_user = ? AND id_group = 1`, [idUser]))[0].length > 0;
const me = (req) => Number(req.user.userId || req.user.id);

/** Перелік для вибору: назва, опис, вимоги і скільки розділів та дій відкриває */
async function list(req) {
	await actions.ready();
	const [pages] = await pool.query(`SELECT slug FROM \`${P}users_permissions_pages\``);
	const slugs = pages.map((p) => p.slug);
	const admin = await isAdmin(me(req));
	return {
		rows: TEMPLATES.map((t) => {
			const r = [...resolve(t, slugs)];
			const act = r.filter(([s]) => s.startsWith(actions.PREFIX));
			return {
				code: t.code, icon: t.icon, name: req.__(`access.roles.${t.code}.name`), hint: req.__(`access.roles.${t.code}.hint`),
				tfa: !!t.tfa, orgs: !!t.orgs, scope: t.scope || null, locked: !!t.admin && !admin,
				view: r.length - act.length, edit: r.filter(([, x]) => x.edit || x.add).length, actions: act.map(([s]) => s.slice(actions.PREFIX.length)),
			};
		}),
	};
}

/**
 * Застосувати шаблон до групи: idGroup — наявна (права замінюються повністю), null — створюється нова з назвою шаблону.
 * langs — мови системи [{ id, iso }]; say(iso, key) — текст мовою.
 */
async function apply(req, code, idGroup, langs, say) {
	const t = byCode.get(String(code || ""));
	if (!t) throw httpErr(404, "access.e.template");
	await Promise.all([actions.ready(), scope.ready()]);
	const admin = await isAdmin(me(req));
	if (t.admin && !admin) throw httpErr(403, "access.e.template_admin");
	if (Number(idGroup) === 1) throw httpErr(403, "users.access.admin_locked");
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		let id = Number(idGroup) || null;
		if (id) {
			const [[g]] = await conn.query(`SELECT id FROM \`${P}users_groups\` WHERE id = ? FOR UPDATE`, [id]);
			if (!g) throw httpErr(404, "users.groups.not_found");
			// Власну групу змінює лише адміністратор — так само, як окремі права
			const [[own]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${P}users_to_groups\` WHERE id_user = ? AND id_group = ?`, [me(req), id]);
			if (Number(own.n) && !admin) throw httpErr(403, "users.access.own_group_locked");
		} else {
			const [r] = await conn.query(`INSERT INTO \`${P}users_groups\` (active, id_created_by, date_add, date_edit) VALUES (1, ?, NOW(), NOW())`, [me(req)]);
			id = r.insertId;
			for (const l of langs)
				await conn.query(`INSERT INTO \`${P}users_groups_lang\` (id_group, id_lang, name, note) VALUES (?, ?, ?, ?)`, [id, l.id, say(l.iso, `access.roles.${t.code}.name`).slice(0, 100), say(l.iso, `access.roles.${t.code}.hint`).slice(0, 500)]);
		}
		await conn.query(`UPDATE \`${P}users_groups\` SET require_tfa = ?, require_orgs = ?, date_edit = NOW() WHERE id = ?`, [t.tfa ? 1 : 0, t.orgs ? 1 : 0, id]);
		const [pages] = await conn.query(`SELECT id, slug FROM \`${P}users_permissions_pages\``);
		const rights = resolve(t, pages.map((p) => p.slug));
		await conn.query(`DELETE FROM \`${P}users_groups_permissions\` WHERE id_group = ?`, [id]);
		const rows = pages.filter((p) => rights.has(p.slug)).map((p) => [id, p.id, ...Object.values(rights.get(p.slug))]);
		if (rows.length) await conn.query(`INSERT INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES ?`, [rows]);
		await conn.commit();
		return { id, code: t.code, pages: rows.length };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/** Групи з правами на облік, гроші або відправлення звітів, які не вимагають 2FA (30.4) */
async function withoutTfa(idLang) {
	await scope.ready();
	const [rows] = await pool.query(
		`SELECT DISTINCT g.id, gl.name FROM \`${P}users_groups\` g
		   JOIN \`${P}users_groups_permissions\` x ON x.id_group = g.id
		   JOIN \`${P}users_permissions_pages\` p ON p.id = x.id_page
		   LEFT JOIN \`${P}users_groups_lang\` gl ON gl.id_group = g.id AND gl.id_lang = ?
		  WHERE g.active = 1 AND g.require_tfa = 0
		    AND ((x.can_edit = 1 AND (p.slug LIKE 'accounting.%' OR p.slug IN ('finance.money', 'finance.payments', 'finance.bank', 'hr.payroll'))) OR (x.can_view = 1 AND p.slug = 'action.submit'))
		  ORDER BY g.id`,
		[idLang]
	);
	return rows.map((r) => ({ id: Number(r.id), name: r.name || `#${r.id}` }));
}
/** Увімкнути вимогу 2FA для цих груп */
async function requireTfa(idLang) {
	const rows = await withoutTfa(idLang);
	if (rows.length) await pool.query(`UPDATE \`${P}users_groups\` SET require_tfa = 1, date_edit = NOW() WHERE id IN (?)`, [rows.map((r) => r.id)]);
	return rows;
}

module.exports = { TEMPLATES, resolve, list, apply, withoutTfa, requireTfa, isAdmin };
