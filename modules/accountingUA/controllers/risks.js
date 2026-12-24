"use strict";

/**
 * Контроль податкових ризиків (етап A): автоматичні перевірки організації з причиною і посиланням на джерело.
 * Без юридичних висновків — лише факти з даних системи. Рівні: danger (потребує дії), warning (перевірити), info.
 *
 *   docs_unposted    — документи з помилкою проведення (черга проведень) і непроведені ручні операції книги
 *   vat_*            — перевірки ПН / РК за рік (прострочена реєстрація, зупинені, відхилені, помилки реквізитів,
 *                      розбіжність регістру ПДВ і ПН)
 *   vat_declared     — ПДВ у поданій декларації ≠ ПДВ у регістрі за той самий місяць (облік змінився після подання)
 *   vat_missing      — платник ПДВ без декларації за місяць, строк подання якої минув
 *   profit_changed   — дохід у поданій декларації з прибутку ≠ поточному обліку (бух і податковий облік розійшлися)
 *   reports_overdue  — звіти, не подані до граничного строку
 *   single_limit     — наближення до ліміту доходу групи єдиного податку (70 / 90 / 100 %)
 *   st_*, single_changed — умови єдиного податку і розбіжність поданої декларації з книгою (controllers/single-tax.js)
 *   gen_*            — ФОП на загальній системі (controllers/general.js)
 *   tax_debt         — кредитове сальдо податкових рахунків 641x (борг перед бюджетом) на сьогодні
 *   org_codes        — немає ЄДРПОУ / РНОКПП; ІПН платника ПДВ не проходить контрольну суму
 *   client_codes     — коди контрагентів з помилкою контрольної суми
 *   client_status_stale — покупці ПН року без податкового статусу або з перевіркою давніше 90 днів
 *   supplier_status_stale, supplier_not_vat — постачальники вхідних ПН: статус давно не перевірявся; на дату ПН — не платник ПДВ
 *   tax_overdue, letter_overdue, letter_soon — несплачені податки після строку (податковий календар); строки за листами ДПС
 *   receipt_wait, cabinet_* — звіти без квитанції № 2 понад 3 дні; розбіжності останньої звірки з Кабінетом
 *   posted_after_filing — операції, проведені в періоді після подання декларації за нього
 *   pay_duplicate, pay_no_party, advance_old, manual_unusual — однакові оплати постачальнику за 3 дні, оплати без отримувача,
 *                      аванси старші 90 днів без надходження, ручні проводки по грошах, податках і капіталі
 *
 * Кожен сигнал має підставу (BASIS) і може бути позначений переглянутим з поясненням: він сховується, доки дані не зміняться.
 *   <prefix>modules_accountingua_risk_notes
 *   client_risk_flags   — контрагенти ПН року (покупці й постачальники) з діючими ризиковими ознаками рівня "увага" / "небезпека"
 */
const crypto = require("crypto");
const { pool, P, T, httpErr, ymd, today, addDays } = require("./db");
const { D } = require("../../../helpers/money");
const vat = require("./vat");
const profit = require("./profit");
const ledger = require("./ledger");
const v = require("./validators");

const TR = `\`${P}modules_accountingua_reports\``;
const TN = `\`${P}modules_accountingua_risk_notes\``;
const logging = require("../../../logging/logging");

/** Норма, на якій тримається сигнал */
const PKU = "ПКУ";
const BASIS = {
	vat_overdue: `п. 201.10, 120-1.1 ${PKU}`, vat_deadline_soon: `п. 201.10 ${PKU}`, vat_blocked: `п. 201.16 ${PKU}; Порядок № 1165`, vat_block: `п. 201.16 ${PKU}; Порядок № 1165`, vat_rejected: `п. 201.10 ${PKU}`, vat_problem: `п. 201.1 ${PKU}`,
	vat_register_diff: `п. 187.1, 201.7 ${PKU}`, vat_in: `п. 198.6 ${PKU}`, vat_share: `п. 198.5, ст. 199 ${PKU}`, vat_sea: `ст. 200-1 ${PKU}`, vat_declared: `ст. 50 ${PKU}`, vat_missing: `п. 49.18, 120.1 ${PKU}`,
	profit_changed: `ст. 50 ${PKU}`, reports_overdue: `п. 49.18, 120.1 ${PKU}`, single_changed: `ст. 50 ${PKU}`, gen_changed: `ст. 50 ${PKU}`, single_limit: `п. 291.4 ${PKU}`,
	st_kved: `п. 291.5 ${PKU}`, st_kved_group: `п. 291.4 ${PKU}`, st_kved_partial: `п. 291.5 ${PKU}`, st_kved_unusual: `п. 291.4 ${PKU}`, st_employees: `п. 291.4 ${PKU}`, st_buyers_1: `п. 291.4 ${PKU}`, st_buyers_2: `п. 291.4 ${PKU}`, st_excise: `п. 291.5 ${PKU}`, st_noncash: `п. 291.6 ${PKU}`, st_extra: `п. 293.4 ${PKU}`,
	gen_unpaid: `п. 177.4 ${PKU}`, gen_no_cost: `п. 177.4 ${PKU}`, cash_settlement: "Положення НБУ № 148, розділ II, п. 6", cash_limit: "Положення НБУ № 148",
	tax_overdue: `ст. 124, 129 ${PKU}`, letter_overdue: `п. 56.3, 57.3, 73.3 ${PKU}`, letter_soon: `п. 56.3, 57.3, 73.3 ${PKU}`, receipt_wait: "Порядок обміну електронними документами, наказ № 557",
	posted_after_filing: `ст. 50 ${PKU}`, supplier_not_vat: `п. 198.6, 201.8 ${PKU}`, pay_no_party: `п. 44.1 ${PKU}`, manual_unusual: "ст. 9 Закону № 996-XIV",
};

let ready = null;
function ensure() {
	if (!ready)
		ready = pool
			.query(
				`CREATE TABLE IF NOT EXISTS ${TN} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  year SMALLINT UNSIGNED NOT NULL,
			  code VARCHAR(40) NOT NULL,
			  hash CHAR(40) NOT NULL COMMENT 'Код, рівень і значення сигналу',
			  comment VARCHAR(500) NOT NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_risk (id_organization, year, hash)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: переглянуті ризики'`
			)
			.catch((e) => {
				ready = null;
				throw e;
			});
	return ready;
}
const hashOf = (r) => crypto.createHash("sha1").update(JSON.stringify([r.code, r.level, r.vars])).digest("hex");

/** Позначити сигнал переглянутим; порожній коментар знімає позначку */
async function saveNote(req, org, b) {
	await ensure();
	const y = parseInt(b.year, 10);
	if (!(y >= 2000 && y <= 2100) || !/^[a-f0-9]{40}$/.test(String(b.hash || ""))) throw httpErr(400, "modules.accountingUA.e.date");
	const comment = String(b.comment || "").trim().slice(0, 500);
	if (!comment) await pool.query(`DELETE FROM ${TN} WHERE id_organization = ? AND year = ? AND hash = ?`, [org.id, y, b.hash]);
	else
		await pool.query(`INSERT INTO ${TN} (id_organization, year, code, hash, comment, id_user, date_add) VALUES (?, ?, ?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE comment = VALUES(comment), id_user = VALUES(id_user), date_add = NOW()`, [
			org.id, y, String(b.code || "").slice(0, 40), b.hash, comment, req && req.user ? Number(req.user.userId || req.user.id) || null : null,
		]);
	return {};
}

const dm = (d) => String(ymd(d) || "").split("-").reverse().join(".");
/** Перші значення через кому */
const few = (list) => [...new Set(list.filter(Boolean))].slice(0, 5).join(", ");
const sumOf = (rows, k) => rows.reduce((s, r) => s.plus(r[k] || 0), D(0)).toFixed(2);

/** Строки і документи: борги за календарем, листи ДПС, квитанції, звірка з Кабінетом */
async function duties(org, y, now, push) {
	const REPORTS = "/modules/accountingUA/reports/";
	const [tax] = await pool.query(
		`SELECT date_due, amount_plan - amount_fact AS rest FROM \`${P}tax_obligations\` WHERE id_organization = ? AND kind = 'pay' AND status IN ('planned', 'prepared', 'part') AND date_due < ? AND amount_plan > amount_fact ORDER BY date_due`,
		[org.id, now]
	);
	if (tax.length) push("tax_overdue", "danger", { n: tax.length, amount: sumOf(tax, "rest"), days: few(tax.map((r) => dm(r.date_due))) }, "/finance/tax-calendar/");
	const l = await require("./letters").attention(org.id);
	const names = (rows) => few(rows.map((x) => `${x.number || "—"} (${dm(x.deadline)})`));
	if (l.overdue.length) push("letter_overdue", "danger", { n: l.overdue.length, list: names(l.overdue) }, REPORTS);
	if (l.soon.length) push("letter_soon", "danger", { n: l.soon.length, list: names(l.soon) }, REPORTS);
	const wait = await require("./submissions").waiting(org.id, 3);
	if (wait.length) push("receipt_wait", "warning", { n: wait.length, days: few(wait.map((r) => dm(r.date))) }, REPORTS);
	for (const [kind, x] of await require("./cabinet").latest(org.id)) if (x.diffs) push(`cabinet_${kind}`, "warning", { n: x.diffs, date: dm(x.date) }, REPORTS);
}

/** Операції, проведені після подання декларації за їхній період (закриття місяця й сторно не враховуються) */
async function afterFiling(org, y, push) {
	const [rep] = await pool.query(`SELECT code, n, period_from, period_to, date_sent FROM ${TR} WHERE id_organization = ? AND year = ? AND status IN ('sent', 'accepted') AND date_sent IS NOT NULL ORDER BY id`, [org.id, y]);
	const last = new Map(rep.map((r) => [`${r.code}:${r.n}`, r]));
	const seen = new Set();
	for (const r of last.values()) {
		const [from, to] = [ymd(r.period_from), ymd(r.period_to)];
		const key = `${from}:${to}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const [[x]] = await pool.query(
			`SELECT COUNT(*) AS n FROM \`${P}accounting_journal\` WHERE id_organization = ? AND status = 'posted' AND reversal_of IS NULL AND date_op BETWEEN ? AND ? AND date_posted > ?
			   AND COALESCE(source_type, '') NOT IN ('opening', 'fx_revaluation', 'reserve_doubtful', 'tax_accrual', 'close_result', 'close_year')`,
			[org.id, from, to, r.date_sent]
		);
		if (Number(x.n)) push("posted_after_filing", "warning", { n: Number(x.n), period: `${dm(from)}–${dm(to)}`, date: dm(r.date_sent) }, "/finance/journal/");
	}
}

/** Оплати й аванси постачальникам */
async function payments(org, y, now, push) {
	const M = `\`${P}money_operations\``;
	const range = [`${y}-01-01`, `${y}-12-31`];
	const [dup] = await pool.query(
		`SELECT b.id, b.amount, b.op_date, s.name FROM ${M} b JOIN \`${P}products_suppliers\` s ON s.id = b.id_supplier
		  WHERE b.id_organization = ? AND b.status = 'posted' AND b.type = 'payment' AND b.op_date >= ? AND b.op_date < DATE_ADD(?, INTERVAL 1 DAY)
		    AND EXISTS (SELECT 1 FROM ${M} a WHERE a.id < b.id AND a.id_organization = b.id_organization AND a.id_supplier = b.id_supplier AND a.type = 'payment' AND a.status = 'posted'
		                 AND a.amount = b.amount AND a.currency = b.currency AND ABS(DATEDIFF(a.op_date, b.op_date)) <= 3)
		  ORDER BY b.op_date DESC LIMIT 200`,
		[org.id, ...range]
	);
	if (dup.length) push("pay_duplicate", "warning", { n: dup.length, list: few(dup.map((r) => `${r.name} ${D(r.amount).toFixed(2)} (${dm(r.op_date)})`)) }, "/finance/money/");
	const [lone] = await pool.query(
		`SELECT m.amount, m.op_date FROM ${M} m LEFT JOIN \`${P}money_cashflow_items\` i ON i.id = m.id_cashflow_item
		  WHERE m.id_organization = ? AND m.status = 'posted' AND m.type = 'payment' AND m.currency = 'UAH' AND m.op_date >= ? AND m.op_date < DATE_ADD(?, INTERVAL 1 DAY)
		    AND m.id_supplier IS NULL AND m.id_client IS NULL AND m.id_employee IS NULL AND m.entity IS NULL AND COALESCE(m.counterparty, '') = ''
		    AND COALESCE(i.code, '') NOT IN ('taxes', 'tax_vat', 'tax_income', 'tax_simplified', 'tax_social', 'tax_levy', 'tax_payroll', 'bank_fees', 'acquiring', 'marketplace_fees', 'salary', 'owner', 'transfer') LIMIT 5000`,
		[org.id, ...range]
	);
	if (lone.length) push("pay_no_party", "warning", { n: lone.length, amount: sumOf(lone, "amount") }, "/finance/money/");
	// Аванс, що лишається, коли відняти оплати останніх 90 днів
	const [adv] = await pool.query(
		`SELECT s.name, x.currency, x.rest FROM (
		   SELECT id_party, currency, SUM(amount) - SUM(IF(amount > 0 AND doc_date > ?, amount, 0)) AS rest FROM \`${P}settlements\`
		    WHERE id_organization = ? AND party_type = 'supplier' AND doc_date <= ? GROUP BY id_party, currency) x JOIN \`${P}products_suppliers\` s ON s.id = x.id_party
		  WHERE x.rest > 1 ORDER BY x.rest DESC LIMIT 200`,
		[addDays(now, -90), org.id, now]
	);
	if (adv.length) push("advance_old", "warning", { n: adv.length, list: few(adv.map((r) => `${r.name}: ${D(r.rest).toFixed(2)} ${r.currency}`)) }, "/finance/settlements/");
}

/** Ручні проводки по рахунках грошей (30, 31), капіталу (40–46), податків (64) і результату (79) */
async function manual(org, y, push) {
	const A = `\`${P}accounting_accounts\``;
	const [rows] = await pool.query(
		`SELECT DISTINCT j.id, j.number FROM \`${P}accounting_journal\` j JOIN \`${P}accounting_entries\` e ON e.id_journal = j.id JOIN ${A} d ON d.id = e.account_dt JOIN ${A} c ON c.id = e.account_ct
		  WHERE j.id_organization = ? AND j.status = 'posted' AND j.source_type = 'manual' AND j.date_op BETWEEN ? AND ? AND (d.code REGEXP '^(30|31|4[0-6]|64|79)' OR c.code REGEXP '^(30|31|4[0-6]|64|79)') ORDER BY j.id DESC LIMIT 1000`,
		[org.id, `${y}-01-01`, `${y}-12-31`]
	);
	if (rows.length) push("manual_unusual", "info", { n: rows.length, list: few(rows.map((r) => `№ ${r.number}`)) }, "/finance/journal/");
}

/** Постачальники вхідних ПН / РК */
async function suppliers(org, y, now, push) {
	const acc = require("../../../controllers/clients/accounting");
	const args = [org.id, `${y}-01-01`, `${y}-12-31`];
	const [ids] = await pool.query(`SELECT DISTINCT id_client FROM ${T.vi} WHERE id_organization = ? AND direction = 'in' AND status <> 'cancelled' AND id_client IS NOT NULL AND date BETWEEN ? AND ?`, args);
	const stale = await acc.stale(ids.map((r) => r.id_client), 90, now);
	if (stale.length) push("supplier_status_stale", "warning", { n: stale.length, names: few(stale.map((x) => x.name)) }, stale.length === 1 ? `/clients/${stale[0].id}/` : "/clients/");
	const [bad] = await pool.query(
		`SELECT v.number, v.date, v.party_name FROM ${T.vi} v JOIN \`${P}clients_tax_status\` s ON s.id_client = v.id_client AND (s.date_from IS NULL OR s.date_from <= v.date) AND (s.date_to IS NULL OR s.date_to >= v.date)
		  WHERE v.id_organization = ? AND v.direction = 'in' AND v.status <> 'cancelled' AND v.date BETWEEN ? AND ? AND s.vat_payer = 0 ORDER BY v.date DESC LIMIT 200`,
		args
	);
	if (bad.length) push("supplier_not_vat", "danger", { n: bad.length, list: few(bad.map((r) => `${r.party_name || ""} № ${r.number} (${dm(r.date)})`.trim())) }, "/modules/accountingUA/taxes/");
}

async function check(org, year) {
	const y = parseInt(year, 10) || new Date().getFullYear();
	const now = today();
	const out = [];
	const push = (code, level, vars = {}, link = null) => out.push({ code, level, vars, link });

	// Проведення
	const [[ob]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${P}accounting_outbox\` WHERE status = 'error'`).catch(() => [[{ n: 0 }]]);
	if (Number(ob.n)) push("docs_unposted", "danger", { n: Number(ob.n) }, "/finance/rules/");
	const [[dr]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${P}accounting_journal\` WHERE id_organization = ? AND status IN ('draft', 'pending')`, [org.id]).catch(() => [[{ n: 0 }]]);
	if (Number(dr.n)) push("journal_drafts", "warning", { n: Number(dr.n) }, "/finance/journal/");

	// ПДВ: перевірки ПН / РК за рік
	const vc = await vat.checks(org.id, `${y}-01-01`, `${y}-12-31`).catch(() => ({ rows: [] }));
	const byCode = new Map();
	// Перевірки покупців, вхідних ПН, зупинених ПН, ст. 199 і СЕА — згорнутими групами (подробиці — Податки → Перевірки)
	const groupOf = (c) => (c.startsWith("problem_") ? "problem" : /^(buyer_|rk_buyer_|related_party)/.test(c) ? "buyer" : c.startsWith("in_") ? "in" : c.startsWith("block_") ? "block" : /^(comp_|share_)/.test(c) ? "share" : c.startsWith("gl_") ? "gl" : c === "sea_short" ? "sea" : c);
	for (const r of vc.rows) {
		const k = groupOf(r.code);
		const x = byCode.get(k) || { n: 0, level: r.level };
		x.n++;
		if (r.level === "danger") x.level = "danger";
		byCode.set(k, x);
	}
	for (const [k, x] of byCode) if (k !== "check_rate") push(`vat_${k}`, x.level === "info" ? "info" : x.level, { n: x.n }, "/modules/accountingUA/taxes/");

	// Подані декларації з ПДВ проти поточного розрахунку: облік змінився після подання
	const [vreps] = await pool.query(`SELECT DISTINCT n FROM ${TR} WHERE id_organization = ? AND code = 'vat' AND year = ? AND status IN ('sent', 'accepted') ORDER BY n`, [org.id, y]).catch(() => [[]]);
	for (const r of vreps) {
		const m = `${y}-${String(r.n).padStart(2, "0")}`;
		const s = await require("./reports").vatState(org, m).catch(() => null);
		if (s && s.ok === false) push("vat_declared", "warning", { period: m, declared: `${s.saved.output} / ${s.saved.credit}`, register: `${s.current.output} / ${s.current.credit}` }, "/modules/accountingUA/taxes/");
	}
	// Платник ПДВ без декларації за місяць зі строком, що минув
	if (org.vat_ipn) {
		const have = new Set((await pool.query(`SELECT DISTINCT n FROM ${TR} WHERE id_organization = ? AND code = 'vat' AND year = ? AND status IN ('sent', 'accepted')`, [org.id, y]).catch(() => [[]]))[0].map((r) => Number(r.n)));
		const missing = [];
		for (let m = 1; m <= 12; m++) {
			const due = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-20`;
			if (due < now && !have.has(m)) missing.push(m);
		}
		if (missing.length) push("vat_missing", "danger", { months: missing.join(", ") }, "/modules/accountingUA/reports/");
	}

	// Прибуток: подана декларація проти поточного обліку
	const [[pr]] = await pool.query(`SELECT data FROM ${TR} WHERE id_organization = ? AND code = 'profit' AND year = ? AND status IN ('sent', 'accepted') ORDER BY id DESC LIMIT 1`, [org.id, y - 1]).catch(() => [[null]]);
	if (pr) {
		const l = await profit.uaLedger(org.id);
		if (l) {
			const decl = D(require("./decl-sums").sumsOf("profit", pr.data).income || 0);
			const gl = await profit.ledgerIncome(l, `${y - 1}-01-01`, `${y - 1}-12-31`);
			if (decl.minus(gl).abs().gt("1")) push("profit_changed", "warning", { year: y - 1, declared: decl.toFixed(2), ledger: gl.toFixed(2) });
		}
	}

	// Звіти після строку
	const [late] = await pool.query(`SELECT code, year, n, due FROM ${TR} WHERE id_organization = ? AND status NOT IN ('sent', 'accepted') AND due < ?`, [org.id, now]).catch(() => [[]]);
	if (late.length) push("reports_overdue", "danger", { n: late.length, list: late.slice(0, 5).map((r) => `${r.code} ${r.year}${r.n ? "/" + r.n : ""}`).join(", ") }, "/modules/accountingUA/reports/");

	// Умови єдиного податку: ліміт, діяльність, працівники, покупці, підакцизні товари, негрошові розрахунки, подана декларація
	for (const x of await require("./single-tax").check(org, y).catch((e) => (logging.error(e), []))) push(x.code, x.level, x.vars, x.link);

	// ФОП на загальній системі: неоплачений товар, немає собівартості, збиток, подана декларація
	for (const x of await require("./general").check(org, y).catch((e) => (logging.error(e), []))) push(x.code, x.level, x.vars, x.link);

	// Борг перед бюджетом за обліком
	const tx = await ledger.taxesReport(org, y).catch(() => ({ rows: [] }));
	const debt = tx.rows.filter((r) => D(r.closing).gt("0.5"));
	if (debt.length) push("tax_debt", "info", { list: debt.map((r) => `${r.account}: ${r.closing}`).join("; ") });

	// Граничні суми готівкових розрахунків за день (Положення НБУ № 148, розд. II, п. 6): між суб'єктами господарювання і з фізособами.
	// Оплати працівникам (зарплата, підзвіт) не обмежуються; покупець без ознаки організації вважається фізособою
	const [cash] = await pool
		.query(
			`SELECT x.d, x.party, x.business, SUM(x.amount) AS s FROM (
			   SELECT DATE_FORMAT(m.op_date, '%Y-%m-%d') AS d, m.amount, m.type, IF(m.id_supplier IS NOT NULL OR c.kind = 'organization' OR o.id_client_org IS NOT NULL, 1, 0) AS business,
			          COALESCE(CONCAT('s', m.id_supplier), CONCAT('c', COALESCE(o.id_client_org, m.id_client)), m.counterparty) AS party
			     FROM \`${P}money_operations\` m JOIN \`${P}money_accounts\` a ON a.id = m.id_account AND a.type IN ('cash', 'imprest') LEFT JOIN \`${P}clients\` c ON c.id = m.id_client
			     LEFT JOIN \`${P}orders\` o ON m.entity = 'order' AND o.id = m.id_entity
			    WHERE m.id_organization = ? AND m.status = 'posted' AND m.type IN ('receipt', 'payment') AND m.currency = 'UAH' AND m.op_date >= ? AND m.op_date < DATE_ADD(?, INTERVAL 1 DAY) AND (m.id_employee IS NULL OR m.id_supplier IS NOT NULL)) x
			  WHERE x.party IS NOT NULL GROUP BY x.d, x.party, x.business HAVING SUM(x.amount) > IF(x.business = 1, 10000, 50000)`,
			[org.id, `${y}-01-01`, `${y}-12-31`]
		)
		.catch(() => [[]]);
	if (cash.length) push("cash_settlement", "danger", { n: cash.length, days: [...new Set(cash.map((r) => r.d.split("-").reverse().join(".")))].slice(0, 5).join(", ") }, "/finance/money/");
	// Залишок каси понад встановлений ліміт або від'ємний
	const over = await require("../../../controllers/finance/cash")
		.excess({ user: { organizations: [org.id] } }, { from: `${y}-01-01`, to: now < `${y}-12-31` ? now : `${y}-12-31` })
		.catch(() => ({ rows: [] }));
	if (over.rows.length) push("cash_limit", "warning", { n: over.rows.length }, "/finance/accounts/#cash");

	// Реквізити організації
	if (!org.edrpou && !org.rnokpp) push("org_codes", "danger", {}, "/settings/organizations/");
	else if ((org.edrpou && !v.edrpou(org.edrpou)) || (org.rnokpp && !v.rnokpp(org.rnokpp)) || (org.vat_ipn && !v.vatIpn(org.vat_ipn))) push("org_codes_invalid", "danger", {}, "/settings/organizations/");

	// Коди контрагентів
	const [ids] = await pool.query(
		`SELECT t.code, i.value_normalized AS v FROM ${T.cid} i JOIN ${T.idt} t ON t.id = i.id_identifier_type WHERE t.code IN ('edrpou', 'ipn', 'vat_ua') LIMIT 20000`
	).catch(() => [[]]);
	const bad = ids.filter((r) => (r.code === "edrpou" ? !v.edrpou(r.v) : r.code === "ipn" ? !v.rnokpp(r.v) : !v.vatIpn(r.v))).length;
	if (bad) push("client_codes", "warning", { n: bad }, "/clients/");

	// Покупці вихідних ПН року, податковий статус яких не перевірявся 90 днів або не вказаний
	const [buyers] = await pool
		.query(`SELECT DISTINCT id_client FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND status <> 'cancelled' AND id_client IS NOT NULL AND date BETWEEN ? AND ?`, [org.id, `${y}-01-01`, `${y}-12-31`])
		.catch(() => [[]]);
	const stale = await require("../../../controllers/clients/accounting").stale(buyers.map((b) => b.id_client), 90, now).catch(() => []);
	if (stale.length) push("client_status_stale", "warning", { n: stale.length, names: stale.slice(0, 5).map((x) => x.name).join(", ") }, stale.length === 1 ? `/clients/${stale[0].id}/` : "/clients/");
	// Контрагенти ПН / РК року з діючими ризиковими ознаками (індикатор для людини, без висновків)
	const [parties] = await pool
		.query(`SELECT DISTINCT id_client FROM ${T.vi} WHERE id_organization = ? AND status <> 'cancelled' AND id_client IS NOT NULL AND date BETWEEN ? AND ?`, [org.id, `${y}-01-01`, `${y}-12-31`])
		.catch(() => [[]]);
	const flagged = await require("../../../controllers/clients/accounting").activeFlags(parties.map((p) => p.id_client), ["warning", "danger"]).catch(() => []);
	const flaggedIds = [...new Set(flagged.map((f) => f.id))];
	if (flaggedIds.length)
		push(
			"client_risk_flags",
			flagged.some((f) => f.level === "danger") ? "danger" : "warning",
			{ n: flaggedIds.length, names: [...new Set(flagged.map((f) => f.name))].slice(0, 5).join(", ") },
			flaggedIds.length === 1 ? `/clients/${flaggedIds[0]}/` : "/clients/"
		);

	// Кожна група перевірок незалежна: збій однієї не приховує інших
	for (const fn of [duties, (o, yy, n, p) => afterFiling(o, yy, p), payments, (o, yy, n, p) => manual(o, yy, p), suppliers]) await fn(org, y, now, push).catch((e) => logging.error("[accountingUA risks]", e));

	await ensure();
	const [notes] = await pool.query(`SELECT n.hash, n.comment, n.date_add, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name FROM ${TN} n LEFT JOIN \`${P}users\` u ON u.id = n.id_user WHERE n.id_organization = ? AND n.year = ?`, [org.id, y]);
	const noted = new Map(notes.map((n) => [n.hash, { comment: n.comment, date: ymd(n.date_add), user: n.user_name || "" }]));
	for (const r of out) (r.hash = hashOf(r)), (r.basis = BASIS[r.code] || ""), (r.note = noted.get(r.hash) || null);

	const order = { danger: 0, warning: 1, info: 2 };
	out.sort((a, b) => order[a.level] - order[b.level]);
	return { year: y, rows: out, checked_at: new Date().toISOString() };
}

module.exports = { check, saveNote, BASIS };
