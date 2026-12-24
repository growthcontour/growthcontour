"use strict";

/**
 * Додаткові поля запису — спільні маршрути (controllers/fields):
 *   POST /api/fields/record/        { entity, id }          — поля клієнта, угоди, договору, проєкту зі значеннями
 *   POST /api/fields/record/save/   { entity, id, values }  — зберегти
 *   POST /api/fields/links/         { entity, field, q }    — пошук запису для поля-посилання
 *   POST /api/fields/upload/:entity/:id/:field/  (файл "file") — завантажити файл у поле
 *   GET  /fields/files/:code/       — віддати файл
 * Замовлення, ліди й товари мають свої маршрути полів (зі своєю історією); пошук і файли — спільні для всіх.
 * Доступ — той самий, що до картки запису (controllers/fields/access.js), і до поля (групи).
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/fields/fields");
const fields = require("../../controllers/fields/fields");
const files = require("../../controllers/fields/files");
const links = require("../../controllers/fields/links");
const access = require("../../controllers/fields/access");
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;

// Решта сутностей зберігає поля власними маршрутами
const COMMON = ["contract", "project", "client", "deal"];
const err = (status, message) => Object.assign(new Error(message), { status });
const yesNo = (req) => [req.__("fields.yes"), req.__("fields.no")];
const fail = (req, res, e) => {
	if (!e.status) logging.error(e);
	const text = req.__(e.status ? e.message : "fields.e.server", e.params || {});
	res.status(e.status || 500).json({ ok: false, error: text, message: text });
};
const handle = (fn) => async (req, res) => {
	try {
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		fail(req, res, e);
	}
};
const auditLog = (module) => async (req, id, changes) => audit.log(req, { action: "update", module, entity: "custom_fields", id_entity: id, count: changes.length, details: { changes: changes.slice(0, 50) } });
/** Зміни полів — в історію картки: клієнт і угода мають власну, договір і проєкт — журнал дій */
const HISTORY = {
	contract: auditLog("finance"),
	project: auditLog("projects"),
	async client(req, id, changes) {
		const history = require("../../controllers/clients/history");
		const ctx = history.ctxFromReq(req);
		await pool.query(`UPDATE \`${P}clients\` SET date_edit = NOW(), id_user_edit = ? WHERE id = ?`, [ctx.id_user, id]);
		await history.write(pool, ctx, changes.map((c) => ({ id_client: id, action: "updated", entity: "field", id_entity: c.id, field: String(c.name).slice(0, 64), value_old: c.old, value_new: c.new })));
	},
	async deal(req, id, changes) {
		const name = `${req.user.first_name || ""} ${req.user.last_name || ""}`.trim() || req.user.email || "";
		const text = req.__("fields.section");
		await pool.query(`INSERT INTO \`${P}deals_audit_log\` (id_user, user_name, user_ip, entity_type, id_entity, action, field_name, value_old, value_new, description, date_add) VALUES ?`, [
			changes.map((c) => [req.user.userId || req.user.id, name, String(req.ip || "").slice(0, 45), "deal", id, "update", String(c.name).slice(0, 100), c.old, c.new, `${text}: ${c.name}`, new Date()]),
		]);
	},
};
const common = (entity) => {
	if (!COMMON.includes(entity)) throw err(400, "fields.e.entity");
	return entity;
};
/** Поле, яке користувач бачить (action = "edit" — може змінювати) */
async function fieldOf(req, entity, id, action) {
	const f = (await fields.defs(entity, req.user.id_lang, { req })).find((x) => x.id === Number(id));
	if (!f || (action === "edit" && !f.can_edit)) throw err(404, "fields.e.not_found");
	return f;
}

router.post(
	"/api/fields/record/",
	auth.isAuthenticated,
	validate(vr.record),
	handle(async (req) => {
		const { entity, id } = req.body;
		await access.assert(req, common(entity), id, "view");
		return fields.forEntity(entity, id, req.user.id_lang, yesNo(req), { req });
	})
);

router.post(
	"/api/fields/record/save/",
	auth.isAuthenticated,
	validate(vr.save),
	handle(async (req) => {
		const { entity, id, values } = req.body;
		await access.assert(req, common(entity), id, "edit");
		const changes = await fields.saveForEntity(entity, id, values, req.user.id_lang, yesNo(req), { req });
		if (changes.length) await HISTORY[entity](req, id, changes);
		return { changed: changes.length, ...(await fields.forEntity(entity, id, req.user.id_lang, yesNo(req), { req })) };
	})
);

router.post(
	"/api/fields/links/",
	auth.isAuthenticated,
	validate(vr.links),
	handle(async (req) => {
		const { entity, field, q } = req.body;
		const f = await fieldOf(req, entity, field, "view");
		if (f.type !== "link") throw err(400, "fields.e.type");
		return { rows: await links.find(req, f.settings.target, { q }, req.user.id_lang) };
	})
);

router.post(
	"/api/fields/upload/:entity/:id/:field/",
	auth.isAuthenticated,
	validate(vr.upload),
	async (req, res, next) => {
		try {
			const { entity, id, field } = req.params;
			await access.assert(req, entity, Number(id), "edit");
			req.cfField = await fieldOf(req, entity, field, "edit");
			if (!["file", "image"].includes(req.cfField.type)) throw err(400, "fields.e.type");
			next();
		} catch (e) {
			fail(req, res, e);
		}
	},
	(req, res, next) =>
		files.upload(req, res, (e) => {
			if (!e) return next();
			files.drop(req.file);
			fail(req, res, e.code === "LIMIT_FILE_SIZE" ? Object.assign(err(413, "fields.e.file_size"), { params: { mb: Math.round(files.MAX_SIZE / 1048576) } }) : e.name === "MulterError" ? err(400, "fields.e.server") : e);
		}),
	handle(async (req) => ({ file: await files.register(req.file, { entity: req.params.entity, idEntity: Number(req.params.id), field: req.cfField, idUser: req.user.userId || req.user.id }) }))
);

router.get("/fields/files/:code/", auth.isAuthenticated, validate(vr.file), async (req, res) => {
	try {
		const f = await files.byCode(req.params.code);
		await access.assert(req, f.entity, Number(f.id_entity), "view");
		await fieldOf(req, f.entity, f.id_field, "view");
		await files.serve(f, res);
	} catch (e) {
		if (!e.status) logging.error(e);
		if (!res.headersSent) res.status(e.status || 500).send(req.__(e.status ? e.message : "fields.e.server", e.params || {}));
	}
});

module.exports = router;
