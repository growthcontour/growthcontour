"use strict";

/**
 * Платежі LiqPay у замовленні: посилання на оплату, стан, деталі платежу, холд, повернення, callback, звірка за розкладом.
 * Джерело правди — таблиці modules_liqpay_*. Будь-яка зміна стану йде через applyRemote(): блокування рядка,
 * журнал подій і зміна статусу замовлення в одній транзакції.
 */
const crypto = require("crypto");
const { pool, P, T, httpErr, str, json, toMinor, fromMinor, CURRENCIES, OPEN_STATES } = require("./common");
const accounts = require("./accounts");
const api = require("./api");
const ordersNotify = require("../../../controllers/orders/notify");
const orderRefunds = require("../../../controllers/orders/refunds");
const { applyStatus, deriveOrderFlags } = require("../../../controllers/orders/statusFlags");
const { kickOutbox } = require("../../../controllers/orders/outboxProcessor");

const APP_URL = String(require("../../../config/config").get("configServer").url || "").replace(/\/+$/, "");
const logging = require("../../../logging/logging");
const CALLBACK_PATH = "/api/module/liqpay/callback/";
const callbackUrl = (idAccount) => `${APP_URL}${CALLBACK_PATH}?a=${Number(idAccount)}`;
const userName = (alias) => `TRIM(CONCAT(COALESCE(${alias}.first_name, ''), ' ', COALESCE(${alias}.last_name, '')))`;
const pad = (n) => String(n).padStart(2, "0");
/** Дата для LiqPay (expired_date): UTC "YYYY-MM-DD HH:mm:ss" */
const utc = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;

async function event(db, pay, type, status, payload, idUser) {
	await db.query(`INSERT INTO ${T.events} (id_payment, id_order, type, status, payload, id_user, date_add) VALUES (?, ?, ?, ?, ?, ?, NOW())`, [
		pay ? pay.id : null,
		pay ? pay.id_order : null,
		type,
		status || null,
		payload ? JSON.stringify(payload) : null,
		idUser || null,
	]);
}

async function orderEvent(db, idOrder, idUser, type, payload, source) {
	await db.query(`INSERT INTO ${P}orders_events (id_order, id_user, type, payload, source, date_add) VALUES (?, ?, ?, ?, ?, NOW())`, [
		idOrder,
		idUser || null,
		type,
		JSON.stringify({ provider: "liqpay", ...payload }),
		source,
	]);
}

async function loadOrder(idOrder) {
	const [[o]] = await pool.query(`SELECT id, id_integration, reference, total, total_paid, currency_iso, status FROM ${P}orders WHERE id = ? AND deleted_at IS NULL`, [idOrder]);
	if (!o) throw httpErr(404, "modules.liqpay.e.order_not_found");
	return o;
}

/** Сплачено через LiqPay (успішні платежі, без повернень) — у копійках */
async function paidMinor(idOrder) {
	const [[r]] = await pool.query(
		`SELECT COALESCE(SUM(COALESCE(p.final_amount, p.amount)), 0) - COALESCE((SELECT SUM(r.amount) FROM ${T.refunds} r WHERE r.id_order = ? AND r.id_refund IS NOT NULL AND r.status <> 'failure'), 0) AS s
		   FROM ${T.payments} p WHERE p.id_order = ? AND p.status = 'success'`,
		[idOrder, idOrder]
	);
	return Math.max(0, Number(r.s) || 0);
}

function infoOf(raw) {
	const p = json(raw, null);
	if (!p) return null;
	return { card: p.sender_card_mask2 || null, card_type: p.sender_card_type || null, bank: p.sender_card_bank || null, paytype: p.paytype || null, payment_id: p.payment_id || null };
}

function publicPayment(r, refunds) {
	const own = refunds.filter((x) => x.id_payment === Number(r.id));
	const refunded = own.filter((x) => x.status !== "failure").reduce((s, x) => s + x.minor, 0);
	const paid = r.final_amount === null ? Number(r.amount) : Number(r.final_amount);
	return {
		id: Number(r.id),
		order_id: r.order_id,
		page_url: OPEN_STATES.includes(r.status) && r.status !== "hold" ? r.page_url : null,
		amount: fromMinor(r.amount),
		final_amount: r.final_amount === null ? null : fromMinor(r.final_amount),
		refundable: r.status === "success" ? fromMinor(Math.max(0, paid - refunded)) : 0,
		currency: r.currency,
		action: r.action,
		status: r.status,
		sandbox: !!Number(r.sandbox),
		failure_reason: r.failure_reason,
		info: infoOf(r.payment_info),
		fee: r.fee === null ? null : fromMinor(r.fee),
		expires_at: r.expires_at,
		paid_at: r.paid_at,
		account: r.account_name || null,
		user: r.user_name || null,
		date_add: r.date_add,
		refunds: own.map((x) => ({ number: x.number, amount: x.amount, status: x.status, hold: x.hold, user: x.user, date_add: x.date_add })),
	};
}

/** Дані для панелі в картці замовлення */
async function forOrder(idOrder) {
	const o = await loadOrder(idOrder);
	const [[acc]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.accounts} WHERE status = 1`);
	const [rows] = await pool.query(
		`SELECT p.*, a.name AS account_name, ${userName("u")} AS user_name
		   FROM ${T.payments} p
		   LEFT JOIN ${T.accounts} a ON a.id = p.id_account
		   LEFT JOIN ${P}users u ON u.id = p.id_user
		  WHERE p.id_order = ? ORDER BY p.id DESC`,
		[idOrder]
	);
	const [refunds] = await pool.query(
		`SELECT r.id_payment, r.number, r.amount, r.status, r.id_refund, r.date_add, ${userName("u")} AS user_name
		   FROM ${T.refunds} r LEFT JOIN ${P}users u ON u.id = r.id_user WHERE r.id_order = ? ORDER BY r.id`,
		[idOrder]
	);
	const rf = refunds.map((r) => ({ id_payment: Number(r.id_payment), minor: Number(r.amount), number: r.number, amount: fromMinor(r.amount), status: r.status, hold: !r.id_refund, user: r.user_name || null, date_add: r.date_add }));
	const paid = await paidMinor(idOrder);
	const total = toMinor(o.total);
	const iso = String(o.currency_iso || "UAH").toUpperCase();
	return {
		has_accounts: Number(acc.n) > 0,
		currency: iso,
		supported: CURRENCIES.includes(iso),
		total: fromMinor(total),
		paid: fromMinor(paid),
		due: fromMinor(Math.max(0, total - paid)),
		payments: rows.map((r) => publicPayment(r, rf)),
	};
}

/**
 * Нове посилання на оплату. body: { amount (порожньо — залишок до сплати), action (pay | hold), account_id }
 */
async function create(idOrder, body, idUser) {
	if (!APP_URL) throw httpErr(500, "modules.liqpay.e.no_app_url");
	const o = await loadOrder(idOrder);
	const iso = String(o.currency_iso || "UAH").toUpperCase();
	if (!CURRENCIES.includes(iso)) throw httpErr(400, "modules.liqpay.e.currency", { cur: iso });
	const b = body || {};
	const acc = b.account_id ? await accounts.withKey(Number(b.account_id)) : await accounts.forIntegration(o.id_integration);
	if (!acc || !acc.status) throw httpErr(409, "modules.liqpay.e.no_account");
	const due = Math.max(0, toMinor(o.total) - (await paidMinor(idOrder)));
	const amount = b.amount !== undefined && b.amount !== null && b.amount !== "" ? toMinor(b.amount) : due;
	if (!(amount > 0)) throw httpErr(400, "modules.liqpay.e.amount");
	const s = acc.settings;
	const action = accounts.ACTIONS.includes(b.action) ? b.action : s.action;
	const reference = String(o.reference || o.id);
	const orderId = `${reference}-${crypto.randomBytes(3).toString("hex")}`.replace(/[^\w-]/g, "").slice(0, 60);
	const expires = new Date(Date.now() + s.validity_hours * 3600 * 1000);
	const url = api.checkoutUrl(acc, {
		action,
		amount: fromMinor(amount),
		currency: iso,
		description: String(s.description || "{order}").replace(/\{order\}/g, reference).slice(0, 280),
		order_id: orderId,
		language: s.language,
		server_url: callbackUrl(acc.id),
		...(s.result_url ? { result_url: s.result_url } : {}),
		expired_date: utc(expires),
	});

	const conn = await pool.getConnection();
	let id;
	try {
		await conn.beginTransaction();
		const [r] = await conn.query(
			`INSERT INTO ${T.payments} (id_order, id_account, order_id, page_url, amount, currency, action, status, sandbox, expires_at, id_user, date_add, date_edit)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, NOW(), NOW())`,
			[idOrder, acc.id, orderId, url, amount, iso, action, acc.sandbox ? 1 : 0, expires, idUser || null]
		);
		id = r.insertId;
		await event(conn, { id, id_order: idOrder }, "created", "created", { amount: fromMinor(amount), currency: iso, action, account: acc.name }, idUser);
		await orderEvent(conn, idOrder, idUser, "payment_link", { order_id: orderId, amount: fromMinor(amount), currency: iso }, "manual");
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	return { payment: { id, order_id: orderId, page_url: url, amount: fromMinor(amount), currency: iso, status: "created", action } };
}

/** Посилання для покупця (Telegram-магазин): невикористане, що діє ще 10+ хв, — те саме; інакше нове на залишок */
async function payUrl(idOrder) {
	const [[open]] = await pool.query(
		`SELECT page_url FROM ${T.payments} WHERE id_order = ? AND status = 'created' AND (expires_at IS NULL OR expires_at > DATE_ADD(NOW(), INTERVAL 10 MINUTE)) ORDER BY id DESC LIMIT 1`,
		[idOrder]
	);
	if (open) return open.page_url;
	return (await create(idOrder, {}, null)).payment.page_url;
}

async function loadPayment(idOrder, idPayment) {
	const [[r]] = await pool.query(`SELECT * FROM ${T.payments} WHERE id = ? AND id_order = ?`, [idPayment, idOrder]);
	if (!r) throw httpErr(404, "modules.liqpay.e.payment_not_found");
	return r;
}

/** Статус замовлення після оплати / холду / повного повернення (налаштування акаунта) */
async function orderStatus(conn, pay, st) {
	const [[a]] = await conn.query(`SELECT settings FROM ${T.accounts} WHERE id = ?`, [pay.id_account]);
	const s = accounts.settingsOf(a && a.settings);
	const target = Number({ success: s.status_paid, hold: s.status_hold, reversed: s.status_refunded }[st]) || 0;
	if (!target) return null;
	const [[o]] = await conn.query(`SELECT status FROM ${P}orders WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [pay.id_order]);
	const cur = o ? Number(o.status) : 0;
	if (!cur || cur === target) return null;
	// Оплата й холд не чіпають завершене замовлення; повне повернення — ставимо завжди
	if (st !== "reversed" && (await deriveOrderFlags(cur).catch(() => ({}))).is_final) return null;
	const r = await applyStatus(conn, pay.id_order, target, { source: "system", comment: `LiqPay: ${pay.order_id}`, extra: { via: "liqpay", order_id: pay.order_id } });
	return r ? { ...r, to: target } : null;
}

/**
 * Застосувати стан від LiqPay (callback, звірка, ручне оновлення). data — відповідь LiqPay;
 * { status: "expired" } — ручний стан (прострочене неоплачене посилання).
 */
async function applyRemote(idPayment, data, source, idUser) {
	const st = data.status === "expired" ? "expired" : api.state(data.status);
	if (!st) return { changed: false };
	const conn = await pool.getConnection();
	let changed = false;
	let res = null;
	let pay = null;
	try {
		await conn.beginTransaction();
		[[pay]] = await conn.query(`SELECT * FROM ${T.payments} WHERE id = ? FOR UPDATE`, [idPayment]);
		if (!pay) {
			await conn.rollback();
			return { changed: false };
		}
		const prev = pay.status;
		changed = prev !== st;
		// Звірка без змін у журнал не пишеться
		if (source !== "reconcile" || changed) await event(conn, pay, source, st, data, idUser);
		const info = data.payment_id ? { sender_card_mask2: data.sender_card_mask2, sender_card_type: data.sender_card_type, sender_card_bank: data.sender_card_bank, paytype: data.paytype, payment_id: data.payment_id } : null;
		const fee = Number.isFinite(Number(data.receiver_commission)) ? toMinor(data.receiver_commission) : null;
		const final = st === "success" && Number(data.amount) > 0 ? toMinor(data.amount) : null;
		await conn.query(
			`UPDATE ${T.payments}
			    SET status = ?, liqpay_status = COALESCE(?, liqpay_status), payment_id = COALESCE(?, payment_id), final_amount = COALESCE(?, final_amount),
			        failure_reason = ?, payment_info = COALESCE(?, payment_info), fee = COALESCE(?, fee),
			        paid_at = IF(? = 'success' AND paid_at IS NULL, NOW(), paid_at), date_edit = NOW()
			  WHERE id = ?`,
			[st, str(data.status, 32), str(data.payment_id, 64), final, st === "failure" ? str(data.err_description || data.err_code, 512) : null, info ? JSON.stringify(info) : null, fee, st, pay.id]
		);
		if (changed && ["success", "hold", "reversed"].includes(st)) res = await orderStatus(conn, pay, st);
		if (changed) await orderEvent(conn, pay.id_order, null, "payment", { order_id: pay.order_id, before: prev, after: st, amount: fromMinor(final || pay.amount) }, "system");
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	if (res) {
		kickOutbox();
		ordersNotify.fire(pay.id_order, "status", { to: res.to });
	}
	// Гроші: оплата замовлення → надходження (рахунок — за способом оплати); якщо оплату вже передав сайт, нічого не додається
	if (changed && st === "success")
		await require("../../../controllers/finance/money")
			.recordOrderPayment({ id_order: pay.id_order, driver: "liqpay", ref: pay.order_id, amount: fromMinor(toMinor(data.amount) || pay.amount), currency: pay.currency })
			.catch((e) => logging.error("[liqpay] money:", e.message));
	if (changed && st === "success") ordersNotify.fire(pay.id_order, "paid", { amount: fromMinor(toMinor(data.amount) || pay.amount).toFixed(2) });
	else if (res && res.flags && res.flags.is_paid && !res.was_paid) ordersNotify.fire(pay.id_order, "paid");
	if (changed && st === "success")
		require("../../../core/modules/orders").emit(pay.id_order, "liqpay.paid", { order_id: pay.order_id, payment_id: data.payment_id || null, amount: fromMinor(toMinor(data.amount) || pay.amount), currency: pay.currency, card_mask: data.sender_card_mask2 || null });
	return { changed, status: st };
}

/** Callback LiqPay (server_url): підпис приватним ключем акаунта, далі — стан */
async function callback(idAccount, body) {
	if (!idAccount) throw httpErr(400, "bad account");
	const acc = await accounts.withKey(idAccount);
	const b = body || {};
	if (!api.verify(acc.private_key, b.data, b.signature)) throw httpErr(401, "bad signature");
	const data = api.decode(b.data);
	if (!data || !data.order_id) throw httpErr(400, "bad body");
	const [[pay]] = await pool.query(`SELECT id FROM ${T.payments} WHERE order_id = ? AND id_account = ?`, [String(data.order_id), acc.id]);
	if (!pay) return { ignored: true };
	return applyRemote(pay.id, data, "callback");
}

/** Стан з LiqPay. Не знайдено й посилання прострочене — expired */
async function pull(pay, idUser) {
	const acc = await accounts.withKey(pay.id_account);
	const r = await api.status(acc, pay.order_id);
	if (r.notFound) {
		if (pay.status === "created" && pay.expires_at && new Date(pay.expires_at) < new Date()) return applyRemote(pay.id, { status: "expired" }, "reconcile", idUser);
		return { changed: false };
	}
	return applyRemote(pay.id, r, "reconcile", idUser);
}

async function refresh(idOrder, idPayment, idUser) {
	await pull(await loadPayment(idOrder, idPayment), idUser);
	return forOrder(idOrder);
}

/** Списати заблоковані кошти (холд). amount — менша сума або порожньо (уся) */
async function complete(idOrder, idPayment, amount, idUser) {
	const pay = await loadPayment(idOrder, idPayment);
	if (pay.status !== "hold") throw httpErr(409, "modules.liqpay.e.not_hold");
	const minor = amount !== undefined && amount !== null && amount !== "" ? toMinor(amount) : 0;
	if (minor && (minor <= 0 || minor > Number(pay.amount))) throw httpErr(400, "modules.liqpay.e.amount_max", { max: fromMinor(pay.amount).toFixed(2) });
	const acc = await accounts.withKey(pay.id_account);
	const r = await api.holdCompletion(acc, pay.order_id, minor ? fromMinor(minor) : null);
	await event(pool, pay, "completed", api.state(r.status), { amount: minor ? fromMinor(minor) : fromMinor(pay.amount) }, idUser);
	await pull(pay, idUser).catch(() => null);
	return forOrder(idOrder);
}

/** Скасувати холд (кошти повертаються клієнту): повернення на всю суму */
async function release(idOrder, idPayment, idUser) {
	const pay = await loadPayment(idOrder, idPayment);
	if (pay.status !== "hold") throw httpErr(409, "modules.liqpay.e.not_hold");
	const acc = await accounts.withKey(pay.id_account);
	await api.refund(acc, pay.order_id, fromMinor(pay.amount));
	await pool.query(`INSERT INTO ${T.refunds} (id_payment, id_order, id_refund, number, amount, status, id_user, date_add) VALUES (?, ?, NULL, ?, ?, 'success', ?, NOW())`, [pay.id, idOrder, `${pay.order_id}-H`, pay.amount, idUser || null]);
	await event(pool, pay, "released", "reversed", { amount: fromMinor(pay.amount) }, idUser);
	await pull(pay, idUser).catch(() => null);
	return forOrder(idOrder);
}

/**
 * Повернення коштів на картку. Оформлюється через механізм повернень замовлення (журнал, суми),
 * запит до LiqPay — у тій самій транзакції: LiqPay відмовив — у системі нічого не змінилось.
 * body: { amount, reason }
 */
async function refund(idOrder, idPayment, body, idUser) {
	const pay = await loadPayment(idOrder, idPayment);
	if (pay.status !== "success") throw httpErr(409, "modules.liqpay.e.not_paid");
	const acc = await accounts.withKey(pay.id_account);
	const b = body || {};
	const amount = Number(b.amount);
	if (!(amount > 0)) throw httpErr(400, "modules.liqpay.e.amount");
	let out = null;
	await orderRefunds.create(
		idOrder,
		{ items: [], shipping: 0, amount, reason: b.reason, restock: false, transaction_id: pay.payment_id || pay.order_id },
		idUser,
		{
			inTx: async (conn, r) => {
				const minor = toMinor(r.amount);
				const [[used]] = await conn.query(`SELECT COALESCE(SUM(amount), 0) AS s FROM ${T.refunds} WHERE id_payment = ? AND status <> 'failure' FOR UPDATE`, [pay.id]);
				const left = Number(pay.final_amount === null ? pay.amount : pay.final_amount) - Number(used.s);
				if (minor <= 0 || minor > left) throw httpErr(400, "modules.liqpay.e.amount_max", { max: fromMinor(left).toFixed(2) });
				await api.refund(acc, pay.order_id, fromMinor(minor));
				await conn.query(`INSERT INTO ${T.refunds} (id_payment, id_order, id_refund, number, amount, status, id_user, date_add) VALUES (?, ?, ?, ?, ?, 'success', ?, NOW())`, [
					pay.id,
					idOrder,
					r.id,
					String(r.number).slice(0, 64),
					minor,
					idUser || null,
				]);
				await event(conn, pay, "refund", "success", { number: r.number, amount: r.amount }, idUser);
				out = { number: r.number, amount: r.amount };
			},
		}
	);
	await pull(pay, idUser).catch(() => null);
	return { refund: out, ...(await forOrder(idOrder)) };
}

async function logCopied(idOrder, idPayment, idUser) {
	const pay = await loadPayment(idOrder, idPayment);
	await event(pool, pay, "copied", null, null, idUser);
	return {};
}

async function events(idOrder, idPayment) {
	await loadPayment(idOrder, idPayment);
	const [rows] = await pool.query(
		`SELECT e.type, e.status, e.date_add, ${userName("u")} AS user_name FROM ${T.events} e LEFT JOIN ${P}users u ON u.id = e.id_user WHERE e.id_payment = ? ORDER BY e.id DESC LIMIT 100`,
		[idPayment]
	);
	return { rows: rows.map((r) => ({ type: r.type, status: r.status, user: r.user_name || null, date_add: r.date_add })) };
}

/** Звірка за розкладом: відкриті платежі (на випадок втраченого callback) і прострочені посилання */
async function reconcileDue(days) {
	const d = Math.max(1, Number(days) || 7);
	const [rows] = await pool.query(
		`SELECT * FROM ${T.payments} WHERE status IN (?) AND date_add > NOW() - INTERVAL ? DAY AND date_edit < NOW() - INTERVAL 5 MINUTE ORDER BY id LIMIT 200`,
		[OPEN_STATES, Math.max(d, 30)]
	);
	for (const r of rows) {
		try {
			await pull(r, null);
		} catch (e) {
			logging.error(`[liqpay] reconcile ${r.order_id}:`, e.message);
		}
	}
	return rows.length;
}

/* ─── Список замовлень: колонка й фільтр ─── */
const LIST_STATES = ["paid", "hold", "awaiting", "unpaid", "none"];
const LIST_FILTERS = {
	paid: (a) => `EXISTS (SELECT 1 FROM ${T.payments} lp WHERE lp.id_order = ${a}.id AND lp.status = 'success')`,
	hold: (a) => `EXISTS (SELECT 1 FROM ${T.payments} lp WHERE lp.id_order = ${a}.id AND lp.status = 'hold')`,
	awaiting: (a) => `EXISTS (SELECT 1 FROM ${T.payments} lp WHERE lp.id_order = ${a}.id AND lp.status IN ('created', 'processing'))`,
	unpaid: (a) => `EXISTS (SELECT 1 FROM ${T.payments} lp WHERE lp.id_order = ${a}.id) AND NOT EXISTS (SELECT 1 FROM ${T.payments} lp WHERE lp.id_order = ${a}.id AND lp.status IN ('success', 'hold'))`,
	none: (a) => `NOT EXISTS (SELECT 1 FROM ${T.payments} lp WHERE lp.id_order = ${a}.id)`,
};

function listFilter(value, alias) {
	const f = LIST_FILTERS[String(value)];
	return f ? { sql: f(alias.replace(/[^\w]/g, "")), params: [] } : null;
}

async function listRows(ids) {
	const out = new Map();
	if (!ids.length) return out;
	const [rows] = await pool.query(`SELECT id_order, status, amount, final_amount, currency, page_url FROM ${T.payments} WHERE id_order IN (?) ORDER BY id DESC`, [ids]);
	const [rf] = await pool.query(`SELECT id_order, SUM(amount) AS s FROM ${T.refunds} WHERE id_order IN (?) AND id_refund IS NOT NULL AND status <> 'failure' GROUP BY id_order`, [ids]);
	const refunded = new Map(rf.map((r) => [Number(r.id_order), Number(r.s)]));
	const by = new Map();
	for (const r of rows) {
		const k = Number(r.id_order);
		if (!by.has(k)) by.set(k, []);
		by.get(k).push(r);
	}
	for (const [id, list] of by) {
		const has = (...st) => list.some((r) => st.includes(r.status));
		const state = has("success") ? "paid" : has("hold") ? "hold" : has("created", "processing") ? "awaiting" : has("failure") ? "failed" : "lost";
		const paid = list.filter((r) => r.status === "success").reduce((s, r) => s + Number(r.final_amount === null ? r.amount : r.final_amount), 0);
		const open = list.find((r) => r.status === "created" && r.page_url);
		out.set(id, { state, paid: fromMinor(paid), refunded: fromMinor(refunded.get(id) || 0), currency: list[0].currency, url: open ? open.page_url : null });
	}
	return out;
}

module.exports = { callbackUrl, forOrder, create, payUrl, refresh, complete, release, refund, logCopied, events, callback, reconcileDue, listFilter, listRows, LIST_STATES };
