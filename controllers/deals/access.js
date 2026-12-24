"use strict";

/**
 * Право "Угоди" (slug deals): перегляд, створення, зміна, видалення угод і всього, що в картці угоди.
 * До 0.0.0.8 угоди були відкриті всім, хто увійшов. Сторінка прав створюється сама при старті; щоб нічого не
 * зламати, усім наявним групам у момент створення дається повний доступ — обмежити можна в "Користувачі → Групи".
 * Визначення додаткових полів угод — право deals.settings (edit).
 * deals.all (view) — бачити всі угоди; без нього — лише свої (d.id_user) і без відповідального. Так само при
 * створенні права всі групи отримують його, щоб нічого не змінилось.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const auth = require("../authorization/authorization");

const P = config.get("configDatabase").prefix;
const SLUG = "deals";
const { createGuard } = require("../common/accessGuard");

const PAGE_NAMES = { en: "Deals", uk: "Угоди", de: "Deals", fr: "Affaires", es: "Negocios", it: "Affari", pt: "Negócios", nl: "Deals", pl: "Umowy", zh: "交易", ja: "取引", ko: "거래" };
const ALL_NAMES = { en: "Deals: all", uk: "Угоди: усі", de: "Deals: alle", fr: "Affaires : toutes", es: "Negocios: todos", it: "Affari: tutti", pt: "Negócios: todos", nl: "Deals: alle", pl: "Umowy: wszystkie", zh: "交易：全部", ja: "取引：すべて", ko: "거래: 전체" };

async function ensureOne(slug, parentId, sort, names) {
	const PG = `\`${P}users_permissions_pages\``;
	let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [slug]);
	if (page) return page.id;
	await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, ?)`, [slug, parentId, sort]);
	[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [slug]);
	if (!page) return null;
	const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
	for (const l of langs) {
		await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, names[l.iso] || names.en]);
	}
	// Зберегти доступ, який був до появи права: усі групи — повний доступ
	await pool.query(
		`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete)
		 SELECT g.id, ?, 1, 1, 1, 1 FROM \`${P}users_groups\` g`,
		[page.id]
	);
	logging.info({ module: "deals" }, `permission page ${slug} created, all groups granted`);
	return page.id;
}

let ready = null;
function ensurePage() {
	if (!ready)
		ready = (async () => {
			const id = await ensureOne(SLUG, null, 955, PAGE_NAMES);
			await ensureOne("deals.all", id, 956, ALL_NAMES);
			auth.invalidatePermissions();
		})().catch((e) => {
			ready = null;
			logging.error("[deals access] ensure page", e);
		});
	return ready;
}

// Видимість: без deals.all — лише свої угоди і без відповідального; картка чужої угоди — 404
const visibility = createGuard({
	match: /^\/(api\/)?deals\/\d+(\/|$)/,
	allSlug: "deals.all",
	table: "deals",
	ownerCol: "id_user",
	orgCol: "id_organization",
	rules: [{ re: /^\/(?:api\/)?deals\/(\d+)\//, slug: SLUG, action: "view", ids: (req, m) => [m[1]] }],
});

/** Middleware: право deals.<action>; для сторінок — сторінка 403, для API — JSON */
function need(action = "view", slug = SLUG) {
	return (req, res, next) => {
		if (auth.hasPermission(req, slug, action)) return next();
		const msg = req.__("common.no_access");
		if (req.method === "GET" && !req.xhr && !(req.headers.accept || "").includes("json")) return res.status(403).render("pages/error/404", { message: msg, error: { status: 403 } });
		return res.status(403).json({ status: "error", ok: false, message: msg, error: msg });
	};
}

module.exports = { SLUG, ensurePage, need, guard: visibility.guard, scope: visibility.scope, seeAll: visibility.seeAll, visible: visibility.visible, orgsOf: visibility.orgsOf };
