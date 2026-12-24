"use strict";

/**
 * Запити цін: /catalog/stock/rfq/.
 *   draft → sent (надіслано постачальникам або позначено) → awarded (рішення) ; або cancelled.
 *   Рядки — з потреб погоджених заявок (requisitions.js) або введені вручну. Пропозицію постачальника вносять у картці:
 *   ціни за рядками, доступна кількість, ПДВ, доставка, строки, умови оплати.
 *
 * Порівняння (compare) — в одній валюті й на одній основі: без ПДВ або, якщо ПДВ входить у собівартість, з ПДВ.
 *   Найкраща ціна рядка, сума кожної пропозиції з доставкою, повнота, найдешевший повний варіант і поєднання кращих цін.
 * Рішення (award) — кількість рядка за постачальниками. Товари каталогу стають чернетками замовлень постачальникам
 *   у валюті пропозиції, решта рядків — відмітка в заявці.
 */
const C = require("./common");
const R = require("./requisitions");
const { pool, T, D, money, httpErr, ymd, str } = C;
const { isEmail } = require("../../helpers/security");
const STATUSES = ["draft", "sent", "awarded", "cancelled"];
const OPEN = ["draft", "sent"];

async function rowOf(req, id, q = pool, lock = false) {
	const [[r]] = await q.query(`SELECT * FROM ${T.q} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id) || 0]);
	if (!r) throw httpErr(404, "purchasing.e.not_found");
	C.assertOrg(req, r.id_organization);
	return r;
}
const assertOpen = (r) => {
	if (!OPEN.includes(r.status)) throw httpErr(409, "purchasing.e.state");
};

async function list(req, f = {}) {
	await C.ready();
	const oc = C.orgClause(req, "q.id_organization");
	const where = [`1 = 1${oc.sql}`];
	const params = [...oc.params];
	if (STATUSES.includes(f.status)) (where.push("q.status = ?"), params.push(f.status));
	else if (f.status === "current") where.push("q.status IN ('draft', 'sent')");
	const s = String(f.q || "").trim().slice(0, 64);
	if (s) {
		const like = "%" + s.replace(/[%_\\]/g, "\\$&") + "%";
		where.push(`(q.number LIKE ? OR EXISTS (SELECT 1 FROM ${T.qi} i WHERE i.id_rfq = q.id AND i.name LIKE ?) OR EXISTS (SELECT 1 FROM ${T.qs} x JOIN ${T.s} s ON s.id = x.id_supplier WHERE x.id_rfq = q.id AND s.name LIKE ?))`);
		params.push(like, like, like);
	}
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.q} q WHERE ${where.join(" AND ")}`, params);
	const [rows] = await pool.query(
		`SELECT q.*, o.name_short AS organization, (SELECT COUNT(*) FROM ${T.qi} i WHERE i.id_rfq = q.id) AS lines_count, (SELECT COUNT(*) FROM ${T.qs} x WHERE x.id_rfq = q.id) AS invited, (SELECT COUNT(*) FROM ${T.qs} x WHERE x.id_rfq = q.id AND x.status = 'quoted') AS quoted,
		        (SELECT GROUP_CONCAT(i.name ORDER BY i.id SEPARATOR ', ') FROM ${T.qi} i WHERE i.id_rfq = q.id) AS names
		   FROM ${T.q} q JOIN ${T.org} o ON o.id = q.id_organization WHERE ${where.join(" AND ")} ORDER BY q.id DESC LIMIT 50 OFFSET ?`,
		[...params, (page - 1) * 50]
	);
	return { total: Number(n), page, rows: rows.map((r) => ({ id: Number(r.id), number: r.number, status: r.status, organization: r.organization, deadline: ymd(r.deadline), late: r.status === "sent" && r.deadline && ymd(r.deadline) < C.today(), date: ymd(r.date_add), lines: Number(r.lines_count), invited: Number(r.invited), quoted: Number(r.quoted), names: String(r.names || "").slice(0, 160) })) };
}

/* ═══ Порівняння ═══ */
/** Ціна пропозиції на основі порівняння: без ПДВ або з ПДВ (у валюті пропозиції) */
function basePrice(price, s, withVat) {
	const k = D(100).plus(s.vat_rate || 0);
	if (!!s.prices_with_vat === !!withVat) return D(price);
	return withVat ? D(price).times(k).div(100, 6) : D(price).times(100).div(k, 6);
}
/**
 * items: [{ id, qty }]; suppliers: [{ id, status, vat_rate, prices_with_vat, delivery_cost, quotes: { idItem: { price, qty_available } } }];
 * rates: { id: скільки валюти порівняння за 1 одиницю валюти пропозиції }.
 * → { items: { id: { best: idSupplier | null, prices: { idSupplier: Dec } } }, suppliers: { id: { goods, delivery, total, covered, full } }, bestFull, mix }
 */
function compare({ items, suppliers, rates, withVat }) {
	const out = { items: {}, suppliers: {}, bestFull: null, mix: null };
	for (const it of items) out.items[it.id] = { best: null, prices: {} };
	const active = suppliers.filter((s) => s.status === "quoted");
	for (const s of active) {
		let goods = D(0);
		let covered = 0;
		let full = items.length > 0;
		for (const it of items) {
			const q = s.quotes[it.id];
			if (!q || q.price === null || q.price === undefined) {
				full = false;
				continue;
			}
			const p = basePrice(q.price, s, withVat).times(rates[s.id]).round(6);
			out.items[it.id].prices[s.id] = p;
			const avail = q.qty_available === null || q.qty_available === undefined ? D(it.qty) : money.min(q.qty_available, it.qty);
			if (avail.lt(it.qty)) full = false;
			if (!avail.isZero()) covered++;
			goods = goods.plus(p.times(avail));
			const b = out.items[it.id].best;
			if (!avail.isZero() && (b === null || p.lt(out.items[it.id].prices[b]))) out.items[it.id].best = s.id;
		}
		const delivery = s.delivery_cost ? basePrice(s.delivery_cost, s, withVat).times(rates[s.id]).round(6) : D(0);
		const r = { goods, delivery, total: goods.plus(delivery), covered, full };
		out.suppliers[s.id] = r;
		if (full && (out.bestFull === null || r.total.lt(out.suppliers[out.bestFull].total))) out.bestFull = s.id;
	}
	// Поєднання кращих цін: кожен рядок у найдешевшого з повною кількістю + доставка кожного задіяного
	const used = new Set();
	let mix = D(0);
	let whole = items.length > 0;
	for (const it of items) {
		let win = null;
		for (const s of active) {
			const q = s.quotes[it.id];
			const p = out.items[it.id].prices[s.id];
			if (!p || (q.qty_available !== null && q.qty_available !== undefined && D(q.qty_available).lt(it.qty))) continue;
			if (win === null || p.lt(out.items[it.id].prices[win])) win = s.id;
		}
		if (win === null) whole = false;
		else {
			used.add(win);
			mix = mix.plus(out.items[it.id].prices[win].times(it.qty));
		}
	}
	if (whole) {
		for (const id of used) mix = mix.plus(out.suppliers[id].delivery);
		out.mix = { total: mix, suppliers: [...used] };
	}
	return out;
}

async function get(req, id) {
	await C.ready();
	const r = await rowOf(req, id);
	const [items] = await pool.query(`SELECT i.*, x.id_requisition, rq.number AS requisition FROM ${T.qi} i LEFT JOIN ${T.ri} x ON x.id = i.id_requisition_item LEFT JOIN ${T.r} rq ON rq.id = x.id_requisition WHERE i.id_rfq = ? ORDER BY i.id`, [r.id]);
	const [sup] = await pool.query(`SELECT x.*, s.name, s.email FROM ${T.qs} x JOIN ${T.s} s ON s.id = x.id_supplier WHERE x.id_rfq = ? ORDER BY x.id`, [r.id]);
	const [quotes] = sup.length ? await pool.query(`SELECT * FROM ${T.qq} WHERE id_rfq_supplier IN (?)`, [sup.map((s) => s.id)]) : [[]];
	const [orders] = await pool.query(`SELECT DISTINCT po.id, po.number, po.status, s.name AS supplier FROM ${T.po} po LEFT JOIN ${T.s} s ON s.id = po.id_supplier WHERE po.id IN (SELECT id_po FROM ${T.ro} WHERE id_rfq = ? AND id_po IS NOT NULL) OR po.comment LIKE ? ORDER BY po.id`, [r.id, `${r.number}%`]);
	const day = r.status === "awarded" ? ymd(r.date_awarded) : C.today();
	const rates = {};
	const missing = [];
	for (const s of sup) {
		const x = await require("../finance/rates").convert(1, s.currency, r.currency, day).catch((e) => (e.status ? null : Promise.reject(e)));
		if (x) rates[s.id] = x.rate;
		else if (s.status === "quoted" && !missing.includes(s.currency)) missing.push(s.currency);
	}
	const suppliers = sup.map((s) => ({
		id: Number(s.id), id_supplier: Number(s.id_supplier), name: s.name, email: s.email || "", status: s.status, currency: s.currency, vat_rate: str(s.vat_rate), prices_with_vat: !!Number(s.prices_with_vat), delivery_cost: str(s.delivery_cost), delivery_days: s.delivery_days, payment_days: s.payment_days, prepay_percent: str(s.prepay_percent), valid_until: ymd(s.valid_until), expired: !!s.valid_until && ymd(s.valid_until) < C.today(), document: s.document || "", note: s.note || "", sent: !!s.date_sent,
		quotes: Object.fromEntries(quotes.filter((x) => Number(x.id_rfq_supplier) === Number(s.id)).map((x) => [Number(x.id_item), { price: str(x.price), qty_available: str(x.qty_available), qty_awarded: str(x.qty_awarded), note: x.note || "" }])),
	}));
	const marks = await require("./rating").scores(suppliers.map((s) => s.id_supplier));
	for (const s of suppliers) s.rating = (marks.get(s.id_supplier) || { score: null }).score;
	const rows = items.map((i) => ({ id: Number(i.id), id_product: i.id_product ? Number(i.id_product) : null, id_variant: Number(i.id_variant), name: i.name, unit: i.unit || "", qty: str(i.qty), note: i.note || "", id_requisition: i.id_requisition ? Number(i.id_requisition) : null, requisition: i.requisition || "" }));
	const c = compare({ items: rows, suppliers: suppliers.filter((s) => rates[s.id]), rates, withVat: !!Number(r.with_vat) });
	const fx = (v) => money.fixedCurrency(v, r.currency);
	return {
		id: Number(r.id), number: r.number, status: r.status, version: Number(r.version), id_organization: Number(r.id_organization), id_warehouse: r.id_warehouse ? Number(r.id_warehouse) : null, currency: r.currency, with_vat: !!Number(r.with_vat), deadline: ymd(r.deadline), need_date: ymd(r.need_date), comment: r.comment || "",
		items: rows, suppliers, orders: orders.map((o) => ({ ...o, id: Number(o.id) })), no_rate: missing,
		compare: {
			items: Object.fromEntries(Object.entries(c.items).map(([k, v]) => [k, { best: v.best, prices: Object.fromEntries(Object.entries(v.prices).map(([s, p]) => [s, p.round(4).toString()])) }])),
			suppliers: Object.fromEntries(Object.entries(c.suppliers).map(([k, v]) => [k, { goods: fx(v.goods), delivery: fx(v.delivery), total: fx(v.total), covered: v.covered, full: v.full }])),
			best_full: c.bestFull, mix: c.mix ? { total: fx(c.mix.total), suppliers: c.mix.suppliers } : null,
		},
	};
}

/* ═══ Створення і зміна ═══ */
async function insert(conn, req, head, lines) {
	const seq = await require("../catalog/products/sku").nextSequence("purchase_rfq", conn);
	const [r] = await conn.query(`INSERT INTO ${T.q} SET ?, status = 'draft', date_add = NOW(), date_edit = NOW()`, [{ ...head, number: `RFQ-${C.today().slice(0, 4)}-${String(seq).padStart(6, "0")}`, id_user: C.me(req) }]);
	await insertLines(conn, r.insertId, lines);
	return Number(r.insertId);
}
const insertLines = (conn, id, lines) => conn.query(`INSERT INTO ${T.qi} (id_rfq, id_requisition_item, id_product, id_variant, name, unit, qty, note) VALUES ?`, [lines.map((l) => [id, l.id_requisition_item || null, l.id_product, l.id_variant, l.name, l.unit || null, D(l.qty).toFixed(3), l.note || null])]);
/** Чи відносить організація ПДВ до собівартості: не платник ПДВ — так */
async function defaultWithVat(idOrg) {
	const [[o]] = await pool.query(`SELECT vat_registered FROM ${T.org} WHERE id = ?`, [idOrg]);
	return !!o && !Number(o.vat_registered);
}
/** Запит цін з потреб. b: { lines: [{ id, qty }] } — бажані постачальники одразу стають учасниками */
async function fromNeeds(req, b) {
	await C.ready();
	const picked = await R.pick(req, b.lines);
	const busy = picked.find((r) => r.rfq);
	if (busy) throw httpErr(409, "purchasing.e.asked", { name: busy.name, number: busy.rfq.number });
	await R.claimVersions(picked);
	const head = { id_organization: picked[0].id_organization, id_warehouse: picked[0].id_warehouse, currency: picked[0].currency, with_vat: (await defaultWithVat(picked[0].id_organization)) ? 1 : 0, need_date: picked[0].need_date };
	const id = await C.tx(async (conn) => {
		const rfq = await insert(conn, req, head, picked.map((r) => ({ id_requisition_item: r.id, id_product: r.id_product, id_variant: r.id_variant, name: r.name, unit: r.unit, qty: r.qty, note: r.note })));
		await addSuppliers(conn, rfq, [...new Set(picked.map((r) => r.id_supplier).filter(Boolean))], head.currency);
		return rfq;
	});
	return { id };
}
async function addSuppliers(conn, idRfq, ids, currency) {
	if (!ids.length) return;
	const [rows] = await conn.query(`SELECT id, currency FROM ${T.s} WHERE id IN (?) AND deleted_at IS NULL`, [ids]);
	if (rows.length) await conn.query(`INSERT IGNORE INTO ${T.qs} (id_rfq, id_supplier, currency) VALUES ?`, [rows.map((s) => [idRfq, s.id, C.isCur(s.currency) ? s.currency : currency])]);
}
/** Шапка, рядки (лише поки немає пропозицій) і учасники */
async function save(req, b) {
	await C.ready();
	const id = Number(b.id) || null;
	const org = Number(b.id_organization) || 0;
	C.assertOrg(req, org);
	const [[o]] = await pool.query(`SELECT id FROM ${T.org} WHERE id = ?`, [org]);
	if (!o) throw httpErr(400, "purchasing.e.organization");
	if (!C.isCur(b.currency)) throw httpErr(400, "purchasing.e.currency");
	const head = { id_warehouse: await C.checkWarehouse(b.id_warehouse, org, req), currency: b.currency, with_vat: b.with_vat ? 1 : 0, deadline: C.isDate(b.deadline) ? b.deadline : null, need_date: C.isDate(b.need_date) ? b.need_date : null, comment: C.text(b.comment, 2000) };
	const suppliers = [...new Set((b.suppliers || []).map(Number).filter(Boolean))].slice(0, 50);
	const lines = await C.cleanLines(b.items, { price: false });
	return C.tx(async (conn) => {
		if (!id) {
			const n = await insert(conn, req, { ...head, id_organization: org }, lines);
			await addSuppliers(conn, n, suppliers, head.currency);
			return { id: n };
		}
		const cur = await rowOf(req, id, conn, true);
		assertOpen(cur);
		if (Number(cur.version) !== Number(b.version)) throw httpErr(409, "purchasing.e.version");
		if (Number(cur.id_organization) !== org) throw httpErr(400, "purchasing.e.organization");
		const [old] = await conn.query(`SELECT * FROM ${T.qi} WHERE id_rfq = ?`, [id]);
		const [[q]] = await conn.query(`SELECT COUNT(*) AS n FROM ${T.qq} x JOIN ${T.qi} i ON i.id = x.id_item WHERE i.id_rfq = ?`, [id]);
		const known = new Map(old.map((i) => [Number(i.id), i]));
		const same = old.length === lines.length && lines.every((l) => l.id && known.has(l.id) && D(known.get(l.id).qty).minus(l.qty).isZero() && known.get(l.id).name === l.name);
		if (!same) {
			// Ціни вже внесено: зміна рядків зробила б пропозиції непорівнянними
			if (Number(q.n)) throw httpErr(409, "purchasing.e.has_quotes");
			// Рядок із заявки: товар незмінний, кількість — не більша за потребу
			const fromReq = lines.filter((l) => l.id && known.has(l.id) && known.get(l.id).id_requisition_item);
			for (const l of fromReq) {
				const k = known.get(l.id);
				if (l.qty.gt(k.qty)) throw httpErr(409, "purchasing.e.over_need");
				Object.assign(l, { id_requisition_item: k.id_requisition_item, id_product: k.id_product, id_variant: k.id_variant });
			}
			await conn.query(`DELETE FROM ${T.qi} WHERE id_rfq = ?`, [id]);
			await insertLines(conn, id, lines);
		}
		await conn.query(`UPDATE ${T.q} SET ?, version = version + 1, date_edit = NOW() WHERE id = ?`, [head, id]);
		// Учасники: нові додаються, прибрати можна лише того, хто ще не подав пропозицію
		const [have] = await conn.query(`SELECT id, id_supplier, status FROM ${T.qs} WHERE id_rfq = ?`, [id]);
		const gone = have.filter((s) => !suppliers.includes(Number(s.id_supplier)));
		if (gone.some((s) => s.status === "quoted")) throw httpErr(409, "purchasing.e.has_quotes");
		if (gone.length) await conn.query(`DELETE FROM ${T.qs} WHERE id IN (?)`, [gone.map((s) => s.id)]);
		await addSuppliers(conn, id, suppliers.filter((s) => !have.some((h) => Number(h.id_supplier) === s)), head.currency);
		return { id };
	});
}
/** Пропозиція постачальника. b: { id (учасник), status: quoted | declined | invited, умови, quotes: [{ id_item, price, qty_available, note }] } */
async function saveQuote(req, b) {
	await C.ready();
	const [[s]] = await pool.query(`SELECT * FROM ${T.qs} WHERE id = ?`, [Number(b.id) || 0]);
	if (!s) throw httpErr(404, "purchasing.e.not_found");
	const status = ["quoted", "declined", "invited"].includes(b.status) ? b.status : "quoted";
	if (!C.isCur(b.currency)) throw httpErr(400, "purchasing.e.currency");
	const int = (v, max) => {
		const n = C.number(v, "purchasing.e.number", { dp: 0 });
		if (n && n.gt(max)) throw httpErr(400, "purchasing.e.number");
		return n ? Number(n.toString()) : v === 0 || v === "0" ? 0 : null;
	};
	const pct = (v) => {
		const n = C.number(v, "purchasing.e.percent", { dp: 2 });
		if (n && n.gt(100)) throw httpErr(400, "purchasing.e.percent");
		return n;
	};
	const delivery = C.number(b.delivery_cost, "purchasing.e.price");
	const prepay = pct(b.prepay_percent);
	const row = { status, currency: b.currency, vat_rate: (pct(b.vat_rate) || D(0)).toFixed(2), prices_with_vat: b.prices_with_vat ? 1 : 0, delivery_cost: delivery ? delivery.toFixed(4) : null, delivery_days: int(b.delivery_days, 999), payment_days: int(b.payment_days, 999), prepay_percent: prepay ? prepay.toFixed(2) : null, valid_until: C.isDate(b.valid_until) ? b.valid_until : null, document: C.text(b.document, 128), note: C.text(b.note, 1000) };
	const quotes = [];
	if (status === "quoted")
		for (const q of b.quotes || []) {
			const price = C.number(q.price, "purchasing.e.price");
			if (!price) continue;
			const avail = C.number(q.qty_available, "purchasing.e.qty", { dp: 3 });
			quotes.push([s.id, Number(q.id_item), price.toFixed(4), avail ? avail.toFixed(3) : null, C.text(q.note, 255)]);
		}
	if (status === "quoted" && !quotes.length) throw httpErr(400, "purchasing.e.no_prices");
	return C.tx(async (conn) => {
		const r = await rowOf(req, s.id_rfq, conn, true);
		assertOpen(r);
		const [items] = await conn.query(`SELECT id FROM ${T.qi} WHERE id_rfq = ?`, [r.id]);
		const ids = new Set(items.map((i) => Number(i.id)));
		if (quotes.some((q) => !ids.has(q[1]))) throw httpErr(400, "purchasing.e.lines");
		await conn.query(`UPDATE ${T.qs} SET ?, date_quoted = ${status === "invited" ? "NULL" : "NOW()"} WHERE id = ?`, [row, s.id]);
		await conn.query(`DELETE FROM ${T.qq} WHERE id_rfq_supplier = ?`, [s.id]);
		if (quotes.length) await conn.query(`INSERT INTO ${T.qq} (id_rfq_supplier, id_item, price, qty_available, note) VALUES ?`, [quotes]);
		await conn.query(`UPDATE ${T.q} SET status = 'sent', version = version + 1, date_edit = NOW() WHERE id = ?`, [r.id]);
		return {};
	});
}
async function setStatus(req, id, status) {
	await C.ready();
	const r = await rowOf(req, id);
	assertOpen(r);
	if (!["sent", "cancelled"].includes(status) || status === r.status) throw httpErr(409, "purchasing.e.state");
	await pool.query(`UPDATE ${T.q} SET status = ?, version = version + 1, date_edit = NOW() WHERE id = ? AND status IN ('draft', 'sent')`, [status, r.id]);
	return {};
}
async function remove(req, id) {
	await C.ready();
	const r = await rowOf(req, id);
	if (!["draft", "cancelled"].includes(r.status)) throw httpErr(409, "purchasing.e.state");
	await pool.query(`DELETE FROM ${T.q} WHERE id = ? AND status IN ('draft', 'cancelled')`, [r.id]);
	return {};
}

/* ═══ Лист постачальнику ═══ */
function html(r, t) {
	const esc = (v) => String(v == null ? "" : v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
	const cell = (v, tag = "td") => `<${tag} style="border:1px solid #ccc;padding:4px 8px;text-align:left">${v}</${tag}>`;
	return (
		`<h2 style="margin:0 0 8px">${esc(t("mail.title", { number: r.number }))}</h2><p>${esc(t("mail.text"))}</p>` +
		(r.deadline || r.need_date ? `<p>${r.deadline ? esc(t("f.deadline")) + ": " + esc(r.deadline) + "<br>" : ""}${r.need_date ? esc(t("f.need_date")) + ": " + esc(r.need_date) : ""}</p>` : "") +
		`<table style="border-collapse:collapse"><thead><tr>${["#", t("f.name"), t("f.qty"), t("f.unit"), t("f.price"), t("f.note")].map((h) => cell(esc(h), "th")).join("")}</tr></thead><tbody>` +
		r.items.map((i, n) => `<tr>${cell(n + 1) + cell(esc(i.name)) + cell(esc(i.qty)) + cell(esc(i.unit)) + cell("&nbsp;") + cell(esc(i.note))}</tr>`).join("") +
		`</tbody></table><p>${esc(t("mail.ask"))}</p>` + (r.comment ? `<p>${esc(r.comment).replace(/\n/g, "<br>")}</p>` : "")
	);
}
/** Надіслати учасникам. b: { id, to: [{ id (учасник), email }] } → { sent, failed: [назва] } */
async function send(req, b, t) {
	const r = await get(req, b.id);
	assertOpen(r);
	const list = (b.to || []).map((x) => ({ s: r.suppliers.find((s) => s.id === Number(x.id)), email: String(x.email || "").trim() })).filter((x) => x.s);
	if (!list.length) throw httpErr(400, "purchasing.e.nothing");
	const bad = list.find((x) => !isEmail(x.email));
	if (bad) throw httpErr(400, "purchasing.e.email", { name: bad.s.name });
	const failed = [];
	let sent = 0;
	for (const x of list)
		try {
			await require("../notifications/channels/email").send({ payload: { to: x.email, subject: t("mail.title", { number: r.number }), html: html(r, t) } });
			await pool.query(`UPDATE ${T.qs} SET date_sent = NOW() WHERE id = ?`, [x.s.id]);
			sent++;
		} catch (e) {
			require("../../logging/logging").error("[rfq send]", e);
			failed.push(x.s.name);
		}
	if (sent) await pool.query(`UPDATE ${T.q} SET status = 'sent', version = version + 1, date_edit = NOW() WHERE id = ? AND status = 'draft'`, [r.id]);
	return { sent, failed };
}

/* ═══ Рішення ═══ */
/** b: { id, version, id_warehouse, picks: [{ id_item, id (учасник), qty }] } → { orders, free } */
async function award(req, b) {
	const r = await get(req, b.id);
	assertOpen(r);
	if (Number(b.version) !== r.version) throw httpErr(409, "purchasing.e.version");
	const picks = [];
	const sums = new Map();
	for (const p of b.picks || []) {
		const qty = C.number(p.qty, "purchasing.e.qty", { dp: 3 });
		if (!qty || qty.isZero()) continue;
		const it = r.items.find((i) => i.id === Number(p.id_item));
		const s = r.suppliers.find((x) => x.id === Number(p.id));
		const q = it && s && s.status === "quoted" ? s.quotes[it.id] : null;
		if (!q) throw httpErr(400, "purchasing.e.no_quote");
		if (q.qty_available !== null && qty.gt(q.qty_available)) throw httpErr(400, "purchasing.e.available", { name: it.name, supplier: s.name });
		sums.set(it.id, (sums.get(it.id) || D(0)).plus(qty));
		picks.push({ it, s, q, qty });
	}
	if (!picks.length) throw httpErr(400, "purchasing.e.nothing");
	for (const it of r.items) if (sums.has(it.id) && sums.get(it.id).gt(it.qty)) throw httpErr(400, "purchasing.e.over_line", { name: it.name });
	const goods = picks.filter((p) => p.it.id_product);
	const wh = await C.checkWarehouse(b.id_warehouse || r.id_warehouse, r.id_organization, req);
	if (goods.length && !wh) throw httpErr(400, "purchasing.e.warehouse");
	const [src] = await pool.query(`SELECT id, id_requisition_item FROM ${T.qi} WHERE id_rfq = ?`, [r.id]);
	const reqItem = new Map(src.map((x) => [Number(x.id), x.id_requisition_item ? Number(x.id_requisition_item) : null]));
	// Рішення фіксується першим: друге одночасне натискання отримає 409 і не створить дублікатів замовлень
	const [upd] = await pool.query(`UPDATE ${T.q} SET status = 'awarded', date_awarded = NOW(), version = version + 1, date_edit = NOW() WHERE id = ? AND version = ? AND status IN ('draft', 'sent')`, [r.id, r.version]);
	if (!upd.affectedRows) throw httpErr(409, "purchasing.e.version");
	let orders;
	try {
		for (const p of picks) await pool.query(`UPDATE ${T.qq} SET qty_awarded = ? WHERE id_rfq_supplier = ? AND id_item = ?`, [p.qty.toFixed(3), p.s.id, p.it.id]);
		const now = C.today();
		orders = await C.createOrders(req, { id_warehouse: wh, comment: `${r.number}`, id_rfq: r.id }, goods.map((p) => ({ id_product: p.it.id_product, id_variant: p.it.id_variant, qty: p.qty, price: basePrice(p.q.price, p.s, r.with_vat).round(4), currency: p.s.currency, id_supplier: p.s.id_supplier, expected: p.s.delivery_days === null ? r.need_date : C.addDays(now, Number(p.s.delivery_days)), links: reqItem.get(p.it.id) ? [{ id_item: reqItem.get(p.it.id), qty: p.qty }] : [] })));
		const free = picks.filter((p) => !p.it.id_product && reqItem.get(p.it.id));
		if (free.length) await pool.query(`INSERT INTO ${T.ro} (id_item, id_po, id_rfq, id_supplier, qty, date_add) VALUES ?`, [free.map((p) => [reqItem.get(p.it.id), null, r.id, p.s.id_supplier, p.qty.toFixed(3), new Date()])]);
	} catch (e) {
		// Жодного замовлення не створено — рішення можна повторити
		const [[n]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.po} WHERE comment = ?`, [r.number]);
		if (!Number(n.n)) await pool.query(`UPDATE ${T.q} SET status = 'sent', date_awarded = NULL WHERE id = ?`, [r.id]);
		throw e;
	}
	return { orders, free: picks.length - goods.length };
}

module.exports = { STATUSES, list, get, fromNeeds, save, saveQuote, setStatus, remove, send, award, html, _test: { compare, basePrice } };
