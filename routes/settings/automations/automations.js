"use strict";

/**
 * Налаштування → Автоматизації: візуальний редактор "тригер → умови → дії" для всіх сутностей (controllers/automation/engine.js).
 * Право settings.automations: view — бачити, edit — створювати, змінювати, вмикати, delete — видаляти.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../../controllers/authorization/authorization");
const logging = require("../../../logging/logging");
const { validate } = require("../../../validator/core");
const vr = require("../../../validator/settings/automations");
const audit = require("../../../controllers/common/audit");
const engine = require("../../../controllers/automation/engine");

const SLUG = "settings.automations";
const need = (action) => (req, res, next) => (auth.hasPermission(req, SLUG, action) ? next() : res.status(403).json({ ok: false, message: req.__("automations.e.forbidden") }));
const id = (v) => parseInt(v, 10) || 0;

/** Помилка → JSON з перекладом (параметр вузла — з назвами вузла й поля) */
function fail(req, res, e) {
	if (!e.status) {
		logging.error(e);
		return res.status(500).json({ ok: false, message: req.__("automations.e.server") });
	}
	const message = e.node ? req.__("automations.e.param", { node: req.__("automations.n." + e.node), param: req.__("automations.p." + e.param) }) : req.__(e.message);
	return res.status(e.status).json({ ok: false, message });
}
const handle = (fn) => async (req, res) => {
	try {
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		fail(req, res, e);
	}
};

/**
 * Каталог редактора з підписами мовою користувача: сторінка не тримає словників перекладу —
 * кожен вузол, подія, поле, параметр і варіант уже має label.
 */
function labelled(req, cat) {
	const t = (k) => req.__(k);
	const opt = (param, v) => ({ id: v, name: t("automations.o." + param + "." + (v === "" ? "none" : v)) });
	const params = (list) => (list || []).map((p) => ({ ...p, label: t(p.label_key || "automations.p." + p.key), options: p.options ? p.options.map((v) => opt(p.key, v)) : undefined }));
	return {
		ops: Object.fromEntries(Object.entries(cat.ops).map(([type, ops]) => [type, ops.map((op) => ({ id: op, name: t("automations.op." + op) }))])),
		groups: ["main", "accounting"].filter((g) => cat.entities.some((e) => e.group === g)).map((g) => ({ key: g, label: t("automations.group." + g) })),
		common: Object.fromEntries(Object.entries(cat.common).map(([type, d]) => [type, { kind: d.kind, label: t("automations.n." + type), params: params(d.params) }])),
		entities: cat.entities.map((e) => ({
			key: e.key,
			group: e.group,
			label: t(e.label_key || "automations.entity." + e.key),
			events: e.events.map((ev) => ({ key: ev.key, filter: ev.filter, label: t(ev.label || "automations.ev." + e.key + "." + ev.key), params: ev.params ? params(ev.params) : undefined })),
			// Додаткові поля (cf_…) — назва вже мовою користувача
			fields: e.fields.map((f) => ({ ...f, label: f.custom ? f.label : t(f.label_key || (f.context ? "automations.f.common." + f.key : "automations.f." + e.key + "." + f.key)), options: f.options ? f.options.map((v) => opt(f.key, v)) : undefined })),
			actions: e.actions.map((a) => ({ type: a.type, kind: "act", label: t(a.label_key || "automations.n." + a.type), params: params(a.params) })),
			vars: e.vars || [],
			// Фільтр події з фіксованим переліком (статуси діалогу) — підписи як у варіантів поля "status"
			dicts: { ...e.dicts, ...Object.fromEntries(e.events.filter((ev) => ev.filter && ev.options).map((ev) => [ev.filter, ev.options.map((v) => opt("status", v))])) },
		})),
	};
}

router.get("/settings/automations/", auth.isAuthenticated, auth.checkPermission(SLUG, "view"), validate(vr.settingsAutomationsPage), async (req, res) => {
	try {
		const cat = labelled(req, await engine.catalog(req.user.id_lang || 1));
		const entity = cat.entities.some((x) => x.key === req.query.entity) ? req.query.entity : "";
		res.render("pages/settings/automations/index", {
			i18n: req,
			user: req.user,
			header: { navbar: "settings" },
			cat,
			entity,
			canEdit: auth.hasPermission(req, SLUG, "edit"),
			canDelete: auth.hasPermission(req, SLUG, "delete"),
			templates: require("../../../controllers/automation/templates").list(req),
		});
	} catch (e) {
		logging.error(e);
		res.status(500).send(req.__("automations.e.server"));
	}
});

router.post("/api/settings/automations/list/", auth.isAuthenticated, need("view"), validate(vr.settingsAutomationsList), handle(async () => ({ rows: await engine.list() })));

router.post(
	"/api/settings/automations/get/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.settingsAutomationsGet),
	handle(async (req) => {
		const n = id((req.body || {}).id);
		const [automation, runs] = await Promise.all([engine.get(n), engine.runs(n)]);
		return { automation, runs };
	})
);

router.post(
	"/api/settings/automations/save/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.settingsAutomationsSave),
	handle(async (req) => {
		const b = req.body || {};
		const n = await engine.save(id(b.id) || null, b, req.user.userId || req.user.id);
		audit.log(req, { action: "save", module: "settings", entity: "automation", id_entity: n, count: 1 });
		return { id: n };
	})
);

// Готовий сценарій → новий сценарій (вимкнений), далі — перевірити в редакторі й увімкнути
router.post(
	"/api/settings/automations/template/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.settingsAutomationsTemplate),
	handle(async (req) => {
		const key = String((req.body || {}).key || "");
		const tpl = require("../../../controllers/automation/templates").build(key);
		const n = await engine.save(null, { name: req.__("automations.tpl." + key + ".name"), status: 0, graph: tpl.graph }, req.user.userId || req.user.id);
		audit.log(req, { action: "template", module: "settings", entity: "automation", id_entity: n, count: 1, details: { template: key } });
		return { id: n };
	})
);

// Версії сценарію (попередні стани до кожного збереження) і граф версії для редактора
router.post("/api/settings/automations/versions/", auth.isAuthenticated, need("view"), validate(vr.settingsAutomationsVersions), handle((req) => engine.versions(id((req.body || {}).id))));
router.post("/api/settings/automations/version/", auth.isAuthenticated, need("view"), validate(vr.settingsAutomationsVersion), handle((req) => engine.version(id((req.body || {}).id), id((req.body || {}).id_version))));
// Тестовий прогін на реальному записі: дії не виконуються { graph, id_entity }
router.post("/api/settings/automations/dry-run/", auth.isAuthenticated, need("view"), validate(vr.automationsDryRun), handle((req) => engine.dryRun(req.body || {})));

router.post(
	"/api/settings/automations/status/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.settingsAutomationsStatus),
	handle(async (req) => {
		const b = req.body || {};
		await engine.setStatus(id(b.id), Number(b.status) === 1);
		return {};
	})
);

router.post(
	"/api/settings/automations/run/stop/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.automationsRunStop),
	handle(async (req) => {
		await engine.stopRun(id((req.body || {}).id));
		return {};
	})
);

// Повторити кроки запуску, що закінчились помилкою
router.post(
	"/api/settings/automations/run/retry/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.automationsRunStop),
	handle(async (req) => {
		const n = id((req.body || {}).id);
		await engine.retryRun(n);
		audit.log(req, { action: "retry", module: "settings", entity: "automation_run", id_entity: n, count: 1 });
		return {};
	})
);

router.post(
	"/api/settings/automations/delete/",
	auth.isAuthenticated,
	need("delete"),
	validate(vr.settingsAutomationsDelete),
	handle(async (req) => {
		const n = id((req.body || {}).id);
		await engine.remove(n);
		audit.log(req, { action: "delete", module: "settings", entity: "automation", id_entity: n, count: 1 });
		return {};
	})
);

module.exports = router;