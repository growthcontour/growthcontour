"use strict";

/**
 * Skyneuron Monomarket Feed — фіди товарів для маркетплейсу Monomarket.
 *  - Сторінка /modules/skyneuronMonomarketFeed/ (право products.settings): налаштування, адреси фідів,
 *    підсумок останньої генерації й список товарів, що не пройшли вимоги (з причинами).
 *  - Товарний фід XML: /modules/skyneuronMonomarketFeed/f/<token>.xml — контент карток, лише товари в наявності.
 *  - Фід оферів JSON: /modules/skyneuronMonomarketFeed/f/<token>.json — ціни, наявність, залишки, гарантія.
 *  - Перегенерація за інтервалом (Monomarket: не рідше ніж кожні 30 хвилин) і кнопкою.
 */
const path = require("path");
const BaseModule = require("../../core/modules/modules");
const auth = require("../../controllers/authorization/authorization");
const st = require("./controllers/settings");
const generator = require("./controllers/generator");
const logging = require("../../logging/logging");

const PERM = "products.settings";

class SkyneuronMonomarketFeedModule extends BaseModule {
	constructor(config) {
		super(config);
		this.timer = null;
		this._registerRoutes();
	}

	_registerRoutes() {
		const can = (req, action) => auth.hasPermission(req, PERM, action);
		const need = (action) => (req, res, next) => (can(req, action) ? next() : res.status(403).json({ ok: false, error: req.__("catalog.common.forbidden") }));
		const json = (fn) => async (req, res) => {
			try {
				res.json({ ok: true, ...(await fn(req)) });
			} catch (e) {
				if (!e.status) logging.error(`[${st.MODULE}]`, e);
				res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : req.__("catalog.common.server_error"), errors: e.errors });
			}
		};

		// ── Сторінка налаштувань (усе рендериться на сервері) ──
		this.registerRoute({
			method: "GET",
			path: "/",
			page: true,
			middlewares: [auth.isAuthenticated],
			handler: async (req, res) => {
				if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
				const row = await st.get();
				res.render(path.join(__dirname, "views", "admin.ejs"), {
					i18n: req,
					user: req.user,
					header: { navbar: "settings" },
					perms: { edit: can(req, "edit") },
					row,
					s: row.settings,
					busy: generator.isBusy(),
					...(await st.dictionaries(req.user.id_lang || 1)),
				});
			},
		});

		// ── API ──
		this.registerRoute({ method: "POST", path: "/save/", middlewares: [auth.isAuthenticated, need("edit")], handler: json(async (req) => st.save((req.body || {}).data)) });
		this.registerRoute({ method: "POST", path: "/token/", middlewares: [auth.isAuthenticated, need("edit")], handler: json(async () => st.regenerateToken()) });
		// У фоні: великий каталог генерується хвилинами — HTTP-запит не має цього чекати
		this.registerRoute({ method: "POST", path: "/generate/", middlewares: [auth.isAuthenticated, need("edit")], handler: json(async () => generator.start()) });
		this.registerRoute({
			method: "POST",
			path: "/status/",
			middlewares: [auth.isAuthenticated, need("view")],
			handler: json(async () => {
				const row = await st.get();
				return {
					busy: generator.isBusy(),
					last_generated_at: row.last_generated_at,
					last_duration_ms: row.last_duration_ms,
					items_xml: row.items_xml,
					items_json: row.items_json,
					skipped: row.skipped,
					xml_size: row.xml_size,
					json_size: row.json_size,
					last_error: row.last_error,
					report: row.report,
				};
			}),
		});
		// Причини — одразу текстом мовою користувача
		this.registerRoute({
			method: "POST",
			path: "/problems/",
			middlewares: [auth.isAuthenticated, need("view")],
			handler: json(async (req) => {
				const reason = (k) => req.__(`modules.${st.MODULE}.reasons.${k}`);
				return { rows: (await st.get()).problems.map((r) => ({ ...r, skip: r.skip.map(reason), warn: r.warn.map(reason) })) };
			}),
		});

		// ── Публічні адреси фідів (секрет — у токені) ──
		this.registerRoute({
			method: "GET",
			path: "/f/:file",
			page: true,
			handler: async (req, res) => {
				try {
					await generator.serve(String(req.params.file), req, res);
				} catch (e) {
					logging.error(`[${st.MODULE}] serve`, e.message);
					if (!res.headersSent) res.status(500).type("text/plain").send("Error");
				}
			},
		});
	}

	async enable() {
		await st.ensureSchema();
		// Перевірка щохвилини: інтервал задається в хвилинах (5–30)
		this.timer = setInterval(() => generator.runDue().catch((e) => logging.error(`[${st.MODULE}] runDue`, e.message)), 60 * 1000);
		this.timer.unref();
		return super.enable();
	}

	async disable() {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		return super.disable();
	}
}

module.exports = SkyneuronMonomarketFeedModule;
