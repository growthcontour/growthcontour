"use strict";

/**
 * Права розділу "Підтримка" (звернення клієнтів):
 *   support     — view: список і картки; add: нове звернення; edit: статус, пріоритет, відповідальний, коментарі; delete: видалення
 *   support.all — view: усі звернення (без нього — свої і без відповідального)
 * Сторінки прав створюються при старті; у момент створення їх отримують усі групи — обмежити можна в "Користувачі → Групи".
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const auth = require("../authorization/authorization");
const { createGuard } = require("../common/accessGuard");

const P = config.get("configDatabase").prefix;
const NAMES = {
	support: { en: "Support", uk: "Підтримка", de: "Support", fr: "Support", es: "Soporte", it: "Assistenza", pt: "Suporte", nl: "Support", pl: "Wsparcie", zh: "支持", ja: "サポート", ko: "지원" },
	"support.all": { en: "Support: all", uk: "Підтримка: усі", de: "Support: alle", fr: "Support : tous", es: "Soporte: todos", it: "Assistenza: tutti", pt: "Suporte: todos", nl: "Support: alle", pl: "Wsparcie: wszystkie", zh: "支持：全部", ja: "サポート：すべて", ko: "지원: 전체" },
};

async function ensureOne(slug, parentId, sort) {
	const PG = `\`${P}users_permissions_pages\``;
	let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [slug]);
	if (page) return page.id;
	await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, ?)`, [slug, parentId, sort]);
	[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [slug]);
	if (!page) return null;
	const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
	for (const l of langs) {
		await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, NAMES[slug][l.iso] || NAMES[slug].en]);
	}
	await pool.query(
		`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete)
		 SELECT g.id, ?, 1, 1, 1, 1 FROM \`${P}users_groups\` g`,
		[page.id]
	);
	logging.info({ module: "support" }, `permission page ${slug} created`);
	return page.id;
}

let ready = null;
function ensurePages() {
	if (!ready)
		ready = (async () => {
			const id = await ensureOne("support", null, 957);
			await ensureOne("support.all", id, 958);
			auth.invalidatePermissions();
		})().catch((e) => {
			ready = null;
			logging.error("[support access] ensure pages", e);
		});
	return ready;
}

const id = (req, m) => [m[1]];
const guard = createGuard({
	match: /^\/(api\/)?support\//,
	allSlug: "support.all",
	table: "support_tickets",
	ownerCol: "id_user",
	rules: [
		{ re: /^\/api\/support\/tickets\/create\/$/, slug: "support", action: "add" },
		{ re: /^\/api\/support\/tickets\/(\d+)\/delete\/$/, slug: "support", action: "delete", ids: id },
		{ re: /^\/api\/support\/tickets\/(\d+)\/(comments|trail)\/$/, slug: "support", action: "view", ids: id },
		{ re: /^\/api\/support\/tickets\/(\d+)\//, slug: "support", action: "edit", ids: id },
		{ re: /^\/support\/(\d+)\/$/, slug: "support", action: "view", ids: id },
		{ re: /^\/(api\/)?support\//, slug: "support", action: "view" },
	],
});

module.exports = { ...guard, ensurePages };
