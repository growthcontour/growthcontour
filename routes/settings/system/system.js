const express = require("express");
const router = express.Router();

const auth = require("../../../controllers/authorization/authorization");
const logging = require("../../../logging/logging");
const system = require("../../../controllers/common/system");
const monitoring = require("../../../controllers/common/monitoring");
const { validate } = require("../../../validator/core");
const vr = require("../../../validator/settings/system");
const integrity = require("../../../controllers/common/integrity");
const quotas = require("../../../controllers/common/quotas");
const securityLog = require("../../../controllers/security/log");
const pool = require("../../../config/database/connection_pool");
const P = require("../../../config/config").get("configDatabase").prefix;
const audit = require("../../../controllers/common/audit");
const security = require("../../../controllers/security/log");

// Право system.audit: view — бачити стан, помилки й журнали; edit — повторювати черги, позначати помилки, очищати журнали
const SLUG = "system.audit";
const need = (action) => (req, res, next) => (auth.hasPermission(req, SLUG, action) ? next() : res.status(403).json({ ok: false, error: req.__("catalog.common.forbidden") }));
const handle = (fn) => async (req, res) => {
	try {
		res.json(await fn(req));
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : req.__("catalog.common.server_error") });
	}
};
// Tabulator remote чекає { last_page, data } без обгортки ok
const raw = (fn) => async (req, res) => {
	try {
		res.json(await fn(req));
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : req.__("catalog.common.server_error") });
	}
};
const userId = (req) => req.user.userId || req.user.id;

router.get("/settings/system/", auth.isAuthenticated, (req, res) => {
	if (!auth.hasPermission(req, SLUG, "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
	res.render("pages/settings/system/index", {
		i18n: req,
		user: req.user,
		header: { navbar: "settings", subnavbar: "system" },
		perms: { edit: auth.hasPermission(req, SLUG, "edit") },
		queues: Object.keys(system.QUEUES),
		jobs: Object.keys(system.JOBS),
		mon: { events: monitoring.EVENTS, channels: monitoring.CHANNELS, thresholds: monitoring.thresholds() },
		secEvents: Object.keys(securityLog.EVENTS),
	});
});

/* ─── Огляд ─── */

router.post(
	"/api/settings/system/overview/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.empty),
	handle(async () => {
		const [overview, queues, jobs, files, timeline, logs_size, errs] = await Promise.all([
			system.overview(),
			system.queues(),
			system.jobs(),
			system.logFiles(),
			system.errorsTimeline(48).catch(() => []),
			system.dirSize(system.LOG_ROOT).catch(() => null),
			system.errors({ status: "open", size: 10 }).catch(() => ({ stats: {} })),
		]);
		// Оповіщення: скільки отримувачів і останні надіслані
		const [[recN]] = await pool.query(`SELECT COUNT(*) AS n FROM ${P}notif_recipients WHERE scope = 'system.monitoring'`).catch(() => [[{ n: 0 }]]);
		const [lastMon] = await pool
			.query(
				`SELECT MIN(created_at) AS at, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.title')) AS title FROM ${P}notif_events
				  WHERE event_type LIKE 'system.monitoring.%' AND event_type <> 'system.monitoring.test' AND created_at > NOW() - INTERVAL 30 DAY
				  GROUP BY JSON_UNQUOTE(JSON_EXTRACT(payload, '$.at')), title ORDER BY at DESC LIMIT 3`
			)
			.catch(() => [[]]);
		const perf = system.performance();
		const errors_day = timeline.slice(-24).reduce((s, x) => s + x.n, 0);
		return {
			ok: true,
			...overview,
			queues,
			jobs,
			files,
			timeline,
			errors_day,
			logs_size,
			error_groups: errs.stats || {},
			errors_missing: !!errs.missing,
			loop: perf.loop,
			pools: perf.pools,
			minutes: perf.minutes,
			started_at: perf.started_at,
			integrity: integrity.status(),
			quotas: await quotas.usage().catch(() => []),
			security: await securityLog.summary().catch(() => null),
			mon: { recipients: Number(recN.n) || 0, last: lastMon },
		};
	})
);

/* ─── Оповіщення моніторингу, цілісність, журнал безпеки ─── */

router.post("/api/settings/system/monitoring/", auth.isAuthenticated, need("view"), validate(vr.empty), handle(async () => ({ ok: true, ...(await monitoring.state()) })));
router.post("/api/settings/system/monitoring/recipients/", auth.isAuthenticated, need("view"), validate(vr.empty), handle(async (req) => ({ ok: true, rows: await monitoring.getRecipients(req.user.id_lang || 1) })));
router.post(
	"/api/settings/system/monitoring/recipients/save/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.recipients),
	handle(async (req) => {
		await monitoring.saveRecipients(req.body || {});
		audit.log(req, { action: "monitoring_recipients", module: "system", entity: "monitoring", count: 1 });
		return { ok: true };
	})
);
router.post("/api/settings/system/monitoring/test/", auth.isAuthenticated, need("edit"), validate(vr.empty), handle(async () => ({ ok: true, ...(await monitoring.test()) })));
router.post("/api/settings/system/integrity/", auth.isAuthenticated, need("view"), validate(vr.empty), handle(async () => ({ ok: true, integrity: integrity.status() })));
router.post(
	"/api/settings/system/integrity/run/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.empty),
	handle(async (req) => {
		const r = await integrity.run({ source: "manual", req });
		audit.log(req, { action: "integrity_run", module: "system", entity: "integrity", count: 1, details: { problems: r.problems } });
		return { ok: true, integrity: r };
	})
);
router.post("/api/settings/system/security/", auth.isAuthenticated, need("view"), validate(vr.security), handle(async (req) => ({ ok: true, ...(await securityLog.list(req.body || {})) })));

/* ─── Черги ─── */

router.post(
	"/api/settings/system/queue/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.queue),
	raw(async (req) => {
		const b = req.body || {};
		return system.queueRows(String(b.key), String(b.status), parseInt(b.page, 10) || 1, parseInt(b.size, 10) || 50);
	})
);

router.post(
	"/api/settings/system/queue/retry/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.queueRetry),
	handle(async (req) => {
		const b = req.body || {};
		const r = await system.retryQueue(String(b.key), b.ids);
		audit.log(req, { action: "queue_retry", module: "system", entity: String(b.key), count: r.retried });
		return { ok: true, ...r };
	})
);

/* ─── Помилки (згруповані) ─── */

router.post("/api/settings/system/errors/", auth.isAuthenticated, need("view"), validate(vr.errors), raw(async (req) => system.errors(req.body || {})));

router.post(
	"/api/settings/system/errors/:id/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.id),
	handle(async (req) => {
		const id = parseInt(req.params.id, 10);
		if (!id) throw Object.assign(new Error("Bad id"), { status: 400 });
		return { ok: true, row: await system.errorDetail(id) };
	})
);

router.post(
	"/api/settings/system/errors-set/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.errorsSet),
	handle(async (req) => {
		const b = req.body || {};
		const r = await system.errorsSet(b.ids, String(b.status), userId(req));
		audit.log(req, { action: "errors_" + String(b.status), module: "system", entity: "system_errors", count: r.changed });
		return { ok: true, ...r };
	})
);

router.post(
	"/api/settings/system/errors-purge/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.errorsPurge),
	handle(async (req) => {
		const r = await system.errorsPurge(parseInt((req.body || {}).days, 10) || 30);
		audit.log(req, { action: "errors_purge", module: "system", entity: "system_errors", count: r.deleted });
		return { ok: true, ...r };
	})
);

router.post(
	"/api/settings/system/errors-delete/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.ids),
	handle(async (req) => {
		const r = await system.errorsDelete((req.body || {}).ids);
		audit.log(req, { action: "errors_delete", module: "system", entity: "system_errors", count: r.deleted });
		return { ok: true, ...r };
	})
);

/* ─── Журнали ─── */

router.post(
	"/api/settings/system/logs/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.logs),
	raw(async (req) => {
		const b = req.body || {};
		return system.logs(String(b.file), b);
	})
);

router.get("/api/settings/system/logs/download/", auth.isAuthenticated, need("view"), validate(vr.logFile), security.exportTracked("system_log"), async (req, res) => {
	try {
		const key = String(req.query.file || "");
		const file = await system.logPath(key);
		res.download(file, key.replace(/[^\w.-]+/g, "_") + (file.endsWith(".jsonl") ? ".jsonl" : ".log"));
	} catch (e) {
		res.status(e.status || 500).type("text/plain; charset=utf-8").send(e.message);
	}
});

router.post(
	"/api/settings/system/logs/clear/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.logClear),
	handle(async (req) => {
		const key = String((req.body || {}).file || "");
		await system.clearLog(key);
		audit.log(req, { action: "log_clear", module: "system", entity: key, count: 1 });
		return { ok: true };
	})
);

/* ─── Продуктивність ─── */

router.post("/api/settings/system/performance/", auth.isAuthenticated, need("view"), validate(vr.empty), handle(async () => ({ ok: true, ...system.performance() })));

// Деталі: маршрут (за ключем "METHOD /route"), SQL (за формою), окремі повільні записи журналу, усе по одному запиту
router.post("/api/settings/system/performance/route/", auth.isAuthenticated, need("view"), validate(vr.route), handle(async (req) => ({ ok: true, row: system.routeDetail((req.body || {}).key) })));
router.post("/api/settings/system/performance/sql/", auth.isAuthenticated, need("view"), validate(vr.sql), handle(async (req) => ({ ok: true, row: system.sqlDetail((req.body || {}).sql) })));
router.post("/api/settings/system/performance/slow/", auth.isAuthenticated, need("view"), validate(vr.slow), raw(async (req) => system.slowLog(req.body || {})));
router.post("/api/settings/system/trace/", auth.isAuthenticated, need("view"), validate(vr.trace), handle(async (req) => ({ ok: true, ...(await system.trace((req.body || {}).req_id)) })));

router.post(
	"/api/settings/system/performance/reset/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.empty),
	handle(async (req) => {
		system.resetMetrics();
		audit.log(req, { action: "metrics_reset", module: "system", entity: "metrics", count: 1 });
		return { ok: true };
	})
);

module.exports = router;