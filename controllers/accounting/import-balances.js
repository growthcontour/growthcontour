"use strict";

/**
 * Перенесення початкових залишків з оборотно-сальдової відомості іншої програми (Облік → Імпорт даних → Залишки).
 *
 *   state(ctx, rows)         — що буде перенесено: рахунки файлу і наші, аналітика без відповідності, підсумки
 *   match(ctx, b)            — відповідність рахунку або аналітики; пам'ятається для наступних файлів організації
 *   createMissing(ctx, rows) — створити контрагентів і договори, яких немає
 *   apply(ctx, rows)         — рядки в чернетку документа "Початкові залишки"
 *
 * Аналітика рядка розподіляється за вимірами рахунку плану: "Ромашка → Договір 12 → Реалізація 5" на рахунку покупців дає контрагента і
 * договір, а документи одного договору складаються. Рядок без обов'язкової аналітики (каса, контрагент) не переноситься, доки її не вказано.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");
const file = require("./import-file");
const kinds = require("./import-kinds");

const P = config.get("configDatabase").prefix;
const t = (name) => `\`${P}${name}\``;
const { D } = money;
const { norm, keyCode, keyName, bad, text } = kinds;
const CREATE_STEP = 100;
const SHOW = 500;
/** Документ у колонці аналітики: "Реалізація товарів 0000-000012 від 05.11.2026 12:00:00" */
const DOCUMENT = /\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\s+\d{1,2}:\d{2}/;

/* ═══ Аналітика → виміри (чистий розрахунок) ═══ */
/** dict: вид → Map(ключ → id); договори — "клієнт|назва" і "s постачальник|назва" */
function resolver(dict) {
	return (type, key, found = {}) => {
		const m = dict[type];
		if (!m) return null;
		if (type !== "contract") return m.get(key) || null;
		const party = found.client ? `${found.client}` : found.supplier ? `s${found.supplier}` : "";
		return party ? m.get(`${party}|${key}`) || null : null;
	};
}
const needed = (a, d) => d.required || (a.section === "money" && d.code === "money_account") || (a.section === "debt" && ["client", "supplier"].includes(d.code));
/** Виміри рядка: { dims, missing: [{ type, name, key, required }] } */
function place(leaf, a, resolve) {
	const rest = a.dims.filter((d) => d.code !== "document");
	const dims = {};
	const open = [];
	for (const name of leaf.path) {
		const hit = rest.map((d) => ({ d, id: resolve(d.code, norm(name), dims) })).find((x) => x.id);
		if (hit) {
			dims[hit.d.code] = hit.id;
			rest.splice(rest.indexOf(hit.d), 1);
		} else if (!DOCUMENT.test(name)) open.push(name);
	}
	const missing = [];
	const lost = () => missing.some((m) => ["client", "supplier"].includes(m.type));
	for (const d of rest) {
		const required = needed(a, d);
		// Договір невідомого контрагента шукати рано
		if (d.code === "contract" && lost()) continue;
		const name = open.shift();
		if (name === undefined && !required) continue;
		// Рядок без аналітики: відповідність запам'ятовується за рахунком файлу
		const key = name === undefined ? `@${leaf.account}` : norm(name);
		const id = name === undefined ? resolve(d.code, key, dims) : null;
		if (id) dims[d.code] = id;
		else missing.push({ type: d.code, name: name || "", key, required, ...(d.code === "contract" ? { client: dims.client || null, supplier: dims.supplier || null } : {}) });
	}
	return { dims, missing };
}
/** Рядки документа: { rows, missing, blocked } */
function rowsOf(leaves, { accounts, chart, resolve }) {
	const rows = new Map();
	const missing = new Map();
	let blocked = 0;
	for (const x of leaves) {
		const a = chart.get(accounts[x.account]);
		if (!a) continue;
		const p = place(x, a, resolve);
		const sum = D(x.dt).plus(x.ct);
		for (const m of p.missing) {
			const k = `${m.type}|${m.client || ""}|${m.supplier || ""}|${m.key}`;
			const g = missing.get(k) || missing.set(k, { ...m, account: x.account, n: 0, amount: D(0) }).get(k);
			g.n++;
			g.required = g.required || m.required;
			g.amount = g.amount.plus(sum);
		}
		if (p.missing.some((m) => m.required)) {
			blocked++;
			continue;
		}
		for (const side of ["dt", "ct"]) {
			if (D(x[side]).isZero()) continue;
			const k = JSON.stringify([a.code, side, x.currency, a.dims.map((d) => p.dims[d.code] || 0)]);
			const r = rows.get(k) || rows.set(k, { row: x.row, account: a.code, side, currency: x.currency, dims: p.dims, amount: D(0), amount_cur: D(0), qty: D(0), names: new Set() }).get(k);
			r.amount = r.amount.plus(x[side]);
			r.amount_cur = r.amount_cur.plus(x[`cur_${side}`] || 0);
			r.qty = r.qty.plus(x[`qty_${side}`] || 0);
			// Аналітика, якої в системі немає, лишається в примітці
			if (p.missing.length) r.names.add(x.path.join(" → "));
		}
	}
	const show = (v) => (v.isZero() ? "" : v.toString());
	return {
		rows: [...rows.values()].map(({ names, ...r }) => ({ ...r, amount: r.amount.toString(), amount_cur: show(r.amount_cur), qty: show(r.qty), comment: [...names].join("; ").slice(0, 255) })),
		missing: [...missing.values()].map((m) => ({ ...m, amount: m.amount.toFixed(2) })).sort((x, y) => Number(y.required) - Number(x.required) || Number(y.amount) - Number(x.amount)),
		blocked,
	};
}

/* ═══ Довідники ═══ */
const fill = (map, list) => {
	for (const [k, ids] of list) if (!map.has(k) && kinds.single(ids)) map.set(k, ids[0]);
	return map;
};
/** Записані відповідності виду, крім видалених записів */
async function linked(ctx, type) {
	const out = new Map();
	for (const [k, v] of ctx.links.all(type)) if (k.startsWith("n:") && (await ctx.alive(type, v))) out.set(k.slice(2), Number(v));
	return out;
}
const LOOKUP = {
	client: (ctx, names) => kinds.byNames(t("clients"), "display_name", names, " AND deleted_at IS NULL"),
	supplier: (ctx, names) => kinds.byNames(t("products_suppliers"), "name", names, " AND deleted_at IS NULL"),
	department: (ctx, names) => kinds.byNames(t("company_departments"), "name", names, " AND status = 1"),
	product: async (ctx, names) => new Map([...(await kinds.productsByName(names))].filter(([, id]) => id).map(([k, id]) => [k, [id]])),
	warehouse: async (ctx) => (await require("./closing-stock").warehousesOf(ctx.org.id)).map((w) => [norm(w.name), [w.id]]),
	/** Каса чи рахунок: за назвою або номером рахунку в тексті */
	async money_account(ctx, names) {
		const [rows] = await pool.query(`SELECT a.id, a.name, b.account_number FROM ${t("money_accounts")} a LEFT JOIN ${t("organizations_bank_accounts")} b ON b.id = a.id_bank_account WHERE a.id_organization = ? AND a.active = 1`, [ctx.org.id]);
		const out = new Map(rows.map((r) => [norm(r.name), [Number(r.id)]]));
		for (const name of names) {
			const s = name.replace(/\s/g, "").toUpperCase();
			const hit = rows.filter((r) => String(r.account_number || "").length >= 6 && s.includes(String(r.account_number).replace(/\s/g, "").toUpperCase()));
			if (hit.length === 1) out.set(norm(name), [Number(hit[0].id)]);
		}
		return out;
	},
	/** Користувач системи: "Прізвище Ім'я" в будь-якому порядку, по батькові не обов'язкове */
	async employee(ctx, names) {
		const [rows] = await pool.query(`SELECT id, first_name, last_name FROM ${t("users")} WHERE active = 1`);
		const words = (s) => norm(s).split(" ").filter(Boolean);
		return new Map(names.map((n) => [norm(n), rows.filter((r) => r.first_name && r.last_name && [...words(r.last_name), ...words(r.first_name)].every((w) => words(n).includes(w))).map((r) => Number(r.id))]));
	},
};
/** Інші виміри (статті, проєкти, власні довідники) — пошуком плану рахунків за точною назвою */
async function other(ctx, type, names) {
	const out = new Map();
	for (const n of [...new Set(names)].slice(0, 300)) out.set(norm(n), (await require("./charts").search(type, text(n, 100), ctx.lang)).filter((x) => norm(x.name) === norm(n)).map((x) => x.id));
	return out;
}
/** Договори контрагентів: за номером, назвою або номером у тексті ("Договір № 12 від 01.02.2026") */
async function contracts(ctx, dict, wanted) {
	const out = new Map();
	const cl = [...new Set((dict.client || new Map()).values())];
	const su = [...new Set((dict.supplier || new Map()).values())];
	if (!cl.length && !su.length) return out;
	const [rows] = await pool.query(`SELECT id, number, title, id_client, id_supplier FROM ${t("contracts")} WHERE id_organization = ? AND (id_client IN (?) OR id_supplier IN (?))`, [ctx.org.id, cl.length ? cl : [0], su.length ? su : [0]]);
	const [cards] = su.length ? await pool.query(`SELECT id, id_client FROM ${t("products_suppliers")} WHERE id IN (?) AND id_client IS NOT NULL`, [su]) : [[]];
	const by = new Map();
	for (const c of rows) {
		const party = c.id_client ? `${c.id_client}` : `s${c.id_supplier}`;
		if (!by.has(party)) by.set(party, []);
		by.get(party).push(c);
		for (const s of [c.number, c.title]) if (s && !out.has(`${party}|${norm(s)}`)) out.set(`${party}|${norm(s)}`, Number(c.id));
	}
	const alive = new Set(rows.map((c) => Number(c.id)));
	const party = new Map(cards.map((c) => [String(c.id_client), `s${c.id}`]));
	for (const [k, v] of ctx.links.all("contract")) {
		const m = /^n:(s?\d+)\|(.*)$/.exec(k);
		if (!m || !alive.has(Number(v))) continue;
		out.set(`${m[1]}|${m[2]}`, Number(v));
		if (party.has(m[1])) out.set(`${party.get(m[1])}|${m[2]}`, Number(v));
	}
	for (const [p, list] of by)
		for (const name of wanted) {
			const k = `${p}|${norm(name)}`;
			if (out.has(k)) continue;
			const words = norm(name).split(/[\s№#,;()]+/);
			const hit = list.filter((c) => words.includes(norm(c.number)));
			if (hit.length === 1) out.set(k, Number(hit[0].id));
		}
	return out;
}
async function dictionary(ctx, leaves, target, chart) {
	const names = new Map();
	for (const x of leaves) {
		const a = chart.get(target[x.account]);
		if (!a) continue;
		for (const d of a.dims) {
			if (!names.has(d.code)) names.set(d.code, new Set());
			for (const p of x.path) if (!DOCUMENT.test(p)) names.get(d.code).add(p);
		}
	}
	const dict = {};
	for (const [type, set] of names) {
		if (["contract", "document"].includes(type)) continue;
		const list = [...set];
		dict[type] = fill(await linked(ctx, type), LOOKUP[type] ? await LOOKUP[type](ctx, list) : await other(ctx, type, list));
	}
	if (names.has("contract")) dict.contract = await contracts(ctx, dict, names.get("contract"));
	return dict;
}

/* ═══ Стан ═══ */
/** Наш рахунок для коду файлу: записана відповідність → той самий код → найближчий вищий */
function targetOf(ctx, code, chart) {
	const own = ctx.links.get("account", keyCode(code));
	if (own !== null) return own === "-" || !chart.has(own) ? "" : own;
	for (let n = code.length; n >= 2; n--) if (chart.has(code.slice(0, n))) return code.slice(0, n);
	return "";
}
async function calc(ctx, rows) {
	const { ledger, opening, accounts: chart } = await require("./opening").book(ctx.req, ctx.org.id, ctx.lang);
	const parsed = file.balances(rows, { pair: ctx.options.pair, known: (c) => chart.has(c) || [...chart.keys()].some((k) => k.startsWith(c)) });
	const accounts = Object.fromEntries(parsed.accounts.map((a) => [a.code, targetOf(ctx, a.code, chart)]));
	const dict = await dictionary(ctx, parsed.leaves, accounts, chart);
	return { ledger, opening, chart, parsed, accounts, ...rowsOf(parsed.leaves, { accounts, chart, resolve: resolver(dict) }) };
}
async function state(ctx, rows) {
	const s = await calc(ctx, rows);
	const sum = (list, k) => list.reduce((x, r) => x.plus(r[k]), D(0));
	const off = (code) => (s.chart.get(code) || {}).type === "off_balance";
	const main = s.parsed.accounts.filter((a) => !off(s.accounts[a.code]) && !/^0/.test(a.code));
	const ready = s.rows.filter((r) => !off(r.account));
	return {
		opening: s.opening ? { status: s.opening.status, date_start: s.opening.date_start } : null,
		currency: s.ledger.currency,
		pairs: s.parsed.pairs, pair: s.parsed.pair,
		accounts: s.parsed.accounts.map((a) => ({ ...a, target: s.accounts[a.code], target_name: (s.chart.get(s.accounts[a.code]) || {}).name || "", skipped: ctx.links.get("account", keyCode(a.code)) === "-" })),
		chart: [...s.chart.values()].map((a) => ({ code: a.code, name: a.name })),
		missing: s.missing.slice(0, SHOW), missing_total: s.missing.length,
		creatable: s.missing.filter((m) => ["client", "supplier", "contract"].includes(m.type) && m.name).length,
		totals: { dt: sum(main, "dt").toFixed(2), ct: sum(main, "ct").toFixed(2), ready_dt: sum(ready.filter((r) => r.side === "dt"), "amount").toFixed(2), ready_ct: sum(ready.filter((r) => r.side === "ct"), "amount").toFixed(2), rows: s.rows.length, blocked: s.blocked },
	};
}

/* ═══ Дії ═══ */
async function match(ctx, b) {
	if (b.type === "account") {
		const code = norm(b.key);
		if (b.value === "") return void (await ctx.links.remove("account", keyCode(code)));
		if (b.value !== "-" && !(await require("./opening").book(ctx.req, ctx.org.id)).accounts.has(String(b.value))) throw bad("account", { value: String(b.value) });
		return void (await ctx.links.set("account", keyCode(code), b.value));
	}
	const id = Number(b.value) || 0;
	const key = b.type === "contract" ? `n:${b.party ? String(b.party) : ""}|${norm(b.key)}` : `n:${norm(b.key)}`;
	if (!id) return void (await ctx.links.remove(b.type, key));
	const known = (await require("./charts").dimTypes(ctx.lang)).some((d) => d.code === b.type);
	if (!known || !(await ctx.alive(b.type, id))) throw bad("match");
	await ctx.links.set(b.type, key, id);
}
/** Створити відсутніх контрагентів, тоді договори; частинами — сторінка повторює, доки left > 0 */
async function createMissing(ctx, rows) {
	const s = await calc(ctx, rows);
	const parties = s.missing.filter((m) => ["client", "supplier"].includes(m.type) && m.name);
	const list = parties.length ? parties : s.missing.filter((m) => m.type === "contract" && m.name);
	const errors = [];
	let created = 0;
	for (const m of list.slice(0, CREATE_STEP)) {
		try {
			if (m.type === "contract") {
				const [[c]] = await pool.query(m.client ? `SELECT display_name AS name FROM ${t("clients")} WHERE id = ?` : `SELECT name FROM ${t("products_suppliers")} WHERE id = ?`, [m.client || m.supplier]);
				const party = { ...(m.client ? { id_client: m.client } : { id_supplier: m.supplier }), name: c ? c.name : "" };
				const n = await kinds.contractNumber(ctx, m.name, party);
				const { name, ...who } = party;
				const id = n.id || (await kinds.saveContract(ctx, { ...who, number: n.number, title: n.number === m.name ? "" : text(m.name, 255), kind: m.client ? "sale" : "purchase", currency: s.ledger.currency, payment_terms: "prepay" }));
				await ctx.links.set("contract", `n:${m.client ? m.client : `s${m.supplier}`}|${m.key}`, id);
			} else {
				const d = { name: text(m.name, 255), kind: "organization", ids: [], client: m.type === "client", supplier: m.type === "supplier" };
				// Постачальник міг уже з'явитися як клієнт
				const idClient = kinds.single((await kinds.byNames(t("clients"), "display_name", [m.name], " AND deleted_at IS NULL")).get(m.key)) || (await kinds.createParty(ctx, d));
				const idSupplier = await kinds.setRoles(ctx, idClient, d);
				await ctx.links.set(m.type, keyName(m.name), m.type === "client" ? idClient : idSupplier);
			}
			created++;
		} catch (e) {
			if (!e.status) throw e;
			errors.push({ name: m.name, message: e.message, vars: e.vars || {} });
		}
	}
	const after = await calc(ctx, rows);
	const left = after.missing.filter((m) => ["client", "supplier", "contract"].includes(m.type) && m.name).length;
	return { created, errors, left: created ? left : 0 };
}
async function apply(ctx, rows) {
	const s = await calc(ctx, rows);
	if (!s.opening) throw bad("need_start");
	if (!s.rows.length) throw bad("nothing");
	const r = await require("./opening").importRows(ctx.req, ctx.org.id, s.rows);
	return { ...r, blocked: s.blocked };
}

module.exports = { state, match, createMissing, apply, _test: { resolver, place, rowsOf, targetOf } };
