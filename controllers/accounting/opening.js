"use strict";

/**
 * Початкові залишки обліку організації (Облік → Початкові залишки).
 *
 *   <prefix>accounting_opening      — документ основної книги (один на книгу): дата початку обліку (перше число місяця), стан,
 *                                     знімок залишків кас до проведення (для скасування)
 *   <prefix>accounting_opening_rows — залишки: рахунок, сторона, сума, валюта, кількість, аналітика
 *
 * Дата початку діє одразу, щойно її вказано: документи з ранішою датою в основній книзі не проводяться (posting.js), а вже проведені
 * сторнуються чергою. Податкові регістри попередніх періодів не змінюються. Документ після проведення: проводки датою напередодні
 * початку, у кореспонденції з допоміжним рахунком (000 або забалансовий рахунок плану); дебет дорівнює кредиту, тому залишок 000 — нуль.
 *
 * Розділ рядка визначає рахунок: money — рахунки грошей, debt — розрахунки з покупцями й постачальниками, stock — запаси,
 * assets — необоротні активи і знос, other — решта. Розділи, крім other, заповнюються з даних системи (fill).
 * Проведення узгоджує регістри з документом: money — початковий залишок рахунку грошей і дата; debt — запис "початковий залишок"
 * у взаєморозрахунках на різницю. Запаси й активи ведуться картками, тому розбіжність лише показується.
 *
 * Рахунки типових розділів дає пакет країни: sdk.opening.registerAccounts(chart, {
 *   money: { вид рахунку грошей: [у валюті книги, в іноземній] }, client: [..], supplier: [..], stock, transit, depreciation: { вид активу: рахунок }, off }).
 *
 * Права: accounting.journal (view; add — рядки; edit — дата, проведення, закриття попередніх періодів; delete — скасування, видалення).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const t = (name) => `\`${P}${name}\``;
const T = { o: t("accounting_opening"), r: t("accounting_opening_rows"), led: t("accounting_ledgers"), j: t("accounting_journal"), org: t("organizations"), s: t("settlements"), ma: t("money_accounts"), per: t("accounting_periods"), v: t("inventory_valuation") };
const { D } = money;
const SOURCE = "opening";
const COUNTER = "000";
const SECTIONS = ["money", "debt", "stock", "assets", "other"];
const FILLED = ["money", "debt", "stock", "assets"];
const PAGE_SIZE = 100;
const MAX_ROWS = 20000;
const CHUNK = 900;

const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const pad = (n) => String(n).padStart(2, "0");
const ymd = (v) => (!v ? null : v instanceof Date ? `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}` : String(v).slice(0, 10));
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const today = () => require("../finance/settlements").today();
const me = (req) => (req && req.user ? Number(req.user.userId || req.user.id) || null : null);
const json = (v, d) => {
	if (v === null || v === undefined || v === "") return d;
	if (typeof v !== "string") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		return d;
	}
};

/* ═══ Рахунки розділів ═══ */
const ACCOUNTS = new Map([["generic_ifrs", {
	money: { cash: ["1010", "1010"], bank: ["1020", "1020"], payment_system: ["1030", "1030"], other: ["1010", "1010"], imprest: ["1210", "1210"] },
	client: ["1100", "1100"], supplier: ["2000", "2000"], stock: "1310", transit: "1340", depreciation: { tangible: "1520", intangible: "1620", low_value: "1520" }, off: "9090",
}]]);
const registerAccounts = (chartCode, o) => ACCOUNTS.set(chartCode, o);

let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.o} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  id_ledger INT UNSIGNED NOT NULL,
			  date_start DATE NOT NULL COMMENT 'Перший день обліку; залишки — на кінець попереднього дня',
			  status ENUM('draft','posted') NOT NULL DEFAULT 'draft',
			  snapshot JSON NULL COMMENT 'Рахунки грошей до проведення: [{ id, opening_balance, opening_date }]',
			  id_user INT UNSIGNED NULL,
			  date_posted DATETIME NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_ledger (id_ledger)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Початкові залишки обліку'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.r} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_opening INT UNSIGNED NOT NULL,
			  section VARCHAR(8) NOT NULL COMMENT 'money, debt, stock, assets, other',
			  account VARCHAR(16) NOT NULL,
			  side CHAR(2) NOT NULL COMMENT 'dt, ct',
			  amount DECIMAL(18,2) NOT NULL COMMENT 'У валюті книги',
			  currency CHAR(3) NOT NULL DEFAULT '',
			  amount_cur DECIMAL(18,4) NULL,
			  qty DECIMAL(18,4) NULL,
			  dims JSON NOT NULL COMMENT '{ код виміру: id }',
			  comment VARCHAR(255) NULL,
			  PRIMARY KEY (id),
			  KEY idx_opening (id_opening, section, id),
			  CONSTRAINT \`${P}fk_opening_rows\` FOREIGN KEY (id_opening) REFERENCES ${T.o} (id) ON DELETE CASCADE
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Початкові залишки: рядки'`);
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}

/* ═══ Для інших частин обліку ═══ */
/** Проведений документ книги: { id, date_start } або null */
async function postedOf(idLedger) {
	await ready();
	const [[o]] = await pool.query(`SELECT id, date_start FROM ${T.o} WHERE id_ledger = ? AND status = 'posted'`, [Number(idLedger)]);
	return o ? { id: Number(o.id), date_start: ymd(o.date_start) } : null;
}

/* ═══ Документ ═══ */
async function ledgerOf(req, idOrg) {
	const own = req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null;
	if (own && !own.includes(Number(idOrg))) throw httpErr(403, "opening.e.forbidden");
	const l = await require("./periods").primaryLedger(idOrg);
	if (!l || !l.id_chart) throw httpErr(409, "opening.e.ledger");
	const [[c]] = await pool.query(`SELECT code FROM ${t("accounting_charts")} WHERE id = ?`, [l.id_chart]);
	return { ...l, id: Number(l.id), id_organization: Number(l.id_organization), chart: c ? c.code : "" };
}
async function docOf(q, idLedger, { lock = false } = {}) {
	const [[o]] = await q.query(`SELECT * FROM ${T.o} WHERE id_ledger = ?${lock ? " FOR UPDATE" : ""}`, [idLedger]);
	return o ? { ...o, id: Number(o.id), date_start: ymd(o.date_start), snapshot: json(o.snapshot, []) } : null;
}
async function draftOf(q, l, opts) {
	const o = await docOf(q, l.id, opts);
	if (!o) throw httpErr(404, "opening.e.not_found");
	if (o.status !== "draft") throw httpErr(409, "opening.e.posted");
	return o;
}
/** Чинні операції книги до дати початку: з документів системи (сторнуються чергою) і решта (сторнує людина) */
async function before(idLedger, date) {
	const sources = [...require("./posting").PROVIDERS.keys()];
	const [[n]] = await pool.query(
		`SELECT SUM(source_type IN (?)) AS docs, SUM(source_type IS NULL OR source_type NOT IN (?)) AS by_hand FROM ${T.j} WHERE id_ledger = ? AND date_op < ? AND status = 'posted' AND reversal_of IS NULL AND (source_type IS NULL OR source_type <> '${SOURCE}')`,
		[sources, sources, idLedger, date]
	);
	return { docs: Number(n.docs) || 0, manual: Number(n.by_hand) || 0 };
}

/** Вказати або змінити дату початку обліку: документи до неї виходять з книги, після неї — проводяться */
async function begin(req, b) {
	await ready();
	const l = await ledgerOf(req, b.id_organization);
	const date = String(b.date_start || "");
	if (!isDate(date) || !date.endsWith("-01") || date > addDays(today(), 366) || date < "1990-02-01") throw httpErr(400, "opening.e.date");
	const cur = await docOf(pool, l.id);
	if (cur && cur.status !== "draft") throw httpErr(409, "opening.e.posted");
	if (cur && cur.date_start === date) return { id: cur.id };
	// Закритий період не можна спорожнити: сторно пішло б поточною датою і зіпсувало відкритий місяць
	const [[closed]] = await pool.query(
		`SELECT p.date_start FROM ${T.per} p WHERE p.id_organization = ? AND p.status <> 'open' AND p.date_start < ? AND EXISTS (SELECT 1 FROM ${T.j} j WHERE j.id_ledger = ? AND j.status = 'posted' AND j.reversal_of IS NULL AND j.date_op BETWEEN p.date_start AND p.date_end) ORDER BY p.date_start DESC LIMIT 1`,
		[l.id_organization, date, l.id]
	);
	if (closed) throw httpErr(409, "opening.e.closed", { period: ymd(closed.date_start).slice(0, 7) });
	if (cur) await pool.query(`UPDATE ${T.o} SET date_start = ?, id_user = ?, date_edit = NOW() WHERE id = ?`, [date, me(req), cur.id]);
	else await pool.query(`INSERT INTO ${T.o} (id_organization, id_ledger, date_start, id_user, date_add, date_edit) VALUES (?, ?, ?, ?, NOW(), NOW())`, [l.id_organization, l.id, date, me(req)]);
	await requeue(l, date);
	// Дату перенесли раніше: документи між новою і старою датою мають провестися
	if (cur && date < cur.date_start) await repost(req, l, date, addDays(cur.date_start, -1));
	return { id: (await docOf(pool, l.id)).id };
}
/** Поставити в чергу документи, проведені до дати початку: обробка їх сторнує */
async function requeue(l, date) {
	const posting = require("./posting");
	const [rows] = await pool.query(`SELECT DISTINCT source_type, source_id FROM ${T.j} WHERE id_ledger = ? AND date_op < ? AND status = 'posted' AND reversal_of IS NULL AND source_type IN (?) AND source_id IS NOT NULL`, [l.id, date, [...posting.PROVIDERS.keys()]]);
	for (const r of rows) await posting.enqueue(null, r.source_type, r.source_id);
	return rows.length;
}
async function repost(req, l, from, to) {
	try {
		await require("./posting").startRepost(req, { id_organization: l.id_organization, from, to });
	} catch (e) {
		// Таке саме перепроведення вже йде
		if (e.status !== 409) throw e;
	}
}
/** Видалити чернетку: обмеження дати зникає, документи системи знову проводяться */
async function remove(req, b) {
	await ready();
	const l = await ledgerOf(req, b.id_organization);
	const o = await draftOf(pool, l);
	await pool.query(`DELETE FROM ${T.o} WHERE id = ? AND status = 'draft'`, [o.id]);
	const [[first]] = await pool.query(`SELECT MIN(date_start) AS d FROM ${T.per} WHERE id_organization = ? AND status = 'open'`, [l.id_organization]);
	if (first && first.d && ymd(first.d) < o.date_start) await repost(req, l, ymd(first.d), addDays(o.date_start, -1));
	return {};
}

/* ═══ Рядки ═══ */
/** Рахунки книги з вимірами і розділом */
async function chartOf(req, l, lang = "en") {
	const { rows } = await require("./journal").ledgerAccounts(req, l.id, lang);
	const { map } = await require("./assets").chartOf(l.id_organization);
	const def = ACCOUNTS.get(l.chart) || {};
	const assets = new Set([...Object.values(map.kinds).flat(), ...Object.values(map.depreciation), ...Object.values(def.depreciation || {})].map(String));
	return new Map(rows.filter((a) => a.code !== COUNTER).map((a) => [String(a.code), { ...a, section: sectionOf(a, assets) }]));
}
function sectionOf(a, assets) {
	const has = (c) => a.dims.some((d) => d.code === c);
	if (a.type === "off_balance") return "other";
	if (has("money_account") && a.type === "asset") return "money";
	if ((has("client") || has("supplier")) && has("contract")) return "debt";
	if (assets.has(String(a.code))) return "assets";
	if (a.type === "asset" && has("product")) return "stock";
	return "other";
}
function num(v, dp, field) {
	const s = String(v === undefined || v === null ? "" : v).trim().replace(/\s/g, "").replace(",", ".");
	if (!s) return null;
	if (!/^\d{1,14}(\.\d+)?$/.test(s)) throw httpErr(400, "opening.e.number", { field });
	return D(s).round(dp);
}
/** Перевірений рядок для запису. Чистий розрахунок: accounts — chartOf, base — валюта книги */
function clean(b, accounts, base) {
	const a = accounts.get(String(b.account || "").trim());
	if (!a) throw httpErr(400, "opening.e.account", { code: String(b.account || "") });
	if (!["dt", "ct"].includes(b.side)) throw httpErr(400, "opening.e.side");
	const amount = num(b.amount, money.decimalsOf(base), "amount");
	if (!amount || amount.isZero()) throw httpErr(400, "opening.e.amount");
	const currency = String(b.currency || "").trim().toUpperCase();
	const foreign = !!currency && currency !== base;
	if (foreign && !/^[A-Z]{3}$/.test(currency)) throw httpErr(400, "opening.e.currency");
	if (foreign && !a.currency) throw httpErr(400, "opening.e.currency_account", { code: a.code });
	const cur = foreign ? num(b.amount_cur, money.decimalsOf(currency), "amount_cur") : null;
	if (foreign && (!cur || cur.isZero())) throw httpErr(400, "opening.e.amount_cur", { currency });
	const qty = a.quantity ? num(b.qty, 4, "qty") : null;
	const dims = {};
	for (const d of a.dims) {
		const v = Number(b.dims && b.dims[d.code]) || null;
		if (v && !(Number.isInteger(v) && v > 0)) throw httpErr(400, "opening.e.dim");
		if (v) dims[d.code] = v;
		// Без каси чи контрагента залишок не потрапить у свій регістр
		else if (d.required || (a.section === "money" && d.code === "money_account") || (a.section === "debt" && ["client", "supplier"].includes(d.code))) throw httpErr(400, "opening.e.dim_required", { code: a.code });
	}
	return { section: a.section, account: a.code, side: b.side, amount: amount.toFixed(2), currency: foreign ? currency : "", amount_cur: cur ? cur.toFixed(4) : null, qty: qty && !qty.isZero() ? qty.toFixed(4) : null, dims, comment: String(b.comment || "").trim().slice(0, 255) || null };
}
/** Каса або рахунок рядка — цієї організації і в тій самій валюті */
async function assertMoney(q, l, r) {
	if (r.section !== "money") return;
	const [[a]] = await q.query(`SELECT id_organization, currency, name FROM ${T.ma} WHERE id = ?`, [r.dims.money_account]);
	if (!a || Number(a.id_organization) !== l.id_organization) throw httpErr(400, "opening.e.money_account");
	if (a.currency !== (r.currency || l.currency)) throw httpErr(400, "opening.e.money_currency", { name: a.name, currency: a.currency });
}
const COLS = ["section", "account", "side", "amount", "currency", "amount_cur", "qty", "dims", "comment"];
const values = (idOpening, r) => [idOpening, ...COLS.map((c) => (c === "dims" ? JSON.stringify(r.dims) : r[c]))];
async function insertRows(q, idOpening, rows) {
	for (let i = 0; i < rows.length; i += 500) await q.query(`INSERT INTO ${T.r} (id_opening, ${COLS.join(", ")}) VALUES ?`, [rows.slice(i, i + 500).map((r) => values(idOpening, r))]);
}
async function saveRow(req, b) {
	await ready();
	const l = await ledgerOf(req, b.id_organization);
	const o = await draftOf(pool, l);
	const r = clean(b, await chartOf(req, l), l.currency);
	await assertMoney(pool, l, r);
	if (b.id) {
		const [x] = await pool.query(`UPDATE ${T.r} SET ${COLS.map((c) => `${c} = ?`).join(", ")} WHERE id = ? AND id_opening = ?`, [...values(o.id, r).slice(1), Number(b.id), o.id]);
		if (!x.affectedRows) throw httpErr(404, "opening.e.row");
	} else {
		const [[c]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.r} WHERE id_opening = ?`, [o.id]);
		if (Number(c.n) >= MAX_ROWS) throw httpErr(400, "opening.e.limit", { n: MAX_ROWS });
		await insertRows(pool, o.id, [r]);
	}
	return { section: r.section };
}
async function removeRow(req, b) {
	await ready();
	const l = await ledgerOf(req, b.id_organization);
	const o = await draftOf(pool, l);
	if (b.id) await pool.query(`DELETE FROM ${T.r} WHERE id = ? AND id_opening = ?`, [Number(b.id), o.id]);
	else if (SECTIONS.includes(b.section)) await pool.query(`DELETE FROM ${T.r} WHERE id_opening = ? AND section = ?`, [o.id, b.section]);
	return {};
}

/** Для імпорту: книга, чернетка залишків і рахунки з вимірами */
async function book(req, idOrg, lang = "en") {
	await ready();
	const l = await ledgerOf(req, idOrg);
	return { ledger: l, opening: await docOf(pool, l.id), accounts: await chartOf(req, l, lang) };
}
/** Дата початку обліку організації: залишки — на кінець попереднього дня; null — ще не вказана */
async function startOf(idOrg) {
	await ready();
	const [[o]] = await pool.query(`SELECT o.date_start, o.status FROM ${T.o} o JOIN ${T.led} l ON l.id = o.id_ledger WHERE l.id_organization = ? AND l.is_primary = 1 AND l.active = 1 LIMIT 1`, [Number(idOrg)]);
	return o ? { date: ymd(o.date_start), status: o.status } : null;
}
/** Дата руху для документа до початку обліку, доки залишки не проведено: товар рахується наявним на цей початок */
async function stockDate(idOrg, dateDoc) {
	const o = Number(idOrg) ? await startOf(idOrg) : null;
	return o && o.status === "draft" && ymd(dateDoc) < o.date ? `${ymd(dateDoc)} 23:59:59` : null;
}
/**
 * Записати рядки з файлу в чернетку. Рахунки, які є серед рядків, замінюються повністю, тому повторний імпорт не подвоює залишки.
 * Рядок з помилкою не заважає решті: failed — [{ row, account, message, vars }].
 */
async function importRows(req, idOrg, raw) {
	const { ledger: l, accounts } = await book(req, idOrg);
	await draftOf(pool, l);
	const rows = [];
	const failed = [];
	for (const b of raw) {
		try {
			const r = clean(b, accounts, l.currency);
			await assertMoney(pool, l, r);
			rows.push(r);
		} catch (e) {
			if (!e.status) throw e;
			failed.push({ row: b.row, account: String(b.account), message: e.message, vars: e.vars || {} });
		}
	}
	if (rows.length)
		await tx(async (conn) => {
			const o = await draftOf(conn, l, { lock: true });
			await conn.query(`DELETE FROM ${T.r} WHERE id_opening = ? AND account IN (?)`, [o.id, [...new Set(raw.map((r) => String(r.account)))]]);
			const [[c]] = await conn.query(`SELECT COUNT(*) AS n FROM ${T.r} WHERE id_opening = ?`, [o.id]);
			if (Number(c.n) + rows.length > MAX_ROWS) throw httpErr(400, "opening.e.limit", { n: MAX_ROWS });
			await insertRows(conn, o.id, rows);
		});
	return { added: rows.length, failed };
}

/* ═══ Заповнення з системи ═══ */
/** Сума зі знаком → сторона і модуль */
const signed = (v) => ({ side: D(v).sign() < 0 ? "ct" : "dt", amount: D(v).abs() });
const pickAccount = (pair, foreign) => (Array.isArray(pair) ? pair[foreign ? 1 : 0] || pair[0] : pair) || "";
const FILL = {
	/** Каси й рахунки: залишок на кінець дня напередодні початку */
	async money(l, day, def) {
		const m = require("../finance/money");
		const list = await m.accounts({ user: { organizations: null } }, { idOrganization: l.id_organization, asOf: day });
		const out = [];
		for (const a of list) {
			if (D(a.balance || 0).isZero()) continue;
			const foreign = a.currency !== l.currency;
			const x = signed(a.balance);
			const base = foreign ? (await require("../finance/rates").convert(x.amount.toString(), a.currency, l.currency, day)).amount : x.amount;
			const dims = a.type === "imprest" ? { employee: Number(a.id_user) || 0 } : { money_account: Number(a.id) };
			out.push({ account: pickAccount((def.money || {})[a.type] || (def.money || {}).cash, foreign), side: x.side, amount: base.toString(), currency: foreign ? a.currency : "", amount_cur: foreign ? x.amount.toString() : "", dims, comment: a.name });
		}
		return out;
	},
	/** Борги: контрагент × договір × валюта */
	async debt(l, day, def) {
		const out = [];
		for (const r of await register(pool, l.id_organization, day)) {
			const foreign = r.currency !== l.currency;
			const x = signed(r.amount);
			const base = foreign ? (await require("../finance/rates").convert(x.amount.toString(), r.currency, l.currency, day)).amount : x.amount;
			out.push({ account: pickAccount(def[r.party_type], foreign), side: x.side, amount: base.toString(), currency: foreign ? r.currency : "", amount_cur: foreign ? x.amount.toString() : "", dims: { [r.party_type]: r.id_party, ...(r.id_contract ? { contract: r.id_contract } : {}) } });
		}
		return out;
	},
	/** Запаси за вартісною оцінкою: рахунок × склад; чужі товари — поза балансом, вносяться вручну */
	async stock(l, day, def) {
		const groups = require("./item-groups");
		const stores = (await require("./closing-stock").warehousesOf(l.id_organization)).filter((w) => !groups.isForeign(w.type));
		if (!stores.length) return [];
		const accs = await groups.warehouseAccounts(l.id_organization, stores.map((w) => w.id));
		const [rows] = await pool.query(
			`SELECT v.id_warehouse, v.id_product, v.value_after AS value FROM (SELECT MAX(id_movement) AS id FROM ${T.v} WHERE id_warehouse IN (?) AND date_move < DATE_ADD(?, INTERVAL 1 DAY) GROUP BY id_product, id_variant, id_warehouse) q
			   JOIN ${T.v} v ON v.id_movement = q.id WHERE v.value_after <> 0`,
			[stores.map((w) => w.id), day]
		);
		const out = [];
		for (const w of stores) {
			const own = rows.filter((r) => Number(r.id_warehouse) === w.id);
			const total = own.reduce((s, r) => s.plus(r.value), D(0));
			if (total.round(2).isZero()) continue;
			const acc = w.type === "transit" ? def.transit || "" : (accs.get(w.id) || {}).stock || "";
			const parts = await groups.spread(l.id_organization, own.filter((r) => D(r.value).sign() > 0).map((r) => ({ id_product: r.id_product, w: r.value, ...(acc ? { acc } : {}) })), { amount: total.round(2).toString() });
			// Копійки округлення рахунків — на перший, щоб сума складу збіглася
			let rest = total.round(2);
			const cents = parts.map((p) => D(p.amount).round(2));
			cents.forEach((c) => (rest = rest.minus(c)));
			if (cents.length) cents[0] = cents[0].plus(rest);
			parts.forEach((p, i) => {
				if (cents[i].isZero()) return;
				const x = signed(cents[i]);
				out.push({ account: p.acc_stock || acc || def.stock || "", side: x.side, amount: x.amount.toString(), dims: { warehouse: w.id }, comment: w.name });
			});
		}
		return out;
	},
	/** Необоротні активи: вартість і знос карток, введених в експлуатацію до початку */
	async assets(l, day, def) {
		const fa = require("./assets");
		const { map } = await fa.chartOf(l.id_organization);
		const [cards] = await pool.query(`SELECT * FROM ${t("fa_assets")} WHERE id_organization = ? AND status IN ('in_service', 'disposed') AND date_in_service <= ? AND (date_disposed IS NULL OR date_disposed > ?)`, [l.id_organization, day, day]);
		const sums = new Map();
		const add = (account, side, dep, v) => {
			if (D(v).isZero()) return;
			const k = `${account}|${side}|${dep || 0}`;
			if (!sums.has(k)) sums.set(k, { account, side, amount: D(0), dims: dep ? { department: dep } : {} });
			sums.get(k).amount = sums.get(k).amount.plus(v);
		};
		const next = addDays(day, 1).slice(0, 7);
		for (const a of cards) {
			const st = await fa.stateOf(pool, a, day, next);
			const account = a.account || map.defaults[a.kind] || "";
			const dep = Number(a.id_department) || 0;
			add(account, "dt", dep, st.cost);
			add(map.depreciation[account] || (def.depreciation || {})[a.kind] || "", "ct", dep, st.accumulated);
		}
		return [...sums.values()].map((x) => ({ ...x, amount: x.amount.round(2).toString() }));
	},
};
/** Борги взаєморозрахунків на дату; без записів документа idOpening */
async function register(q, idOrg, day, idOpening = null) {
	const [rows] = await q.query(
		`SELECT party_type, id_party, COALESCE(id_contract, 0) AS id_contract, currency, SUM(amount) AS amount FROM ${T.s} WHERE id_organization = ? AND doc_date <= ?${idOpening ? " AND NOT (source = ? AND source_ref LIKE ?)" : ""}
		  GROUP BY party_type, id_party, COALESCE(id_contract, 0), currency HAVING ABS(SUM(amount)) > 0.004 ORDER BY party_type, id_party`,
		idOpening ? [idOrg, day, SOURCE, `${idOpening}:%`] : [idOrg, day]
	);
	return rows.map((r) => ({ party_type: r.party_type, id_party: Number(r.id_party), id_contract: Number(r.id_contract) || 0, currency: r.currency, amount: String(r.amount) }));
}
/** Рядки розділу за даними системи; рядок, для якого рахунку в плані немає, — у failed */
async function systemRows(req, l, o, section, accounts) {
	const day = addDays(o.date_start, -1);
	const raw = await FILL[section](l, day, ACCOUNTS.get(l.chart) || {});
	const rows = [];
	let failed = 0;
	for (const r of raw) {
		try {
			const a = accounts.get(String(r.account));
			// Необов'язкової аналітики, якої рахунок не має, — не передавати
			rows.push(clean({ ...r, dims: Object.fromEntries(Object.entries(r.dims).filter(([k, v]) => v && a && a.dims.some((d) => d.code === k))) }, accounts, l.currency));
		} catch (e) {
			if (!e.status) throw e;
			failed++;
		}
	}
	return { rows, failed };
}
async function fill(req, b) {
	await ready();
	if (!FILLED.includes(b.section)) throw httpErr(400, "opening.e.section");
	const l = await ledgerOf(req, b.id_organization);
	const o = await draftOf(pool, l);
	if (b.section === "stock") await require("./closing-stock").flushValuation();
	const accounts = await chartOf(req, l);
	const { rows, failed } = await systemRows(req, l, o, b.section, accounts);
	// Підзвітні кошти заповнюються разом з касами, хоча їхній рахунок належить іншому розділу
	await tx(async (conn) => {
		await draftOf(conn, l, { lock: true });
		await conn.query(`DELETE FROM ${T.r} WHERE id_opening = ? AND section = ?`, [o.id, b.section]);
		const [[c]] = await conn.query(`SELECT COUNT(*) AS n FROM ${T.r} WHERE id_opening = ?`, [o.id]);
		if (Number(c.n) + rows.length > MAX_ROWS) throw httpErr(400, "opening.e.limit", { n: MAX_ROWS });
		const own = rows.filter((r) => r.section === b.section);
		const extra = rows.filter((r) => r.section !== b.section);
		if (extra.length) {
			const people = new Set(extra.map((r) => `${r.account}:${r.dims.employee}`));
			const [old] = await conn.query(`SELECT id, account, dims FROM ${T.r} WHERE id_opening = ? AND account IN (?)`, [o.id, [...new Set(extra.map((r) => r.account))]]);
			const ids = old.filter((r) => people.has(`${r.account}:${json(r.dims, {}).employee}`)).map((r) => r.id);
			if (ids.length) await conn.query(`DELETE FROM ${T.r} WHERE id IN (?)`, [ids]);
		}
		await insertRows(conn, o.id, [...own, ...extra]);
	});
	return { added: rows.length, failed };
}
async function tx(fn) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const r = await fn(conn);
		await conn.commit();
		return r;
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/* ═══ Перегляд ═══ */
/** Суми за розділами і сторонами; забалансові рахунки — окремо */
function totalsOf(rows, accounts) {
	const out = { dt: D(0), ct: D(0), off: 0, sections: Object.fromEntries(SECTIONS.map((s) => [s, { n: 0, dt: D(0), ct: D(0) }])) };
	for (const r of rows) {
		const s = out.sections[r.section];
		s.n += Number(r.n);
		const a = accounts.get(String(r.account));
		if (a && a.type === "off_balance") {
			out.off += Number(r.n);
			continue;
		}
		s[r.side] = s[r.side].plus(r.amount);
		out[r.side] = out[r.side].plus(r.amount);
	}
	return out;
}
async function sums(q, idOpening) {
	const [rows] = await q.query(`SELECT section, account, side, COUNT(*) AS n, SUM(amount) AS amount FROM ${T.r} WHERE id_opening = ? GROUP BY section, account, side`, [idOpening]);
	return rows;
}
const show = (x) => ({ n: x.n, dt: x.dt.toFixed(2), ct: x.ct.toFixed(2) });
async function get(req, b, lang = "en") {
	await ready();
	const l = await ledgerOf(req, b.id_organization);
	const o = await docOf(pool, l.id);
	const base = { ledger: { id: l.id, name: l.name, currency: l.currency }, suggest: `${today().slice(0, 7)}-01` };
	if (!o) return { ...base, opening: null };
	const accounts = await chartOf(req, l, lang);
	const total = totalsOf(await sums(pool, o.id), accounts);
	const old = await before(l.id, o.date_start);
	const [[lock]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.per} WHERE id_organization = ? AND date_end < ? AND status <> 'closed'`, [l.id_organization, o.date_start]);
	const problems = [];
	if (!total.dt.eq(total.ct)) problems.push({ code: "balance", vars: { diff: total.dt.minus(total.ct).toFixed(2) } });
	if (!SECTIONS.some((s) => total.sections[s].n)) problems.push({ code: "empty", vars: {} });
	if (old.docs) problems.push({ code: "docs", vars: { n: old.docs } });
	if (old.manual) problems.push({ code: "manual", vars: { n: old.manual } });
	return {
		...base,
		opening: { id: o.id, date_start: o.date_start, day: addDays(o.date_start, -1), status: o.status, date_posted: o.date_posted || null },
		totals: { dt: total.dt.toFixed(2), ct: total.ct.toFixed(2), diff: total.dt.minus(total.ct).toFixed(2), off: total.off, sections: Object.fromEntries(SECTIONS.map((s) => [s, show(total.sections[s])])) },
		problems: o.status === "draft" ? problems : [],
		open_periods: Number(lock.n),
	};
}
/** Рядки розділу сторінками, з назвами рахунків і аналітики */
async function rows(req, b, lang = "en") {
	await ready();
	const l = await ledgerOf(req, b.id_organization);
	const o = await docOf(pool, l.id);
	if (!o || !SECTIONS.includes(b.section)) throw httpErr(404, "opening.e.not_found");
	const accounts = await chartOf(req, l, lang);
	const page = Math.max(1, parseInt(b.page, 10) || 1);
	const [[c]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.r} WHERE id_opening = ? AND section = ?`, [o.id, b.section]);
	const [list] = await pool.query(`SELECT * FROM ${T.r} WHERE id_opening = ? AND section = ? ORDER BY account, id LIMIT ${PAGE_SIZE} OFFSET ?`, [o.id, b.section, (page - 1) * PAGE_SIZE]);
	const want = new Map();
	const out = list.map((r) => ({ id: Number(r.id), account: r.account, name: (accounts.get(String(r.account)) || {}).name || "", side: r.side, amount: D(r.amount).toFixed(2), currency: r.currency || "", amount_cur: r.amount_cur === null ? null : D(r.amount_cur).toFixed(money.decimalsOf(r.currency || l.currency)), qty: r.qty === null ? null : D(r.qty).trim().toString(), dims: json(r.dims, {}), comment: r.comment || "" }));
	for (const r of out) for (const [k, v] of Object.entries(r.dims)) want.set(k, [...(want.get(k) || []), v]);
	const names = new Map();
	for (const [k, ids] of want) names.set(k, await require("./charts").resolve(k, ids, lang));
	return { total: Number(c.n), page, size: PAGE_SIZE, rows: out.map((r) => ({ ...r, dims: Object.entries(r.dims).map(([code, id]) => ({ code, id, name: names.get(code).get(Number(id)) || `#${id}` })) })) };
}
/**
 * Порівняння документа з регістрами на дату залишків: [{ section, system, document, missing }], лише розбіжності.
 * missing — скільки кас / контрагентів із залишком у системі не мають рядка (проведення їх не змінює).
 */
async function compare(req, b) {
	await ready();
	const l = await ledgerOf(req, b.id_organization);
	const o = await docOf(pool, l.id);
	if (!o) throw httpErr(404, "opening.e.not_found");
	const accounts = await chartOf(req, l);
	const out = [];
	for (const section of FILLED) {
		const sys = await systemRows(req, l, o, section, accounts);
		const own = sys.rows.filter((r) => r.section === section);
		const [mine] = await pool.query(`SELECT account, side, amount, currency, dims FROM ${T.r} WHERE id_opening = ? AND section = ?`, [o.id, section]);
		const net = (list) => list.reduce((s, r) => (r.side === "dt" ? s.plus(r.amount) : s.minus(r.amount)), D(0));
		const have = new Set(mine.map((r) => objectKey(section, { ...r, dims: json(r.dims, {}) })));
		const missing = ["money", "debt"].includes(section) ? new Set(own.map((r) => objectKey(section, r)).filter((k) => !have.has(k))).size : 0;
		const [a, d] = [net(own), net(mine)];
		if (!a.eq(d) || missing || sys.failed) out.push({ section, system: a.toFixed(2), document: d.toFixed(2), missing, failed: sys.failed });
	}
	return { rows: out };
}
/** Об'єкт регістру: каса або контрагент × договір × валюта */
function objectKey(section, r) {
	if (section === "money") return `m:${r.dims.money_account}`;
	const type = r.dims.client ? "client" : "supplier";
	return `${type}:${Number(r.dims[type]) || 0}:${Number(r.dims.contract) || 0}:${r.currency || ""}`;
}

/* ═══ Проведення ═══ */
/** Допоміжний рахунок плану: рахунок є або створюється; контроль кореспонденцій його пропускає */
async function counter(l) {
	const charts = require("./charts");
	if (!(await charts.accountByCode(l.id_chart, COUNTER))) {
		const name = require("../../config/i18n/i18n").__({ phrase: "opening.counter", locale: process.env.APP_LOCALE || "uk" });
		await charts.saveAccount(null, { id_chart: l.id_chart, code: COUNTER, name, type: "equity", kind: "active_passive" });
	}
	if (!(await charts.isAllowed(l.id_chart, COUNTER, "1"))) await charts.saveCorrespondence({ id_chart: l.id_chart, dt: COUNTER, ct: "*" });
	if (!(await charts.isAllowed(l.id_chart, "1", COUNTER))) await charts.saveCorrespondence({ id_chart: l.id_chart, dt: "*", ct: COUNTER });
}
/** Рядок документа → проводка */
function lineOf(r, accounts, off) {
	const a = accounts.get(String(r.account));
	if (!a) throw httpErr(400, "opening.e.account", { code: r.account });
	const pair = a.type === "off_balance" ? off : COUNTER;
	if (!pair || pair === a.code) throw httpErr(400, "opening.e.off", { code: a.code });
	const dt = r.side === "dt";
	return {
		dt: dt ? a.code : pair, ct: dt ? pair : a.code, amount: String(r.amount), currency: r.currency || null, amount_cur: r.amount_cur === null ? null : String(r.amount_cur), qty: r.qty === null ? null : String(r.qty),
		[dt ? "dt_dims" : "ct_dims"]: json(r.dims, {}), comment: r.comment || null,
	};
}
/** Фінансовий рік, до якого належить дата; немає — створюється */
async function ensureYear(req, idOrg, date) {
	const [[p]] = await pool.query(`SELECT id FROM ${T.per} WHERE id_organization = ? AND ? BETWEEN date_start AND date_end LIMIT 1`, [idOrg, date]);
	if (p) return;
	const [[o]] = await pool.query(`SELECT fiscal_year_start FROM ${T.org} WHERE id = ?`, [idOrg]);
	const [y, m] = date.split("-").map(Number);
	await require("./periods").createYear(req, idOrg, m >= (Number(o.fiscal_year_start) || 1) ? y : y - 1);
}
/** Різниця між боргами документа і регістру: записи "початковий залишок". Чистий розрахунок */
function debtDeltas(rowsOf, reg, base) {
	const want = new Map();
	for (const r of rowsOf) {
		const dims = json(r.dims, {});
		const type = dims.client ? "client" : "supplier";
		const currency = r.currency || base;
		const k = `${type}:${dims[type]}:${Number(dims.contract) || 0}:${currency}`;
		if (!want.has(k)) want.set(k, { party_type: type, id_party: Number(dims[type]), id_contract: Number(dims.contract) || null, currency, amount: D(0) });
		const v = r.currency ? r.amount_cur : r.amount;
		const x = want.get(k);
		x.amount = r.side === "dt" ? x.amount.plus(v) : x.amount.minus(v);
	}
	const have = new Map(reg.map((r) => [`${r.party_type}:${r.id_party}:${r.id_contract}:${r.currency}`, r.amount]));
	return [...want].map(([k, x]) => ({ ...x, amount: x.amount.minus(have.get(k) || 0) })).filter((x) => !x.amount.round(2).isZero());
}
async function post(req, b) {
	await ready();
	const l = await ledgerOf(req, b.id_organization);
	const g = await get(req, b);
	if (!g.opening) throw httpErr(404, "opening.e.not_found");
	if (g.opening.status !== "draft") throw httpErr(409, "opening.e.posted");
	if (g.problems.length) throw httpErr(409, `opening.p.${g.problems[0].code}`, g.problems[0].vars);
	const day = g.opening.day;
	await ensureYear(req, l.id_organization, day);
	await require("./periods").assertOpen(req, l.id_organization, day);
	await counter(l);
	const accounts = await chartOf(req, l);
	const off = (ACCOUNTS.get(l.chart) || {}).off || "";
	const journal = require("./journal");
	return tx(async (conn) => {
		const o = await draftOf(conn, l, { lock: true });
		// Документ могли змінити після перевірки
		const total = totalsOf(await sums(conn, o.id), accounts);
		if (o.date_start !== g.opening.date_start || !total.dt.eq(total.ct)) throw httpErr(409, "opening.e.changed");
		const [list] = await conn.query(`SELECT * FROM ${T.r} WHERE id_opening = ? ORDER BY section, id`, [o.id]);
		const lines = list.map((r) => lineOf(r, accounts, off));
		let n = 0;
		for (let i = 0; i < lines.length; i += CHUNK) {
			await journal.post(req, { id_organization: l.id_organization, id_ledger: l.id, date_op: day, date_doc: day, source_type: SOURCE, source_id: o.id, source_ref: `${SOURCE}:${o.id}:${++n}`, op_type: SOURCE, description: null, lines: lines.slice(i, i + CHUNK) }, { conn });
		}
		// Каси й рахунки: залишок документа діє з дати початку
		const cash = new Map();
		for (const r of list.filter((x) => x.section === "money")) {
			const id = Number(json(r.dims, {}).money_account);
			const v = r.currency ? r.amount_cur : r.amount;
			cash.set(id, (cash.get(id) || D(0))[r.side === "dt" ? "plus" : "minus"](v));
		}
		const snapshot = [];
		for (const [id, v] of cash) {
			const [[a]] = await conn.query(`SELECT id, id_organization, opening_balance, opening_date FROM ${T.ma} WHERE id = ? FOR UPDATE`, [id]);
			if (!a || Number(a.id_organization) !== l.id_organization) throw httpErr(400, "opening.e.money_account");
			snapshot.push({ id, opening_balance: String(a.opening_balance), opening_date: ymd(a.opening_date) });
			await conn.query(`UPDATE ${T.ma} SET opening_balance = ?, opening_date = ?, date_edit = NOW() WHERE id = ?`, [v.toFixed(4), o.date_start, id]);
		}
		const debts = debtDeltas(list.filter((x) => x.section === "debt"), await register(conn, l.id_organization, day, o.id), l.currency);
		for (const [i, x] of debts.entries())
			await conn.query(`INSERT INTO ${T.s} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...x, amount: x.amount.toFixed(4), id_organization: l.id_organization, kind: "opening", doc_date: day, due_date: x.amount.sign() > 0 ? day : null, source: SOURCE, source_ref: `${o.id}:${i + 1}`, id_user: me(req) }]);
		await conn.query(`UPDATE ${T.o} SET status = 'posted', snapshot = ?, id_user = ?, date_posted = NOW(), date_edit = NOW() WHERE id = ?`, [JSON.stringify(snapshot), me(req), o.id]);
		return { id: o.id, rows: list.length, debts: debts.length };
	});
}
/** Скасувати проведення: сторно, регістри — як були; документ знову чернетка */
async function cancel(req, b) {
	await ready();
	const l = await ledgerOf(req, b.id_organization);
	const cur = await docOf(pool, l.id);
	if (!cur || cur.status !== "posted") throw httpErr(409, "opening.e.not_posted");
	const day = addDays(cur.date_start, -1);
	await require("./periods").assertOpen(req, l.id_organization, day);
	const journal = require("./journal");
	return tx(async (conn) => {
		const o = await docOf(conn, l.id, { lock: true });
		if (o.status !== "posted") throw httpErr(409, "opening.e.not_posted");
		const [js] = await conn.query(`SELECT id FROM ${T.j} WHERE id_ledger = ? AND source_type = ? AND source_id = ? AND status = 'posted' AND reversal_of IS NULL ORDER BY id`, [l.id, SOURCE, o.id]);
		for (const j of js) await journal.reverse(req, j.id, { date: day, conn });
		await conn.query(`DELETE FROM ${T.s} WHERE source = ? AND source_ref LIKE ?`, [SOURCE, `${o.id}:%`]);
		// Залишок каси, який після проведення змінили вручну, не чіпається
		for (const a of o.snapshot) await conn.query(`UPDATE ${T.ma} SET opening_balance = ?, opening_date = ?, date_edit = NOW() WHERE id = ? AND opening_date = ?`, [a.opening_balance, a.opening_date, a.id, o.date_start]);
		await conn.query(`UPDATE ${T.o} SET status = 'draft', snapshot = NULL, date_posted = NULL, id_user = ?, date_edit = NOW() WHERE id = ?`, [me(req), o.id]);
		return { reversed: js.length };
	});
}
/** Закрити періоди до дати початку */
async function lock(req, b) {
	await ready();
	const l = await ledgerOf(req, b.id_organization);
	const o = await docOf(pool, l.id);
	if (!o || o.status !== "posted") throw httpErr(409, "opening.e.not_posted");
	const [list] = await pool.query(`SELECT id FROM ${T.per} WHERE id_organization = ? AND date_end < ? AND status <> 'closed' ORDER BY date_start`, [l.id_organization, o.date_start]);
	for (const p of list) await require("./periods").setStatus(req, Number(p.id), "closed");
	return { closed: list.length };
}
/** Рахунки книги для вибору в рядку */
async function accounts(req, b, lang) {
	const l = await ledgerOf(req, b.id_organization);
	return { currency: l.currency, rows: [...(await chartOf(req, l, lang)).values()].map((a) => ({ code: a.code, name: a.name, section: a.section, type: a.type, currency: a.currency, quantity: a.quantity, dims: a.dims.map((d) => ({ code: d.code, name: d.name })) })) };
}

module.exports = {
	SOURCE, SECTIONS, FILLED, ready, registerAccounts, book, startOf, stockDate, importRows, postedOf, get, rows, compare, accounts, begin, remove, saveRow, removeRow, fill, post, cancel, lock,
	_test: { clean, sectionOf, debtDeltas, totalsOf, lineOf, objectKey },
};
