"use strict";

/**
 * Модуль "LiqPay" (ПриватБанк).
 *  - Сторінка /modules/liqpay/ (право orders.settings): акаунти (кілька пар ключів / ФОП), тип оплати (одразу / холд),
 *    термін дії посилання, мова сторінки оплати, статуси замовлення після оплати / холду / повернення, прив'язка до магазинів.
 *  - Панель у картці замовлення (хук displayOrderPayment, право orders.list): посилання на оплату, стан, картка й банк,
 *    оновлення, холд (списати / скасувати), повернення коштів через механізм повернень замовлення, журнал подій.
 *  - Callback /api/module/liqpay/callback/?a=<акаунт> — підпис перевіряється приватним ключем акаунта.
 *  - Звірка відкритих платежів за розкладом — на випадок втраченого callback; прострочені посилання — expired.
 *  - Список замовлень: колонка й фільтр "LiqPay".
 *  - Telegram-магазин: спосіб оплати "LiqPay" — посилання в боті й у вітрині (modules/telegramshop).
 */
const path = require("path");
const BaseModule = require("../../core/modules/modules");
const auth = require("../../controllers/authorization/authorization");
const ordersAccess = require("../../controllers/orders/access");
const { pool, P, ensureSchema } = require("./controllers/common");
const api = require("./controllers/api");
const accounts = require("./controllers/accounts");
const payments = require("./controllers/payments");
const ordersExt = require("../../core/modules/orders");
const logging = require("../../logging/logging");

const PERM_SETTINGS = "orders.settings";
const PERM_ORDERS = "orders.list";

class LiqpayModule extends BaseModule {
	constructor(config) {
		super(config);
		this.timers = [];
		this._registerHooks();
		this._registerRoutes();
	}

	_registerHooks() {
		const attr = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
		const js = (v) => JSON.stringify(v).replace(/</g, "\\u003c");
		// Картка замовлення
		this.registerHook("displayOrderPayment", (p) => {
			if (!p || !p.order || !p.can || !p.can(PERM_ORDERS, "view")) return null;
			const L = p.i18n.__("modules.liqpay.panel");
			return `<div id="liqpay-panel" class="border-bottom" data-order="${Number(p.order.id)}" data-edit="${p.can(PERM_ORDERS, "edit") ? 1 : 0}" data-settings="${p.can(PERM_SETTINGS, "view") ? 1 : 0}" data-l="${attr(JSON.stringify(L))}"></div>
<script src="/api/module/liqpay/panel/?v=${encodeURIComponent(this.version)}" defer></script>`;
		});
		// Фільтр списку замовлень: значення йде в f.ext.liqpay
		this.registerHook("displayOrdersFilters", (p) => {
			if (!p || !p.can || !p.can(PERM_ORDERS, "view")) return null;
			const L = p.i18n.__("modules.liqpay.list");
			const opts = payments.LIST_STATES.map((k) => `<option value="${k}">${attr(L["f_" + k])}</option>`).join("");
			return `<div class="col-6 col-md-2">
	<label class="section-title d-block">${attr(L.filter)}</label>
	<select class="form-select form-select-sm rounded-0" data-ext-filter="liqpay"><option value="">${attr(L.any)}</option>${opts}</select>
</div>`;
		});
		// Колонка списку
		this.registerHook("displayOrdersColumns", (p) => {
			if (!p || !p.can || !p.can(PERM_ORDERS, "view")) return null;
			const L = p.i18n.__("modules.liqpay.list");
			return `<script>
(function () {
	const L = ${js(L)};
	const BADGE = { paid: "success", hold: "primary", awaiting: "warning", failed: "danger", lost: "secondary" };
	const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
	const money = (v, c) => Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " " + esc(c || "");
	(window.ordersExtColumns = window.ordersExtColumns || []).push({
		title: L.column,
		field: "ext",
		headerSort: false,
		width: 150,
		formatter: (cell) => {
			const m = (cell.getValue() || {}).liqpay;
			if (!m) return '<span class="text-muted">—</span>';
			let h = '<span class="badge rounded-0 text-bg-' + (BADGE[m.state] || "secondary") + '">' + esc(L["s_" + m.state] || m.state) + "</span>";
			if (m.paid) h += '<div class="small text-nowrap">' + money(m.paid, m.currency) + "</div>";
			if (m.refunded) h += '<div class="small text-danger text-nowrap">−' + money(m.refunded, m.currency) + "</div>";
			if (m.url) h += '<div class="small"><a href="' + esc(m.url) + '" target="_blank" rel="noopener" data-stop-propagation>' + esc(L.link) + "</a></div>";
			return h;
		},
	});
})();
</script>`;
		});
	}

	_registerRoutes() {
		const can = (req, perm, action) => auth.hasPermission(req, perm, action);
		const need = (perm, action) => (req, res, next) => (can(req, perm, action) ? next() : res.status(403).json({ ok: false, error: req.__("catalog.common.forbidden") }));
		const errText = (req, e) => {
			if (e.status && String(e.message).startsWith("modules.")) return req.__(e.message, e.vars || {});
			if (e.status && Array.isArray(e.errors) && e.errors.length) return e.errors.map((x) => x.message).join("; ");
			return req.__("catalog.common.server_error");
		};
		const json = (fn) => async (req, res) => {
			try {
				res.json({ ok: true, ...(await fn(req)) });
			} catch (e) {
				if (!e.status) logging.error("[liqpay]", e);
				res.status(e.status || 500).json({ ok: false, error: errText(req, e) });
			}
		};
		const id = (v) => {
			const n = parseInt(v, 10);
			if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error("modules.liqpay.e.bad_id"), { status: 400 });
			return n;
		};
		const uid = (req) => req.user.userId || req.user.id;
		const authed = [auth.isAuthenticated];

		// ── Сторінка налаштувань ──
		this.registerRoute({
			method: "GET",
			path: "/",
			page: true,
			middlewares: authed,
			handler: async (req, res) => {
				if (!can(req, PERM_SETTINGS, "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
				const [[integrations], [statuses]] = await Promise.all([
					pool.query(`SELECT id, name FROM ${P}settings_integrations ORDER BY name`),
					pool.query(
						`SELECT s.id, COALESCE(sl.text, CONCAT('#', s.id)) AS name FROM ${P}orders_status s
						   LEFT JOIN ${P}orders_status_lang sl ON sl.id_status = s.id AND sl.id_lang = ?
						  ORDER BY s.id`,
						[req.user.id_lang]
					),
				]);
				res.render(path.join(__dirname, "views", "admin.ejs"), {
					i18n: req,
					user: req.user,
					header: { navbar: "modules", subnavbar: "liqpay" },
					perms: { edit: can(req, PERM_SETTINGS, "edit") },
					integrations,
					statuses,
					callback: payments.callbackUrl(0).replace(/\?a=0$/, ""),
				});
			},
		});

		// ── Скрипт панелі в картці замовлення ──
		this.registerRoute({
			method: "GET",
			path: "/panel/",
			middlewares: authed,
			handler: (req, res) => {
				res.set("Cache-Control", "private, max-age=3600");
				res.type("application/javascript");
				res.sendFile(path.join(__dirname, "views", "panel.js"), (err) => {
					if (err && !res.headersSent) res.status(404).send(`console.error("[liqpay] modules/liqpay/views/panel.js is missing on the server");`);
				});
			},
		});

		// ── Callback LiqPay: без авторизації, достовірність — підписом ──
		this.registerRoute({
			method: "POST",
			path: "/callback/",
			handler: async (req, res) => {
				try {
					await payments.callback(parseInt(req.query.a, 10) || 0, req.body || {});
					res.status(200).end();
				} catch (e) {
					if (!e.status || e.status >= 500) logging.error("[liqpay] callback:", e);
					else logging.warn("[liqpay] callback rejected:", e.message);
					res.status(e.status && e.status < 500 ? e.status : 500).end();
				}
			},
		});

		// ── Акаунти ──
		const S = (action) => [...authed, need(PERM_SETTINGS, action)];
		this.registerRoute({ method: "POST", path: "/accounts/", middlewares: S("view"), handler: json(async () => ({ rows: await accounts.list() })) });
		this.registerRoute({ method: "POST", path: "/accounts/save/", middlewares: S("edit"), handler: json(async (req) => ({ row: await accounts.save(req.body && req.body.id ? id(req.body.id) : null, req.body || {}) })) });
		this.registerRoute({ method: "POST", path: "/accounts/:id/delete/", middlewares: S("edit"), handler: json(async (req) => accounts.remove(id(req.params.id))) });
		this.registerRoute({
			method: "POST",
			path: "/accounts/:id/check/",
			middlewares: S("view"),
			handler: json(async (req) => {
				await api.check(await accounts.withKey(id(req.params.id)));
				return {};
			}),
		});

		// ── Платежі в замовленні ──
		const unlocked = async (req, res, next) => {
			const h = await ordersAccess.lockedBy(req, req.params.id);
			if (h) return res.status(423).json({ ok: false, error: req.__("orders.lock.busy", { name: h.name || "#" + h.id }) });
			next();
		};
		const O = (action) => [...authed, need(PERM_ORDERS, action), ...(action === "edit" ? [unlocked] : [])];
		this.registerRoute({ method: "POST", path: "/order/:id/", middlewares: O("view"), handler: json(async (req) => payments.forOrder(id(req.params.id))) });
		this.registerRoute({ method: "POST", path: "/order/:id/create/", middlewares: O("edit"), handler: json(async (req) => payments.create(id(req.params.id), req.body || {}, uid(req))) });
		this.registerRoute({ method: "POST", path: "/order/:id/:pid/refresh/", middlewares: O("view"), handler: json(async (req) => payments.refresh(id(req.params.id), id(req.params.pid), uid(req))) });
		this.registerRoute({ method: "POST", path: "/order/:id/:pid/complete/", middlewares: O("edit"), handler: json(async (req) => payments.complete(id(req.params.id), id(req.params.pid), (req.body || {}).amount, uid(req))) });
		this.registerRoute({ method: "POST", path: "/order/:id/:pid/release/", middlewares: O("edit"), handler: json(async (req) => payments.release(id(req.params.id), id(req.params.pid), uid(req))) });
		this.registerRoute({ method: "POST", path: "/order/:id/:pid/refund/", middlewares: O("edit"), handler: json(async (req) => payments.refund(id(req.params.id), id(req.params.pid), req.body || {}, uid(req))) });
		this.registerRoute({ method: "POST", path: "/order/:id/:pid/copied/", middlewares: O("view"), handler: json(async (req) => payments.logCopied(id(req.params.id), id(req.params.pid), uid(req))) });
		this.registerRoute({ method: "POST", path: "/order/:id/:pid/events/", middlewares: O("view"), handler: json(async (req) => payments.events(id(req.params.id), id(req.params.pid))) });
	}

	async enable() {
		await ensureSchema();
		const cfg = (this.config && this.config.config) || {};
		api.setTimeoutMs(cfg.timeout_ms);
		const every = Math.max(5, Number(cfg.reconcile_minutes) || 15) * 60 * 1000;
		const tick = () => payments.reconcileDue(cfg.reconcile_days).catch((e) => logging.error("[liqpay] reconcile:", e.message));
		this.timers = [setInterval(tick, every), setTimeout(tick, 60 * 1000)];
		this.timers.forEach((t) => t.unref());
		ordersExt.register("liqpay", { filter: payments.listFilter, rows: payments.listRows });
		return super.enable();
	}

	async disable() {
		this.timers.forEach((t) => clearTimeout(t));
		this.timers = [];
		ordersExt.unregister("liqpay");
		return super.disable();
	}
}

module.exports = LiqpayModule;
