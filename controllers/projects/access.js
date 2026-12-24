"use strict";

/**
 * Права розділу "Проєкти":
 *   projects     — view: проєкти, де користувач учасник; add: нові проєкти; edit: зміни проєктів і задач; delete: видалення
 *   projects.finance — view: ставки, суми, собівартість, маржа; edit: бюджет, ставки, позначка "виставлено в рахунку"
 *   projects.vault — сховище доступів проєкту (кожен перегляд секрету — у журналі доступу)
 *   projects.all — view: усі проєкти (без нього — лише ті, де користувач керівник або учасник, сам чи через свій відділ)
 * У межах проєкту діє роль учасника: manager — усе в проєкті; member — задачі; viewer — лише перегляд.
 * Сторінки прав створюються при старті; у момент створення їх отримують усі групи — обмежити можна в "Користувачі → Групи".
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const auth = require("../authorization/authorization");

const P = config.get("configDatabase").prefix;
const NAMES = {
	projects: { en: "Projects", uk: "Проєкти", de: "Projekte", fr: "Projets", es: "Proyectos", it: "Progetti", pt: "Projetos", nl: "Projecten", pl: "Projekty", zh: "项目", ja: "プロジェクト", ko: "프로젝트" },
	"projects.finance": {
		en: "Projects: rates and finance",
		uk: "Проєкти: ставки й фінанси",
		de: "Projekte: Sätze und Finanzen",
		fr: "Projets : taux et finances",
		es: "Proyectos: tarifas y finanzas",
		it: "Progetti: tariffe e finanze",
		pt: "Projetos: taxas e finanças",
		nl: "Projecten: tarieven en financiën",
		pl: "Projekty: stawki i finanse",
		zh: "项目：费率与财务",
		ja: "プロジェクト：単価と財務",
		ko: "프로젝트: 단가와 재무",
	},
	"projects.vault": {
		en: "Projects: access vault",
		uk: "Проєкти: сховище доступів",
		de: "Projekte: Zugangsdaten-Tresor",
		fr: "Projets : coffre des accès",
		es: "Proyectos: bóveda de accesos",
		it: "Progetti: archivio accessi",
		pt: "Projetos: cofre de acessos",
		nl: "Projecten: toegangskluis",
		pl: "Projekty: sejf dostępów",
		zh: "项目：访问凭据库",
		ja: "プロジェクト：アクセス情報保管庫",
		ko: "프로젝트: 접근 정보 보관함",
	},
	"projects.all": {
		en: "Projects: all",
		uk: "Проєкти: усі",
		de: "Projekte: alle",
		fr: "Projets : tous",
		es: "Proyectos: todos",
		it: "Progetti: tutti",
		pt: "Projetos: todos",
		nl: "Projecten: alle",
		pl: "Projekty: wszystkie",
		zh: "项目：全部",
		ja: "プロジェクト：すべて",
		ko: "프로젝트: 전체",
	},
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
	logging.info({ module: "projects" }, `permission page ${slug} created`);
	return page.id;
}

let ready = null;
function ensurePages() {
	if (!ready)
		ready = (async () => {
			const id = await ensureOne("projects", null, 955);
			await ensureOne("projects.all", id, 956);
			await ensureOne("projects.finance", id, 959);
			await ensureOne("projects.vault", id, 960);
			auth.invalidatePermissions();
		})().catch((e) => {
			ready = null;
			logging.error("[projects access] ensure pages", e);
		});
	return ready;
}

const uid = (req) => Number(req.user.userId || req.user.id);
const can = (req, action = "view") => auth.hasPermission(req, "projects", action);
const seeAll = (req) => auth.hasPermission(req, "projects.all", "view");

/** Відділ користувача (для участі через відділ) — з сесії або з бази */
async function departmentOf(req) {
	if (req._gcDepartment !== undefined) return req._gcDepartment;
	const [[u]] = await pool.query(`SELECT id_department FROM \`${P}users\` WHERE id = ?`, [uid(req)]);
	req._gcDepartment = (u && u.id_department) || null;
	return req._gcDepartment;
}

/** SQL-умова видимості проєктів (alias таблиці проєктів — p) */
async function scope(req) {
	if (seeAll(req)) return null;
	const dep = await departmentOf(req);
	return {
		sql: `(p.id_owner = ? OR p.id_user_creator = ? OR EXISTS (SELECT 1 FROM \`${P}projects_members\` m WHERE m.id_project = p.id AND (m.id_user = ?${dep ? " OR m.id_department = ?" : ""})))`,
		params: dep ? [uid(req), uid(req), uid(req), dep] : [uid(req), uid(req), uid(req)],
	};
}

/**
 * Роль користувача в проєкті: "manager" | "member" | "viewer" | null (немає доступу).
 * Право projects edit без ролі в проєкті не дає змінювати чужі проєкти; projects.all — бачити (viewer),
 * а з projects edit — керувати (manager).
 */
async function roleIn(req, idProject) {
	if (!can(req, "view")) return null;
	const [[p]] = await pool.query(`SELECT id, id_owner, id_user_creator FROM \`${P}projects\` WHERE id = ? AND deleted_at IS NULL`, [idProject]);
	if (!p) return null;
	const me = uid(req);
	let role = null;
	if (p.id_owner === me || p.id_user_creator === me) role = "manager";
	else {
		const dep = await departmentOf(req);
		const [rows] = await pool.query(`SELECT role FROM \`${P}projects_members\` WHERE id_project = ? AND (id_user = ?${dep ? " OR id_department = ?" : ""})`, dep ? [idProject, me, dep] : [idProject, me]);
		const rank = { viewer: 1, member: 2, manager: 3 };
		for (const r of rows) if (!role || rank[r.role] > rank[role]) role = r.role;
	}
	if (seeAll(req)) {
		if (can(req, "edit")) role = "manager";
		else if (!role) role = "viewer";
	}
	// Право розділу обмежує роль: без projects edit — лише перегляд
	if (role && role !== "viewer" && !can(req, "edit")) role = "viewer";
	return role;
}

/** Гроші проєктів: view — бачити ставки, суми, собівартість і маржу; edit — змінювати бюджет, ставки, позначати виставлене */
const finance = (req, action = "view") => auth.hasPermission(req, "projects.finance", action);

/** Сховище доступів: view — бачити список і відкривати секрети; edit — додавати й змінювати; delete — видаляти */
const vault = (req, action = "view") => auth.hasPermission(req, "projects.vault", action);

module.exports = { ensurePages, can, seeAll, scope, roleIn, departmentOf, uid, finance, vault };
