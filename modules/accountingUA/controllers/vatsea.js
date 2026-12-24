"use strict";

/**
 * СЕА ПДВ — реєстраційна сума (ліміт) для реєстрації ПН / РК (пункт 49; ст. 200-1 ПКУ).
 *
 * Ліміт на дату = залишок на дату початку обліку (з Електронного кабінету)
 *   + ПДВ у зареєстрованих вхідних ПН / РК                (ΣНаклОтр)
 *   + ПДВ, сплачений на митниці при ввезенні               (ΣМитн)
 *   + поповнення електронного рахунку ПДВ                   (ΣПопов)
 *   − ПДВ у зареєстрованих вихідних ПН / РК                (ΣНаклВид; РК зі зменшенням ліміт збільшують)
 *   − суми, задекларовані до бюджетного відшкодування       (ΣНадмір)
 *   ± коригування (рішення ДПС, перенесення, звірка з кабінетом).
 * ПН / РК враховуються за датою реєстрації. Ручні записи — таблиця <prefix>modules_accountingua_vat_sea.
 *
 * Потрібне поповнення = ПДВ вихідних ПН / РК, що чекають реєстрації (чернетка, готова, надіслана; без РК, які
 * реєструє покупець), мінус ліміт.
 */
const money = require("../../../helpers/money");
const { pool, P, T, httpErr, isDate, ymd, today } = require("./db");

const D = (v) => money.D(v || 0);
const r2 = (v) => D(v).round(2).toString();
const TS = `\`${P}modules_accountingua_vat_sea\``;
const KINDS = ["opening", "customs", "topup", "refund", "adjustment"];

let ready = null;
function ensure() {
	if (!ready)
		ready = (async () => {
			await require("./db").ensure();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${TS} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  date DATE NOT NULL,
			  kind VARCHAR(12) NOT NULL COMMENT 'opening, customs, topup, refund, adjustment',
			  amount DECIMAL(15,2) NOT NULL,
			  document VARCHAR(128) NULL COMMENT 'Митна декларація, платіжна інструкція, декларація, рішення',
			  note VARCHAR(500) NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_org (id_organization, date)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='СЕА ПДВ: залишок, митниця, поповнення, відшкодування, коригування'`);
		})().catch((e) => {
			ready = null;
			throw e;
		});
	return ready;
}

/** Ліміт за складовими (чиста функція) */
function limitOf(c) {
	return D(c.opening).plus(c.input).plus(c.customs).plus(c.topup).minus(c.output).minus(c.refund).plus(c.adjustment);
}

/** Стан СЕА на дату: складові, ліміт, ПДВ до реєстрації, потрібне поповнення, ручні записи */
async function state(idOrg, date) {
	await ensure();
	const d = isDate(date) ? date : today();
	const [entries] = await pool.query(`SELECT * FROM ${TS} WHERE id_organization = ? ORDER BY date DESC, id DESC`, [Number(idOrg)]);
	// Залишок на дату початку: останній запис "opening" не пізніше дати; рух — після нього
	const open = entries.filter((e) => e.kind === "opening" && ymd(e.date) <= d).sort((a, b) => ymd(b.date).localeCompare(ymd(a.date)))[0] || null;
	const start = open ? ymd(open.date) : "0000-01-01";
	const sum = (kind) => entries.filter((e) => e.kind === kind && ymd(e.date) > start && ymd(e.date) <= d).reduce((a, e) => a.plus(e.amount), D(0));
	const [[inv]] = await pool.query(
		`SELECT SUM(IF(direction = 'in', vat, 0)) AS input, SUM(IF(direction = 'out', vat, 0)) AS output FROM ${T.vi}
		  WHERE id_organization = ? AND status = 'registered' AND COALESCE(reg_date, date) > ? AND COALESCE(reg_date, date) <= ?`,
		[Number(idOrg), start, d]
	);
	const [[pend]] = await pool.query(
		`SELECT SUM(vat) AS vat, COUNT(*) AS n FROM ${T.vi}
		  WHERE id_organization = ? AND direction = 'out' AND status IN ('draft', 'ready', 'sent') AND buyer_registers = 0 AND vat > 0`,
		[Number(idOrg)]
	);
	const c = {
		opening: open ? r2(open.amount) : "0",
		input: r2(inv && inv.input),
		customs: r2(sum("customs").plus(await customsVat(idOrg, start, d))),
		topup: r2(sum("topup")),
		output: r2(inv && inv.output),
		refund: r2(sum("refund")),
		adjustment: r2(sum("adjustment")),
	};
	const limit = limitOf(c);
	const pending = D(pend && pend.vat);
	const need = pending.minus(limit);
	return {
		date: d,
		start: open ? start : null,
		components: c,
		limit: r2(limit),
		pending: r2(pending),
		pending_count: Number((pend && pend.n) || 0),
		topup_needed: need.sign() > 0 ? r2(need) : "0",
		entries: entries.map((e) => ({ id: Number(e.id), date: ymd(e.date), kind: e.kind, amount: r2(e.amount), document: e.document || "", note: e.note || "" })),
	};
}

async function saveEntry(idOrg, b, idUser) {
	await ensure();
	if (!isDate(b.date)) throw httpErr(400, "modules.accountingUA.e.date");
	if (!KINDS.includes(b.kind)) throw httpErr(400, "modules.accountingUA.e.sea_kind");
	let amount;
	try {
		amount = D(String(b.amount || "").replace(",", ".").replace(/\s/g, ""));
	} catch (e) {
		throw httpErr(400, "modules.accountingUA.e.amount");
	}
	if (b.kind !== "adjustment" && b.kind !== "opening" && amount.sign() <= 0) throw httpErr(400, "modules.accountingUA.e.amount");
	const row = {
		id_organization: Number(idOrg),
		date: b.date,
		kind: b.kind,
		amount: amount.round(2).toString(),
		document: String(b.document || "").trim().slice(0, 128) || null,
		note: String(b.note || "").trim().slice(0, 500) || null,
	};
	const id = Number(b.id) || 0;
	if (id) {
		const [r] = await pool.query(`UPDATE ${TS} SET ? WHERE id = ? AND id_organization = ?`, [row, id, Number(idOrg)]);
		if (!r.affectedRows) throw httpErr(404, "modules.accountingUA.e.not_found");
	} else await pool.query(`INSERT INTO ${TS} SET ?, id_user = ?, date_add = NOW()`, [row, idUser || null]);
	return state(idOrg, b.state_date);
}

async function removeEntry(idOrg, id, stateDate) {
	await ensure();
	await pool.query(`DELETE FROM ${TS} WHERE id = ? AND id_organization = ?`, [Number(id), Number(idOrg)]);
	return state(idOrg, stateDate);
}

/** Перевірка: ліміту не вистачає на ПН / РК, що чекають реєстрації */
async function checksSea(idOrg) {
	const s = await state(idOrg, today());
	if (D(s.topup_needed).sign() <= 0) return [];
	return [{ level: "warning", code: "sea_short", amount: s.topup_needed, limit: s.limit, pending: s.pending }];
}

/** ПДВ митних декларацій після дати початку (день початку вже в залишку) */
async function customsVat(idOrg, start, to) {
	const next = start === "0000-01-01" ? "1970-01-01" : new Date(Date.parse(`${start}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
	return require("../../../controllers/accounting/customs").vatTotal(idOrg, next, to);
}

module.exports = { KINDS, ensure, state, saveEntry, removeEntry, checksSea, _test: { limitOf } };
