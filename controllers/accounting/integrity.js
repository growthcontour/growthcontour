"use strict";

/**
 * Контроль цілісності обліку (Облік → Контроль цілісності): чи відповідає книга сама собі, документам і регістрам.
 *
 *   <prefix>accounting_integrity_runs — перевірка книги: період документів, стан, кількість помилок і попереджень, результат за
 *                                       кожною перевіркою (до 100 рядків). Зберігаються останні 30 перевірок книги.
 *
 * Перевірки книги:
 *   chain       — ланцюжок хешів операцій не розірвано (дані не змінювали повз систему)
 *   numbers     — усі видані номери операцій є в журналі (видалений кінець ланцюжка хеші не показують)
 *   structure   — операції мають проводки, суми й дати збігаються, рахунки належать плану книги
 *   balances    — підсумки за місяцями дорівнюють сумі проводок
 *   reversals   — сторно є, взаємне і дорівнює оригіналу з протилежним знаком
 *   duplicates  — один документ не проведено двічі
 *   closed      — у закритих періодах немає операцій, проведених після закриття
 *   dimensions  — обов'язкова аналітика заповнена, а її значення існують у довідниках
 * Перевірки з документами (лише основна книга організації):
 *   queue       — документи й товари, що не обробилися (проведення, оцінка запасів)
 *   documents   — документи періоду проведені, і саме з тими даними, які мають зараз
 *   money       — залишки кас і рахунків дорівнюють рахункам грошей
 *   settlements — борги контрагентів у взаєморозрахунках і в обліку
 *   stock       — вартість запасів на складах і на рахунках (звірка кроку закриття місяця)
 *   assets      — первісна вартість основних засобів і нематеріальних активів
 *
 * Перевірка нічого не змінює. Виправлення (fix) — окремими діями: перерахувати підсумки, перепровести документи, повторити черги.
 * Щоночі перевіряються всі книги; про нові помилки отримують сповіщення групи з правом на журнал.
 * Права: accounting.journal (view — результати, edit — запуск); виправлення документів і черг — ще accounting.rules (edit).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const t = (name) => `\`${P}${name}\``;
const T = {
	r: t("accounting_integrity_runs"), led: t("accounting_ledgers"), j: t("accounting_journal"), e: t("accounting_entries"), b: t("accounting_balances"), acc: t("accounting_accounts"),
	ad: t("accounting_accounts_dimensions"), dt: t("accounting_dimension_types"), per: t("accounting_periods"), q: t("accounting_outbox"), org: t("organizations"), u: t("users"),
};
const { D } = money;
const LEDGER_CHECKS = ["chain", "numbers", "structure", "balances", "reversals", "duplicates", "closed", "dimensions"];
const SOURCE_CHECKS = ["queue", "documents", "money", "settlements", "stock", "assets"];
const CHECKS = [...LEDGER_CHECKS, ...SOURCE_CHECKS];
const FIXES = ["balances", "documents", "queue"];
const SLOTS = [1, 2, 3, 4, 5];
const ROWS = 100;
const KEEP = 30;
const STALE_MIN = 60;
const MAX_DOCS = 3000;
const DOC_BUDGET_MS = 180000;
const SYSTEM_REQ = { user: { userId: null, id: null, organizations: null }, __system: true };

const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const pad = (n) => String(n).padStart(2, "0");
const ymd = (v) => (!v ? null : v instanceof Date ? `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}` : String(v).slice(0, 10));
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
/** Перше число попереднього місяця: типовий початок періоду документів */
const prevMonth = (day) => {
	const [y, m] = day.split("-").map(Number);
	return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
};

let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await require("./journal").ready();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.r} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  id_ledger INT UNSIGNED NOT NULL,
			  date_from DATE NOT NULL COMMENT 'Документи з дати',
			  date_to DATE NOT NULL,
			  status ENUM('running','done','failed') NOT NULL DEFAULT 'running',
			  step VARCHAR(16) NULL COMMENT 'Перевірка, що виконується',
			  errors SMALLINT UNSIGNED NOT NULL DEFAULT 0,
			  warnings SMALLINT UNSIGNED NOT NULL DEFAULT 0,
			  result JSON NULL,
			  id_user INT UNSIGNED NULL COMMENT 'NULL — нічна перевірка',
			  date_start DATETIME NOT NULL,
			  date_end DATETIME NULL,
			  PRIMARY KEY (id),
			  KEY idx_ledger (id_ledger, id)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Контроль цілісності обліку'`);
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}

/* ═══ Результат перевірки ═══ */
/** level error | warning для знайдених розбіжностей; rows — [{ kind, ref, url, date, expected, actual, diff }] */
const result = (level, n, rows = [], vars = {}) => ({ status: n ? level : "ok", n: Number(n), rows: rows.slice(0, ROWS), vars });
const skipped = (reason) => ({ status: "skipped", n: 0, rows: [], vars: {}, reason });
const journalUrl = (id) => (id ? `/finance/journal/?id=${Number(id)}` : "");
const jRow = (r) => ({ kind: r.kind || "", ref: r.number || `#${r.id}`, url: journalUrl(r.id), date: ymd(r.date_op) });
/** Розбіжність двох сум; менша за половину копійки — округлення */
function gap(expected, actual, dp = 2) {
	const d = D(actual || 0).minus(expected || 0);
	return d.round(dp).isZero() ? null : { expected: D(expected || 0).toFixed(dp), actual: D(actual || 0).toFixed(dp), diff: d.toFixed(dp) };
}

/* ═══ Перевірки книги ═══ */
const RUN = {
	async chain(l) {
		const r = await require("./journal").verify(SYSTEM_REQ, l.id);
		return result("error", r.ok ? 0 : 1, r.ok ? [] : [{ kind: "broken", ref: r.broken.number, url: journalUrl(r.broken.id) }], { checked: r.checked });
	},

	async numbers(l, ctx) {
		const year = ctx.to.slice(0, 4);
		const issued = await require("./numbering").issued("journal", l.id_organization, ctx.to);
		if (!issued || !issued.last) return skipped("no_numbers");
		const [found] = await pool.query(`SELECT number FROM ${T.j} WHERE number LIKE ? AND status IN ('posted', 'reversed')`, [issued.like]);
		const have = new Set();
		for (const r of found) {
			const m = issued.re.exec(r.number);
			if (m) have.add(Number(m[1]));
		}
		const missing = missingOf(have, issued.last);
		return result("warning", missing.n, missing.first.map((n) => ({ kind: "number", ref: `№ ${n}` })), { last: issued.last, year });
	},

	async structure(l) {
		const parts = [
			["no_entries", `SELECT j.id, j.number, j.date_op FROM ${T.j} j WHERE j.id_ledger = ? AND j.status IN ('posted', 'reversed') AND NOT EXISTS (SELECT 1 FROM ${T.e} e WHERE e.id_journal = j.id)`, [l.id]],
			["total", `SELECT j.id, j.number, j.date_op, j.total AS expected, SUM(e.amount) AS actual FROM ${T.j} j JOIN ${T.e} e ON e.id_journal = j.id WHERE j.id_ledger = ? AND j.status IN ('posted', 'reversed') GROUP BY j.id, j.number, j.date_op, j.total HAVING ABS(SUM(e.amount) - j.total) > 0.004`, [l.id]],
			["head", `SELECT DISTINCT j.id, j.number, j.date_op FROM ${T.j} j JOIN ${T.e} e ON e.id_journal = j.id WHERE j.id_ledger = ? AND (e.date_op <> j.date_op OR e.id_ledger <> j.id_ledger OR e.id_organization <> j.id_organization)`, [l.id]],
			["account", `SELECT DISTINCT e.id_journal AS id, j.number, e.date_op FROM ${T.e} e LEFT JOIN ${T.j} j ON j.id = e.id_journal LEFT JOIN ${T.acc} d ON d.id = e.account_dt AND d.id_chart = ? LEFT JOIN ${T.acc} c ON c.id = e.account_ct AND c.id_chart = ? WHERE e.id_ledger = ? AND (d.id IS NULL OR c.id IS NULL)`, [l.id_chart, l.id_chart, l.id]],
			["orphan", `SELECT DISTINCT e.id_journal AS id, e.date_op FROM ${T.e} e LEFT JOIN ${T.j} j ON j.id = e.id_journal WHERE e.id_ledger = ? AND (j.id IS NULL OR j.status NOT IN ('posted', 'reversed'))`, [l.id]],
		];
		const rows = [];
		let n = 0;
		for (const [kind, sql, params] of parts) {
			const [[c]] = await pool.query(`SELECT COUNT(*) AS n FROM (${sql}) x`, params);
			if (!Number(c.n)) continue;
			n += Number(c.n);
			const [list] = await pool.query(`${sql} LIMIT ${ROWS}`, params);
			rows.push(...list.map((r) => ({ ...jRow({ ...r, kind }), ...(r.expected === undefined ? {} : gap(r.expected, r.actual) || {}) })));
		}
		return result("error", n, rows);
	},

	async balances(l) {
		const dims = SLOTS.map((s) => `d${s}`).join(", ");
		const side = (s) => {
			const dt = s === "dt";
			return `SELECT e.account_${s} AS id_account, DATE_FORMAT(e.date_op, '%Y-%m-01') AS period, COALESCE(e.currency, '') AS currency, ${SLOTS.map((k) => `COALESCE(e.${s}${k}, 0) AS d${k}`).join(", ")},
			  ${dt ? "e.amount" : "0"} AS dt, ${dt ? "0" : "e.amount"} AS ct, ${dt ? "" : "-"}COALESCE(e.amount_cur, 0) AS cur, ${dt ? "" : "-"}COALESCE(e.qty, 0) AS qty, 0 AS bdt, 0 AS bct, 0 AS bcur, 0 AS bqty FROM ${T.e} e WHERE e.id_ledger = ?`;
		};
		// Рахунок і місяць збираються окремо від аналітики: рядків у протоколі менше, а звіряється кожне поєднання
		const inner = `SELECT id_account, period, SUM(dt) AS s_dt, SUM(ct) AS s_ct, SUM(bdt) AS s_bdt, SUM(bct) AS s_bct FROM (${side("dt")} UNION ALL ${side("ct")}
		  UNION ALL SELECT b.id_account, DATE_FORMAT(b.period, '%Y-%m-01'), b.currency, ${SLOTS.map((k) => `b.d${k}`).join(", ")}, 0, 0, 0, 0, b.dt_amount, b.ct_amount, b.dt_cur - b.ct_cur, b.dt_qty - b.ct_qty FROM ${T.b} b WHERE b.id_ledger = ?) x
		  GROUP BY id_account, period, currency, ${dims} HAVING ABS(SUM(dt) - SUM(bdt)) > 0.004 OR ABS(SUM(ct) - SUM(bct)) > 0.004 OR ABS(SUM(cur) - SUM(bcur)) > 0.004 OR ABS(SUM(qty) - SUM(bqty)) > 0.0001`;
		const params = [l.id, l.id, l.id];
		const [rows] = await pool.query(
			`SELECT z.id_account, a.code, z.period, SUM(z.s_dt - z.s_ct) AS expected, SUM(z.s_bdt - z.s_bct) AS actual FROM (${inner}) z LEFT JOIN ${T.acc} a ON a.id = z.id_account GROUP BY z.id_account, a.code, z.period ORDER BY z.period, a.code LIMIT 1000`,
			params
		);
		return result("error", rows.length, rows.map((r) => ({ kind: D(r.actual).minus(r.expected).round(2).isZero() ? "month_dims" : "month", ref: r.code || `#${r.id_account}`, date: ymd(r.period), expected: D(r.expected).toFixed(2), actual: D(r.actual).toFixed(2), diff: D(r.actual).minus(r.expected).toFixed(2) })));
	},

	async reversals(l) {
		const [a] = await pool.query(
			`SELECT j.id, j.number, j.date_op, j.total AS expected, r.id AS rid, r.total AS actual, r.reversal_of FROM ${T.j} j LEFT JOIN ${T.j} r ON r.id = j.reversed_by AND r.id_ledger = j.id_ledger
			  WHERE j.id_ledger = ? AND j.status = 'reversed' AND (r.id IS NULL OR r.reversal_of IS NULL OR r.reversal_of <> j.id OR ABS(j.total + r.total) > 0.004) ORDER BY j.id DESC LIMIT 1000`,
			[l.id]
		);
		const [b] = await pool.query(
			`SELECT r.id, r.number, r.date_op FROM ${T.j} r LEFT JOIN ${T.j} j ON j.id = r.reversal_of WHERE r.id_ledger = ? AND r.reversal_of IS NOT NULL AND r.status = 'posted' AND (j.id IS NULL OR j.status <> 'reversed' OR j.reversed_by IS NULL OR j.reversed_by <> r.id) ORDER BY r.id DESC LIMIT 1000`,
			[l.id]
		);
		const rows = [
			...a.map((r) => ({ ...jRow({ ...r, kind: r.rid ? "reversal_sum" : "reversal_none" }), ...(r.rid ? gap(D(r.expected).neg(), r.actual) || {} : {}) })),
			...b.map((r) => jRow({ ...r, kind: "reversal_link" })),
		];
		return result("error", rows.length, rows);
	},

	async duplicates(l) {
		const [rows] = await pool.query(
			`SELECT source_ref, COUNT(*) AS n, MIN(id) AS id, MAX(date_op) AS date_op, GROUP_CONCAT(number ORDER BY id SEPARATOR ', ') AS number FROM ${T.j}
			  WHERE id_ledger = ? AND status = 'posted' AND reversal_of IS NULL AND source_ref IS NOT NULL GROUP BY source_ref HAVING COUNT(*) > 1 LIMIT 1000`,
			[l.id]
		);
		return result("error", rows.length, rows.map((r) => jRow({ ...r, kind: "duplicate" })));
	},

	async closed(l) {
		const from = `FROM ${T.j} j JOIN ${T.per} p ON p.id_organization = j.id_organization AND j.date_op BETWEEN p.date_start AND p.date_end WHERE j.id_ledger = ? AND p.status = 'closed' AND j.status IN ('posted', 'reversed') AND j.date_posted > p.date_edit`;
		const [[c]] = await pool.query(`SELECT COUNT(*) AS n ${from}`, [l.id]);
		const [rows] = Number(c.n) ? await pool.query(`SELECT j.id, j.number, j.date_op ${from} ORDER BY j.id DESC LIMIT ${ROWS}`, [l.id]) : [[]];
		return result("error", c.n, rows.map((r) => jRow({ ...r, kind: "after_close" })));
	},

	async dimensions(l) {
		const [dims] = await pool.query(`SELECT d.id_account, d.slot, d.required, x.code AS type, x.kind, a.code FROM ${T.ad} d JOIN ${T.acc} a ON a.id = d.id_account JOIN ${T.dt} x ON x.id = d.id_type WHERE a.id_chart = ?`, [l.id_chart]);
		const rows = [];
		let n = 0;
		const need = dims.filter((d) => Number(d.required));
		if (need.length) {
			// Підсумки за місяць з порожнім обов'язковим виміром
			const cond = need.map((d) => `(b.id_account = ${Number(d.id_account)} AND b.d${Number(d.slot)} = 0)`).join(" OR ");
			const [list] = await pool.query(`SELECT b.id_account, b.period, SUM(b.dt_amount) AS dt, SUM(b.ct_amount) AS ct FROM ${T.b} b WHERE b.id_ledger = ? AND (${cond}) GROUP BY b.id_account, b.period HAVING ABS(SUM(b.dt_amount)) > 0.004 OR ABS(SUM(b.ct_amount)) > 0.004 ORDER BY b.period DESC LIMIT 1000`, [l.id]);
			const code = new Map(dims.map((d) => [Number(d.id_account), d.code]));
			n += list.length;
			rows.push(...list.slice(0, ROWS / 2).map((r) => ({ kind: "dim_empty", ref: code.get(Number(r.id_account)) || "", date: ymd(r.period), actual: D(r.dt).minus(r.ct).toFixed(2) })));
		}
		// Значення аналітики, яких уже немає в довіднику
		const used = new Map();
		for (const slot of SLOTS) {
			const own = dims.filter((d) => Number(d.slot) === slot && d.kind === "reference");
			if (!own.length) continue;
			const type = new Map(own.map((d) => [Number(d.id_account), d.type]));
			const [list] = await pool.query(`SELECT DISTINCT id_account, d${slot} AS v FROM ${T.b} WHERE id_ledger = ? AND d${slot} <> 0 AND id_account IN (?)`, [l.id, [...type.keys()]]);
			for (const r of list) {
				const k = type.get(Number(r.id_account));
				if (!used.has(k)) used.set(k, new Set());
				used.get(k).add(Number(r.v));
			}
		}
		for (const [type, set] of used) {
			const ids = [...set];
			for (let i = 0; i < ids.length; i += 1000) {
				const part = ids.slice(i, i + 1000);
				const names = await require("./charts").resolve(type, part);
				const lost = part.filter((id) => !names.has(id));
				n += lost.length;
				rows.push(...lost.slice(0, ROWS).map((id) => ({ kind: "dim_lost", dim: type, ref: `#${id}` })));
			}
		}
		return result("warning", n, rows);
	},

	/* ═══ Документи й регістри ═══ */
	async queue(l) {
		const [errs] = await pool.query(`SELECT source_type, source_id, error, date_queued FROM ${T.q} WHERE status = 'error' OR (status = 'pending' AND date_queued < DATE_SUB(NOW(), INTERVAL 2 HOUR)) ORDER BY date_queued DESC LIMIT 1000`);
		const rows = [];
		const { PROVIDERS } = require("./posting");
		for (const r of errs) {
			// Черга спільна: документ іншої організації — не помилка цієї книги; не читається взагалі — показати
			const p = PROVIDERS.get(r.source_type);
			if (!p) continue;
			if (rows.length >= ROWS) break;
			const docs = await p.load(r.source_id).catch(() => null);
			if (docs && docs.length && !docs.some((d) => Number(d.id_organization) === Number(l.id_organization))) continue;
			rows.push({ kind: "queue", source: r.source_type, ref: (docs && docs[0] && docs[0].description) || `#${r.source_id}`, date: docs && docs[0] ? docs[0].date : ymd(r.date_queued), note: r.error || "" });
		}
		const inv = await require("./inventory").queueInfo();
		rows.push(...inv.errors.map((e) => ({ kind: "valuation", ref: e.sku || `#${e.id_product}`, url: `/catalog/products/${e.id_product}/`, note: e.error || "" })));
		return result("error", rows.length, rows);
	},

	async documents(l, ctx) {
		const posting = require("./posting");
		const [busy] = await pool.query(`SELECT source_type, source_id FROM ${T.q} WHERE status IN ('pending', 'error')`);
		const skip = new Set(busy.map((r) => `${r.source_type}:${r.source_id}`));
		const ids = new Map();
		const add = (type, id) => {
			const k = `${type}:${id}`;
			if (!skip.has(k)) ids.set(k, [type, Number(id)]);
		};
		for (const [type, p] of posting.PROVIDERS) if (typeof p.list === "function") for (const id of await p.list(ctx.from, ctx.to, Number(l.id_organization))) add(type, id);
		// Проведення, чий документ міг зникнути з переліку (скасовано, перенесено, видалено)
		const [posted] = await pool.query(`SELECT DISTINCT source_type, source_id FROM ${T.j} WHERE id_ledger = ? AND status = 'posted' AND reversal_of IS NULL AND source_id IS NOT NULL AND date_op BETWEEN ? AND ?`, [l.id, ctx.from, ctx.to]);
		for (const r of posted) if (posting.PROVIDERS.has(r.source_type)) add(r.source_type, r.source_id);
		const all = [...ids.values()].reverse();
		const started = Date.now();
		const found = [];
		const ledgers = new Map();
		let checked = 0;
		for (const [type, id] of all) {
			if (checked >= MAX_DOCS || Date.now() - started > DOC_BUDGET_MS) break;
			checked++;
			try {
				for (const x of await posting.compare(type, id, ledgers)) if (x.id_organization === Number(l.id_organization)) found.push({ kind: `doc_${x.state}`, doc: x.doc_type, ref: x.ref, date: x.date, url: journalUrl(x.id_journal), number: x.number, id: [type, id] });
			} catch (e) {
				if (!e.status) logging.error("[integrity]", type, id, e);
				found.push({ kind: "doc_failed", source: type, ref: `#${id}`, note: e.status ? "" : String(e.message || "").slice(0, 200), id: [type, id] });
			}
		}
		const hard = found.filter((x) => !["doc_rules", "doc_no_rules"].includes(x.kind));
		// Спершу помилки, далі — змінені правила
		const rows = [...hard, ...found.filter((x) => !hard.includes(x))];
		const r = result(hard.length ? "error" : "warning", rows.length, rows, { checked, total: all.length });
		r.partial = checked < all.length;
		// Для виправлення: усі знайдені документи, а не лише показані рядки
		r.ids = [...new Map(hard.map((x) => [x.id.join(":"), x.id])).values()];
		return r;
	},

	async money(l) {
		const [slots] = await pool.query(`SELECT d.id_account, d.slot FROM ${T.ad} d JOIN ${T.dt} x ON x.id = d.id_type JOIN ${T.acc} a ON a.id = d.id_account WHERE a.id_chart = ? AND x.code = 'money_account'`, [l.id_chart]);
		if (!slots.length) return skipped("no_accounts");
		const m = require("../finance/money");
		// Підзвітні рахунки працівників обліковуються за працівником, а не за рахунком грошей
		const accounts = (await m.accounts(SYSTEM_REQ, { idOrganization: Number(l.id_organization) })).filter((a) => a.type !== "imprest");
		if (!accounts.length) return skipped("no_accounts");
		const book = new Map();
		for (const s of slots) {
			const [rows] = await pool.query(`SELECT d${Number(s.slot)} AS v, currency, SUM(dt_amount - ct_amount) AS amount, SUM(dt_cur - ct_cur) AS cur FROM ${T.b} WHERE id_ledger = ? AND id_account = ? GROUP BY d${Number(s.slot)}, currency`, [l.id, s.id_account]);
			for (const r of rows) {
				const k = `${Number(r.v)}:${r.currency || l.currency}`;
				book.set(k, (book.get(k) || D(0)).plus(r.currency ? r.cur : r.amount));
			}
		}
		const rows = [];
		for (const a of accounts) {
			const x = gap(a.balance, book.get(`${a.id}:${a.currency}`), money.decimalsOf(a.currency));
			if (x) rows.push({ kind: "money", ref: `${a.name}, ${a.currency}`, url: "/finance/accounts/", ...x });
		}
		const none = book.get(`0:${l.currency}`);
		if (none && !none.round(2).isZero()) rows.push({ kind: "money_none", ref: "", expected: "0.00", actual: none.toFixed(2), diff: none.toFixed(2) });
		return result("warning", rows.length, rows);
	},

	async settlements(l) {
		// Рахунки розрахунків: контрагент разом з договором (інші рахунки з контрагентом — капітальні вкладення, забезпечення)
		const [dims] = await pool.query(
			`SELECT d.id_account, d.slot, x.code FROM ${T.ad} d JOIN ${T.dt} x ON x.id = d.id_type JOIN ${T.acc} a ON a.id = d.id_account WHERE a.id_chart = ? AND a.type <> 'off_balance' AND x.code IN ('client', 'supplier')
			   AND EXISTS (SELECT 1 FROM ${T.ad} d2 JOIN ${T.dt} x2 ON x2.id = d2.id_type WHERE d2.id_account = d.id_account AND x2.code = 'contract')`,
			[l.id_chart]
		);
		if (!dims.length) return skipped("no_accounts");
		const both = new Map();
		const at = (type, id, currency) => {
			const k = `${type}:${Number(id) || 0}:${currency}`;
			if (!both.has(k)) both.set(k, { type, id: Number(id) || 0, currency, register: D(0), ledger: D(0) });
			return both.get(k);
		};
		const [reg] = await pool.query(`SELECT party_type, id_party, currency, SUM(amount) AS s FROM ${t("settlements")} WHERE id_organization = ? GROUP BY party_type, id_party, currency`, [l.id_organization]);
		for (const r of reg) {
			const x = at(r.party_type, r.id_party, r.currency);
			x.register = x.register.plus(r.s || 0);
		}
		for (const d of dims) {
			const [rows] = await pool.query(`SELECT d${Number(d.slot)} AS v, currency, SUM(dt_amount - ct_amount) AS amount, SUM(dt_cur - ct_cur) AS cur FROM ${T.b} WHERE id_ledger = ? AND id_account = ? GROUP BY d${Number(d.slot)}, currency`, [l.id, d.id_account]);
			for (const r of rows) {
				const x = at(d.code, r.v, r.currency || l.currency);
				x.ledger = x.ledger.plus(r.currency ? r.cur : r.amount);
			}
		}
		const bad = [...both.values()].map((x) => ({ ...x, gap: gap(x.register, x.ledger, money.decimalsOf(x.currency)) })).filter((x) => x.gap);
		bad.sort((a, b) => D(b.gap.diff).abs().minus(D(a.gap.diff).abs()).sign());
		const top = bad.slice(0, ROWS);
		const names = {};
		for (const type of ["client", "supplier"]) names[type] = await require("./charts").resolve(type, top.filter((x) => x.type === type).map((x) => x.id));
		return result("warning", bad.length, top.map((x) => ({ kind: x.id ? `party_${x.type}` : "party_none", ref: `${x.id ? names[x.type].get(x.id) || `#${x.id}` : ""} ${x.currency}`.trim(), url: "/finance/settlements/", ...x.gap })));
	},

	async stock(l, ctx) {
		const period = ctx.to.slice(0, 7);
		const d = await require("./closing-stock").details(l, period, "inventory", 1);
		const list = d.sections.filter((s) => ["unposted", "manual", "different"].includes(s.code));
		const n = list.reduce((s, x) => s + x.n, 0);
		return result("warning", n, list.flatMap((s) => s.rows.map((r) => ({ kind: `stock_${s.code}`, source: r.source, ref: r.ref, date: r.date || null, expected: r.value, actual: r.ledger, diff: r.diff }))), { period });
	},

	async assets(l) {
		const { map } = await require("./assets").chartOf(l.id_organization);
		const codes = [...new Set(Object.values(map.kinds).flat())];
		if (!codes.length) return skipped("no_accounts");
		const [cards] = await pool.query(
			`SELECT a.kind, a.account, SUM(a.cost + COALESCE((SELECT SUM(e.amount) FROM ${t("fa_events")} e WHERE e.id_asset = a.id AND e.status = 'posted' AND e.type IN ('improvement', 'revaluation')), 0)) AS cost
			   FROM ${t("fa_assets")} a WHERE a.id_organization = ? AND a.status = 'in_service' GROUP BY a.kind, a.account`,
			[l.id_organization]
		);
		const [book] = await pool.query(`SELECT a.code, SUM(b.dt_amount - b.ct_amount) AS s FROM ${T.b} b JOIN ${T.acc} a ON a.id = b.id_account WHERE b.id_ledger = ? AND a.code IN (?) GROUP BY a.code`, [l.id, codes]);
		if (!cards.length && !book.length) return skipped("no_assets");
		const want = new Map();
		for (const c of cards) {
			const code = c.account || map.defaults[c.kind] || "";
			want.set(code, (want.get(code) || D(0)).plus(c.cost || 0));
		}
		const have = new Map(book.map((r) => [String(r.code), r.s]));
		const rows = [];
		for (const code of new Set([...want.keys(), ...have.keys()])) {
			const x = gap(want.get(code), have.get(code));
			if (x) rows.push({ kind: "asset", ref: code || "—", url: "/finance/assets/", ...x });
		}
		return result("warning", rows.length, rows);
	},
};

/** Пропущені номери: { n, first: перші 100 } */
function missingOf(have, last) {
	const first = [];
	let n = 0;
	for (let i = 1; i <= last; i++) {
		if (have.has(i)) continue;
		n++;
		if (first.length < ROWS) first.push(i);
	}
	return { n, first };
}

/* ═══ Виконання ═══ */
async function ledgerOf(req, id) {
	const [[l]] = await pool.query(`SELECT l.*, o.name_short AS organization FROM ${T.led} l JOIN ${T.org} o ON o.id = l.id_organization WHERE l.id = ? AND l.active = 1`, [Number(id)]);
	if (!l) throw httpErr(404, "integrity.e.ledger");
	const own = req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null;
	if (own && !own.includes(Number(l.id_organization))) throw httpErr(403, "integrity.e.forbidden");
	if (!l.id_chart) throw httpErr(400, "integrity.e.chart");
	return l;
}
/** Книги, доступні користувачу, з останньою завершеною перевіркою */
async function ledgers(req) {
	await ready();
	const own = req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null;
	if (own && !own.length) return [];
	const [rows] = await pool.query(
		`SELECT l.id, l.name, l.currency, l.is_primary, l.id_organization, o.name_short AS organization, r.id AS id_run, r.errors, r.warnings, r.date_end
		   FROM ${T.led} l JOIN ${T.org} o ON o.id = l.id_organization LEFT JOIN ${T.r} r ON r.id = (SELECT MAX(x.id) FROM ${T.r} x WHERE x.id_ledger = l.id AND x.status = 'done')
		  WHERE l.active = 1 AND l.id_chart IS NOT NULL AND o.status IN ('active', 'liquidation')${own ? " AND l.id_organization IN (?)" : ""} ORDER BY o.is_default DESC, o.name_short, l.is_primary DESC, l.name`,
		own ? [own] : []
	);
	return rows.map((r) => ({ id: Number(r.id), name: r.name, currency: r.currency, is_primary: !!Number(r.is_primary), id_organization: Number(r.id_organization), organization: r.organization, last: r.id_run ? { id: Number(r.id_run), errors: Number(r.errors), warnings: Number(r.warnings), date: r.date_end } : null }));
}

function range(b) {
	const now = today();
	const from = b.date_from || prevMonth(now);
	const to = b.date_to || now;
	if (!isDate(from) || !isDate(to) || from > to || to > now || Date.parse(to) - Date.parse(from) > 366 * 86400000) throw httpErr(400, "integrity.e.range");
	return { from, to };
}
/** Створити перевірку: одночасно на книгу — одна; зависла (процес перезапущено) закривається */
async function open(req, l, r) {
	await pool.query(`UPDATE ${T.r} SET status = 'failed', date_end = NOW() WHERE id_ledger = ? AND status = 'running' AND date_start < DATE_SUB(NOW(), INTERVAL ${STALE_MIN} MINUTE)`, [l.id]);
	const [x] = await pool.query(
		`INSERT INTO ${T.r} (id_organization, id_ledger, date_from, date_to, status, id_user, date_start) SELECT ?, ?, ?, ?, 'running', ?, NOW() FROM (SELECT COUNT(*) AS n FROM ${T.r} WHERE id_ledger = ? AND status = 'running') q WHERE q.n = 0`,
		[l.id_organization, l.id, r.from, r.to, me(req), l.id]
	);
	if (!x.affectedRows) throw httpErr(409, "integrity.e.running");
	return Number(x.insertId);
}
async function execute(idRun, l, r) {
	const checks = {};
	let [errors, warnings] = [0, 0];
	const ctx = { ...r };
	try {
		for (const code of Number(l.is_primary) ? CHECKS : LEDGER_CHECKS) {
			await pool.query(`UPDATE ${T.r} SET step = ? WHERE id = ?`, [code, idRun]);
			let x;
			try {
				x = await RUN[code](l, ctx);
			} catch (e) {
				logging.error("[integrity]", code, l.id, e);
				x = { status: "failed", n: 0, rows: [], vars: {} };
			}
			checks[code] = x;
			// Перевірка, що не виконалася, — теж не "все добре"
			if (x.status === "error" || x.status === "failed") errors++;
			else if (x.status === "warning") warnings++;
		}
		await pool.query(`UPDATE ${T.r} SET status = 'done', step = NULL, errors = ?, warnings = ?, result = ?, date_end = NOW() WHERE id = ?`, [errors, warnings, JSON.stringify(checks), idRun]);
	} catch (e) {
		await pool.query(`UPDATE ${T.r} SET status = 'failed', step = NULL, date_end = NOW() WHERE id = ?`, [idRun]).catch(() => {});
		throw e;
	}
	const [old] = await pool.query(`SELECT id FROM ${T.r} WHERE id_ledger = ? ORDER BY id DESC LIMIT 1000 OFFSET ${KEEP}`, [l.id]);
	if (old.length) await pool.query(`DELETE FROM ${T.r} WHERE id IN (?)`, [old.map((x) => x.id)]);
	return { errors, warnings, checks };
}
/** Запуск зі сторінки: перевірка йде у фоні, сторінка питає стан (get) */
async function start(req, b) {
	await ready();
	const l = await ledgerOf(req, b.id_ledger);
	const r = range(b);
	const id = await open(req, l, r);
	execute(id, l, r).catch((e) => logging.error("[integrity]", e));
	return { id };
}

function view(r, withResult = false) {
	const x = {
		id: Number(r.id), id_ledger: Number(r.id_ledger), date_from: ymd(r.date_from), date_to: ymd(r.date_to), status: r.status, step: r.step || null, errors: Number(r.errors), warnings: Number(r.warnings),
		date_start: r.date_start, date_end: r.date_end, user: r.user || null, auto: !r.id_user,
	};
	if (withResult) {
		const res = json(r.result, {});
		x.checks = CHECKS.filter((c) => res[c]).map((c) => {
			const { ids, ...own } = res[c];
			const can = FIXES.includes(c) && own.status === "error" && (!ids || ids.length > 0);
			return { code: c, ...own, rows: (own.rows || []).map(({ id, ...row }) => row), fix: can };
		});
	}
	return x;
}
const USER = `NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user`;
/** Перевірка (id або остання завершена книги) і перелік попередніх */
async function get(req, b) {
	await ready();
	const l = await ledgerOf(req, b.id_ledger);
	const [list] = await pool.query(`SELECT r.id, r.id_ledger, r.date_from, r.date_to, r.status, r.step, r.errors, r.warnings, r.date_start, r.date_end, r.id_user, ${USER} FROM ${T.r} r LEFT JOIN ${T.u} u ON u.id = r.id_user WHERE r.id_ledger = ? ORDER BY r.id DESC LIMIT ${KEEP}`, [l.id]);
	const cur = b.id ? list.find((x) => Number(x.id) === Number(b.id)) : list.find((x) => x.status === "done");
	const [[full]] = cur ? await pool.query(`SELECT r.*, ${USER} FROM ${T.r} r LEFT JOIN ${T.u} u ON u.id = r.id_user WHERE r.id = ?`, [cur.id]) : [[null]];
	const running = list.find((x) => x.status === "running");
	return { run: full ? view(full, true) : null, running: running ? view(running) : null, runs: list.map((x) => view(x)) };
}

/* ═══ Виправлення ═══ */
async function fix(req, b) {
	await ready();
	const l = await ledgerOf(req, b.id_ledger);
	if (b.check === "balances") {
		await require("./journal").rebuildBalances(req, l.id);
		return { done: 1 };
	}
	const posting = require("./posting");
	if (b.check === "queue") {
		const a = await posting.retryErrors();
		const c = await require("./inventory").retryErrors();
		return { done: Number(a.queued) + Number(c.retried) };
	}
	if (b.check !== "documents") throw httpErr(400, "integrity.e.fix");
	const [[r]] = await pool.query(`SELECT result FROM ${T.r} WHERE id_ledger = ? AND status = 'done' ORDER BY id DESC LIMIT 1`, [l.id]);
	// Документи, проведені за попередньою версією правил, не чіпаються: перепроведення за новими правилами — окреме рішення (Правила проведення)
	const ids = (json(r && r.result, {}).documents || {}).ids || [];
	for (const [type, id] of ids) await posting.enqueue(null, type, id);
	return { done: ids.length };
}

/* ═══ Щоночі ═══ */
/** Нові помилки проти попередньої перевірки: код з'явився або розбіжностей стало більше */
function worse(checks, prev) {
	return Object.keys(checks).filter((c) => ["error", "failed"].includes(checks[c].status) && !(prev[c] && prev[c].status === checks[c].status && Number(prev[c].n) >= Number(checks[c].n)));
}
async function daily() {
	await ready();
	const i18n = require("../../config/i18n/i18n");
	const tr = (k, v) => i18n.__({ phrase: k, locale: process.env.APP_LOCALE || "uk" }, v || {});
	let sent = 0;
	for (const x of await ledgers(null)) {
		try {
			const l = await ledgerOf(null, x.id);
			const [[p]] = await pool.query(`SELECT result FROM ${T.r} WHERE id_ledger = ? AND status = 'done' ORDER BY id DESC LIMIT 1`, [l.id]);
			const r = range({});
			const { checks } = await execute(await open(null, l, r), l, r);
			const bad = worse(checks, json(p && p.result, {}));
			if (!bad.length) continue;
			const [groups] = await pool.query(`SELECT DISTINCT g.id_group AS id FROM ${t("users_groups_permissions")} g JOIN ${t("users_permissions_pages")} s ON s.id = g.id_page JOIN ${t("users_groups")} ug ON ug.id = g.id_group WHERE s.slug = 'accounting.journal' AND g.can_edit = 1 AND ug.active = 1`);
			for (const g of groups)
				await require("../notifications").notify({
					type: "finance", channels: ["inapp", "webpush"], audience: { group: Number(g.id) }, key: `integrity_${l.id}_${r.to}_${g.id}`, priority: 7,
					payload: { title: tr("integrity.n_title", { org: x.organization, n: bad.length }), message: bad.map((c) => tr(`integrity.check.${c}`)).join("; "), url: `/finance/integrity/?ledger=${l.id}`, date: new Date().toISOString() },
				});
			sent++;
		} catch (e) {
			if (e.status !== 409) logging.error("[integrity]", x.id, e);
		}
	}
	return { sent };
}

module.exports = { CHECKS, LEDGER_CHECKS, FIXES, ready, ledgers, start, get, fix, daily, _test: { missingOf, worse, gap, range, prevMonth, execute, open, ledgerOf } };
