const connection_pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const configDatabase = config.get("configDatabase");
const logging = require("../../logging/logging");
const crypto = require("crypto");

const { resolveClient } = require("../clients/service");
const clientsHistory = require("../clients/history");
const ordersNotify = require("./notify");
const clientStats = require("../clients/stats");
const normalize = require("../clients/normalize");
const currencyLib = require("./currency");
const { resolveRate, toBase } = currencyLib;
const { deriveOrderFlags } = require("./statusFlags");
const orderStock = require("../catalog/products/order-stock");

const P = configDatabase.prefix;

// Дефолти — узгодь зі своїми довідниками
const DEFAULT_STATUS_ID = 1;
const DEFAULT_DELIVERY_ID = 1;
const DEFAULT_PAYMENT_ID = 1;
const DEFAULT_LANG_ID = 1;
const MAX_ATTEMPTS = 5;
const BATCH = 10;
const STALE_MIN = 10;
const RETRY_DELAY_MS = 15000;
// Префікс номера замовлення, якщо в інтеграції (сайті) свій не задано: Налаштування → Інтеграції → "Префікс замовлень"
const DEFAULT_ORDER_PREFIX = "ORD-";

// Номер замовлення: уже збережений або префікс сайту + id (000033)
const orderReference = async (conn, orderId) => {
	const [[r]] = await conn.query(
		`SELECT o.reference, i.order_prefix
		   FROM \`${P}orders\` o
		   LEFT JOIN \`${P}settings_integrations\` i ON i.id = o.id_integration
		  WHERE o.id = ? LIMIT 1`,
		[orderId]
	);
	if (r && r.reference) return r.reference;
	return ((r && r.order_prefix) || DEFAULT_ORDER_PREFIX) + String(orderId).padStart(6, "0");
};

const FINANCIAL = ["pending", "authorized", "paid", "partially_paid", "partially_refunded", "refunded", "voided"];
const FULFILLMENT = ["unfulfilled", "partial", "fulfilled", "returned"];
const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const toDbDateTime = (v) => {
	if (!v) return null;
	const d = new Date(v);
	return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 19).replace("T", " ");
};

// Збірка похідних значень із конверта (спільна для create та update)
const deriveOrderValues = (body) => {
	const items = Array.isArray(body.items) ? body.items : [];
	const itemsSum = round4(items.reduce((s, it) => s + (Number(it.total) || 0), 0));
	const sum = body.summary || {};
	const total_products = round4(sum.total_products != null ? sum.total_products : itemsSum);
	const total = round4(sum.total != null ? sum.total : total_products);

	const financial_status = FINANCIAL.includes(body.status?.financial_status) ? body.status.financial_status : "pending";
	const fulfillment_status = FULFILLMENT.includes(body.status?.fulfillment_status) ? body.status.fulfillment_status : "unfulfilled";

	const custom_fields = {
		...(body.custom_fields && typeof body.custom_fields === "object" ? body.custom_fields : {}),
		_payment_method: body.payment?.method_title || body.payment?.method_code || null,
		_delivery_method: body.delivery?.method_title || body.delivery?.method_code || null,
	};
	// UTM замовлення (наскрізна аналітика): body.utm = { source, medium, campaign, term, content }
	const utm = body.utm && typeof body.utm === "object" ? body.utm : null;
	if (utm) {
		const u = {};
		for (const k of ["source", "medium", "campaign", "term", "content"]) if (utm[k]) u[k] = String(utm[k]).trim().slice(0, 100);
		if (Object.keys(u).length) custom_fields._utm = u;
	}
	// Кліки рекламних систем для передачі конверсій (controllers/analytics/conversions.js):
	// body.click = { gclid, fbclid, fbp, fbc, ga_client_id, ip, user_agent } (ті самі ключі приймаються й у body.utm)
	const clickSrc = { ...(utm || {}), ...(body.click && typeof body.click === "object" ? body.click : {}) };
	const click = {};
	for (const k of ["gclid", "fbclid", "fbp", "fbc", "ga_client_id", "ip"]) if (clickSrc[k]) click[k] = String(clickSrc[k]).trim().slice(0, 255);
	if (clickSrc.user_agent) click.user_agent = String(clickSrc.user_agent).trim().slice(0, 500);
	if (Object.keys(click).length) custom_fields._click = click;

	return {
		items,
		itemsSum,
		sum,
		total_products,
		total,
		financial_status,
		fulfillment_status,
		custom_fields,
		total_discount: round4(sum.total_discount),
		total_shipping: round4(sum.total_shipping),
		total_wrapping: round4(sum.total_wrapping),
		total_tax: round4(sum.total_tax),
		total_tips: round4(sum.total_tips),
		total_paid: round4(sum.total_paid),
	};
};

// Хеш стану джерела для echo-захисту: враховує лише те, чим володіє джерело
const computeSyncHash = (body) => {
	const v = deriveOrderValues(body);
	const shape = {
		items: (v.items || []).map((it) => ({
			p: it.external_product_id,
			s: it.sku,
			q: Number(it.quantity) || 0,
			u: round4(it.unit_price),
			t: round4(it.total),
		})),
		fin: v.financial_status,
		ful: v.fulfillment_status,
		ext_status: body.status?.external_status ?? null,
		totals: { p: v.total_products, d: v.total_discount, s: v.total_shipping, t: v.total, paid: v.total_paid },
		addr: (Array.isArray(body.addresses) ? body.addresses : []).map((a) => ({
			ty: a.type,
			c: a.city,
			cr: a.city_ref || null,
			w: a.warehouse,
			wr: a.warehouse_ref || null,
			d: a.meta && a.meta.delivery ? a.meta.delivery : null,
			a1: a.address_1,
			ph: a.phone,
		})),
		note: body.note || null,
	};
	return crypto.createHash("sha256").update(JSON.stringify(shape)).digest("hex");
};

// Резолв сирого статусу джерела → id_status CRM через orders_status_map
const resolveStatusId = async (conn, id_integration, externalStatus) => {
	if (externalStatus == null || externalStatus === "") return null;
	const [[row]] = await conn.query(
		`SELECT id_status FROM \`${P}orders_status_map\`
     WHERE external_status = ? AND direction IN ('in','both')
       AND (id_integration <=> ? OR id_integration IS NULL)
     ORDER BY (id_integration IS NOT NULL) DESC LIMIT 1`,
		[String(externalStatus), id_integration]
	);
	return row ? row.id_status : null;
};

// Вставка дочірніх рядків замовлення (items, totals, addresses).
// Використовується і при створенні, і при оновленні (після очистки старих).
/** Операції з грошима за оплатами й поверненнями замовлення (controllers/finance/money.syncOrder) */
const syncMoney = async (conn, orderId) => {
	try {
		await require("../finance/money").syncOrder(conn, orderId);
	} catch (e) {
		logging.error("[money sync]", orderId, e);
	}
};

const insertOrderChildren = async (conn, orderId, body, rate = 1) => {
	const items = Array.isArray(body.items) ? body.items : [];
	for (const it of items) {
		await conn.query(
			`INSERT INTO \`${P}orders_items\`
        (id_order, external_product_id, sku, name, type, quantity,
         unit_price, unit_price_wt, discount, tax_rate, total, total_base, attributes, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[orderId, it.external_product_id != null ? String(it.external_product_id) : null, it.sku || null, it.name || "—", it.type || "product", Number(it.quantity) || 0, round4(it.unit_price), round4(it.unit_price_wt != null ? it.unit_price_wt : it.unit_price), round4(it.discount), Number(it.tax_rate) || 0, round4(it.total), toBase(it.total, rate), it.attributes && typeof it.attributes === "object" ? JSON.stringify(it.attributes) : null, it.meta && typeof it.meta === "object" ? JSON.stringify(it.meta) : null]
		);
	}

	let so = 1;
	for (const t of Array.isArray(body.totals) ? body.totals : []) {
		await conn.query(`INSERT INTO \`${P}orders_totals\` (id_order, code, title, value, sort_order) VALUES (?, ?, ?, ?, ?)`, [orderId, (t.code || "").slice(0, 32), (t.title || "").slice(0, 255), round4(t.value), t.sort_order != null ? t.sort_order : so++]);
	}

	for (const a of Array.isArray(body.addresses) ? body.addresses : []) {
		await conn.query(
			`INSERT INTO \`${P}orders_addresses\`
        (id_order, type, firstname, lastname, middlename, company, phone, email,
         country, region, city, city_ref, address_1, address_2, warehouse, warehouse_ref, postcode, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[orderId, a.type === "billing" ? "billing" : "shipping", a.firstname || null, a.lastname || null, a.middlename || null, a.company || null, a.phone || null, a.email || null, a.country || null, a.region || null, a.city || null, a.city_ref || null, a.address_1 || null, a.address_2 || null, a.warehouse || null, a.warehouse_ref || null, a.postcode || null, a.meta && typeof a.meta === "object" ? JSON.stringify(a.meta) : null]
		);
	}

	// Оплати. Сайт може повернути оплату, яку система вже записала сама (передала йому статус "оплачено"), — вона не задвоюється
	const [known] = await conn.query(`SELECT amount FROM \`${P}orders_payments\` WHERE id_order = ? AND driver IS NOT NULL AND status = 'paid'`, [orderId]);
	const own = known.map((r) => round4(r.amount));
	for (const p of Array.isArray(body.payments) ? body.payments : []) {
		const st = ["pending", "authorized", "paid", "failed", "refunded", "partially_refunded"].includes(p.status) ? p.status : "pending";
		const same = st === "paid" ? own.indexOf(round4(p.amount)) : -1;
		if (same >= 0) {
			own.splice(same, 1);
			continue;
		}
		await conn.query(
			`INSERT INTO \`${P}orders_payments\`
        (id_order, id_payment, transaction_id, amount, currency_iso, status, paid_at, raw, date_add)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, NOW())`,
			[orderId, p.transaction_id || null, round4(p.amount), (p.currency_iso || body.currency?.iso || currencyLib.BASE_CURRENCY).toUpperCase().slice(0, 3), st, toDbDateTime(p.paid_at), p.raw && typeof p.raw === "object" ? JSON.stringify(p.raw) : null]
		);
	}

	// Збори / комісії
	for (const f of Array.isArray(body.fees) ? body.fees : []) {
		await conn.query(
			`INSERT INTO \`${P}orders_fees\` (id_order, type, title, amount, date_add)
       VALUES (?, ?, ?, ?, NOW())`,
			[orderId, (f.type || "other").slice(0, 64), f.title || null, round4(f.amount)]
		);
	}

	// Знижки
	for (const d of Array.isArray(body.discounts) ? body.discounts : []) {
		await conn.query(
			`INSERT INTO \`${P}orders_discounts\` (id_order, code, name, type, value, date_add)
       VALUES (?, ?, ?, ?, ?, NOW())`,
			[orderId, d.code || null, d.name || d.title || null, d.type || null, round4(d.value)]
		);
	}
};

// ─── Оновлення існуючого замовлення (upsert-гілка) ────────────────────────
// Оновлює ЛИШЕ те, чим володіє джерело: суми, статуси, note, склад/адреси.
// НЕ чіпає: id_client, снапшот client, нотатки, документи, повернення.
const updateOrderFromPayload = async (conn, orderId, body, ctx) => {
	const { id_integration, external_id, syncHash } = ctx;
	const v = deriveOrderValues(body);

	// 1) Поточний стан (для порівняння статусу й конфліктів)
	const [[cur]] = await conn.query(`SELECT status, is_paid, external_updated_at FROM \`${P}orders\` WHERE id = ? LIMIT 1`, [orderId]);

	// 2) Резолв статусу джерела → id_status CRM (якщо передано і змаплено)
	let newStatusId = null;
	const externalStatus = body.status?.external_status ?? null;
	if (externalStatus != null) {
		newStatusId = await resolveStatusId(conn, id_integration, externalStatus);
	}

	// 3) Конфлікт статусу: якщо на джерелі зміна старіша за наш останній апдейт —
	//    статус НЕ чіпаємо (last-write-wins за часом джерела).
	const extUpdatedAt = toDbDateTime(body.status?.external_updated_at) || null;
	let applyStatus = newStatusId != null && newStatusId !== cur.status;
	if (applyStatus && extUpdatedAt && cur.external_updated_at) {
		if (new Date(extUpdatedAt) < new Date(cur.external_updated_at)) applyStatus = false;
	}

	// 4) Оновлення ядра — тільки поля джерела; revision++
	const rate = await resolveRate(body.currency?.iso, body.currency?.rate);

	// Прапорці — похідні від СТАТУСУ, а не від financial/fulfillment джерела.
	// Якщо статус не змінюється — беремо похідні від поточного статусу.
	const flags = await deriveOrderFlags(applyStatus ? newStatusId : cur.status);

	await conn.query(
		`UPDATE \`${P}orders\` SET
       financial_status = ?, fulfillment_status = ?,
       is_paid = ?, is_shipped = ?, is_canceled = ?,
       currency_iso = ?, currency_rate = ?, base_currency = ?,
       total_products = ?, total_discount = ?, total_shipping = ?, total_wrapping = ?,
       total_tax = ?, total_tips = ?, total = ?, total_paid = ?,
       total_base = ?, total_paid_base = ?, total_discount_base = ?,
       custom_fields = ?, note = ?,
       ${applyStatus ? "status = ?," : ""}
       sync_hash = ?, external_updated_at = ?, revision = revision + 1, date_edit = NOW()
     WHERE id = ?`,
		[v.financial_status, v.fulfillment_status, flags.is_paid, flags.is_shipped, flags.is_canceled, (body.currency?.iso || currencyLib.BASE_CURRENCY).toUpperCase().slice(0, 3), rate, currencyLib.BASE_CURRENCY, v.total_products, v.total_discount, v.total_shipping, v.total_wrapping, v.total_tax, v.total_tips, v.total, v.total_paid, toBase(v.total, rate), toBase(v.total_paid, rate), toBase(v.total_discount, rate), JSON.stringify(v.custom_fields), body.note || null, ...(applyStatus ? [newStatusId] : []), syncHash, extUpdatedAt, orderId]
	);

	// Сповіщення після commit (processInbox): зміна статусу з сайту, оплата
	if (applyStatus) body.__status = { to: newStatusId, paid: !!flags.is_paid && !Number(cur.is_paid) };

	// 5) Історія статусу (лише якщо статус реально змінився)
	if (applyStatus) {
		// Скільки часу замовлення пробуло в попередньому статусі
		const [[prevH]] = await conn.query(
			`SELECT date_add FROM \`${P}orders_status_history\`
        WHERE id_order = ? ORDER BY date_add DESC, id DESC LIMIT 1`,
			[orderId]
		);
		const [[ord]] = await conn.query(`SELECT date_add FROM \`${P}orders\` WHERE id = ? LIMIT 1`, [orderId]);
		const since = prevH ? prevH.date_add : ord ? ord.date_add : null;

		await conn.query(
			`INSERT INTO \`${P}orders_status_history\`
        (id_order, id_status, id_status_old, duration_sec, id_user, source, comment, notified, date_add)
       VALUES (?, ?, ?, ?, NULL, 'webhook', ?, 0, NOW())`,
			[orderId, newStatusId, cur.status, since ? Math.max(0, Math.round((Date.now() - new Date(since).getTime()) / 1000)) : null, `external: ${externalStatus}`]
		);
	}

	// Суми/статус могли змінитися → перерахувати статистику клієнта
	await clientStats.recalcForOrder(conn, orderId);

	// 6) Заміна дочірніх даних джерела: видалити старі → вставити нові
	const manualMapping = await orderStock.snapshotMapping(conn, orderId);
	await conn.query(`DELETE FROM \`${P}orders_items\` WHERE id_order = ?`, [orderId]);
	await conn.query(`DELETE FROM \`${P}orders_totals\` WHERE id_order = ?`, [orderId]);
	await conn.query(`DELETE FROM \`${P}orders_addresses\` WHERE id_order = ?`, [orderId]);
	// Оплати з driver записала сама система (платіжний модуль, фіскальний чек) — сайт про них не знає, вони лишаються
	await conn.query(`DELETE FROM \`${P}orders_payments\` WHERE id_order = ? AND driver IS NULL`, [orderId]);
	await conn.query(`DELETE FROM \`${P}orders_fees\` WHERE id_order = ?`, [orderId]);
	await conn.query(`DELETE FROM \`${P}orders_discounts\` WHERE id_order = ?`, [orderId]);
	await insertOrderChildren(conn, orderId, body, rate);
	// Каталог: зіставлення позицій (з відновленням ручних) + резерв/списання за новим статусом
	await orderStock.afterItems(conn, orderId, manualMapping);

	// 7) Сирий payload — перезаписуємо останній стан джерела
	await conn.query(
		`INSERT INTO \`${P}orders_raw\` (id_order, payload, received_at) VALUES (?, ?, NOW())
     ON DUPLICATE KEY UPDATE payload = VALUES(payload), received_at = NOW()`,
		[orderId, JSON.stringify(body)]
	);

	// 8) Подія оновлення
	await conn.query(
		`INSERT INTO \`${P}orders_events\` (id_order, id_user, type, payload, source, date_add)
     VALUES (?, NULL, 'updated', ?, 'webhook', NOW())`,
		[
			orderId,
			JSON.stringify({
				via: "webhook",
				external_id,
				status_applied: applyStatus ? newStatusId : null,
				external_status: externalStatus,
			}),
		]
	);

	// Гроші: оплати й повернення замовлення → операції з грошима (помилка не зупиняє прийом замовлення — є крон-страховка)
	await syncMoney(conn, orderId);

	return orderId;
};

// ─── Клієнти замовлення через модуль clients ─────────────────────────────
// Адреса замовлення → адреса клієнта
const addrForClient = (a, body) => {
	if (!a) return null;
	const hasPoint = !!(a.warehouse_ref || a.warehouse);
	return {
		type: "shipping",
		country: a.country || null,
		region: a.region || "",
		city: a.city || "",
		address_line: [a.address_1, a.address_2].filter(Boolean).join(", "),
		postcode: a.postcode || "",
		carrier_code: hasPoint ? String(body.delivery?.method_code || "carrier").slice(0, 32) : null,
		carrier_city_ref: a.city_ref || null,
		carrier_point_ref: a.warehouse_ref || null,
		carrier_point_name: a.warehouse || "",
		recipient_name: [a.firstname, a.lastname].filter(Boolean).join(" "),
		recipient_phone: a.phone || "",
	};
};

// Покупець + (за потреби) окремий отримувач + компанія-покупець
const resolveOrderClients = async (conn, { body, c, shipAddr, id_integration, isInternal, canCreate, external_id, orderId }) => {
	// В історії клієнта посилаємось на замовлення CRM, а якщо його ще нема — на номер у джерелі
	const sourceRef = orderId ? String(orderId) : external_id;
	const out = { id_client: null, id_client_recipient: null, id_client_org: null, created: false, score: 0 };
	const country = (shipAddr && shipAddr.country) || null;
	const source = isInternal ? "contact-center" : "order";

	const externalIds = [];
	if (c.external_client_id != null && c.external_client_id !== "" && id_integration) {
		externalIds.push({ system: "site", id_integration, external_id: String(c.external_client_id) });
	}
	// Замовлення з діалогу контакт-центру: додаємо ідентичність клієнта в чаті
	let ccContact = null;
	const ccConv = body.custom_fields && body.custom_fields.cc_conversation ? Number(body.custom_fields.cc_conversation) : null;
	if (isInternal && ccConv) {
		const [[cc]] = await conn.query(
			`SELECT ct.id, ct.id_client, ct.external_id, ch.type
               FROM \`${P}contact_center_conversations\` cv
               INNER JOIN \`${P}contact_center_contacts\` ct ON ct.id = cv.id_contact
               INNER JOIN \`${P}contact_center_channels\` ch ON ch.id = cv.id_channel
              WHERE cv.id = ? LIMIT 1`,
			[ccConv]
		);
		if (cc) {
			ccContact = cc;
			if (cc.type && cc.external_id) externalIds.push({ system: cc.type, external_id: String(cc.external_id) });
		}
	}

	const hasSignal = c.phone || c.email || externalIds.length || c.firstname || c.lastname;
	if (!hasSignal) return out;

	// Покупець
	const buyer = await resolveClient(
		{
			kind: "person",
			person: { first_name: c.firstname, last_name: c.lastname, middle_name: c.middlename },
			contacts: [
				{ type: "phone", value: c.phone },
				{ type: "email", value: c.email },
			],
			externalIds,
			addresses: shipAddr ? [addrForClient(shipAddr, body)] : [],
			country,
			roles: ["customer"],
			lifecycleCode: "prospect",
			source,
			sourceRef,
		},
		{ conn, createIfMissing: canCreate }
	);
	out.id_client = buyer.id_client;
	out.created = buyer.created;
	out.score = buyer.score;

	// Контакт чату отримує прив'язку до тієї ж картки
	if (ccContact && out.id_client && ccContact.id_client !== out.id_client) {
		await conn.query(`UPDATE \`${P}contact_center_contacts\` SET id_client = ? WHERE id = ?`, [out.id_client, ccContact.id]);
		await clientsHistory.linked(conn, clientsHistory.ctxSystem(source, sourceRef), "chat_contact", ccContact.id, out.id_client, ccContact.id_client, ccContact.type, ccContact.type);
	}

	// Отримувач — якщо в адресі доставки інший телефон
	if (shipAddr && shipAddr.phone) {
		const rp = normalize.phone(shipAddr.phone, country);
		const bp = c.phone ? normalize.phone(c.phone, country) : null;
		if (rp && (!bp || rp.normalized !== bp.normalized)) {
			const rec = await resolveClient(
				{
					kind: "person",
					person: { first_name: shipAddr.firstname, last_name: shipAddr.lastname },
					contacts: [{ type: "phone", value: shipAddr.phone }],
					country,
					source,
					sourceRef,
				},
				{ conn, createIfMissing: canCreate }
			);
			out.id_client_recipient = rec.id_client;
		}
	}

	// Компанія — лише з податковим номером (інакше нема за чим дедуплікувати)
	if (c.company && c.vat) {
		const digits = String(c.vat).replace(/\D/g, "");
		const idType = (country || "").toUpperCase() === "UA" && /^\d{8}$/.test(digits) ? "edrpou" : "tax_id";
		const org = await resolveClient(
			{
				kind: "organization",
				name: c.company,
				identifiers: [{ type: idType, value: c.vat, country }],
				country,
				roles: ["customer"],
				source,
				sourceRef,
			},
			{ conn, createIfMissing: canCreate }
		);
		out.id_client_org = org.id_client;
	}

	return out;
};

// ─── Створення замовлення з конверта (уся вставка в одній транзакції) ─────
const createOrderFromPayload = async (conn, body) => {
	const src = body.source || {};
	const external_id = String(src.external_id);

	// Пріоритет: те, що поставив воркер із рядка inbox → payload джерела.
	// NULL більше не допускаємо — інакше замовлення випадає з розрізу по сайтах.
	const id_integration = body.__id_integration ?? (src.id_integration ? Number(src.id_integration) : null) ?? null;

	// id_integration = NULL легітимне ЛИШЕ для внутрішніх замовлень CRM (source.channel='contact-center').
	// Для зовнішніх джерел відсутність інтеграції — помилка (замовлення випало б із розрізу по сайтах).
	const isInternal = src.channel === "contact-center";
	if (!id_integration && !isInternal) {
		throw new Error(`id_integration is not resolved for order ${external_id}`);
	}

	const syncHash = computeSyncHash(body);

	const [[exists]] = await conn.query(
		`SELECT id, sync_hash FROM \`${P}orders\`
     WHERE external_id = ? AND id_integration <=> ? AND deleted_at IS NULL
     LIMIT 1 FOR UPDATE`,
		[external_id, id_integration]
	);

	// Замовлення вже існує → оновлення (upsert), а не дубль
	if (exists) {
		// Echo/повтор: стан не змінився з минулого синку — виходимо тихо
		if (exists.sync_hash && exists.sync_hash === syncHash) return exists.id;
		await updateOrderFromPayload(conn, exists.id, body, { id_integration, external_id, syncHash });
		return exists.id;
	}

	// Основна валюта й курси — з довідника каталогу (Налаштування товарів → Валюти)
	const BASE_CURRENCY = await currencyLib.getBase();
	const currencyIso = (body.currency?.iso || BASE_CURRENCY).toUpperCase().slice(0, 3);
	const currencyId = await currencyLib.currencyId(conn, currencyIso);

	// Курс до базової: сайт часто шле rate=1 для будь-якої валюти — це заглушка,
	// тому підстраховуємось довідником.
	const rate = await resolveRate(currencyIso, body.currency?.rate);

	const c = body.client || {};
	const snapshot = {
		firstname: c.firstname || null,
		lastname: c.lastname || null,
		email: c.email || null,
		phone: c.phone || null,
		company: c.company || null,
		vat: c.vat || null,
	};

	const v = deriveOrderValues(body);
	const { items, itemsSum, financial_status, fulfillment_status, custom_fields, total_products, total } = v;

	// Стартовий статус:
	//   1) власне джерело (custom; магазин у Telegram) з заданим default_status_id → завжди він (запит ігнорується);
	//   2) статус сайту, зіставлений у orders_status_map (Статуси: сайт → система);
	//   3) інакше → DEFAULT_STATUS_ID.
	let startStatusId = DEFAULT_STATUS_ID;
	if (id_integration) {
		const [[integ]] = await conn.query(`SELECT platform, default_status_id FROM \`${P}settings_integrations\` WHERE id = ? LIMIT 1`, [id_integration]);
		if (integ && (integ.platform === "custom" || integ.platform === "telegram") && integ.default_status_id) {
			startStatusId = integ.default_status_id;
		} else {
			startStatusId = (await resolveStatusId(conn, id_integration, body.status?.external_status)) || DEFAULT_STATUS_ID;
		}
	}
	// Внутрішні замовлення CRM стартують з дефолтного статусу (DEFAULT_STATUS_ID).

	const initFlags = await deriveOrderFlags(startStatusId);
	// Організація: вказана вручну (внутрішнє замовлення) → організація сайту / інтеграції → основна
	const idOrganization = await require("../organizations/organizations").forOrder(conn, { id_organization: isInternal || body.__user ? body.id_organization : null, id_integration });

	const [ins] = await conn.query(
		`INSERT INTO \`${P}orders\`
      (id_organization, id_integration, external_id, external_number, external_cart_id, secure_key,
       reference, source_channel, id_client, client, status,
       financial_status, fulfillment_status, is_paid, is_shipped, is_canceled,
       currency, currency_iso, currency_rate, base_currency, id_lang,
       total_products, total_discount, total_shipping, total_wrapping,
       total_tax, total_tips, total, total_paid, total_refunded, total_fees,
       total_base, total_paid_base, total_refunded_base, total_fees_base, total_discount_base,
       delivery, payment, is_gift, gift_message, custom_fields, note,
       sync_hash, external_updated_at, revision,
       date_add, date_edit, date_order)
     VALUES (?, ?, ?, ?, ?, ?, '', ?, NULL, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0,
             ?, ?, 0, 0, ?,
             ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW(), ?)`,
		[idOrganization, id_integration, external_id, src.external_number || null, src.external_cart_id || null, src.secure_key || null, src.channel || "web", JSON.stringify(snapshot), startStatusId, financial_status, fulfillment_status, initFlags.is_paid, initFlags.is_shipped, initFlags.is_canceled, currencyId, currencyIso, rate, currencyLib.BASE_CURRENCY, DEFAULT_LANG_ID, total_products, v.total_discount, v.total_shipping, v.total_wrapping, v.total_tax, v.total_tips, total, v.total_paid, toBase(total, rate), toBase(v.total_paid, rate), toBase(v.total_discount, rate), DEFAULT_DELIVERY_ID, DEFAULT_PAYMENT_ID, body.is_gift ? 1 : 0, body.gift_message || null, JSON.stringify(custom_fields), body.note || null, syncHash, toDbDateTime(body.status?.external_updated_at) || null, toDbDateTime(src.date_order)]
	);

	const orderId = ins.insertId;
	body.__created = true; // сповіщення "нове замовлення" — після commit (processInbox)
	const reference = await orderReference(conn, orderId);
	await conn.query(`UPDATE \`${P}orders\` SET reference = ? WHERE id = ?`, [reference, orderId]);
	// Перший запис історії статусів — з яким статусом замовлення прийшло
	await conn.query(
		`INSERT INTO \`${P}orders_status_history\` (id_order, id_status, id_status_old, duration_sec, id_user, source, comment, notified, date_add)
		 VALUES (?, ?, NULL, NULL, ?, ?, ?, 0, NOW())`,
		[orderId, startStatusId, body.__user || null, body.__user ? "manual" : "webhook", body.status?.external_status != null ? `external: ${body.status.external_status}` : null]
	);

	await insertOrderChildren(conn, orderId, body, rate);
	// Каталог: зіставлення позицій + резерв/списання за стартовим статусом
	await orderStock.afterItems(conn, orderId, null);

	// ─── Клієнт: єдина картка через модуль clients ───────────────────────
	const addresses = Array.isArray(body.addresses) ? body.addresses : [];
	const shipAddr = addresses.find((a) => a.type === "shipping") || addresses[0] || null;
	const canCreate = body.__can_create_clients === 1 || isInternal;

	const cr = await resolveOrderClients(conn, { body, c, shipAddr, id_integration, isInternal, canCreate, external_id, orderId });

	if (cr.id_client || cr.id_client_recipient || cr.id_client_org) {
		await conn.query(`UPDATE \`${P}orders\` SET id_client = ?, id_client_recipient = ?, id_client_org = ? WHERE id = ?`, [cr.id_client, cr.id_client_recipient, cr.id_client_org, orderId]);
		await clientStats.recalcForOrder(conn, orderId);
		const oh = clientsHistory.ctxSystem(isInternal ? "contact-center" : "order", orderId);
		const ref = reference;
		await clientsHistory.linked(conn, oh, "order", orderId, cr.id_client, null, "buyer", ref);
		await clientsHistory.linked(conn, oh, "order", orderId, cr.id_client_recipient, null, "recipient", ref);
		await clientsHistory.linked(conn, oh, "order", orderId, cr.id_client_org, null, "org", ref);
		await conn.query(
			`INSERT INTO \`${P}orders_events\` (id_order, id_user, type, payload, source, date_add)
       VALUES (?, NULL, ?, ?, 'webhook', NOW())`,
			[orderId, cr.created ? "client_created" : "client_linked", JSON.stringify(cr)]
		);
	}

	await conn.query(
		`INSERT INTO \`${P}orders_raw\` (id_order, payload, received_at) VALUES (?, ?, NOW())
     ON DUPLICATE KEY UPDATE payload = VALUES(payload), received_at = NOW()`,
		[orderId, JSON.stringify(body)]
	);

	await conn.query(
		`INSERT INTO \`${P}orders_events\` (id_order, id_user, type, payload, source, date_add)
     VALUES (?, ?, 'created', ?, ?, NOW())`,
		[orderId, body.__user || null, JSON.stringify({ via: body.__user ? "manual" : "webhook", external_id, items_sum: itemsSum, total_products }), body.__user ? "manual" : "webhook"]
	);

	// Гроші: оплати й повернення замовлення → операції з грошима (помилка не зупиняє прийом замовлення — є крон-страховка)
	await syncMoney(conn, orderId);

	return orderId;
};

// ─── Обробка однієї пачки. Повертає { count, hadRetryable } ───────────────
const processInbox = async () => {
	await connection_pool.query(
		`UPDATE \`${P}orders_inbox\`
     SET status = 'pending', locked_at = NULL
     WHERE status = 'processing' AND locked_at < (NOW() - INTERVAL ? MINUTE)`,
		[STALE_MIN]
	);

	const conn = await connection_pool.getConnection();
	let batch = [];
	try {
		await conn.beginTransaction();
		const [rows] = await conn.query(
			`SELECT id, id_integration, payload FROM \`${P}orders_inbox\`
       WHERE status = 'pending' AND attempts < ?
       ORDER BY id ASC LIMIT ?
       FOR UPDATE SKIP LOCKED`,
			[MAX_ATTEMPTS, BATCH]
		);
		if (rows.length) {
			await conn.query(`UPDATE \`${P}orders_inbox\` SET status = 'processing', locked_at = NOW() WHERE id IN (?)`, [rows.map((r) => r.id)]);
			batch = rows;
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		logging.error(e);
		return { count: 0, hadRetryable: false };
	} finally {
		conn.release();
	}

	let hadRetryable = false;

	for (const row of batch) {
		const c = await connection_pool.getConnection();
		try {
			await c.beginTransaction();
			const payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
			if (row.id_integration) payload.__id_integration = row.id_integration;
			const orderId = await createOrderFromPayload(c, payload);
			await c.query(`UPDATE \`${P}orders_inbox\` SET status = 'done', id_order = ?, processed_at = NOW(), last_error = NULL WHERE id = ?`, [orderId, row.id]);
			await c.commit();
			// Сповіщення — лише після commit, щоб не повідомити про те, що відкотилось
			if (payload.__created) ordersNotify.fire(orderId, "new");
			if (payload.__status) {
				ordersNotify.fire(orderId, "status", { to: payload.__status.to });
				if (payload.__status.paid) ordersNotify.fire(orderId, "paid");
			}
		} catch (err) {
			await c.rollback();
			logging.error(err);
			hadRetryable = true;
			await connection_pool.query(
				`UPDATE \`${P}orders_inbox\`
         SET attempts = attempts + 1,
             status = IF(attempts + 1 >= ?, 'failed', 'pending'),
             locked_at = NULL,
             last_error = ?
         WHERE id = ?`,
				[MAX_ATTEMPTS, String(err.message || err).slice(0, 999), row.id]
			);
		} finally {
			c.release();
		}
	}

	return { count: batch.length, hadRetryable };
};

// ─── Подієвий воркер (без polling за годинником) ─────────────────────────
let running = false;
let queued = false;
let retryTimer = null;

const kickWorker = () => {
	if (running) {
		queued = true;
		return;
	}
	running = true;
	setImmediate(drain);
};

async function drain() {
	try {
		const { count, hadRetryable } = await processInbox();
		if (count === BATCH) {
			setImmediate(drain);
			return;
		} // ще є → продовжуємо
		if (hadRetryable && !retryTimer) {
			retryTimer = setTimeout(() => {
				retryTimer = null;
				kickWorker();
			}, RETRY_DELAY_MS);
		}
	} catch (e) {
		logging.error(e);
	}
	running = false;
	if (queued) {
		queued = false;
		kickWorker();
	}
}

// Одноразово на старті: підняти зависле після можливого рестарту
const recoverOnStartup = async () => {
	try {
		await connection_pool.query(`UPDATE \`${P}orders_inbox\` SET status = 'pending', locked_at = NULL WHERE status = 'processing'`);
		kickWorker();
		logging.info?.("Inbox recovered on startup");
	} catch (e) {
		logging.error(e);
	}
};

module.exports = { processInbox, kickWorker, recoverOnStartup, createOrderFromPayload, resolveOrderClients, orderReference };