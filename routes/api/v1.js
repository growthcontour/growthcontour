"use strict";

/**
 * Публічний REST API v1: /api/v1/… з ключем (Authorization: Bearer gc_live_…). Специфікація — /api/v1/openapi.json.
 * Кожен маршрут описаний у ROUTES (метод, шлях, дозвіл, параметри) — з цього ж опису будується OpenAPI.
 * Відповіді: список { data, page, limit, has_more }, об'єкт { data }, помилка { error: { code, message } }.
 */
const express = require("express");
const router = express.Router();
const { rateLimit } = require("express-rate-limit");

const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const i18n = require("../../config/i18n/i18n");
const keys = require("../../controllers/api/keys");
const { sysLangSql } = require("../../helpers/lang");

const P = config.get("configDatabase").prefix;
const tSys = (phrase, vars) => i18n.__({ phrase, locale: process.env.APP_LOCALE || "en" }, vars || {});

const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};
const apiErr = (status, code, message) => Object.assign(new Error(message), { status, code });
const page = (q) => {
	const limit = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 50));
	const p = Math.max(1, parseInt(q.page, 10) || 1);
	return { limit, page: p, offset: (p - 1) * limit };
};
const since = (v) => (v && /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/.test(String(v)) ? String(v).replace("T", " ") : null);
const listOut = (rows, pg) => ({ data: rows.slice(0, pg.limit), page: pg.page, limit: pg.limit, has_more: rows.length > pg.limit });

/* ─── Опис маршрутів (і для OpenAPI) ─── */

const ROUTES = [];
/**
 * def(method, path, scope, doc, handler): path у стилі Express (/orders/:id);
 * doc: { summary, tag, query: { name: опис }, body: { name: опис } }.
 */
function def(method, path, scope, doc, handler) {
	ROUTES.push({ method, path, scope, doc });
	const mw = [keys.authenticate, limiter, dailyQuota];
	if (scope) mw.push(keys.requireScope(scope));
	router[method]("/api/v1" + path, ...mw, async (req, res) => {
		try {
			res.json(await handler(req));
		} catch (e) {
			if (!e.status) logging.error({ module: "api", err: e }, "api handler failed");
			res.status(e.status || 500).json({ error: { code: e.code || (e.status ? "bad_request" : "server_error"), message: e.status ? e.message : "Internal error", ...(e.errors ? { fields: e.errors } : {}) } });
		}
	});
}

// Ліміт запитів на ключ (налаштовується для кожного ключа, за замовчуванням 120 на хвилину)
const limiter = rateLimit({
	store: require("../../middlewares/rate-limiters").shared("apiV1"),
	windowMs: 60000,
	limit: (req) => (req.api ? Number(req.api.key.rate_per_min) || 120 : 60),
	keyGenerator: (req) => "api:" + (req.api ? req.api.key.id : "anon"),
	standardHeaders: "draft-7",
	legacyHeaders: false,
	handler: (req, res) => res.status(429).json({ error: { code: "rate_limited", message: "Too many requests for this API key" } }),
});

// Денна квота ключа (Налаштування → API; 0 = без обмежень): понад ліміт — 429 до кінця доби
async function dailyQuota(req, res, next) {
	try {
		const q = await require("../../controllers/common/quotas").hit("api_key", req.api.key.id, req);
		if (q.limit) res.set("X-Quota-Limit", String(q.limit)).set("X-Quota-Used", String(q.used));
		if (!q.ok) return res.status(429).json({ error: { code: "quota_exceeded", message: "Daily request quota for this API key is exhausted" } });
		next();
	} catch (e) {
		next(e);
	}
}

/** Лише свої записи, якщо в користувача ключа немає права "бачити всі" */
const own = (req, allRight, col) => (req.api.can(allRight, "view") ? { sql: "", params: [] } : { sql: ` AND ${col} = ?`, params: [req.api.userId] });

/* ─── Загальне ─── */

def("get", "/me", null, { tag: "General", summary: "Current API key, its permissions and user" }, async (req) => {
	const [[u]] = await pool.query(`SELECT id, email, first_name, last_name FROM \`${P}users\` WHERE id = ?`, [req.api.userId]);
	return { data: { key: { id: req.api.key.id, name: req.api.key.name, scopes: req.api.key.scopes.filter((s) => req.api.scope(s)) }, user: u } };
});

/* ─── Замовлення ─── */

const ORDER_COLS = "o.id, o.reference, o.external_id, o.external_number, o.id_integration, o.source_channel, o.status, o.financial_status, o.fulfillment_status, o.is_paid, o.is_shipped, o.is_canceled, o.currency_iso, o.total, o.total_base, o.total_paid, o.total_shipping, o.total_discount, o.id_client, o.client, o.id_user, o.note, o.date_order, o.date_add, o.date_edit";
const orderOut = (o) => ({ ...o, client: json(o.client, null), is_paid: !!o.is_paid, is_shipped: !!o.is_shipped, is_canceled: !!o.is_canceled });

def("get", "/orders", "orders:read", { tag: "Orders", summary: "List orders (newest first)", query: { status: "Status id", updated_since: "YYYY-MM-DD[ HH:MM:SS] — changed since", created_since: "Created since", page: "Page, from 1", limit: "1–100, default 50" } }, async (req) => {
	const pg = page(req.query);
	const w = ["o.deleted_at IS NULL"];
	const p = [];
	if (parseInt(req.query.status, 10)) w.push("o.status = ?") && p.push(parseInt(req.query.status, 10));
	if (since(req.query.updated_since)) w.push("o.date_edit >= ?") && p.push(since(req.query.updated_since));
	if (since(req.query.created_since)) w.push("o.date_add >= ?") && p.push(since(req.query.created_since));
	const o = own(req, "orders.all", "o.id_user");
	const [rows] = await pool.query(`SELECT ${ORDER_COLS} FROM \`${P}orders\` o WHERE ${w.join(" AND ")}${o.sql} ORDER BY o.id DESC LIMIT ? OFFSET ?`, [...p, ...o.params, pg.limit + 1, pg.offset]);
	return listOut(rows.map(orderOut), pg);
});

async function orderById(req, id) {
	const o = own(req, "orders.all", "o.id_user");
	const [[row]] = await pool.query(`SELECT ${ORDER_COLS} FROM \`${P}orders\` o WHERE o.id = ? AND o.deleted_at IS NULL${o.sql}`, [id, ...o.params]);
	if (!row) throw apiErr(404, "not_found", "Order not found");
	return row;
}

def("get", "/orders/:id", "orders:read", { tag: "Orders", summary: "Order with items" }, async (req) => {
	const row = await orderById(req, parseInt(req.params.id, 10) || 0);
	const [items] = await pool.query(`SELECT id, id_product, id_variant, sku, name, quantity, unit_price, total, total_base, attributes FROM \`${P}orders_items\` WHERE id_order = ? ORDER BY id`, [row.id]);
	// fields — додаткові поля { код: значення } (multiselect — масив id варіантів)
	const fields = await require("../../controllers/fields/fields").codesOf("order", row.id, { req });
	return { data: { ...orderOut(row), fields, items: items.map((i) => ({ ...i, attributes: json(i.attributes, null) })) } };
});

def("post", "/orders/:id/status", "orders:write", { tag: "Orders", summary: "Change order status", body: { status: "Status id (see /order-statuses)", comment: "Optional comment" } }, async (req) => {
	const row = await orderById(req, parseInt(req.params.id, 10) || 0);
	const to = parseInt((req.body || {}).status, 10);
	const [[st]] = await pool.query(`SELECT id FROM \`${P}orders_status\` WHERE id = ?`, [to || 0]);
	if (!st) throw apiErr(400, "bad_status", "Unknown status");
	if (Number(row.status) === to) return { data: { id: row.id, status: to, changed: false } };
	const { applyStatus } = require("../../controllers/orders/statusFlags");
	const conn = await pool.getConnection();
	let r;
	try {
		await conn.beginTransaction();
		r = await applyStatus(conn, row.id, to, { idUser: req.api.userId, source: "api", comment: String((req.body || {}).comment || "").slice(0, 500) });
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	if (r) {
		require("../../controllers/orders/outboxProcessor").kickOutbox();
		const notify = require("../../controllers/orders/notify");
		notify.fire(row.id, "status", { to });
		if (r.flags && r.flags.is_paid && !r.was_paid) notify.fire(row.id, "paid", {});
	}
	return { data: { id: row.id, status: to, changed: !!r } };
});

def("get", "/order-statuses", "orders:read", { tag: "Orders", summary: "Order statuses" }, async () => {
	const [rows] = await pool.query(`SELECT s.id, sl.text AS name FROM \`${P}orders_status\` s LEFT JOIN \`${P}orders_status_lang\` sl ON sl.id_status = s.id AND sl.id_lang = ${sysLangSql(P)} ORDER BY s.id`);
	return { data: rows };
});

/* ─── Ліди ─── */

const LEAD_COLS = "l.id, l.title, l.value, l.id_pipeline, l.id_stage, l.id_status, l.id_source, l.id_manager, l.id_client, l.capture_type, l.contact_info, l.utm, l.score, l.is_converted, l.date_add, l.date_edit";
const leadOut = (l) => ({ ...l, contact_info: json(l.contact_info, null), utm: json(l.utm, null), is_converted: !!l.is_converted });

def("get", "/leads", "leads:read", { tag: "Leads", summary: "List leads", query: { stage: "Stage id", status: "Status id", updated_since: "Changed since", page: "Page", limit: "1–100" } }, async (req) => {
	const pg = page(req.query);
	const w = ["l.deleted_at IS NULL"];
	const p = [];
	if (parseInt(req.query.stage, 10)) w.push("l.id_stage = ?") && p.push(parseInt(req.query.stage, 10));
	if (parseInt(req.query.status, 10)) w.push("l.id_status = ?") && p.push(parseInt(req.query.status, 10));
	if (since(req.query.updated_since)) w.push("l.date_edit >= ?") && p.push(since(req.query.updated_since));
	const o = own(req, "leads.all", "l.id_manager");
	const [rows] = await pool.query(`SELECT ${LEAD_COLS} FROM \`${P}leads\` l WHERE ${w.join(" AND ")}${o.sql} ORDER BY l.id DESC LIMIT ? OFFSET ?`, [...p, ...o.params, pg.limit + 1, pg.offset]);
	return listOut(rows.map(leadOut), pg);
});

def("get", "/leads/:id", "leads:read", { tag: "Leads", summary: "Lead" }, async (req) => {
	const o = own(req, "leads.all", "l.id_manager");
	const [[l]] = await pool.query(`SELECT ${LEAD_COLS} FROM \`${P}leads\` l WHERE l.id = ? AND l.deleted_at IS NULL${o.sql}`, [parseInt(req.params.id, 10) || 0, ...o.params]);
	if (!l) throw apiErr(404, "not_found", "Lead not found");
	return { data: { ...leadOut(l), fields: await require("../../controllers/fields/fields").codesOf("lead", l.id, { req }) } };
});

def(
	"post",
	"/leads",
	"leads:write",
	{ tag: "Leads", summary: "Create a lead (the same checks, routing and automations as in the interface)", body: { title: "Title", value: "Amount", contact: "{ name, phone, email }", id_pipeline: "Pipeline id", id_source: "Source id", note: "Note" } },
	async (req) => {
		// Від імені користувача ключа: ті самі перевірки, розподіл, автоматизації й вебхуки, що й у формі
		const fake = Object.create(req);
		fake.user = { userId: req.api.userId, id: req.api.userId, id_lang: 1 };
		fake.__ = tSys;
		try {
			const r = await require("../../controllers/leads/create").create(fake, req.body || {});
			// Додаткові поля: body.fields { код: значення }
			if (req.body && req.body.fields) await require("../../controllers/fields/fields").saveByCodes("lead", r.id, req.body.fields, 1, { req });
			return { data: { id: r.id } };
		} catch (e) {
			if (e.status) throw Object.assign(apiErr(e.status, "validation_failed", tSys(e.message)), { errors: e.errors });
			throw e;
		}
	}
);

/* ─── Додаткові поля (Налаштування → Додаткові поля) ─── */

// Змінити значення за кодами: { fields: { код: значення } }; null або "" — очистити. Відповідь — усі поля запису
async function setFields(req, entity, id, body) {
	const cf = require("../../controllers/fields/fields");
	try {
		await cf.saveByCodes(entity, id, (body || {}).fields, 1, { req });
	} catch (e) {
		if (e.status) throw apiErr(e.status, "validation_failed", tSys(e.message, e.params));
		throw e;
	}
	return { data: { id, fields: await cf.codesOf(entity, id, { req }) } };
}
def("post", "/orders/:id/fields", "orders:write", { tag: "Orders", summary: "Set custom fields", body: { fields: "{ code: value } — select: option id or name; multiselect: array; null clears" } }, async (req) => {
	const row = await orderById(req, parseInt(req.params.id, 10) || 0);
	return setFields(req, "order", row.id, req.body);
});
def("post", "/leads/:id/fields", "leads:write", { tag: "Leads", summary: "Set custom fields", body: { fields: "{ code: value } — select: option id or name; multiselect: array; null clears" } }, async (req) => {
	const o = own(req, "leads.all", "l.id_manager");
	const [[l]] = await pool.query(`SELECT l.id FROM \`${P}leads\` l WHERE l.id = ? AND l.deleted_at IS NULL${o.sql}`, [parseInt(req.params.id, 10) || 0, ...o.params]);
	if (!l) throw apiErr(404, "not_found", "Lead not found");
	return setFields(req, "lead", l.id, req.body);
});

/* ─── Клієнти ─── */

const CLIENT_COLS = "c.id, c.kind, c.display_name, c.status, c.id_lifecycle, c.id_manager, c.source, c.country, c.currency, c.score, c.date_first_contact, c.date_last_activity, c.date_add, c.date_edit";

def("get", "/clients", "clients:read", { tag: "Clients", summary: "List clients", query: { updated_since: "Changed since", q: "Search by name", page: "Page", limit: "1–100" } }, async (req) => {
	const pg = page(req.query);
	const w = ["c.deleted_at IS NULL", "c.id_merged_into IS NULL"];
	const p = [];
	if (since(req.query.updated_since)) w.push("c.date_edit >= ?") && p.push(since(req.query.updated_since));
	if (req.query.q) w.push("c.display_name LIKE ?") && p.push("%" + String(req.query.q).slice(0, 100).replace(/[%_\\]/g, "\\$&") + "%");
	const o = own(req, "clients.all", "c.id_manager");
	const [rows] = await pool.query(`SELECT ${CLIENT_COLS} FROM \`${P}clients\` c WHERE ${w.join(" AND ")}${o.sql} ORDER BY c.id DESC LIMIT ? OFFSET ?`, [...p, ...o.params, pg.limit + 1, pg.offset]);
	return listOut(rows, pg);
});

def("get", "/clients/:id", "clients:read", { tag: "Clients", summary: "Client with contacts" }, async (req) => {
	const o = own(req, "clients.all", "c.id_manager");
	const [[c]] = await pool.query(`SELECT ${CLIENT_COLS} FROM \`${P}clients\` c WHERE c.id = ? AND c.deleted_at IS NULL${o.sql}`, [parseInt(req.params.id, 10) || 0, ...o.params]);
	if (!c) throw apiErr(404, "not_found", "Client not found");
	const [contacts] = await pool.query(
		`SELECT t.code AS type, cp.value, cp.value_normalized, cp.label, cp.is_primary, cp.is_valid FROM \`${P}clients_contact_points\` cp LEFT JOIN \`${P}clients_contact_types\` t ON t.id = cp.id_contact_type WHERE cp.id_client = ? ORDER BY cp.is_primary DESC, cp.id`,
		[c.id]
	);
	return { data: { ...c, contacts, fields: await require("../../controllers/fields/fields").codesOf("client", c.id, { req }) } };
});

/* ─── Товари ─── */

const PRODUCT_SQL = `SELECT p.id, p.uuid, p.sku, p.model, p.ean, p.status, p.price, p.price_currency, p.compare_at_price, p.id_brand, p.id_category_main, p.weight, p.weight_unit, p.date_add, p.date_edit, d.name, d.slug
	   FROM \`${P}products\` p
	   LEFT JOIN \`${P}products_languages\` pl ON pl.is_primary = 1
	   LEFT JOIN \`${P}products_description\` d ON d.id_product = p.id AND d.id_lang = pl.id`;

def("get", "/products", "products:read", { tag: "Products", summary: "List products", query: { updated_since: "Changed since", sku: "Exact SKU", page: "Page", limit: "1–100" } }, async (req) => {
	const pg = page(req.query);
	const w = ["p.deleted_at IS NULL"];
	const p = [];
	if (since(req.query.updated_since)) w.push("p.date_edit >= ?") && p.push(since(req.query.updated_since));
	if (req.query.sku) w.push("p.sku = ?") && p.push(String(req.query.sku).slice(0, 64));
	const [rows] = await pool.query(`${PRODUCT_SQL} WHERE ${w.join(" AND ")} ORDER BY p.id DESC LIMIT ? OFFSET ?`, [...p, pg.limit + 1, pg.offset]);
	return listOut(rows, pg);
});

def("get", "/products/:id", "products:read", { tag: "Products", summary: "Product" }, async (req) => {
	const [[row]] = await pool.query(`${PRODUCT_SQL} WHERE p.id = ? AND p.deleted_at IS NULL`, [parseInt(req.params.id, 10) || 0]);
	if (!row) throw apiErr(404, "not_found", "Product not found");
	return { data: { ...row, fields: await require("../../controllers/fields/fields").codesOf("product", row.id, { req }) } };
});

/* ─── Діалоги ─── */

async function convById(req, id) {
	const o = own(req, "contact_center.settings", "c.id_manager");
	const [[c]] = await pool.query(
		`SELECT c.id, c.id_channel, ch.type AS channel_type, ch.name AS channel_name, c.status, c.id_manager, c.priority, c.messages_count, c.last_message_text, c.last_message_dir, c.date_last_message, c.date_first_reply, c.date_add,
		        ct.name AS contact_name, ct.username AS contact_username, ct.phone AS contact_phone, ct.email AS contact_email, ct.id_client
		   FROM \`${P}contact_center_conversations\` c JOIN \`${P}contact_center_channels\` ch ON ch.id = c.id_channel JOIN \`${P}contact_center_contacts\` ct ON ct.id = c.id_contact
		  WHERE c.id = ?${o.sql}`,
		[id, ...o.params]
	);
	if (!c) throw apiErr(404, "not_found", "Conversation not found");
	return c;
}

def("get", "/conversations", "conversations:read", { tag: "Conversations", summary: "List conversations (latest activity first)", query: { status: "open | pending | resolved | archived", page: "Page", limit: "1–100" } }, async (req) => {
	const pg = page(req.query);
	const w = ["1 = 1"];
	const p = [];
	if (["open", "pending", "resolved", "archived"].includes(req.query.status)) w.push("c.status = ?") && p.push(req.query.status);
	const o = own(req, "contact_center.settings", "c.id_manager");
	const [rows] = await pool.query(
		`SELECT c.id, c.id_channel, c.status, c.id_manager, c.messages_count, c.last_message_text, c.last_message_dir, c.date_last_message, c.date_add, ct.name AS contact_name, ct.id_client
		   FROM \`${P}contact_center_conversations\` c JOIN \`${P}contact_center_contacts\` ct ON ct.id = c.id_contact
		  WHERE ${w.join(" AND ")}${o.sql} ORDER BY c.date_last_message DESC, c.id DESC LIMIT ? OFFSET ?`,
		[...p, ...o.params, pg.limit + 1, pg.offset]
	);
	return listOut(rows, pg);
});

def("get", "/conversations/:id", "conversations:read", { tag: "Conversations", summary: "Conversation" }, async (req) => ({ data: await convById(req, parseInt(req.params.id, 10) || 0) }));

def("get", "/conversations/:id/messages", "conversations:read", { tag: "Conversations", summary: "Messages (newest first)", query: { before_id: "Older than this message id", limit: "1–100" } }, async (req) => {
	const c = await convById(req, parseInt(req.params.id, 10) || 0);
	const pg = page(req.query);
	const before = parseInt(req.query.before_id, 10) || 0;
	const [rows] = await pool.query(
		`SELECT id, direction, type, subtype, text, status, id_manager, date_add FROM \`${P}contact_center_messages\` WHERE id_conversation = ?${before ? " AND id < ?" : ""} ORDER BY id DESC LIMIT ?`,
		before ? [c.id, before, pg.limit + 1] : [c.id, pg.limit + 1]
	);
	return listOut(rows, pg);
});

def("post", "/conversations/:id/messages", "conversations:write", { tag: "Conversations", summary: "Send a text message to the client (as the key's user)", body: { text: "Message text, up to 4000 characters" } }, async (req) => {
	const c = await convById(req, parseInt(req.params.id, 10) || 0);
	const text = String((req.body || {}).text || "").trim();
	if (!text || text.length > 4000) throw apiErr(400, "bad_text", "Text is empty or longer than 4000 characters");
	const ok = await require("../../controllers/contact-center/desk").sendText(c.id, text, req.api.userId);
	if (!ok) throw apiErr(502, "send_failed", "The channel did not accept the message");
	return { data: { sent: true } };
});

/* ─── OpenAPI ─── */

function openapi() {
	const paths = {};
	for (const r of ROUTES) {
		const path = r.path.replace(/:([a-z_]+)/g, "{$1}");
		const params = [...r.path.matchAll(/:([a-z_]+)/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "integer" } }));
		for (const [name, description] of Object.entries(r.doc.query || {})) params.push({ name, in: "query", required: false, description, schema: { type: "string" } });
		const op = {
			tags: [r.doc.tag],
			summary: r.doc.summary,
			description: r.scope ? `Permission: \`${r.scope}\`` : undefined,
			parameters: params,
			responses: { 200: { description: "OK" }, 401: { description: "Missing, unknown, disabled or expired key" }, 403: { description: "No permission" }, 404: { description: "Not found" }, 429: { description: "Rate limited" } },
		};
		if (r.doc.body) op.requestBody = { required: true, content: { "application/json": { schema: { type: "object", properties: Object.fromEntries(Object.entries(r.doc.body).map(([k, d]) => [k, { description: d }])) } } } };
		(paths[path] = paths[path] || {})[r.method] = op;
	}
	const webhookEvents = require("../../controllers/api/webhooks").events();
	return {
		openapi: "3.0.3",
		info: {
			title: "Growth Contour API",
			version: "1.0.0",
			description:
				"Authentication: `Authorization: Bearer gc_live_…` (Settings → API and webhooks). A key acts as its user: permissions = key scopes ∩ user rights; without the \"see all\" right only the user's own records are returned.\n\n" +
				"Lists: `?page=1&limit=50` → `{ data, page, limit, has_more }`. Errors: `{ error: { code, message } }`.\n\n" +
				"Webhooks: POST JSON `{ id, event, created_at, data }`, headers `X-GC-Event`, `X-GC-Delivery`, `X-GC-Timestamp`, `X-GC-Signature: sha256=HMAC_SHA256(secret, timestamp + \".\" + body)`. Retries after 1, 5, 15, 60, 180 minutes. Events: " +
				webhookEvents.map((e) => "`" + e + "`").join(", ") +
				".",
		},
		servers: [{ url: (process.env.APP_URL || "").replace(/\/$/, "") + "/api/v1" }],
		components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
		security: [{ bearer: [] }],
		paths,
	};
}

router.get("/api/v1/openapi.json", (req, res) => res.json(openapi()));
router.use("/api/v1", (req, res) => res.status(404).json({ error: { code: "not_found", message: "Unknown endpoint" } }));

module.exports = router;