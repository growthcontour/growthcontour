"use strict";

/**
 * Податок на прибуток: податкові різниці (додаток РІ), статус платника, звітний період, перенесення збитків.
 *
 * Різниця — рядок додатка РІ (data/profit-diffs.json: поле форми, знак, стаття ПКУ). Проводок реєстр не змінює.
 * З обліку (auto) за період з 1 січня:
 *   1.x — ОЗ / НМА з податковою карткою (група, строк): бухгалтерська і податкова амортизація, уцінка й дооцінка, залишкова
 *         вартість вибулих; група "np" — невиробничі об'єкти, податкової амортизації немає. Модернізація збільшує податкову
 *         вартість, переоцінка і зменшення корисності — ні. Строк — не менший за мінімальний (data/fa-tax-groups.json);
 *   2.x — забезпечення (рахунок 47 без 471 і 477 — виплати працівникам), резерв сумнівних боргів, списання понад резерв;
 *   3.1.5 — втрати від участі в капіталі (рахунок 96); 3.1.6–3.1.7 — 30 % за контрагентами з податковим статусом;
 *   3.2.4 — від'ємний об'єкт з поданої річної декларації попереднього року; великий платник — не більше половини непогашеної
 *   суми, а якщо вона до 10 % прибутку без урахування збитків — уся (пп. 140.4.4). Решта переходить на наступний рік.
 * Решта вводиться вручну з датою, частина — через калькулятор (проценти 140.2, ТЦО, роялті, благодійність).
 * hints — суми обліку, які можуть бути різницею, але потребують рішення бухгалтера.
 * Статус: "з різницями" або "без різниць" (дохід минулого року до 40 млн грн; збитки переносяться завжди).
 * Звітний період: квартал — якщо дохід минулого року понад 40 млн грн, інакше рік (п. 137.5); можна вказати вручну.
 *
 *   <prefix>modules_accountingua_tax_diffs     — введені різниці: рядок РІ, дата, сума, розрахунок
 *   <prefix>modules_accountingua_fa_tax        — податкові картки ОЗ / НМА (група, строк у місяцях)
 *   <prefix>modules_accountingua_profit_mode   — статус платника і звітний період на рік
 *   <prefix>modules_accountingua_party_tax     — контрагенти з податковим статусом: неприбуткові, переліки № 1045 і № 480
 */
const { pool, P, httpErr, isDate, ymd, pad, monthEnd } = require("./db");
const money = require("../../../helpers/money");
const { sumsOf } = require("./decl-sums");
const GROUPS = require("../data/fa-tax-groups.json").groups;
const ROWS = require("../data/profit-diffs.json").rows;
const { D } = money;

const T = {
	td: `\`${P}modules_accountingua_tax_diffs\``,
	ft: `\`${P}modules_accountingua_fa_tax\``,
	pt: `\`${P}modules_accountingua_party_tax\``,
	ev: `\`${P}fa_events\``,
	st: `\`${P}settlements\``,
	cl: `\`${P}clients\``,
	sp: `\`${P}products_suppliers\``,
	pm: `\`${P}modules_accountingua_profit_mode\``,
	fa: `\`${P}fa_assets\``,
	fd: `\`${P}fa_depreciation\``,
	led: `\`${P}accounting_ledgers\``,
	ch: `\`${P}accounting_charts\``,
	e: `\`${P}accounting_entries\``,
	j: `\`${P}accounting_journal\``,
	acc: `\`${P}accounting_accounts\``,
	rp: `\`${P}modules_accountingua_reports\``,
};
const INCOME_LIMIT = "40000000";
const CONTROLLED = { income: "150000000", party: "10000000" }; // пп. 39.2.1.7: дохід платника і обсяг операцій з контрагентом
const PARTY_STATUSES = ["nonprofit", "offshore", "legal_form"];
const ROW = new Map(ROWS.map((x) => [x.code, x]));
const r2 = (v) => D(v || 0).round(2).toFixed(2);

let ready = null;
function ensure() {
	if (!ready)
		ready = (async () => {
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.td} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  year SMALLINT UNSIGNED NOT NULL,
			  row_code VARCHAR(12) NOT NULL COMMENT 'Рядок додатка РІ',
			  date_op DATE NOT NULL,
			  amount DECIMAL(18,2) NOT NULL,
			  description VARCHAR(500) NULL,
			  calc JSON NULL COMMENT 'Дані калькулятора',
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_year (id_organization, year)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: введені податкові різниці'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.ft} (
			  id_asset INT UNSIGNED NOT NULL,
			  id_organization INT UNSIGNED NOT NULL,
			  tax_group VARCHAR(8) NOT NULL,
			  tax_months SMALLINT UNSIGNED NOT NULL DEFAULT 0,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id_asset),
			  KEY idx_org (id_organization)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: податкові картки ОЗ / НМА'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.pm} (
			  id_organization INT UNSIGNED NOT NULL,
			  year SMALLINT UNSIGNED NOT NULL,
			  mode ENUM('with','without') NOT NULL DEFAULT 'with',
			  base_period ENUM('auto','quarter','year') NOT NULL DEFAULT 'auto',
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id_organization, year)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: статус платника податку на прибуток'`);
			const [cols] = await pool.query(`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [`${P}modules_accountingua_profit_mode`]);
			const have = new Set(cols.map((x) => x.c));
			if (!have.has("large")) await pool.query(`ALTER TABLE ${T.pm} ADD COLUMN large TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Великий платник податків'`);
			if (!have.has("loss_open")) await pool.query(`ALTER TABLE ${T.pm} ADD COLUMN loss_open DECIMAL(18,2) NULL COMMENT 'Непогашені збитки на 1 січня, введено вручну'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.pt} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  party_type ENUM('client','supplier') NOT NULL,
			  id_party INT UNSIGNED NOT NULL,
			  tax_status ENUM('nonprofit','offshore','legal_form') NOT NULL,
			  arm_length TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Ціну обґрунтовано за ст. 39 — 30 % не застосовуються',
			  date_from DATE NULL,
			  date_to DATE NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_party (id_organization, party_type, id_party, tax_status)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: податковий статус контрагентів для різниць'`);
		})().catch((e) => {
			ready = null;
			throw e;
		});
	return ready;
}
const yearOf = (y) => {
	const n = parseInt(y, 10);
	if (!(n >= 2000 && n <= 2100)) throw httpErr(400, "modules.accountingUA.e.date");
	return n;
};

/** Основна книга організації з планом 291 (інакше null — у книзі не ведуть облік за планом України) */
async function uaLedger(idOrg) {
	const [[l]] = await pool.query(
		`SELECT l.* FROM ${T.led} l JOIN ${T.ch} c ON c.id = l.id_chart WHERE l.id_organization = ? AND l.active = 1 AND c.code = 'ua_291' ORDER BY l.is_primary DESC, l.id LIMIT 1`,
		[idOrg]
	);
	return l || null;
}
/** Обороти рахунків (за кодом і підрахунками) за період: { dt, ct } */
async function turnover(idLedger, idChart, codes, from, to, { sourceType = null } = {}) {
	const like = codes.map(() => "a.code LIKE ?").join(" OR ");
	const args = codes.map((c) => `${c}%`);
	const src = sourceType ? " AND j.source_type = ?" : "";
	const q = async (side) => {
		const [[r]] = await pool.query(
			`SELECT COALESCE(SUM(e.amount), 0) AS s FROM ${T.e} e JOIN ${T.acc} a ON a.id = e.account_${side} JOIN ${T.j} j ON j.id = e.id_journal
			  WHERE e.id_ledger = ? AND a.id_chart = ? AND (${like}) AND e.date_op BETWEEN ? AND ?${src}`,
			[idLedger, idChart, ...args, from, to, ...(sourceType ? [sourceType] : [])]
		);
		return D(r.s);
	};
	return { dt: await q("dt"), ct: await q("ct") };
}

/** Оборот між двома групами рахунків: Дт dtCodes — Кт ctCodes; порожній список — будь-який рахунок */
async function pairTurnover(l, dtCodes, ctCodes, from, to) {
	const like = (alias, codes) => (codes.length ? `(${codes.map(() => `${alias}.code LIKE ?`).join(" OR ")})` : "1 = 1");
	const [[r]] = await pool.query(
		`SELECT COALESCE(SUM(e.amount), 0) AS s FROM ${T.e} e JOIN ${T.acc} d ON d.id = e.account_dt JOIN ${T.acc} c ON c.id = e.account_ct
		  WHERE e.id_ledger = ? AND d.id_chart = ? AND ${like("d", dtCodes)} AND ${like("c", ctCodes)} AND e.date_op BETWEEN ? AND ?`,
		[l.id, l.id_chart, ...dtCodes.map((c) => `${c}%`), ...ctCodes.map((c) => `${c}%`), from, to]
	);
	return D(r.s);
}
/** Доходи (клас 7) і витрати (клас 9) за рахунками без закриття на фінрезультат: [{ code, name, amount }] */
async function resultAccounts(l, from, to) {
	const [rows] = await pool.query(
		`SELECT a.code, MAX(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(a.names, '$.uk')), a.name)) AS name, SUM(IF(a.id = e.account_ct, e.amount, 0)) AS ct, SUM(IF(a.id = e.account_dt, e.amount, 0)) AS dt
		   FROM ${T.e} e JOIN ${T.j} j ON j.id = e.id_journal JOIN ${T.acc} a ON a.id IN (e.account_dt, e.account_ct)
		  WHERE e.id_ledger = ? AND a.id_chart = ? AND (a.code LIKE '7%' OR a.code LIKE '9%') AND a.code NOT LIKE '79%' AND e.date_op BETWEEN ? AND ?
		    AND (j.source_type IS NULL OR j.source_type NOT IN ('close_result', 'close_year')) GROUP BY a.code ORDER BY a.code`,
		[l.id, l.id_chart, from, to]
	);
	return rows.map((x) => ({ code: x.code, name: x.name || "", amount: (x.code.startsWith("7") ? D(x.ct).minus(x.dt) : D(x.dt).minus(x.ct)).toFixed(2) }));
}
/** Дохід від будь-якої діяльності: рахунки 70–74 без закриття */
async function ledgerIncome(l, from, to) {
	return (await resultAccounts(l, from, to)).filter((x) => /^7[0-4]/.test(x.code)).reduce((s, x) => s.plus(x.amount), D(0));
}

/* ═══ Податкова амортизація ═══ */
const monthIndex = (s) => Number(s.slice(0, 4)) * 12 + Number(s.slice(5, 7)) - 1;
/**
 * Податкова вартість об'єкта за період місяців from…to (включно): { opening, closing, depreciation, residual }.
 * Прямолінійно з місяця після введення по місяць вибуття; модернізація — з наступного місяця на решту строку;
 * консервація зупиняє нарахування. residual — залишок на дату вибуття (якщо вибув у періоді), closing тоді 0.
 */
function taxValue(a, card, events, from, to) {
	const zero = { opening: D(0), closing: D(0), depreciation: D(0), residual: null };
	const g = GROUPS.find((x) => x.code === card.tax_group);
	if (!g || g.min_months === null || !a.date_in_service) return zero;
	const min = Number(g.min_months) || 0;
	const months = Math.max(Number(card.tax_months) || 0, min) || Number(a.useful_months) || 0;
	if (!months) return zero;
	const evs = (events || []).map((e) => ({ type: e.type, m: monthIndex(ymd(e.date_event)), amount: e.amount }));
	const service = monthIndex(ymd(a.date_in_service));
	const gone = a.date_disposed ? monthIndex(ymd(a.date_disposed)) : Infinity;
	const lo = monthIndex(`${from}-01`);
	const hi = monthIndex(`${to}-01`);
	const salvage = D(a.salvage || 0);
	let cost = D(a.cost);
	let acc = D(0);
	let left = months;
	let per = money.max(cost.minus(salvage), D(0)).div(months, 10);
	let paused = false;
	const out = { opening: D(0), closing: D(0), depreciation: D(0), residual: null };
	for (let m = service; m <= Math.min(hi, gone); m++) {
		if (m > service) {
			for (const e of evs.filter((x) => x.m === m - 1 || (m === service + 1 && x.m < m - 1))) {
				if (e.type === "conservation") paused = true;
				if (e.type === "reactivation") paused = false;
				if (e.type !== "improvement") continue;
				cost = cost.plus(e.amount);
				if (left <= 0) left = min || 12;
				per = money.max(cost.minus(salvage).minus(acc), D(0)).div(left, 10);
			}
			if (m === lo) out.opening = cost.minus(acc);
			if (!paused && left > 0) {
				const v = left === 1 ? money.max(cost.minus(salvage).minus(acc), D(0)) : per;
				acc = acc.plus(v);
				left--;
				if (m >= lo) out.depreciation = out.depreciation.plus(v);
			}
		}
	}
	// Модернізація останнього місяця ще не амортизується, але вже у вартості
	cost = evs.filter((x) => x.type === "improvement" && x.m === Math.min(hi, gone)).reduce((s, x) => s.plus(x.amount), cost);
	if (service <= hi) {
		const rest = cost.minus(acc);
		if (gone <= hi) out.residual = gone >= lo ? rest.round(2) : null;
		else out.closing = rest;
	}
	for (const k of ["opening", "closing", "depreciation"]) out[k] = out[k].round(2);
	return out;
}
const taxDepreciation = (a, card, year, events) => taxValue(a, card, events, `${year}-01`, `${year}-12`).depreciation;

/** Різниці за статтею 138 і таблиця додатка АМ за групами */
async function assetDiffs(org, y, to) {
	const [cards] = await pool.query(`SELECT * FROM ${T.ft} WHERE id_organization = ?`, [org.id]);
	const sums = {};
	const groups = new Map();
	const add = (row, v) => (sums[row] = (sums[row] || D(0)).plus(v));
	if (!cards.length) return { sums, groups: [] };
	const ids = cards.map((c) => c.id_asset);
	const [assets] = await pool.query(`SELECT * FROM ${T.fa} WHERE id IN (?) AND status <> 'draft'`, [ids]).catch(() => [[]]);
	const [events] = await pool.query(`SELECT id_asset, type, date_event, amount, proceeds FROM ${T.ev} WHERE id_asset IN (?) AND status = 'posted' AND date_event <= ? ORDER BY date_event, id`, [ids, to]).catch(() => [[]]);
	const [deps] = await pool.query(`SELECT id_asset, SUM(amount) AS total, SUM(IF(period >= ?, amount, 0)) AS cur FROM ${T.fd} WHERE id_asset IN (?) AND period <= ? GROUP BY id_asset`, [`${y}-01`, ids, to.slice(0, 7)]).catch(() => [[]]);
	const from = `${y}-01-01`;
	for (const c of cards) {
		const a = assets.find((x) => Number(x.id) === Number(c.id_asset));
		if (!a) continue;
		const ev = events.filter((e) => Number(e.id_asset) === Number(a.id));
		const dep = deps.find((x) => Number(x.id_asset) === Number(a.id)) || { total: 0, cur: 0 };
		const np = c.tax_group === "np";
		const inYear = (e) => ymd(e.date_event) >= from;
		add("1.1.1", dep.cur || 0);
		// Уцінка і зменшення корисності — у витратах; дооцінка — у межах раніше врахованої уцінки
		let down = D(0);
		let cost = D(a.cost);
		let impaired = D(0);
		for (const e of ev) {
			const v = D(e.amount || 0);
			if (e.type === "improvement") cost = cost.plus(v);
			if (e.type === "impairment") {
				impaired = impaired.plus(v);
				if (inYear(e)) add("1.1.1.1", v);
			}
			if (e.type !== "revaluation") continue;
			cost = cost.plus(v);
			if (v.sign() < 0) {
				down = down.minus(v);
				if (inYear(e)) add("1.1.1.1", v.neg());
			} else {
				const back = money.min(v, down);
				down = down.minus(back);
				if (inYear(e)) add("1.2.1.1", back);
			}
		}
		const t = taxValue(a, c, ev, `${y}-01`, to.slice(0, 7));
		const sold = ev.find((e) => e.type === "disposal" && inYear(e));
		if (sold) {
			const book = money.max(cost.minus(a.opening_accumulated || 0).minus(dep.total || 0).minus(impaired), D(0));
			add(np ? "1.1.3" : "1.1.2", book);
			if (np) {
				const first = D(a.cost).plus(ev.filter((e) => e.type === "improvement").reduce((s, e) => s.plus(e.amount), D(0)));
				add("1.2.3", money.min(first, D(sold.proceeds || 0)));
			} else if (c.tax_group !== "1" && t.residual) add("1.2.2", t.residual);
			else if (c.tax_group === "1") add("1.2.2", a.cost);
		}
		if (np) continue;
		add("1.2.1", t.depreciation);
		const x = groups.get(c.tax_group) || { opening: D(0), closing: D(0), depreciation: D(0) };
		groups.set(c.tax_group, { opening: x.opening.plus(t.opening), closing: x.closing.plus(t.closing), depreciation: x.depreciation.plus(t.depreciation) });
	}
	return {
		sums,
		groups: GROUPS.filter((g) => groups.has(g.code)).map((g) => ({ code: g.code, name: g.name, ...Object.fromEntries(Object.entries(groups.get(g.code)).map(([k, v]) => [k, v.toFixed(2)])) })),
	};
}

/* ═══ Контрагенти з податковим статусом ═══ */
const PURCHASE_ROW = { nonprofit: "3.1.6", offshore: "3.1.6.1", legal_form: "3.1.6.2" };
const SALE_ROW = { offshore: "3.1.7", legal_form: "3.1.7.1" };
/** 30 % вартості операцій за рядками РІ; для неприбуткових — лише якщо за рік понад 25 мінімальних зарплат */
function partyDiffs(ops, minWage) {
	const sums = {};
	const add = (row, v) => (sums[row] = (sums[row] || D(0)).plus(v));
	for (const o of ops) {
		if (o.arm_length) continue;
		if (D(o.purchases).sign() > 0) add(PURCHASE_ROW[o.tax_status], o.purchases);
		if (SALE_ROW[o.tax_status] && D(o.sales).sign() > 0) add(SALE_ROW[o.tax_status], o.sales);
	}
	if (sums["3.1.6"] && minWage && sums["3.1.6"].lte(D(minWage).times(25))) delete sums["3.1.6"];
	return Object.fromEntries(Object.entries(sums).map(([k, v]) => [k, v.times("0.3").round(2)]));
}
/** Обсяг операцій контрагентів зі статусом за період, грн за курсом НБУ на дату документа */
async function partyOperations(org, from, to) {
	await ensure();
	const [list] = await pool.query(
		`SELECT p.*, COALESCE(s.name, c.display_name) AS name FROM ${T.pt} p LEFT JOIN ${T.sp} s ON p.party_type = 'supplier' AND s.id = p.id_party LEFT JOIN ${T.cl} c ON p.party_type = 'client' AND c.id = p.id_party
		  WHERE p.id_organization = ? ORDER BY name, p.id`,
		[org.id]
	);
	const rows = list.map((p) => ({ id: Number(p.id), party_type: p.party_type, id_party: Number(p.id_party), name: p.name || "", tax_status: p.tax_status, arm_length: !!Number(p.arm_length), date_from: p.date_from ? ymd(p.date_from) : null, date_to: p.date_to ? ymd(p.date_to) : null, purchases: D(0), sales: D(0) }));
	const missing = new Set();
	if (rows.length) {
		const conv = await require("./income").converter(org);
		const [ops] = await pool.query(
			`SELECT party_type, id_party, kind, currency, DATE_FORMAT(doc_date, '%Y-%m-%d') AS d, SUM(amount) AS amount FROM ${T.st}
			  WHERE id_organization = ? AND doc_date BETWEEN ? AND ? AND kind IN ('purchase', 'sale', 'return') AND (party_type, id_party) IN (?) GROUP BY party_type, id_party, kind, currency, doc_date`,
			[org.id, from, to, rows.map((r) => [r.party_type, r.id_party])]
		);
		for (const o of ops) {
			const v = await conv.uah(o.amount, o.currency, o.d);
			if (!v) continue;
			for (const r of rows) {
				if (r.party_type !== o.party_type || r.id_party !== Number(o.id_party) || (r.date_from && o.d < r.date_from) || (r.date_to && o.d > r.date_to)) continue;
				if (o.kind === "purchase") r.purchases = r.purchases.minus(v.amount);
				else r.sales = r.sales.plus(v.amount);
			}
		}
		for (const m of conv.missing) missing.add(m);
	}
	return { rows: rows.map((r) => ({ ...r, purchases: r.purchases.toFixed(2), sales: r.sales.toFixed(2) })), missing: [...missing] };
}
async function searchParties(org, b) {
	const q = `%${String(b.q || "").trim().replace(/[\\%_]/g, "\\$&")}%`;
	if (q.length < 4) return { rows: [] };
	const [sup] = await pool.query(`SELECT id, name, country FROM ${T.sp} WHERE deleted_at IS NULL AND (name LIKE ? OR tax_number LIKE ?) ORDER BY name LIMIT 15`, [q, q]);
	const [cli] = await pool.query(`SELECT id, display_name AS name, country FROM ${T.cl} WHERE deleted_at IS NULL AND id_merged_into IS NULL AND display_name LIKE ? ORDER BY display_name LIMIT 15`, [q]);
	return { rows: [...sup.map((x) => ({ party_type: "supplier", id: Number(x.id), name: x.name, country: x.country || "" })), ...cli.map((x) => ({ party_type: "client", id: Number(x.id), name: x.name, country: x.country || "" }))] };
}
async function saveParty(org, b) {
	await ensure();
	const type = b.party_type === "client" ? "client" : "supplier";
	if (!PARTY_STATUSES.includes(b.tax_status)) throw httpErr(400, "modules.accountingUA.e.party_status");
	const [[p]] = await pool.query(`SELECT id FROM ${type === "client" ? T.cl : T.sp} WHERE id = ? AND deleted_at IS NULL`, [Number(b.id_party) || 0]);
	if (!p) throw httpErr(404, "modules.accountingUA.e.not_found");
	for (const k of ["date_from", "date_to"]) if (b[k] && !isDate(b[k])) throw httpErr(400, "modules.accountingUA.e.date");
	if (b.date_from && b.date_to && b.date_from > b.date_to) throw httpErr(400, "modules.accountingUA.e.date");
	await pool.query(
		`INSERT INTO ${T.pt} (id_organization, party_type, id_party, tax_status, arm_length, date_from, date_to, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
		 ON DUPLICATE KEY UPDATE arm_length = VALUES(arm_length), date_from = VALUES(date_from), date_to = VALUES(date_to), date_edit = NOW()`,
		[org.id, type, Number(p.id), b.tax_status, b.arm_length ? 1 : 0, b.date_from || null, b.date_to || null]
	);
	return { ok: true };
}
async function removeParty(org, id) {
	await ensure();
	await pool.query(`DELETE FROM ${T.pt} WHERE id = ? AND id_organization = ?`, [Number(id), org.id]);
	return { ok: true };
}

/* ═══ Калькулятори ═══ */
/** Поля калькулятора і сума різниці. v — числа рядками; результат — D, не менше нуля */
const CALC = {
	interest: {
		fields: ["interest", "debt_start", "debt_end", "equity_start", "equity_end", "object", "fin_costs", "amortization"],
		run(v) {
			// Борг перед нерезидентами понад 3,5 середнього власного капіталу; від'ємна межа — уся сума процентів
			const debt = v.debt_start.plus(v.debt_end).div(2, 6);
			const equity = v.equity_start.plus(v.equity_end).div(2, 6);
			if (debt.lte(equity.times("3.5"))) return D(0);
			const limit = v.object.plus(v.fin_costs).plus(v.amortization).times("0.3");
			return limit.sign() <= 0 ? v.interest : v.interest.minus(limit);
		},
	},
	// Залишок на 1 січня зменшується на 5 %; враховується в межах обмеження п. 140.2 поточного періоду
	carry: { fields: ["carried", "object", "fin_costs", "amortization", "interest"], run: (v) => money.min(v.carried.times("0.95"), v.object.plus(v.fin_costs).plus(v.amortization).times("0.3").minus(v.interest)) },
	tp_sale: { fields: ["market", "contract"], run: (v) => v.market.minus(v.contract) },
	tp_buy: { fields: ["contract", "market"], run: (v) => v.contract.minus(v.market) },
	thirty: { fields: ["cost"], run: (v) => v.cost.times("0.3") },
	royalty: { fields: ["royalty", "revenue_prev"], run: (v) => v.royalty.minus(v.revenue_prev.times("0.04")) },
	charity4: { fields: ["aid", "profit_prev"], run: (v) => v.aid.minus(money.max(v.profit_prev, D(0)).times("0.04")) },
	charity8: { fields: ["aid", "profit_prev"], run: (v) => v.aid.minus(money.max(v.profit_prev, D(0)).times("0.08")) },
};
const parseNum = (s) => {
	const x = String(s ?? "").replace(/\s/g, "").replace(",", ".") || "0";
	if (!money.isNumeric(x)) throw httpErr(400, "modules.accountingUA.e.amount");
	return D(x);
};
function runCalc(kind, values) {
	const c = CALC[kind];
	const v = Object.fromEntries(c.fields.map((f) => [f, parseNum((values || {})[f])]));
	return { values: Object.fromEntries(c.fields.map((f) => [f, v[f].round(2).toFixed(2)])), amount: money.max(c.run(v), D(0)).round(2).toFixed(2) };
}
/** Розрахунок різниці рядка; порожні поля заповнює облік, де це можливо */
async function calc(req, org, b) {
	const row = ROW.get(String(b.row || ""));
	if (!row || !row.calc) throw httpErr(400, "modules.accountingUA.e.diff_kind");
	const values = { ...(b.values || {}) };
	const need = (f) => CALC[row.calc].fields.includes(f) && String(values[f] ?? "").trim() === "";
	const y = yearOf(b.year);
	const { from, to } = range(y, b.n);
	if (["object", "fin_costs", "amortization"].some(need)) {
		const d = await diffs(org, y, b.n);
		const sum = (dir) => d.rows.filter((r) => r.applied && r.direction === dir && !["3.1.1", "3.2.1", "3.2.4"].includes(r.row)).reduce((s, r) => s.plus(r.amount), D(0));
		const l = await uaLedger(org.id);
		if (need("object")) values.object = (await require("./reports").ledgerResult(req, org, { year: y, from, to }).catch(() => D(0))).plus(sum("increase")).minus(sum("decrease")).toFixed(2);
		if (need("fin_costs")) values.fin_costs = l ? (await resultAccounts(l, from, to)).filter((x) => x.code.startsWith("95")).reduce((s, x) => s.plus(x.amount), D(0)).toFixed(2) : "0";
		if (need("amortization")) values.amortization = d.rows.filter((r) => r.row === "1.2.1").reduce((s, r) => s.plus(r.amount), D(0)).toFixed(2);
	}
	if (need("profit_prev")) {
		const f = await filedProfit(org.id, y - 1);
		values.profit_prev = f ? sumsOf("profit", f).object : "0";
	}
	if (need("revenue_prev")) {
		const l = await uaLedger(org.id);
		values.revenue_prev = l ? (await resultAccounts(l, `${y - 1}-01-01`, `${y - 1}-12-31`)).filter((x) => x.code.startsWith("70")).reduce((s, x) => s.plus(x.amount), D(0)).toFixed(2) : "0";
	}
	return { fields: CALC[row.calc].fields, ...runCalc(row.calc, values) };
}

/* ═══ Реєстр різниць з 1 січня по кінець періоду ═══ */
/** Період: n 1–3 — квартал наростаючим підсумком, 0 або 4 — рік */
function range(year, n) {
	const q = [1, 2, 3].includes(Number(n)) ? Number(n) : 4;
	return { from: `${year}-01-01`, to: monthEnd(`${year}-${pad(q * 3)}-01`) };
}
/** result() — фінансовий результат до оподаткування за період; потрібен лише великому платнику */
async function diffs(org, year, n = 0, result = null) {
	await ensure();
	const y = yearOf(year);
	const { from, to } = range(y, n);
	const rows = [];
	const hints = [];
	const add = (code, amount, basis = "") => {
		const v = D(amount || 0).round(2);
		const r = ROW.get(code);
		if (v.sign() > 0) rows.push({ row: code, name: r.name, article: r.article, direction: r.dir, amount: v.toFixed(2), auto: true, description: basis });
	};
	const hint = (code, amount, basis) => {
		const v = D(amount || 0).round(2);
		if (v.sign() > 0) hints.push({ row: code, name: ROW.get(code).name, amount: v.toFixed(2), basis });
	};
	const l = await uaLedger(org.id);
	const fa = await assetDiffs(org, y, to);
	for (const [code, v] of Object.entries(fa.sums)) add(code, v, "Основні засоби і НМА з податковими картками");
	if (l) {
		const s = await require("../../../controllers/accounting/closing").getSettings(org.id);
		if (s.account_reserve) {
			const t = await turnover(l.id, l.id_chart, [s.account_reserve], from, to, { sourceType: "reserve_doubtful" });
			add("2.1.2", t.ct, `Кт ${s.account_reserve}`);
			add("2.2.2", t.dt, `Дт ${s.account_reserve}`);
		}
		const all = await turnover(l.id, l.id_chart, ["47"], from, to);
		const staff = await turnover(l.id, l.id_chart, ["471", "477"], from, to);
		const back = (await pairTurnover(l, ["47"], ["71"], from, to)).minus(await pairTurnover(l, ["471", "477"], ["71"], from, to));
		add("2.1.1", all.ct.minus(staff.ct), "Кт 47 без 471 і 477");
		add("2.2.1.1", back, "Дт 47 — Кт 71");
		add("2.2.1", all.dt.minus(staff.dt).minus(back), "Дт 47 без 471 і 477");
		add("2.1.3", await pairTurnover(l, ["944"], ["36", "37"], from, to), "Дт 944 — Кт 36, 37");
		const acc = await resultAccounts(l, from, to);
		const of = (re) => acc.filter((x) => re.test(x.code)).reduce((x, a) => x.plus(a.amount), D(0));
		add("3.1.5", of(/^96/), "Рахунок 96");
		hint("3.2.3", of(/^72/), "Рахунок 72: дохід від участі в капіталі. Різниця — лише за платниками податку на прибуток або єдиного податку");
		hint("3.2.3.1", of(/^731/), "Рахунок 731: отримані дивіденди. Різниця — за платниками податку на прибуток");
		hint("3.1.11", of(/^948/), "Рахунок 948: визнані штрафи. Різниця — штрафи контролюючих органів і на користь неплатників податку на прибуток");
	}
	const parties = await partyOperations(org, from, to);
	const wage = parties.rows.length ? await require("./income").pv("UA_MIN_WAGE", from) : null;
	for (const [code, v] of Object.entries(partyDiffs(parties.rows, wage))) add(code, v, "Контрагенти з податковим статусом");
	// Додатки БД, ТЦ, ЦП: рядки РІ з реєстрів
	const reg = await require("./profit-registers").forPeriod(org.id, { year: y, to });
	for (const [code, v] of Object.entries(reg.ri)) add(code, v, "Реєстр до додатка декларації");
	const [off] = await pool.query(
		`SELECT currency, DATE_FORMAT(doc_date, '%Y-%m-%d') AS d, SUM(-amount) AS amount FROM ${T.st}
		  WHERE id_organization = ? AND party_type = 'client' AND kind = 'writeoff' AND amount < 0 AND doc_date BETWEEN ? AND ? AND JSON_UNQUOTE(JSON_EXTRACT(meta, '$.basis')) IN ('limitation', 'liquidation') GROUP BY currency, doc_date`,
		[org.id, from, to]
	).catch(() => [[]]);
	if (off.length) {
		const conv = await require("./income").converter(org);
		let s = D(0);
		for (const o of off) s = s.plus(((await conv.uah(o.amount, o.currency, o.d)) || { amount: 0 }).amount);
		hint("2.2.3", s, "Списана дебіторська заборгованість: строк давності або ліквідація боржника");
	}
	const [manual] = await pool.query(`SELECT * FROM ${T.td} WHERE id_organization = ? AND date_op BETWEEN ? AND ? ORDER BY row_code, date_op, id`, [org.id, from, to]);
	for (const m of manual) {
		const r = ROW.get(m.row_code);
		if (r) rows.push({ id: Number(m.id), row: r.code, name: r.name, article: r.article, direction: r.dir, amount: r2(m.amount), auto: false, date: ymd(m.date_op), description: m.description || "", calc: typeof m.calc === "string" ? JSON.parse(m.calc) : m.calc || null });
	}
	const mode = await modeOf(org.id, y);
	const loss = await lossCarry(org, y);
	const applied = rows.filter((r) => mode.mode === "with" && !["3.2.4"].includes(r.row));
	const net = (dir) => applied.filter((r) => r.direction === dir).reduce((s, r) => s.plus(r.amount), D(0));
	const profit = mode.large && !loss.isZero() && result ? D((await result().catch(() => null)) || 0).plus(net("increase")).minus(net("decrease")) : D(0);
	const used = mode.large ? largeLoss(loss, profit) : loss;
	add("3.2.4", used, mode.large ? `Великий платник: непогашені збитки на 1 січня ${loss.toFixed(2)}, враховано ${used.eq(loss) ? "повністю (не більше 10 % прибутку)" : "50 %"}` : `Декларація за ${y - 1} рік, рядок 04`);
	const order = new Map(ROWS.map((r, i) => [r.code, i]));
	rows.sort((a, b) => order.get(a.row) - order.get(b.row));
	// Без різниць — переноситься лише збиток (пп. 134.1.1)
	for (const r of rows) r.applied = mode.mode === "with" || r.row === "3.2.4";
	const sum = (dir) => rows.filter((r) => r.applied && r.direction === dir).reduce((a, r) => a.plus(r.amount), D(0)).toFixed(2);
	const nocard = await pool.query(`SELECT COUNT(*) AS n FROM ${T.fa} a LEFT JOIN ${T.ft} c ON c.id_asset = a.id WHERE a.id_organization = ? AND a.status = 'in_service' AND a.kind <> 'low_value' AND c.id_asset IS NULL`, [org.id]).then(([[r]]) => Number((r || {}).n) || 0, () => 0);
	return {
		year: y, n: Number(n) || 0, ...mode, rows, hints: hints.map((h) => ({ ...h, entered: rows.filter((r) => r.row === h.row && !r.auto).reduce((s, r) => s.plus(r.amount), D(0)).toFixed(2) })),
		increase: sum("increase"), decrease: sum("decrease"), loss: loss.toFixed(2), ledger: !!l, assets: fa.groups, no_card: nocard, parties: parties.rows, missing_rates: parties.missing,
		controlled: parties.rows.filter((p) => p.tax_status !== "nonprofit" && D(p.purchases).plus(p.sales).gt(CONTROLLED.party)).map((p) => p.name),
	};
}

/** Знімок останньої поданої річної декларації за рік або null */
async function filedProfit(idOrg, y) {
	const [[r]] = await pool.query(`SELECT data FROM ${T.rp} WHERE id_organization = ? AND code = 'profit' AND year = ? AND status IN ('sent', 'accepted') ORDER BY id DESC LIMIT 1`, [idOrg, y]).catch(() => [[null]]);
	return r ? r.data : null;
}
/** Частка збитків, яку великий платник враховує за рік: loss — непогашена сума, profit — об'єкт без урахування збитків */
function largeLoss(loss, profit) {
	const all = D(loss);
	return D(profit).sign() > 0 && all.lte(D(profit).times("0.1")) ? all : all.div(2, 8).round(2);
}
/** Непогашені збитки на 1 січня року y */
async function lossCarry(org, y) {
	await ensure();
	const row = async (year) => (await pool.query(`SELECT large, loss_open FROM ${T.pm} WHERE id_organization = ? AND year = ?`, [org.id, year]))[0][0] || {};
	const cur = await row(y);
	if (cur.loss_open !== null && cur.loss_open !== undefined) return D(cur.loss_open);
	const own = await lossOf(org, y);
	const before = await row(y - 1);
	if (!Number(before.large)) return own;
	// Половина, яку минулого року не враховували через обмеження, лишається непогашеною
	const f = await filedProfit(org.id, y - 1);
	if (!f) return own;
	const d = typeof f === "string" ? JSON.parse(f) : f;
	const was = (((d.marks || {}).ri || {}).rows || []).find((r) => r.field === ROW.get("3.2.4").field);
	const rest = (await lossCarry(org, y - 1)).minus(was ? was.value : 0);
	return own.plus(rest.sign() > 0 ? rest : 0);
}
/** Збиток попереднього року: від'ємний об'єкт (рядок 04) поданої декларації */
async function lossOf(org, y) {
	const f = await filedProfit(org.id, y - 1);
	const v = D(f ? sumsOf("profit", f).object || 0 : 0);
	return v.sign() < 0 ? v.neg() : D(0);
}

/** Дохід попереднього року: рядок 01 поданої декларації або рахунки 70–74 книги; null — невідомий */
async function incomePrev(org, y) {
	const f = await filedProfit(org.id, y - 1);
	if (f) return D(sumsOf("profit", f).income || 0);
	const l = await uaLedger(org.id);
	return l ? ledgerIncome(l, `${y - 1}-01-01`, `${y - 1}-12-31`) : null;
}

async function modeOf(idOrg, y) {
	await ensure();
	const [[m]] = await pool.query(`SELECT mode, base_period, large, loss_open FROM ${T.pm} WHERE id_organization = ? AND year = ?`, [idOrg, y]);
	const inc = await incomePrev({ id: idOrg }, y);
	const maySkip = inc !== null && inc.lte(INCOME_LIMIT);
	const set = m ? m.base_period || "auto" : "auto";
	return { large: !!(m && Number(m.large)), loss_open: m && m.loss_open !== null && m.loss_open !== undefined ? D(m.loss_open).toFixed(2) : null, mode: m && maySkip ? m.mode : "with", income_prev: inc === null ? null : inc.toFixed(2), may_skip: maySkip, base_set: set, base: set !== "auto" ? set : maySkip ? "year" : "quarter" };
}
/** Звітний період платника: "quarter" або "year" */
const basePeriod = async (idOrg, y) => (await modeOf(idOrg, y)).base;
async function saveMode(org, b) {
	await ensure();
	const y = yearOf(b.year);
	const mode = b.mode === "without" ? "without" : "with";
	const base = ["quarter", "year"].includes(b.base_period) ? b.base_period : "auto";
	if (mode === "without" && !(await modeOf(org.id, y)).may_skip) throw httpErr(400, "modules.accountingUA.e.diffs_required");
	const large = [true, 1, "1", "true"].includes(b.large) ? 1 : 0;
	const open = large && String(b.loss_open ?? "").trim() ? parseNum(b.loss_open).round(2) : null;
	if (open && open.sign() < 0) throw httpErr(400, "modules.accountingUA.e.amount");
	await pool.query(`INSERT INTO ${T.pm} (id_organization, year, mode, base_period, large, loss_open, date_edit) VALUES (?, ?, ?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE mode = VALUES(mode), base_period = VALUES(base_period), large = VALUES(large), loss_open = VALUES(loss_open), date_edit = NOW()`, [org.id, y, mode, base, large, open ? open.toFixed(2) : null]);
	return {};
}

async function saveManual(org, b, idUser) {
	await ensure();
	const row = ROW.get(String(b.row || ""));
	if (!row) throw httpErr(400, "modules.accountingUA.e.diff_kind");
	const y = yearOf(b.year);
	if (!isDate(b.date) || Number(b.date.slice(0, 4)) !== y) throw httpErr(400, "modules.accountingUA.e.date");
	const c = row.calc && b.calc && typeof b.calc === "object" ? runCalc(row.calc, b.calc) : null;
	const amt = c ? D(c.amount) : parseNum(b.amount);
	if (amt.sign() <= 0) throw httpErr(400, "modules.accountingUA.e.diff_zero");
	await pool.query(`INSERT INTO ${T.td} (id_organization, year, row_code, date_op, amount, description, calc, id_user, date_add) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`, [
		org.id, y, row.code, b.date, amt.round(2).toFixed(2), String(b.description || "").slice(0, 500) || null, c ? JSON.stringify(c.values) : null, idUser || null,
	]);
	return diffs(org, y, b.n);
}
async function removeManual(org, b) {
	await ensure();
	await pool.query(`DELETE FROM ${T.td} WHERE id = ? AND id_organization = ?`, [Number(b.id), org.id]);
	return diffs(org, b.year, b.n);
}

/* ═══ Податкові картки ОЗ / НМА ═══ */
async function faCards(org, year) {
	await ensure();
	const y = yearOf(year || new Date().getFullYear());
	const [rows] = await pool.query(
		`SELECT a.id, a.code, a.name, a.kind, a.cost, a.salvage, a.useful_months, a.date_in_service, a.date_disposed, a.status, c.tax_group, c.tax_months
		   FROM ${T.fa} a LEFT JOIN ${T.ft} c ON c.id_asset = a.id WHERE a.id_organization = ? AND a.status <> 'draft' ORDER BY a.code`,
		[org.id]
	).catch(() => [[]]);
	const [events] = rows.length ? await pool.query(`SELECT id_asset, type, date_event, amount FROM ${T.ev} WHERE id_asset IN (?) AND status = 'posted' ORDER BY date_event, id`, [rows.map((a) => a.id)]).catch(() => [[]]) : [[]];
	return {
		groups: GROUPS,
		rows: rows.map((a) => ({
			id: Number(a.id), code: a.code, name: a.name, kind: a.kind, cost: r2(a.cost), useful_months: Number(a.useful_months), in_service: a.date_in_service ? ymd(a.date_in_service) : null,
			tax_group: a.tax_group || "", tax_months: a.tax_months ? Number(a.tax_months) : null, tax_year: a.tax_group ? taxDepreciation(a, a, y, events.filter((e) => Number(e.id_asset) === Number(a.id))).toFixed(2) : null,
		})),
	};
}
async function saveFaCard(org, b) {
	await ensure();
	const [[a]] = await pool.query(`SELECT id FROM ${T.fa} WHERE id = ? AND id_organization = ?`, [Number(b.id_asset), org.id]).catch(() => [[null]]);
	if (!a) throw httpErr(404, "modules.accountingUA.e.not_found");
	if (!b.tax_group) {
		await pool.query(`DELETE FROM ${T.ft} WHERE id_asset = ?`, [a.id]);
		return { ok: true };
	}
	const g = GROUPS.find((x) => x.code === b.tax_group);
	if (!g) throw httpErr(400, "modules.accountingUA.e.tax_group");
	const months = parseInt(b.tax_months, 10) || 0;
	// ФОП має власні мінімальні строки (п. 177.4.9 ПКУ)
	const min = org.entity_type === "sole_proprietor" ? require("./general").minMonths(g.code) : g.min_months;
	if (min && months && months < min) throw httpErr(400, "modules.accountingUA.e.tax_months", { min });
	await pool.query(
		`INSERT INTO ${T.ft} (id_asset, id_organization, tax_group, tax_months, date_edit) VALUES (?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE tax_group = VALUES(tax_group), tax_months = VALUES(tax_months), date_edit = NOW()`,
		[a.id, org.id, g.code, months]
	);
	return { ok: true };
}

module.exports = {
	GROUPS, ROWS, INCOME_LIMIT, CONTROLLED, CALC, ensure, uaLedger, turnover, resultAccounts, ledgerIncome, taxValue, taxDepreciation, diffs, calc, filedProfit, lossCarry, largeLoss, modeOf, basePeriod, saveMode, saveManual, removeManual,
	partyOperations, searchParties, saveParty, removeParty, faCards, saveFaCard, _test: { partyDiffs, runCalc, range },
};
