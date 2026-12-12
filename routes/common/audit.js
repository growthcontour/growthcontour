const express = require("express");
const router = express.Router();

const authorizationControllers = require("../../controllers/authorization/authorization");
const { validate } = require("../../validator/core");
const vr = require("../../validator/common/audit-routes");
const connection_pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");

const P = config.get("configDatabase").prefix;
const canView = (req) => authorizationControllers.hasPermission(req, "system.audit", "view");

router.get("/audit/", authorizationControllers.isAuthenticated, async (req, res) => {
	if (!canView(req)) return res.status(403).render("pages/error/404", { message: req.__("audit.e.forbidden"), error: { status: 403 } });
	try {
		const [users] = await connection_pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM ${P}users ORDER BY name`);
		// Фільтри — лише дії й модулі, що вже є в журналі
		const [actions] = await connection_pool.query(`SELECT DISTINCT action FROM ${P}audit_log ORDER BY action`);
		const [modules] = await connection_pool.query(`SELECT DISTINCT module FROM ${P}audit_log WHERE module <> '' ORDER BY module`);
		res.render("pages/audit/index", { i18n: req, user: req.user, header: { navbar: "settings" }, users, actions: actions.map((r) => r.action), modules: modules.map((r) => r.module) });
	} catch (e) {
		logging.error(e);
		res.status(500).send(req.__("audit.e.server"));
	}
});

router.post("/api/audit/list/", authorizationControllers.isAuthenticated, validate(vr.auditList), async (req, res) => {
	if (!canView(req)) return res.status(403).json({ ok: false, error: req.__("audit.e.forbidden") });
	try {
		res.json(await audit.list(req.body || {}));
	} catch (e) {
		logging.error(e);
		res.status(500).json({ ok: false, error: req.__("audit.e.server") });
	}
});

/* ─── Журнал змін записів (ліди, клієнти, замовлення, угоди) — controllers/common/changes.js ─── */

const changes = require("../../controllers/common/changes");

router.get("/audit/changes/", authorizationControllers.isAuthenticated, async (req, res) => {
	if (!canView(req)) return res.status(403).render("pages/error/404", { message: req.__("changes.e.forbidden"), error: { status: 403 } });
	try {
		const [users] = await connection_pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM ${P}users ORDER BY name`);
		res.render("pages/audit/changes", { i18n: req, user: req.user, header: { navbar: "settings" }, users, sections: Object.keys(changes.SECTIONS) });
	} catch (e) {
		logging.error(e);
		res.status(500).send(req.__("changes.e.server"));
	}
});

router.post("/api/audit/changes/", authorizationControllers.isAuthenticated, validate(vr.auditChanges), async (req, res) => {
	if (!canView(req)) return res.status(403).json({ ok: false, error: req.__("changes.e.forbidden") });
	try {
		const r = await changes.list(req.body || {});
		// Статуси замовлень і лідів, етапи, відповідальні: id → назва мовою користувача
		const idLang = req.user.id_lang || 1;
		const ids = (pred) => [...new Set(r.data.filter(pred).flatMap((x) => [x.value_old, x.value_new]).map((v) => parseInt(v, 10)).filter((v) => v > 0))];
		const maps = {};
		const load = async (key, pred, sql) => {
			const list = ids(pred);
			if (!list.length) return;
			const [rows] = await connection_pool.query(sql, [idLang, list]);
			maps[key] = new Map(rows.map((x) => [String(x.id), x.name]));
		};
		await load("order_status", (x) => x.src === "order" && x.field === "status", `SELECT s.id, sl.text AS name FROM ${P}orders_status s LEFT JOIN ${P}orders_status_lang sl ON sl.id_status = s.id AND sl.id_lang = ? WHERE s.id IN (?)`);
		await load("lead_status", (x) => x.src === "lead" && x.field === "id_status", `SELECT s.id, sl.name FROM ${P}leads_settings_status s LEFT JOIN ${P}leads_settings_status_lang sl ON sl.id_status = s.id AND sl.id_lang = ? WHERE s.id IN (?)`);
		await load("lead_stage", (x) => x.src === "lead" && x.field === "id_stage", `SELECT s.id, sl.name FROM ${P}leads_pipeline_stages s LEFT JOIN ${P}leads_pipeline_stages_lang sl ON sl.id_stage = s.id AND sl.id_lang = ? WHERE s.id IN (?)`);
		const ul = ids((x) => ["id_manager"].includes(x.field));
		if (ul.length) {
			const [u] = await connection_pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM ${P}users WHERE id IN (?)`, [ul]);
			maps.user = new Map(u.map((x) => [String(x.id), x.name]));
		}
		const keyOf = (x) => (x.src === "order" && x.field === "status" ? "order_status" : x.src === "lead" && x.field === "id_status" ? "lead_status" : x.src === "lead" && x.field === "id_stage" ? "lead_stage" : x.field === "id_manager" ? "user" : null);
		r.data = r.data.map((x) => {
			const m = maps[keyOf(x)];
			const name = (v) => (m && v != null && m.get(String(v))) || v;
			// Підписи поля й дії з перекладів розділів; немає перекладу — як є
			const tr = (k, fb) => {
				const v = req.__(k);
				return v && v !== k ? v : fb;
			};
			const fieldText = !x.field
				? ""
				: x.src === "lead"
					? tr("leads.view.f." + x.field, x.field)
					: x.src === "client"
						? tr("clients.history.fields." + x.field, x.field)
						: x.src === "order" && x.field === "status"
							? tr("orders.events.types.status_change", x.field)
							: x.field;
			const actionText =
				x.src === "lead"
					? tr("leads.history.actions." + x.action, x.action)
					: x.src === "order"
						? tr("orders.events.types." + (x.action === "status" ? "status_change" : x.action), tr("documents.ui.ev_" + String(x.action).replace("document_", ""), x.action))
						: x.src === "client"
							? tr("clients.card.history.action." + String(x.action).split(":")[1], String(x.action).split(":")[1] || x.action)
							: x.action;
			return { ...x, old_text: name(x.value_old), new_text: name(x.value_new), field_text: fieldText, action_text: actionText };
		});
		res.json({ ok: true, ...r });
	} catch (e) {
		logging.error(e);
		res.status(500).json({ ok: false, error: req.__("changes.e.server") });
	}
});

module.exports = router;