"use strict";

/**
 * Валютна переоцінка (етап L10) і закриття періоду (етап L11) облікового ядра.
 *
 *   <prefix>accounting_close_settings — рахунки організації для закриття: курсові різниці (дохід / витрата), фінрезультат
 *                                       поточного року, нерозподілений прибуток, резерв сумнівних боргів і його витрати,
 *                                       різниці собівартості запасів.
 *                                       Тип курсу переоцінки, метод і відсотки резерву, до якого стану закривати місяць —
 *                                       з облікової політики організації на кінець місяця (controllers/accounting/policies.js)
 *   <prefix>accounting_fx_runs        — переоцінка книги на кінець місяця: залишки рахунків з валютним обліком у кожній
 *                                       валюті й вимірах → за курсом на останній день місяця → різниця проводиться
 *                                       на рахунок доходу або витрати (source_type fx_revaluation). Скасувати можна лише останню.
 *   <prefix>accounting_close_runs     — протокол закриття місяця книги: кроки з результатом (ok / warn / error / skipped),
 *                                       часом і автором; кожен крок можна повторити; скасування закриття — сторно
 *                                       фінрезультату і відкриття періоду
 *
 * Кроки закриття (по черзі, зупинка на помилці):
 *   queue        — черга проведень і переоцінки запасів порожня (попередження)
 *   drafts       — немає непроведених ручних операцій у місяці (помилка)
 *   stock        — кількості: від'ємні залишки, партії, непроведені складські документи (controllers/accounting/closing-stock.js)
 *   inventory    — собівартість запасів: оцінка всіх рухів, звірка рахунків запасів зі складом, проводка різниць собівартості
 *   depreciation — амортизація ОЗ і НМА за місяць (L9) нарахована або нараховується
 *   fx           — валютна переоцінка книги на кінець місяця
 *   reserves     — резерв сумнівних боргів: дебіторка з регістру взаєморозрахунків за віком × відсоток групи; різниця з
 *                  залишком рахунку резерву — проводка на витрати (або її сторно); метод і відсотки — облікова політика,
 *                  рахунки — налаштування закриття (політика вимагає резерву, а рахунків немає — помилка кроку)
 *   fiscal       — фіскальні чеки місяця збігаються з оплатами (controllers/finance/fiscal.js); без кас — пропуск
 *   payroll      — зарплату місяця нараховано і проведено (controllers/hr/payroll.js); без працівників — пропуск
 *   costs        — розподіл загальновиробничих та інших витрат і закриття собівартості послуг (controllers/accounting/allocation.js)
 *   taxes        — податкові зобов'язання з поданих декларацій пакета країни (хуки registerTaxHook; без пакета — пропуск)
 *   result       — закриття рахунків доходів і витрат на рахунок фінрезультату (повтор — сторно попереднього і нове)
 *   balance      — контроль: оборотно-сальдова відомість сходиться, рахунки доходів і витрат закриті
 *   year         — у останньому місяці фінансового року: фінрезультат → нерозподілений прибуток
 *   statements   — форма балансу для плану рахунків книги: контрольні співвідношення виконуються (попередження)
 *   lock         — статус періоду (м'яко закритий або закритий), у кінці року — закриття фінансового року
 * Повтор кроків reserves / taxes сторнує їхні попередні проводки за місяць (префікси close:reserve / close:tax).
 *
 * Право accounting.closing: view — протоколи, переоцінки; edit — кроки, переоцінка, налаштування;
 * delete — скасування закриття і переоцінки.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	set: `\`${P}accounting_close_settings\``,
	fx: `\`${P}accounting_fx_runs\``,
	cr: `\`${P}accounting_close_runs\``,
	led: `\`${P}accounting_ledgers\``,
	acc: `\`${P}accounting_accounts\``,
	b: `\`${P}accounting_balances\``,
	j: `\`${P}accounting_journal\``,
	per: `\`${P}accounting_periods\``,
	fy: `\`${P}accounting_fiscal_years\``,
	org: `\`${P}organizations\``,
};
const { D } = money;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isPeriod = (p) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || ""));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const STEPS = ["queue", "drafts", "stock", "inventory", "depreciation", "fx", "reserves", "fiscal", "payroll", "costs", "taxes", "result", "balance", "year", "statements", "lock"];
// Групи віку дебіторки (як у взаєморозрахунках): поточна, прострочена 1–30, 31–60, 61–90, понад 90 днів
const RESERVE_BUCKETS = ["current", "d30", "d60", "d90", "d90p"];

/* ═══ Хуки пакетів: податкові зобов'язання місяця ═══ */
// fn(req, ledger, period, { post, reverse }) → { status, message, vars } | null (нічого не робив)
const TAX_HOOKS = new Map();
function registerTaxHook(code, fn) {
	TAX_HOOKS.set(String(code), fn);
}
const CLOSE_STATUSES = ["soft_closed", "closed"];
const CHUNK = 900;
const SLOTS = [1, 2, 3, 4, 5];

function lastDay(period) {
	const [y, m] = period.split("-").map(Number);
	return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
const userId = (req) => Number(req && req.user && (req.user.userId || req.user.id)) || null;

/* ═══ Права ═══ */
const PAGE = "accounting.closing";
const PAGE_NAMES = { en: "Period close", uk: "Закриття періоду", de: "Periodenabschluss", es: "Cierre del periodo", fr: "Clôture de période", it: "Chiusura del periodo", pl: "Zamknięcie okresu", nl: "Periodeafsluiting", pt: "Fecho do período", ja: "期間締め", ko: "기간 마감", zh: "期间结账" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 10)`, [PAGE, parent ? parent.id : null]);
			[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
			await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
			try {
				require("../authorization/authorization").invalidatePermissions();
			} catch {}
		})().catch((e) => {
			pageReady = null;
			throw e;
		});
	return pageReady;
}

/* ═══ Доступ ═══ */
const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "closing.e.forbidden");
}
async function ledgerOf(req, idLedger) {
	const [[l]] = await pool.query(`SELECT * FROM ${T.led} WHERE id = ?`, [Number(idLedger)]);
	if (!l) throw httpErr(404, "closing.e.ledger");
	assertOrg(req, l.id_organization);
	if (!l.id_chart) throw httpErr(400, "closing.e.no_chart");
	return l;
}

/* ═══ Налаштування ═══ */
const DEFAULTS = { account_fx_gain: "4110", account_fx_loss: "7020", account_result: "3200", account_retained: "3100", account_reserve: "", account_reserve_expense: "", account_stock_diff: "" };
/** Рахунки закриття організації */
async function getSettings(idOrg) {
	const [[s]] = await pool.query(`SELECT * FROM ${T.set} WHERE id_organization = ?`, [Number(idOrg)]);
	if (!s) return { ...DEFAULTS };
	return {
		account_fx_gain: s.account_fx_gain || DEFAULTS.account_fx_gain,
		account_fx_loss: s.account_fx_loss || DEFAULTS.account_fx_loss,
		account_result: s.account_result || DEFAULTS.account_result,
		account_retained: s.account_retained || DEFAULTS.account_retained,
		account_reserve: s.account_reserve || "",
		account_reserve_expense: s.account_reserve_expense || "",
		account_stock_diff: s.account_stock_diff || "",
	};
}
/**
 * Налаштування закриття місяця: рахунки + облікова політика організації, чинна на останній день місяця
 * (тип курсу переоцінки, резерв сумнівних боргів, стан закритого місяця) і версія політики.
 */
async function settingsFor(idOrg, period) {
	const s = await getSettings(idOrg);
	const p = await require("./policies").at(idOrg, lastDay(period));
	const v = p.settings;
	return {
		...s,
		id_rate_type: v.fx.id_rate_type ? Number(v.fx.id_rate_type) : null,
		fx_advances: v.fx.advances,
		close_status: CLOSE_STATUSES.includes(v.closing.close_status) ? v.closing.close_status : "soft_closed",
		reserve_method: v.reserves.doubtful_method,
		reserve_rates: Object.fromEntries(RESERVE_BUCKETS.map((k) => [k, String(v.reserves[`rate_${k}`] ?? "0")])),
		policy: { id: p.id, version: p.version, date_from: p.date_from },
	};
}
async function saveSettings(req, idOrg, b) {
	await ready();
	assertOrg(req, idOrg);
	const [[o]] = await pool.query(`SELECT id, id_accounting_chart FROM ${T.org} WHERE id = ?`, [Number(idOrg)]);
	if (!o) throw httpErr(404, "closing.e.organization");
	const codes = {};
	for (const k of ["account_fx_gain", "account_fx_loss", "account_result", "account_retained"]) {
		const v = String(b[k] || "").trim();
		if (!v) throw httpErr(400, "closing.e.account", { code: "" });
		if (o.id_accounting_chart) {
			const [[a]] = await pool.query(`SELECT id FROM ${T.acc} WHERE id_chart = ? AND code = ?`, [o.id_accounting_chart, v]);
			if (!a) throw httpErr(400, "closing.e.account", { code: v });
		}
		codes[k] = v;
	}
	// Резерв сумнівних боргів — обидва рахунки або жодного (чи створюється резерв — облікова політика); різниці собівартості — за потреби
	for (const k of ["account_reserve", "account_reserve_expense", "account_stock_diff"]) {
		const v = String(b[k] || "").trim();
		if (v && o.id_accounting_chart) {
			const [[a]] = await pool.query(`SELECT id FROM ${T.acc} WHERE id_chart = ? AND code = ?`, [o.id_accounting_chart, v]);
			if (!a) throw httpErr(400, "closing.e.account", { code: v });
		}
		codes[k] = v || null;
	}
	if (!!codes.account_reserve !== !!codes.account_reserve_expense) throw httpErr(400, "closing.e.reserve_accounts");
	await pool.query(
		`INSERT INTO ${T.set} (id_organization, account_fx_gain, account_fx_loss, account_result, account_retained, account_reserve, account_reserve_expense, account_stock_diff, id_user, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
		 ON DUPLICATE KEY UPDATE account_fx_gain = VALUES(account_fx_gain), account_fx_loss = VALUES(account_fx_loss), account_result = VALUES(account_result),
		   account_retained = VALUES(account_retained), account_reserve = VALUES(account_reserve), account_reserve_expense = VALUES(account_reserve_expense), account_stock_diff = VALUES(account_stock_diff), id_user = VALUES(id_user), date_edit = NOW()`,
		[Number(idOrg), codes.account_fx_gain, codes.account_fx_loss, codes.account_result, codes.account_retained, codes.account_reserve, codes.account_reserve_expense, codes.account_stock_diff, userId(req)]
	);
	return getSettings(idOrg);
}

/* ═══ Залишки ═══ */
const dimsOf = (r) => Object.fromEntries(SLOTS.filter((s) => Number(r[`d${s}`])).map((s) => [s, Number(r[`d${s}`])]));
/** Проводки партіями по CHUNK рядків: source_ref <base>:<n> */
async function postChunks(req, l, { date, source_type, source_id, base, op_type, description }, lines) {
	const journal = require("./journal");
	const ids = [];
	for (let i = 0, n = 1; i < lines.length; i += CHUNK, n++) {
		const r = await journal.post(req, { id_organization: l.id_organization, id_ledger: l.id, date_op: date, date_doc: date, source_type, source_id, source_ref: `${base}:${n}`, op_type, description, lines: lines.slice(i, i + CHUNK) });
		ids.push(r.id);
	}
	return ids;
}
async function reverseByPrefix(req, l, prefix, date) {
	const journal = require("./journal");
	const [rows] = await pool.query(`SELECT id FROM ${T.j} WHERE id_ledger = ? AND source_ref LIKE ? AND status = 'posted' AND reversal_of IS NULL`, [l.id, `${prefix}:%`]);
	for (const r of rows) await journal.reverse(req, r.id, { date });
	return rows.length;
}

/* ═══ L10: валютна переоцінка ═══ */
/** Слот виміру "покупець" або "постачальник" рахунків плану: Map(id_account → { slot, type }) */
async function partySlots(idChart) {
	const [rows] = await pool.query(`SELECT d.id_account, d.slot, t.code FROM \`${P}accounting_accounts_dimensions\` d JOIN \`${P}accounting_dimension_types\` t ON t.id = d.id_type JOIN ${T.acc} a ON a.id = d.id_account WHERE a.id_chart = ? AND t.code IN ('client', 'supplier')`, [Number(idChart)]);
	return new Map(rows.map((r) => [Number(r.id_account), { slot: Number(r.slot), type: r.code }]));
}
/** Рядки залишків, що належать авансам: рахунок × контрагент × валюта, сальдо у валюті на боці авансу */
function advanceKeys(rows, slots) {
	const net = new Map();
	const keyOf = (r) => {
		const p = slots.get(Number(r.id_account));
		const id = p && Number(r[`d${p.slot}`]);
		return id ? `${r.id_account}:${r.currency}:${id}` : null;
	};
	for (const r of rows) {
		const k = keyOf(r);
		if (k) net.set(k, (net.get(k) || D(0)).plus(r.cur));
	}
	return new Set(
		rows.filter((r) => {
			const k = keyOf(r);
			if (!k) return false;
			const sign = net.get(k).sign();
			return slots.get(Number(r.id_account)).type === "client" ? sign < 0 : sign > 0;
		})
	);
}
/** Розрахунок переоцінки книги на кінець місяця */
async function fxCalc(l, period) {
	const s = await settingsFor(l.id_organization, period);
	const date = lastDay(period);
	const rates = require("../finance/rates");
	const [rows] = await pool.query(
		`SELECT b.id_account, a.code, a.name, b.currency, b.d1, b.d2, b.d3, b.d4, b.d5, SUM(b.dt_amount - b.ct_amount) AS base, SUM(b.dt_cur - b.ct_cur) AS cur
		   FROM ${T.b} b JOIN ${T.acc} a ON a.id = b.id_account
		  WHERE b.id_ledger = ? AND b.period <= ? AND b.currency <> '' AND b.currency <> ? AND a.currency_tracking = 1
		  GROUP BY b.id_account, a.code, a.name, b.currency, b.d1, b.d2, b.d3, b.d4, b.d5`,
		[l.id, period + "-01", l.currency]
	);
	// Валютні аванси — немонетарні: сальдо контрагента, що є авансом (покупець — кредитове, постачальник — дебетове), не переоцінюється
	const advances = s.fx_advances === "monetary" ? new Set() : advanceKeys(rows, await partySlots(l.id_chart));
	const rateCache = new Map();
	const missing = new Set();
	const out = [];
	for (const r of rows) {
		const cur = D(r.cur);
		const base = D(r.base);
		if (cur.isZero() && base.isZero()) continue;
		if (advances.has(r)) continue;
		if (!rateCache.has(r.currency)) {
			try {
				const c = await rates.convert("1", r.currency, l.currency, date, { type: s.id_rate_type });
				rateCache.set(r.currency, c.rate);
			} catch (e) {
				rateCache.set(r.currency, null);
			}
		}
		const rate = rateCache.get(r.currency);
		if (!rate) {
			missing.add(r.currency);
			continue;
		}
		const target = cur.times(rate).round(money.decimalsOf(l.currency));
		const diff = target.minus(base);
		if (diff.isZero()) continue;
		out.push({ id_account: Number(r.id_account), code: r.code, name: r.name, currency: r.currency, dims: dimsOf(r), cur: cur.toString(), base: base.toString(), rate: rate.toString(), target: target.toString(), diff: diff.toString() });
	}
	let gain = D(0);
	let loss = D(0);
	for (const x of out) D(x.diff).sign() > 0 ? (gain = gain.plus(x.diff)) : (loss = loss.minus(x.diff));
	return { date, rows: out, gain: gain.toString(), loss: loss.toString(), missing: [...missing], settings: s };
}

async function fxRuns(req, idLedger) {
	await ready();
	const l = await ledgerOf(req, idLedger);
	const [rows] = await pool.query(`SELECT r.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user FROM ${T.fx} r LEFT JOIN \`${P}users\` u ON u.id = r.id_user WHERE r.id_ledger = ? ORDER BY r.period DESC, r.id DESC LIMIT 120`, [l.id]);
	return { currency: l.currency, rows: rows.map((r) => ({ id: Number(r.id), period: r.period, status: r.status, gain: String(r.gain), loss: String(r.loss), lines: Number(r.lines), user: r.user || "", date_add: r.date_add })) };
}
async function fxGet(req, id) {
	await ready();
	const [[r]] = await pool.query(`SELECT * FROM ${T.fx} WHERE id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "closing.e.not_found");
	assertOrg(req, r.id_organization);
	let details = r.details;
	if (typeof details === "string")
		try {
			details = JSON.parse(details);
		} catch (e) {
			details = [];
		}
	return { run: { id: Number(r.id), period: r.period, status: r.status, gain: String(r.gain), loss: String(r.loss) }, rows: details || [] };
}
async function fxPreview(req, idLedger, period) {
	await ready();
	if (!isPeriod(period)) throw httpErr(400, "closing.e.period");
	const l = await ledgerOf(req, idLedger);
	const c = await fxCalc(l, period);
	return { date: c.date, rows: c.rows, gain: c.gain, loss: c.loss, missing: c.missing, currency: l.currency };
}
/** Провести переоцінку книги за місяць */
async function fxRun(req, idLedger, period) {
	await ready();
	if (!isPeriod(period)) throw httpErr(400, "closing.e.period");
	const l = await ledgerOf(req, idLedger);
	const date = lastDay(period);
	await require("./periods").assertOpen(req, l.id_organization, date);
	const [[last]] = await pool.query(`SELECT period FROM ${T.fx} WHERE id_ledger = ? AND status = 'done' ORDER BY period DESC LIMIT 1`, [l.id]);
	if (last && last.period >= period) throw httpErr(409, last.period === period ? "closing.e.fx_done" : "closing.e.fx_later", { period: last.period });
	const c = await fxCalc(l, period);
	if (c.missing.length) throw httpErr(409, "closing.e.no_rate", { currency: c.missing.join(", "), date });
	const s = c.settings;
	const lines = c.rows.map((x) => {
		const up = D(x.diff).sign() > 0;
		const amt = D(x.diff).abs().toString();
		const side = { currency: x.currency, amount_cur: "0", revaluation: true, comment: `${x.currency} ${x.rate}` };
		return up ? { ...side, dt: x.code, ct: s.account_fx_gain, amount: amt, dt_dims: x.dims } : { ...side, dt: s.account_fx_loss, ct: x.code, amount: amt, ct_dims: x.dims };
	});
	const [r] = await pool.query(
		`INSERT INTO ${T.fx} (id_organization, id_ledger, period, status, gain, loss, \`lines\`, details, id_user, date_add) VALUES (?, ?, ?, 'done', ?, ?, ?, ?, ?, NOW())`,
		[l.id_organization, l.id, period, c.gain, c.loss, lines.length, JSON.stringify(c.rows), userId(req)]
	);
	const id = Number(r.insertId);
	try {
		if (lines.length) await postChunks(req, l, { date, source_type: "fx_revaluation", source_id: id, base: `fx:${id}`, op_type: "fx_revaluation", description: `FX ${period}` }, lines);
	} catch (e) {
		// не вдалося провести — переоцінки немає (вже проведені частини сторнуються)
		await reverseByPrefix(req, l, `fx:${id}`, date).catch(() => {});
		await pool.query(`DELETE FROM ${T.fx} WHERE id = ?`, [id]);
		throw e;
	}
	return { id, period, lines: lines.length, gain: c.gain, loss: c.loss };
}
async function fxCancel(req, id) {
	await ready();
	const [[r]] = await pool.query(`SELECT * FROM ${T.fx} WHERE id = ?`, [Number(id)]);
	if (!r || r.status !== "done") throw httpErr(404, "closing.e.not_found");
	const l = await ledgerOf(req, r.id_ledger);
	const [[later]] = await pool.query(`SELECT period FROM ${T.fx} WHERE id_ledger = ? AND status = 'done' AND period > ? LIMIT 1`, [l.id, r.period]);
	if (later) throw httpErr(409, "closing.e.fx_later", { period: later.period });
	await reverseByPrefix(req, l, `fx:${r.id}`, lastDay(r.period));
	await pool.query(`UPDATE ${T.fx} SET status = 'cancelled' WHERE id = ?`, [r.id]);
	return {};
}

/* ═══ L11: закриття періоду ═══ */
async function periodRow(idOrg, period) {
	const [[p]] = await pool.query(`SELECT p.*, y.date_end AS year_end, y.id AS id_year, y.status AS year_status FROM ${T.per} p JOIN ${T.fy} y ON y.id = p.id_fiscal_year WHERE p.id_organization = ? AND p.date_start <= ? AND p.date_end >= ?`, [
		Number(idOrg),
		period + "-01",
		period + "-01",
	]);
	return p || null;
}
const parseSteps = (v) => {
	if (!v) return {};
	if (typeof v === "object") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		return {};
	}
};
async function closeRuns(req, idLedger) {
	await ready();
	const l = await ledgerOf(req, idLedger);
	const [rows] = await pool.query(`SELECT * FROM ${T.cr} WHERE id_ledger = ? ORDER BY period DESC LIMIT 60`, [l.id]);
	return { rows: rows.map((r) => ({ id: Number(r.id), period: r.period, status: r.status, steps: parseSteps(r.steps), date_edit: r.date_edit })) };
}
/** Стан закриття книги за місяць: протокол і статус періоду */
async function closeState(req, idLedger, period) {
	await ready();
	if (!isPeriod(period)) throw httpErr(400, "closing.e.period");
	const l = await ledgerOf(req, idLedger);
	const [[r]] = await pool.query(`SELECT * FROM ${T.cr} WHERE id_ledger = ? AND period = ?`, [l.id, period]);
	const p = await periodRow(l.id_organization, period);
	const yearEnd = !!(p && ymd(p.year_end) === lastDay(period));
	return {
		period,
		ledger: { id: Number(l.id), name: l.name, currency: l.currency, is_primary: !!l.is_primary },
		period_status: p ? p.status : null,
		year_end: yearEnd,
		run: r ? { id: Number(r.id), status: r.status, steps: parseSteps(r.steps), date_edit: r.date_edit } : null,
		steps: STEPS,
		settings: await settingsFor(l.id_organization, period),
	};
}

async function runRow(l, period, req) {
	await pool.query(
		`INSERT INTO ${T.cr} (id_organization, id_ledger, period, status, steps, id_user, date_add, date_edit) VALUES (?, ?, ?, 'open', '{}', ?, NOW(), NOW())
		 ON DUPLICATE KEY UPDATE status = IF(status = 'reverted', 'open', status), date_edit = NOW()`,
		[l.id_organization, l.id, period, userId(req)]
	);
	const [[r]] = await pool.query(`SELECT * FROM ${T.cr} WHERE id_ledger = ? AND period = ?`, [l.id, period]);
	return r;
}
async function saveStep(idRun, code, res, req) {
	const [[r]] = await pool.query(`SELECT steps FROM ${T.cr} WHERE id = ?`, [idRun]);
	const steps = parseSteps(r && r.steps);
	steps[code] = { ...res, at: new Date().toISOString(), user: userId(req) };
	await pool.query(`UPDATE ${T.cr} SET steps = ?, date_edit = NOW() WHERE id = ?`, [JSON.stringify(steps), idRun]);
	return steps;
}

/** Закриття рахунків доходів і витрат (і фінрезультату в кінці року) */
async function closeResult(req, l, period, { year = false } = {}) {
	const s = await getSettings(l.id_organization);
	const date = lastDay(period);
	const prefix = `close:${year ? "year" : "result"}:${l.id}:${period}`;
	const reversed = await reverseByPrefix(req, l, prefix, date);
	let rows;
	if (year) {
		[rows] = await pool.query(
			`SELECT a.code, b.d1, b.d2, b.d3, b.d4, b.d5, SUM(b.dt_amount - b.ct_amount) AS bal FROM ${T.b} b JOIN ${T.acc} a ON a.id = b.id_account
			  WHERE b.id_ledger = ? AND b.period <= ? AND a.id_chart = ? AND a.code = ? GROUP BY a.code, b.d1, b.d2, b.d3, b.d4, b.d5`,
			[l.id, period + "-01", l.id_chart, s.account_result]
		);
	} else {
		[rows] = await pool.query(
			`SELECT a.code, b.d1, b.d2, b.d3, b.d4, b.d5, SUM(b.dt_amount - b.ct_amount) AS bal FROM ${T.b} b JOIN ${T.acc} a ON a.id = b.id_account
			  WHERE b.id_ledger = ? AND b.period <= ? AND a.type IN ('income', 'expense') GROUP BY a.code, b.d1, b.d2, b.d3, b.d4, b.d5`,
			[l.id, period + "-01"]
		);
	}
	const target = year ? s.account_retained : s.account_result;
	const lines = [];
	let net = D(0);
	for (const r of rows) {
		const bal = D(r.bal);
		if (bal.isZero()) continue;
		net = net.plus(bal);
		const dims = dimsOf(r);
		// дебетове сальдо (витрати) закриваємо кредитом рахунку, кредитове (доходи) — дебетом
		lines.push(bal.sign() > 0 ? { dt: target, ct: r.code, amount: bal.toString(), ct_dims: dims } : { dt: r.code, ct: target, amount: bal.neg().toString(), dt_dims: dims });
	}
	if (lines.length) await postChunks(req, l, { date, source_type: year ? "close_year" : "close_result", source_id: Number(period.replace("-", "")), base: prefix, op_type: year ? "close_year" : "close_result", description: `${year ? "Year close" : "Result"} ${period}` }, lines);
	// net > 0 — витрати перевищили доходи (збиток)
	return { lines: lines.length, reversed, result: net.neg().toString() };
}

/**
 * Резерв сумнівних боргів на кінець місяця: дебіторка покупців організації з регістру взаєморозрахунків за віком,
 * кожна група × відсоток з налаштувань (суми у валюті — за курсом на останній день місяця). Цільовий резерв порівнюється
 * з кредитовим залишком рахунку резерву; різниця: збільшення — Дт витрати Кт резерв, зменшення — навпаки.
 */
async function reserveRun(req, l, period, s) {
	const date = lastDay(period);
	const prefix = `close:reserve:${l.id}:${period}`;
	await reverseByPrefix(req, l, prefix, date);
	const ag = await require("../finance/settlements").aging(req, { side: "receivable", id_organization: l.id_organization, party_type: "client", as_of: date });
	let target = D(0);
	for (const r of ag.rows) {
		let part = D(0);
		for (const k of RESERVE_BUCKETS) part = part.plus(D(r[k] || 0).times(s.reserve_rates[k] || 0).div(100, 6));
		if (part.isZero()) continue;
		if (r.currency !== l.currency) part = (await require("../finance/rates").convert(part.toString(), r.currency, l.currency, date)).amount;
		target = target.plus(part);
	}
	const dp = money.decimalsOf(l.currency);
	target = D(target).round(dp);
	const [[b]] = await pool.query(
		`SELECT COALESCE(SUM(b.ct_amount - b.dt_amount), 0) AS bal FROM ${T.b} b JOIN ${T.acc} a ON a.id = b.id_account WHERE b.id_ledger = ? AND b.period <= ? AND a.id_chart = ? AND a.code = ?`,
		[l.id, period + "-01", l.id_chart, s.account_reserve]
	);
	const current = D(b.bal).round(dp);
	const change = target.minus(current);
	if (!change.isZero()) {
		const line = change.sign() > 0 ? { dt: s.account_reserve_expense, ct: s.account_reserve, amount: change.toString() } : { dt: s.account_reserve, ct: s.account_reserve_expense, amount: change.neg().toString() };
		await postChunks(req, l, { date, source_type: "reserve_doubtful", source_id: Number(period.replace("-", "")), base: prefix, op_type: "reserve_doubtful", description: `Doubtful debts reserve ${period}` }, [line]);
	}
	return { posted: !change.isZero(), target: target.toFixed(dp), current: current.toFixed(dp), change: change.toFixed(dp) };
}

/** Провести чергу зараз: кроки закриття читають залишки книги */
async function flushQueue() {
	const posting = require("./posting");
	for (let i = 0; i < 20; i++) {
		const [[q]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${P}accounting_outbox\` WHERE status = 'pending' AND next_try <= NOW()`);
		if (!q || !Number(q.n)) return;
		const r = await posting.processQueue(200);
		// Чергу саме обробляє інший процес — зачекати
		if (r && r.busy) await new Promise((ok) => setTimeout(ok, 1500));
	}
}

async function step(req, l, period, code) {
	const s = await settingsFor(l.id_organization, period);
	const date = lastDay(period);
	const p = await periodRow(l.id_organization, period);
	if (!p) return { status: "error", message: "closing.e.no_period", vars: { period } };
	const yearEnd = ymd(p.year_end) === date;
	if (code === "queue") {
		// Спершу оцінка складських рухів, далі проведення: документи чекають на оцінку своїх товарів
		await require("./closing-stock").flushValuation();
		await flushQueue();
		const [[q]] = await pool.query(`SELECT SUM(status = 'pending') AS pending, SUM(status = 'error') AS errors FROM \`${P}accounting_outbox\``);
		const [[inv]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${P}inventory_dirty\``).catch(() => [[{ n: 0 }]]);
		const n = Number(q.pending || 0) + Number(q.errors || 0) + Number(inv.n || 0);
		return n ? { status: "warn", message: "closing.msg.queue", vars: { pending: Number(q.pending || 0), errors: Number(q.errors || 0), inventory: Number(inv.n || 0) } } : { status: "ok", message: "closing.msg.queue_ok" };
	}
	if (code === "drafts") {
		const [[d]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.j} WHERE id_ledger = ? AND status IN ('draft', 'pending') AND date_op >= ? AND date_op <= ?`, [l.id, period + "-01", date]);
		return Number(d.n) ? { status: "error", message: "closing.msg.drafts", vars: { n: Number(d.n) } } : { status: "ok", message: "closing.msg.drafts_ok" };
	}
	if (code === "stock") return require("./closing-stock").stockStep(req, l, period);
	if (code === "inventory") {
		await require("./closing-stock").flushValuation();
		await flushQueue();
		return require("./closing-stock").costStep(req, l, period, { account: s.account_stock_diff, postChunks: (head, lines) => postChunks(req, l, { date, ...head }, lines), reverse: (prefix) => reverseByPrefix(req, l, prefix, date) });
	}
	if (code === "depreciation") {
		if (!l.is_primary) return { status: "skipped", message: "closing.msg.not_primary" };
		const [[done]] = await pool.query(`SELECT id, assets, amount FROM \`${P}fa_runs\` WHERE id_organization = ? AND period = ? AND status = 'done'`, [l.id_organization, period]).catch(() => [[null]]);
		if (done) return { status: "ok", message: "closing.msg.depreciation_done", vars: { n: Number(done.assets), amount: String(done.amount) } };
		const [[has]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${P}fa_assets\` WHERE id_organization = ? AND status IN ('in_service', 'disposed')`, [l.id_organization]).catch(() => [[{ n: 0 }]]);
		if (!Number(has.n)) return { status: "skipped", message: "closing.msg.no_assets" };
		const r = await require("./assets").run(req, l.id_organization, period);
		// Проводки нарахування потрібні наступним крокам (розподіл витрат, фінрезультат)
		await flushQueue();
		return { status: "ok", message: "closing.msg.depreciation_done", vars: { n: r.assets, amount: r.amount } };
	}
	if (code === "fx") {
		const [[done]] = await pool.query(`SELECT gain, loss FROM ${T.fx} WHERE id_ledger = ? AND period = ? AND status = 'done'`, [l.id, period]);
		if (done) return { status: "ok", message: "closing.msg.fx_done", vars: { gain: String(done.gain), loss: String(done.loss) } };
		const r = await fxRun(req, l.id, period);
		return { status: "ok", message: r.lines ? "closing.msg.fx_done" : "closing.msg.fx_nothing", vars: { gain: r.gain, loss: r.loss } };
	}
	if (code === "reserves") {
		if (s.reserve_method !== "aging") return { status: "skipped", message: "closing.msg.reserve_off" };
		if (!s.account_reserve || !s.account_reserve_expense) return { status: "error", message: "closing.msg.reserve_accounts" };
		const r = await reserveRun(req, l, period, s);
		return { status: "ok", message: r.posted ? "closing.msg.reserve_done" : "closing.msg.reserve_same", vars: { target: r.target, current: r.current, change: r.change } };
	}
	if (code === "fiscal") {
		if (!l.is_primary) return { status: "skipped", message: "closing.msg.not_primary" };
		return require("../finance/fiscal").closeStep(Number(l.id_organization), period);
	}
	if (code === "payroll") {
		if (!l.is_primary) return { status: "skipped", message: "closing.msg.not_primary" };
		const r = await require("../hr/payroll").closeStep(Number(l.id_organization), period);
		if (r.status === "ok") await flushQueue();
		return r;
	}
	if (code === "costs") {
		await flushQueue();
		return require("./allocation").closeStep(req, l, period, { postChunks: (head, lines) => postChunks(req, l, { date, ...head }, lines), reverse: (prefix) => reverseByPrefix(req, l, prefix, date) });
	}
	if (code === "taxes") {
		if (!TAX_HOOKS.size) return { status: "skipped", message: "closing.msg.taxes_none" };
		const prefix = `close:tax:${l.id}:${period}`;
		await reverseByPrefix(req, l, prefix, date);
		const helpers = {
			post: (key, lines, { description, op_type = "tax_accrual" } = {}) =>
				lines.length ? postChunks(req, l, { date, source_type: "tax_accrual", source_id: Number(period.replace("-", "")), base: `${prefix}:${key}`, op_type, description: description || `Taxes ${period}` }, lines) : [],
		};
		const out = [];
		for (const [hc, fn] of TAX_HOOKS) {
			const r = await fn(req, l, period, helpers);
			if (r) out.push({ hook: hc, ...r });
		}
		if (!out.length) return { status: "skipped", message: "closing.msg.taxes_nothing" };
		const bad = out.find((x) => x.status === "error") || out.find((x) => x.status === "warn");
		return bad ? { status: bad.status, message: bad.message, vars: bad.vars || {} } : { status: "ok", message: out[0].message, vars: out[0].vars || {} };
	}
	if (code === "balance") {
		const [[t]] = await pool.query(`SELECT COALESCE(SUM(dt_amount), 0) AS dt, COALESCE(SUM(ct_amount), 0) AS ct FROM ${T.b} WHERE id_ledger = ? AND period <= ?`, [l.id, period + "-01"]);
		if (!D(t.dt).minus(t.ct).isZero()) return { status: "error", message: "closing.msg.balance_diff", vars: { dt: String(t.dt), ct: String(t.ct) } };
		const [open] = await pool.query(
			`SELECT a.code FROM ${T.b} b JOIN ${T.acc} a ON a.id = b.id_account WHERE b.id_ledger = ? AND b.period <= ? AND a.type IN ('income', 'expense') GROUP BY a.code HAVING SUM(b.dt_amount - b.ct_amount) <> 0 LIMIT 10`,
			[l.id, period + "-01"]
		);
		return open.length ? { status: "warn", message: "closing.msg.balance_open", vars: { accounts: open.map((x) => x.code).join(", ") } } : { status: "ok", message: "closing.msg.balance_ok" };
	}
	if (code === "statements") {
		const st = require("./statements");
		const [[ch]] = await pool.query(`SELECT code FROM \`${P}accounting_charts\` WHERE id = ?`, [l.id_chart]);
		const form = (await st.forms("en", { activeOnly: true })).find((f) => f.kind === "balance" && (!f.chart || (ch && f.chart === ch.code)) && f.chart);
		if (!form) return { status: "skipped", message: "closing.msg.statements_none" };
		const rep = await st.compute(req, { id_form: form.id, id_ledger: l.id, from: period, to: period }, "en");
		const bad = rep.checks.filter((c) => !c.ok);
		return bad.length ? { status: "warn", message: "closing.msg.statements_bad", vars: { form: form.code, checks: bad.map((c) => c.code).join(", ") } } : { status: "ok", message: "closing.msg.statements_ok", vars: { form: form.code } };
	}
	if (code === "result") {
		const r = await closeResult(req, l, period);
		return { status: "ok", message: r.lines ? "closing.msg.result" : "closing.msg.result_nothing", vars: { result: r.result, lines: r.lines } };
	}
	if (code === "year") {
		if (!yearEnd) return { status: "skipped", message: "closing.msg.not_year_end" };
		const r = await closeResult(req, l, period, { year: true });
		return { status: "ok", message: "closing.msg.year", vars: { result: r.result } };
	}
	if (code === "lock") {
		if (!l.is_primary) return { status: "skipped", message: "closing.msg.not_primary" };
		const periods = require("./periods");
		if (p.status !== "closed" && p.status !== s.close_status) await periods.setStatus(req, p.id, s.close_status);
		if (yearEnd) {
			const [[open]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.per} WHERE id_fiscal_year = ? AND status <> 'closed'`, [p.id_year]);
			if (!Number(open.n)) await pool.query(`UPDATE ${T.fy} SET status = 'closed' WHERE id = ?`, [p.id_year]);
		}
		return { status: "ok", message: `closing.msg.locked_${s.close_status}` };
	}
	return { status: "error", message: "closing.e.step" };
}

/** Виконати крок (або всі з from, зупинка на помилці) */
async function runSteps(req, idLedger, period, { code = null } = {}) {
	await ready();
	if (!isPeriod(period)) throw httpErr(400, "closing.e.period");
	if (code && !STEPS.includes(code)) throw httpErr(400, "closing.e.step");
	const l = await ledgerOf(req, idLedger);
	// попередній місяць має бути закритий (якщо в ньому вже велось закриття)
	const [[prevOpen]] = await pool.query(`SELECT period FROM ${T.cr} WHERE id_ledger = ? AND period < ? AND status = 'open' ORDER BY period LIMIT 1`, [l.id, period]);
	if (prevOpen) throw httpErr(409, "closing.e.previous", { period: prevOpen.period });
	const r = await runRow(l, period, req);
	if (r.status === "done" && code !== null) throw httpErr(409, "closing.e.done");
	const list = code ? [code] : STEPS;
	let steps = parseSteps(r.steps);
	let stopped = false;
	for (const c of list) {
		let res;
		try {
			res = await step(req, l, period, c);
		} catch (e) {
			if (!e.status) require("../../logging/logging").error(e);
			res = { status: "error", message: e.status ? e.message : "closing.e.server", vars: e.vars || {} };
		}
		steps = await saveStep(r.id, c, res, req);
		if (res.status === "error") {
			stopped = true;
			break;
		}
	}
	const allDone = STEPS.every((c) => steps[c] && steps[c].status !== "error");
	if (allDone) await pool.query(`UPDATE ${T.cr} SET status = 'done', date_edit = NOW() WHERE id = ?`, [r.id]);
	return { steps, stopped, done: allDone };
}

/** Скасувати закриття: сторно фінрезультату (і року), період знову відкритий */
async function revert(req, idLedger, period) {
	await ready();
	if (!isPeriod(period)) throw httpErr(400, "closing.e.period");
	const l = await ledgerOf(req, idLedger);
	const [[r]] = await pool.query(`SELECT * FROM ${T.cr} WHERE id_ledger = ? AND period = ?`, [l.id, period]);
	if (!r || r.status === "reverted") throw httpErr(404, "closing.e.not_found");
	const [[later]] = await pool.query(`SELECT period FROM ${T.cr} WHERE id_ledger = ? AND period > ? AND status <> 'reverted' LIMIT 1`, [l.id, period]);
	if (later) throw httpErr(409, "closing.e.later_close", { period: later.period });
	const p = await periodRow(l.id_organization, period);
	if (l.is_primary && p && p.status !== "open") {
		await require("./periods").setStatus(req, p.id, "open");
		if (p.year_status === "closed") await pool.query(`UPDATE ${T.fy} SET status = 'open' WHERE id = ?`, [p.id_year]);
	}
	const date = lastDay(period);
	let n = 0;
	for (const k of ["year", "result", "tax", "costs", "reserve", "stock"]) n += await reverseByPrefix(req, l, `close:${k}:${l.id}:${period}`, date);
	await pool.query(`UPDATE ${T.cr} SET status = 'reverted', steps = '{}', date_edit = NOW() WHERE id = ?`, [r.id]);
	return { reversed: n };
}

/** Переліки кроків "stock" і "inventory" (рахуються заново) */
async function stepDetails(req, idLedger, period, code, idLang) {
	await ready();
	if (!isPeriod(period)) throw httpErr(400, "closing.e.period");
	if (!["stock", "inventory"].includes(code)) throw httpErr(400, "closing.e.step");
	return require("./closing-stock").details(await ledgerOf(req, idLedger), period, code, idLang);
}

module.exports = { ready, stepDetails, STEPS, CLOSE_STATUSES, RESERVE_BUCKETS, registerTaxHook, advanceKeys, reserveRun, getSettings, settingsFor, saveSettings, fxCalc, fxRuns, fxGet, fxPreview, fxRun, fxCancel, closeRuns, closeState, runSteps, revert, lastDay };
