"use strict";

/**
 * Довідники й картки, які переносить імпорт даних (Облік → Імпорт даних, controllers/accounting/import.js).
 *
 * Вид: { pages: [[сторінка прав, дія]], fields: [{ key, re }], need: [[поля, з яких потрібне хоча б одне]],
 *        options: [...], start: потрібна дата початку обліку, collect: рядки збираються до finish, load(ctx), plan(ctx, v), write(ctx, plan), finish(ctx) }.
 *   plan  — перевірка рядка без запису: { id } — запис уже є, інакше дані для створення; { skip } — рядок не переноситься;
 *   write — створення або доповнення звичайними діями розділів, тому діють їхні права, перевірки, історія і проводки.
 * Наявний запис не перезаписується: у контрагента заповнюються лише порожні поля.
 *
 * Пакет країни додає назви колонок і скорочення валют: sdk.import.register({ columns: { вид: { поле: ["назва"] } }, currencies: { "грн": "UAH" } }).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");
const { num, date } = require("./import-file");

const P = config.get("configDatabase").prefix;
const t = (name) => `\`${P}${name}\``;
const { D } = money;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const bad = (code, vars) => httpErr(400, `accimport.e.${code}`, vars);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/* ═══ Ключі й значення ═══ */
const QUOTES = /["'«»“”„‟‘’‚`´ʼ′]/g;
/** Ключ назви: без лапок, регістру і зайвих пробілів */
const norm = (s) => String(s || "").toLowerCase().replace(QUOTES, "").replace(/\s+/g, " ").trim().slice(0, 180);
const keyCode = (s) => `c:${norm(s)}`;
const keyName = (s) => `n:${norm(s)}`;
const yes = (s) => /^(так|да|yes|true|1|\+|y|x|v|✓)$/i.test(String(s || "").trim());
const text = (s, max) => String(s || "").replace(/\s+/g, " ").trim().slice(0, max);

const COLUMNS = new Map(); // вид → поле → [назва]
const CURRENCIES = new Map();
function register({ columns = {}, currencies = {} } = {}) {
	for (const [kind, map] of Object.entries(columns)) {
		if (!KINDS[kind]) throw new Error(`import.register: ${kind}`);
		for (const [key, words] of Object.entries(map)) {
			if (!KINDS[kind].fields.some((f) => f.key === key)) throw new Error(`import.register: ${kind}.${key}`);
			COLUMNS.set(`${kind}.${key}`, [...new Set([...(COLUMNS.get(`${kind}.${key}`) || []), ...words])]);
		}
	}
	for (const [k, code] of Object.entries(currencies)) CURRENCIES.set(norm(k), String(code).toUpperCase());
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Вирази розпізнавання колонок виду: спершу назви пакетів країн, потім загальні */
function columnsOf(kind) {
	const own = KINDS[kind].fields.filter((f) => COLUMNS.has(`${kind}.${f.key}`)).map((f) => [f.key, new RegExp(COLUMNS.get(`${kind}.${f.key}`).map(esc).join("|"), "i")]);
	return [...own, ...KINDS[kind].fields.filter((f) => f.re).map((f) => [f.key, f.re])];
}
function currencyOf(s, base) {
	const v = String(s || "").trim();
	if (!v) return base;
	const code = CURRENCIES.get(norm(v)) || CURRENCIES.get(norm(v).replace(/\.$/, "")) || (/^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : "");
	if (!code) throw bad("currency", { value: v.slice(0, 20) });
	return code;
}
/** Додатне число рядком; порожньо — null */
function amount(v, field, { required = false, zero = true } = {}) {
	const s = String(v || "").trim();
	if (!s) {
		if (required) throw bad("required", { field });
		return null;
	}
	const n = num(s);
	if (n === null || !/\d/.test(s) || D(n).sign() < 0 || (!zero && D(n).isZero())) throw bad("number", { field, value: s.slice(0, 40) });
	return D(n).toString();
}
function day(v, field, required = false) {
	const s = String(v || "").trim();
	if (!s) {
		if (required) throw bad("required", { field });
		return null;
	}
	const d = date(s);
	if (!d || Number.isNaN(Date.parse(`${d}T00:00:00Z`)) || new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) !== d) throw bad("date", { field, value: s.slice(0, 40) });
	return d;
}
function int(v, field) {
	const n = amount(v, field);
	return n === null ? null : Math.round(Number(n));
}
/** Повні місяці нарахування між введенням і датою початку: місяць введення не рахується */
function monthsBetween(from, to) {
	const [y1, m1] = from.split("-").map(Number);
	const [y2, m2] = to.split("-").map(Number);
	return Math.max(0, (y2 - y1) * 12 + (m2 - m1) - 1);
}
/** "Прізвище Ім'я По батькові"; інакше — null */
function nameParts(s) {
	const w = text(s, 300).split(" ").filter(Boolean);
	return w.length >= 2 && w.length <= 4 ? { last_name: w[0], first_name: w[1], patronymic: w.slice(2).join(" ") } : null;
}
/** Вид ідентифікатора за його форматом; Excel губить нулі на початку, тому пробуються до трьох */
function identifierOf(value, types) {
	const v = String(value || "").replace(/\s/g, "").toUpperCase();
	if (!v) return null;
	for (let z = 0; z <= (/^\d+$/.test(v) ? 3 : 0); z++) {
		const x = "0".repeat(z) + v;
		const hit = types.find((k) => k.re.test(x));
		if (hit) return { code: hit.code, value: x, ...(hit.kind ? { kind: hit.kind } : {}) };
	}
	return null;
}
/** Назва, як її могли записати: з різними лапками і без них */
function variants(name) {
	const s = text(name, 255);
	const plain = s.replace(QUOTES, "").replace(/\s+/g, " ").trim();
	let open = false;
	const pair = (a, b) => s.replace(/["«»“”„]/g, () => ((open = !open) ? a : b));
	const out = [s, plain, s.replace(/[«»“”„]/g, '"')];
	for (const [a, b] of [["«", "»"], ["“", "”"], ["„", "“"]]) {
		open = false;
		out.push(pair(a, b));
	}
	return [...new Set(out)].filter(Boolean);
}
/** Записи таблиці за назвами: Map(ключ назви → [id]). Однакові назви — кілька id, їх зіставляє людина */
async function byNames(table, col, names, where = "", params = []) {
	const out = new Map();
	const all = [...new Set(names.flatMap(variants))];
	for (let i = 0; i < all.length; i += 1000) {
		const [rows] = await pool.query(`SELECT id, ${col} AS name FROM ${table} WHERE ${col} IN (?)${where}`, [all.slice(i, i + 1000), ...params]);
		for (const r of rows) {
			const k = norm(r.name);
			if (!out.has(k)) out.set(k, []);
			if (!out.get(k).includes(Number(r.id))) out.get(k).push(Number(r.id));
		}
	}
	return out;
}
const single = (list) => (list && list.length === 1 ? list[0] : null);

/* ═══ Контрагенти ═══ */
async function identifierTypes(country) {
	const [rows] = await pool.query(`SELECT code, applies_kind, validation_regex FROM ${t("clients_identifier_types")} WHERE active = 1 AND is_unique = 1 AND validation_regex IS NOT NULL AND validation_regex <> '' AND (country IS NULL OR country = ?) ORDER BY sort, id`, [country]);
	return rows.flatMap((r) => {
		try {
			return [{ code: r.code, re: new RegExp(r.validation_regex), kind: ["person", "organization"].includes(r.applies_kind) ? r.applies_kind : "" }];
		} catch (e) {
			return [];
		}
	});
}
async function ownerOf(ids) {
	if (!ids.length) return null;
	const [rows] = await pool.query(
		`SELECT DISTINCT c.id FROM ${t("clients_identifiers")} i JOIN ${t("clients_identifier_types")} k ON k.id = i.id_identifier_type JOIN ${t("clients")} c ON c.id = i.id_client WHERE c.deleted_at IS NULL AND (${ids.map(() => "(k.code = ? AND i.value_normalized = ?)").join(" OR ")}) ORDER BY c.id LIMIT 2`,
		ids.flatMap((i) => [i.code, i.value])
	);
	return rows.length ? Number(rows[0].id) : null;
}
/** Контрагент рядка: код програми → ідентифікатор → назва (лише коли ідентифікатори не суперечать) */
async function findParty(ctx, { code, name, ids }) {
	const linked = code ? await ctx.alive("client", ctx.links.get("client", keyCode(code))) : null;
	if (linked) return linked;
	const owner = await ownerOf(ids);
	if (owner) return owner;
	if (!name) return null;
	const byLink = await ctx.alive("client", ctx.links.get("client", keyName(name)));
	const id = byLink || single((await byNames(t("clients"), "display_name", [name], " AND deleted_at IS NULL")).get(norm(name)));
	if (!id || !ids.length) return id || null;
	const [own] = await pool.query(`SELECT 1 AS x FROM ${t("clients_identifiers")} i JOIN ${t("clients_identifier_types")} k ON k.id = i.id_identifier_type WHERE i.id_client = ? AND k.code IN (?) LIMIT 1`, [id, ids.map((i) => i.code)]);
	return own.length ? null : id;
}
/** Картка постачальника контрагента; без неї — створюється */
async function supplierCard(ctx, idClient, d) {
	const [[own]] = await pool.query(`SELECT id FROM ${t("products_suppliers")} WHERE id_client = ? AND deleted_at IS NULL ORDER BY id LIMIT 1`, [idClient]);
	if (own) return Number(own.id);
	const tax = d.ids && d.ids.length ? d.ids[0].value : null;
	const [free] = tax ? await pool.query(`SELECT id FROM ${t("products_suppliers")} WHERE tax_number = ? AND id_client IS NULL AND deleted_at IS NULL LIMIT 2`, [tax]) : [[]];
	if (free.length === 1) {
		await pool.query(`UPDATE ${t("products_suppliers")} SET id_client = ? WHERE id = ? AND id_client IS NULL`, [idClient, free[0].id]);
		return Number(free[0].id);
	}
	const suppliers = require("../catalog/products/suppliers");
	const card = { name: text(d.name, 255), tax_number: tax, country: ctx.org.country || null, status: true, id_client: idClient };
	try {
		return Number((await suppliers.save(null, { ...card, phone: d.phone || null, email: d.email || null, address: text(d.address, 512) || null })).id);
	} catch (e) {
		// Телефон чи пошта в довільному форматі не повинні зупиняти перенесення: вони лишаються в картці контрагента
		if (e.status !== 400) throw e;
		return Number((await suppliers.save(null, card)).id);
	}
}
async function createParty(ctx, d) {
	const { resolveClient } = require("../clients/service");
	const person = d.kind === "person" ? nameParts(d.name.replace(QUOTES, "'")) : null;
	const r = await resolveClient(
		{
			kind: d.kind, name: d.name,
			...(d.kind === "organization" ? { organization: { legal_name: d.full_name || d.name, short_name: d.full_name ? d.name : "" } } : person ? { person: { last_name: person.last_name, first_name: person.first_name, middle_name: person.patronymic } } : {}),
			contacts: [d.phone && { type: "phone", value: d.phone }, d.email && { type: "email", value: d.email }].filter(Boolean),
			identifiers: (d.ids || []).map((i) => ({ type: i.code, value: i.value })),
			addresses: d.address ? [{ type: "legal", country: ctx.org.country, address_line: d.address }] : [],
			externalIds: [{ system: "accounting", id_integration: ctx.org.id, external_id: d.code ? keyCode(d.code) : keyName(d.name) }],
			country: ctx.org.country, idUser: ctx.idUser, source: "import", sourceRef: `accounting:${ctx.job}`,
		},
		// Спільний телефон або пошта бухгалтера не робить двох контрагентів одним: збіг уже перевірено за кодом
		{ forceNew: true }
	);
	return Number(r.id_client);
}
async function setRoles(ctx, idClient, d) {
	const { addRole } = require("../clients/accounting");
	if (d.client) await addRole(null, idClient, "customer");
	return d.supplier ? supplierCard(ctx, idClient, d) : null;
}
/** Назва нового запису вже належить іншому: зіставляти за нею не можна, вибирає людина ("0") */
async function linkName(ctx, type, name, id, created) {
	const cur = ctx.links.get(type, keyName(name));
	if (cur === null) await ctx.links.set(type, keyName(name), id);
	else if (created && Number(cur) !== Number(id)) await ctx.links.set(type, keyName(name), 0);
}
async function linkParty(ctx, idClient, idSupplier, d, created) {
	for (const [type, id] of [["client", idClient], ["supplier", idSupplier]]) {
		if (!id) continue;
		if (d.code) await ctx.links.set(type, keyCode(d.code), id);
		await linkName(ctx, type, d.name, id, created);
	}
}

const PARTIES = {
	pages: [["clients.import", "add"], ["products.suppliers", "add"]],
	need: [["name", "full_name"]],
	fields: [
		{ key: "code", re: /^(код|code|id)$/i },
		{ key: "name", re: /^(найменування|наименование|назва|name|контрагент|контрагенти|робоче найменування|рабочее наименование)$/i },
		{ key: "full_name", re: /(повне|полное|юридичн|юридическ|full|legal).*(найменування|наименование|назва|name)/i },
		{ key: "tax_code", re: /(код за|код по|tax|реєстраційн|регистрационн)/i },
		{ key: "vat_number", re: /(vat|пдв|ндс|платник)/i },
		{ key: "phone", re: /(телефон|phone)/i },
		{ key: "email", re: /(e-?mail|пошта|почта)/i },
		{ key: "address", re: /(адрес|address)/i },
		{ key: "iban", re: /(iban|розрахунков|расчетн|номер рахунк|номер счета|bank account)/i },
		{ key: "bank_name", re: /^(банк|bank)( name)?$/i },
		{ key: "is_client", re: /^(покупець|покупатель|клієнт|клиент|customer|client)$/i },
		{ key: "is_supplier", re: /^(постачальник|поставщик|supplier|vendor)$/i },
		{ key: "is_group", re: /^(це група|это группа|is folder|is group)$/i },
	],
	options: ["role", "party_kind"],
	async load(ctx) {
		ctx.types = await identifierTypes(ctx.org.country);
	},
	async plan(ctx, v) {
		if (yes(v.is_group)) return { skip: true };
		const name = text(v.name || v.full_name, 255);
		if (!name) throw bad("required", { field: "name" });
		const ids = [];
		for (const field of ["tax_code", "vat_number"]) {
			if (!v[field]) continue;
			const i = identifierOf(v[field], ctx.types);
			if (!i) throw bad("identifier", { value: text(v[field], 40) });
			if (!ids.some((x) => x.code === i.code)) ids.push(i);
		}
		const flags = v.is_client !== undefined || v.is_supplier !== undefined;
		const role = ctx.options.role || "both";
		const d = {
			name, full_name: v.full_name && norm(v.full_name) !== norm(name) ? text(v.full_name, 500) : "", code: text(v.code, 64), ids,
			kind: (ids.find((i) => i.kind) || {}).kind || (ctx.options.party_kind === "person" ? "person" : "organization"),
			phone: text(v.phone, 64), email: text(v.email, 255), address: text(v.address, 500), iban: text(v.iban, 64).replace(/\s/g, ""), bank_name: text(v.bank_name, 255),
			client: flags ? yes(v.is_client) : role !== "supplier", supplier: flags ? yes(v.is_supplier) : role !== "client",
		};
		// Прапорці порожні в обох колонках — роль із налаштувань
		if (flags && !d.client && !d.supplier) Object.assign(d, { client: role !== "supplier", supplier: role !== "client" });
		return { id: await findParty(ctx, d), d };
	},
	async write(ctx, { id, d }) {
		const created = !id;
		const idClient = id || (await createParty(ctx, d));
		const idSupplier = await setRoles(ctx, idClient, d);
		await linkParty(ctx, idClient, idSupplier, d, created);
		if (!created && d.ids.length) await addIdentifiers(idClient, d.ids);
		if (d.iban) {
			const { banks, saveBanks } = require("../clients/accounting");
			const list = await banks(idClient);
			if (!list.some((b) => b.account_number === d.iban.toUpperCase())) await saveBanks(idClient, [...list, { account_number: d.iban, bank_name: d.bank_name, is_default: !list.length }]);
		}
	},
};
/** Код, якого в наявному контрагенті ще немає */
async function addIdentifiers(idClient, ids) {
	for (const i of ids)
		await pool.query(
			`INSERT INTO ${t("clients_identifiers")} (id_client, id_identifier_type, value, value_normalized, country, is_verified, date_add)
			 SELECT ?, k.id, ?, ?, k.country, 0, NOW() FROM ${t("clients_identifier_types")} k WHERE k.code = ? AND NOT EXISTS (SELECT 1 FROM ${t("clients_identifiers")} x WHERE x.id_client = ? AND x.id_identifier_type = k.id)`,
			[idClient, i.value, i.value, i.code, idClient]
		);
}

/* ═══ Договори ═══ */
const CONTRACT_KINDS = [["sale", /(покупц|покупат|продаж|sale|customer)/i], ["purchase", /(постач|постав|закуп|purchase|supplier|vendor)/i], ["agency", /(комісі|комисси|агент|agency|commission)/i], ["lease", /(оренд|аренд|лізинг|лизинг|lease|rent)/i], ["loan", /(позик|займ|кредит|loan)/i], ["service", /(послуг|услуг|service)/i]];
/** Номер, вільний в організації: у різних контрагентів бувають однакові ("Основний договір") */
async function contractNumber(ctx, number, party) {
	const taken = async (n) => (await pool.query(`SELECT id, id_client, id_supplier FROM ${t("contracts")} WHERE id_organization = ? AND number = ?`, [ctx.org.id, n]))[0][0];
	const mine = (c) => (party.id_client ? Number(c.id_client) === party.id_client : Number(c.id_supplier) === party.id_supplier);
	for (let i = 0; i < 50; i++) {
		const tail = i ? ` / ${text(party.name, 24)}${i > 1 ? ` ${i}` : ""}` : "";
		const n = text(number, 64 - tail.length) + tail;
		const c = await taken(n);
		if (!c) return { number: n };
		if (mine(c)) return { number: n, id: Number(c.id) };
	}
	throw bad("contract_number", { number });
}
async function saveContract(ctx, d) {
	return Number((await require("../finance/contracts").save(ctx.req, null, { id_organization: ctx.org.id, status: "active", renew_months: 12, notice_days: 0, ...d })).id);
}
const CONTRACTS = {
	pages: [["finance.contracts", "add"]],
	need: [["number", "title"], ["party", "party_code", "party_tax"]],
	fields: [
		{ key: "number", re: /^(номер|№|number|номер договору|номер договора|contract no\.?|contract number)$/i },
		{ key: "title", re: /^(найменування|наименование|назва|договір|договор|name|title|contract)$/i },
		{ key: "party", re: /^(контрагент|власник|владелец|counterparty|party|partner|клієнт|клиент|постачальник|поставщик)$/i },
		{ key: "party_code", re: /(код).*(контрагент|власник|владельц)/i },
		{ key: "party_tax", re: /(код за|код по|tax)/i },
		{ key: "kind", re: /(вид|тип|kind|type)/i },
		{ key: "date_sign", re: /^(дата|від|от|date|дата договору|дата договора|дата укладення|дата заключения)$/i },
		{ key: "date_end", re: /(термін дії|строк дії|срок действия|дійсний до|дата закінч|дата окончан|valid until|end)/i },
		{ key: "currency", re: /(валюта|currency)/i },
		{ key: "amount_total", re: /(сума|сумма|amount)/i },
		{ key: "payment_days", re: /(днів|дней|days|відстроч|отсроч)/i },
	],
	options: ["contract_kind"],
	async load(ctx) {
		ctx.types = await identifierTypes(ctx.org.country);
		await require("../finance/contracts").ready();
	},
	async plan(ctx, v) {
		const number = text(v.number || v.title, 64);
		if (!number) throw bad("required", { field: "number" });
		const tax = v.party_tax ? identifierOf(v.party_tax, ctx.types) : null;
		if (!v.party && !v.party_code && !tax) throw bad("required", { field: "party" });
		const idClient = await findParty(ctx, { code: v.party_code, name: v.party, ids: tax ? [tax] : [] });
		if (!idClient) throw bad("party_not_found", { name: text(v.party || v.party_code || v.party_tax, 100) });
		const kind = (CONTRACT_KINDS.find(([, re]) => re.test(v.kind || "")) || [ctx.options.contract_kind || "sale"])[0];
		const from = day(v.date_sign, "date_sign");
		const end = day(v.date_end, "date_end");
		if (from && end && end < from) throw bad("dates");
		const days = int(v.payment_days, "payment_days");
		return {
			party: { id_client: idClient, name: text(v.party, 255), ids: tax ? [tax] : [] }, supplier: kind === "purchase",
			d: { number, title: v.title && v.title !== number ? text(v.title, 255) : "", kind, currency: currencyOf(v.currency, ctx.org.base_currency), amount_total: amount(v.amount_total, "amount_total") || "", date_sign: from, date_start: from, date_end: end, payment_terms: days ? "postpay" : "prepay", payment_days: days || 0 },
			id: await ctx.alive("contract", ctx.links.get("contract", keyName(`${idClient}|${v.title || number}`))),
		};
	},
	async write(ctx, p) {
		let id = p.id;
		let created = false;
		const names = [p.d.number, p.d.title].filter(Boolean);
		const [[c]] = await pool.query(`SELECT display_name AS name FROM ${t("clients")} WHERE id = ?`, [p.party.id_client]);
		const party = p.supplier ? { id_supplier: await supplierCard(ctx, p.party.id_client, { ...p.party, name: c.name }), name: c.name } : { id_client: p.party.id_client, name: c.name };
		if (!id) {
			const n = await contractNumber(ctx, p.d.number, party);
			id = n.id || (await saveContract(ctx, { ...p.d, number: n.number, ...(p.supplier ? { id_supplier: party.id_supplier } : { id_client: party.id_client }) }));
			created = !n.id;
		}
		for (const n of names) await ctx.links.set("contract", keyName(`${p.party.id_client}|${n}`), id);
		return created ? undefined : "matched";
	},
};

/* ═══ Необоротні активи ═══ */
const ASSET_METHODS = [["declining", /(зменш|уменьш|declin)/i], ["sum_of_years", /(кумул|sum)/i], ["full", /100/], ["half", /50/], ["straight_line", /(прям|лін|лин|straight|linear)/i], ["units", /(вироб|произв|units)/i]];
async function department(ctx, name) {
	if (!name) return null;
	const linked = await ctx.alive("department", ctx.links.get("department", keyName(name)));
	return linked || single((await byNames(t("company_departments"), "name", [name], " AND status = 1")).get(norm(name)));
}
async function departmentOrNew(ctx, name) {
	if (!name) return null;
	let id = await department(ctx, name);
	if (!id) id = Number((await require("../company/departments").save(null, { name: text(name, 255), status: true }, ctx.idUser)).id);
	await ctx.links.set("department", keyName(name), id);
	return id;
}
const ASSETS = {
	pages: [["accounting.assets", "add"], ["accounting.assets", "edit"]],
	need: [["name"], ["cost"], ["date_in_service"]],
	start: true,
	fields: [
		{ key: "code", re: /(інв|инв|inventory|^код$|^code$)/i },
		{ key: "name", re: /^(найменування|наименование|назва|name|основний засіб|основное средство|asset)$/i },
		{ key: "account", re: /^(рахунок|счет|счёт|рахунок обліку|счет учета|account)$/i },
		{ key: "cost", re: /(первісна|первоначальная|вартість|стоимость|^cost|initial cost)/i },
		{ key: "accumulated", re: /(знос|износ|амортизація|амортизация|accumulated|depreciation)/i },
		{ key: "date_in_service", re: /(введ|ввод|прийнят|принят|in service|commission|^дата$|^date$)/i },
		{ key: "useful_months", re: /(строк|термін|срок|useful|life|місяц|месяц|months)/i },
		{ key: "salvage", re: /(ліквідац|ликвидац|salvage|residual)/i },
		{ key: "method", re: /(метод|спосіб|способ|method)/i },
		{ key: "department", re: /(підрозділ|подразделение|місце|department|location)/i },
		{ key: "group_name", re: /(група|группа|group)/i },
		{ key: "serial", re: /(заводськ|заводской|серійн|серийн|serial)/i },
	],
	options: ["asset_kind", "useful_unit", "depreciation_start"],
	async load(ctx) {
		const fa = require("./assets");
		await fa.ready();
		ctx.fa = (await fa.chartOf(ctx.org.id)).map;
	},
	async plan(ctx, v) {
		const name = text(v.name, 255);
		if (!name) throw bad("required", { field: "name" });
		const code = text(v.code, 32);
		const [[same]] = code ? await pool.query(`SELECT id FROM ${t("fa_assets")} WHERE id_organization = ? AND code = ?`, [ctx.org.id, code]) : [[null]];
		if (same) return { id: Number(same.id) };
		const linked = !code ? await ctx.alive("asset", ctx.links.get("asset", keyName(`${name}|${v.date_in_service}`))) : null;
		if (linked) return { id: linked };
		const from = day(v.date_in_service, "date_in_service", true);
		if (from >= ctx.start) throw bad("asset_after_start", { date: ctx.start });
		// Субрахунок, якого в плані немає, — рахунок вищого рівня
		const acc = String(v.account || "").replace(/[\s.]/g, "").match(/^\d+/);
		const [kind, account] = Object.entries(ctx.fa.kinds).flatMap(([k, list]) => list.filter((c) => acc && (acc[0] === c || acc[0].startsWith(c))).map((c) => [k, c])).sort((a, b) => b[1].length - a[1].length)[0] || [ctx.options.asset_kind || "tangible", ""];
		if (acc && !account) throw bad("account", { value: text(v.account, 20) });
		const cost = amount(v.cost, "cost", { required: true, zero: false });
		const accumulated = amount(v.accumulated, "accumulated") || "0";
		if (D(accumulated).gt(cost)) throw bad("accumulated");
		const method = (ASSET_METHODS.find(([, re]) => re.test(v.method || "")) || [kind === "low_value" ? "full" : "straight_line"])[0];
		if (method === "units") throw bad("asset_units");
		if (["full", "half"].includes(method) && kind !== "low_value") throw bad("asset_method");
		const once = kind === "low_value" && ["full", "half"].includes(method);
		let useful = int(v.useful_months, "useful_months");
		if (useful && ctx.options.useful_unit === "years") useful *= 12;
		if (!useful && !once) throw bad("required", { field: "useful_months" });
		return {
			d: {
				id_organization: ctx.org.id, code, name, kind, account, method, useful_months: once ? 1 : useful, cost, salvage: amount(v.salvage, "salvage") || "0", rate: method === "declining" ? "2" : "",
				depreciation_start: ctx.options.depreciation_start === "same_month" ? "same_month" : "next_month", date_acquired: from, is_opening: true, opening_accumulated: accumulated,
				opening_months: once ? 1 : Math.min(monthsBetween(from, ctx.start) + (ctx.options.depreciation_start === "same_month" ? 1 : 0), useful), group_name: text(v.group_name, 128), serial: text(v.serial, 128),
			},
			from, department: text(v.department, 255), key: keyName(`${name}|${v.date_in_service}`),
		};
	},
	async write(ctx, p) {
		if (p.id) return;
		const fa = require("./assets");
		const { id } = await fa.save(ctx.req, { ...p.d, id_department: await departmentOrNew(ctx, p.department) });
		await ctx.links.set("asset", p.key, id);
		await fa.putInService(ctx.req, id, p.from);
	},
};

/* ═══ Номенклатура ═══ */
const ITEM_TYPES = [["semi_finished", /(напівфаб|полуфаб|semi)/i], ["low_value", /(малоцін|малоцен|мшп|мбп|low.value)/i], ["packaging", /(тара|упак|packag)/i], ["material", /(матер|сиров|сыр|material)/i], ["service", /(послуг|услуг|service)/i], ["work", /(робот|работ|^work)/i], ["goods", /(товар|продукц|goods|product)/i]];
const SKU = /^[A-Za-z0-9_\-./]{1,64}$/;
async function units() {
	const map = new Map();
	for (const u of await require("../catalog/products/units").all()) {
		if (!u.active) continue;
		for (const s of [u.code, u.un_code, ...Object.values(u.names).flatMap((n) => [n.name, n.symbol]), ...u.codes.map((c) => c.name)]) if (s && !map.has(norm(s).replace(/\.$/, ""))) map.set(norm(s).replace(/\.$/, ""), u.id);
	}
	return map;
}
/** Товар: код програми → артикул → назва */
async function findItem(ctx, { code, sku, name }) {
	const linked = code ? await ctx.alive("product", ctx.links.get("product", keyCode(code))) : null;
	if (linked) return linked;
	if (sku) {
		const [rows] = await pool.query(`SELECT id FROM ${t("products")} WHERE deleted_at IS NULL AND (sku = ? OR model = ?) LIMIT 2`, [sku, sku]);
		if (rows.length === 1) return Number(rows[0].id);
	}
	if (!name) return null;
	const byLink = await ctx.alive("product", ctx.links.get("product", keyName(name)));
	return byLink || (await productsByName([name])).get(norm(name)) || null;
}
async function productsByName(names) {
	const out = new Map();
	const all = [...new Set(names.flatMap(variants))];
	for (let i = 0; i < all.length; i += 1000) {
		const [rows] = await pool.query(`SELECT DISTINCT d.id_product AS id, d.name FROM ${t("products_description")} d JOIN ${t("products")} p ON p.id = d.id_product AND p.deleted_at IS NULL WHERE d.name IN (?)`, [all.slice(i, i + 1000)]);
		for (const r of rows) out.set(norm(r.name), out.has(norm(r.name)) && out.get(norm(r.name)) !== Number(r.id) ? null : Number(r.id));
	}
	return out;
}
const ITEMS = {
	pages: [["products.list", "add"]],
	need: [["name"]],
	fields: [
		{ key: "code", re: /^(код|code|id)$/i },
		{ key: "sku", re: /(артикул|sku|article)/i },
		{ key: "name", re: /^(найменування|наименование|назва|name|номенклатура|item|product|товар)$/i },
		{ key: "unit", re: /(одиниц|единиц|од\.|ед\.|unit)/i },
		{ key: "type", re: /(вид|тип|kind|type)/i },
		{ key: "price", re: /(ціна|цена|price)/i },
		{ key: "ean", re: /(штрих|barcode|ean)/i },
		{ key: "hs_code", re: /(hs code|customs)/i },
		{ key: "product_code", re: /(cpa)/i },
		{ key: "is_group", re: /^(це група|это группа|is folder|is group)$/i },
	],
	options: ["item_type", "item_status"],
	async load(ctx) {
		ctx.units = await units();
		ctx.langs = await require("../catalog/products/descriptions").contentLanguages();
	},
	async plan(ctx, v) {
		if (yes(v.is_group)) return { skip: true };
		const name = text(v.name, 255);
		if (!name) throw bad("required", { field: "name" });
		const sku = text(v.sku, 128);
		const code = text(v.code, 64);
		const id = await findItem(ctx, { code, sku, name });
		if (id) return { id, name, code };
		const unit = v.unit ? ctx.units.get(norm(v.unit).replace(/\.$/, "")) : null;
		if (v.unit && !unit) throw bad("unit", { value: text(v.unit, 30) });
		const type = (ITEM_TYPES.find(([, re]) => re.test(v.type || "")) || [ctx.options.item_type || "goods"])[0];
		const service = ["service", "work"].includes(type);
		const ean = String(v.ean || "").replace(/\s/g, "");
		const hs = String(v.hs_code || "").replace(/\s/g, "");
		const pc = String(v.product_code || "").replace(/\s/g, "");
		return {
			name, code,
			data: {
				type: service ? "service" : "simple", status: ctx.options.item_status === "active" ? "active" : "draft", accounting_type: type, id_unit: unit, price: Number(amount(v.price, "price") || 0),
				// Артикул кирилицею каталог не приймає: він лишається в полі моделі
				sku: SKU.test(sku) ? sku : null, model: sku && !SKU.test(sku) ? sku : null,
				ean: ean && /^(\d{8}|\d{12,14})$/.test(ean) && require("../catalog/products/ean").isValid(ean) ? ean : null,
				hs_code: /^[0-9.]{4,16}$/.test(hs) ? hs : null, product_code: /^[0-9A-Za-z.-]{2,16}$/.test(pc) ? pc : null,
				track_inventory: !service, requires_shipping: !service,
			},
		};
	},
	async write(ctx, p) {
		let { id } = p;
		if (!id) id = Number((await require("../catalog/products/products").save(0, { data: p.data, descriptions: { [ctx.langs[0].id]: { name: p.name } } }, { idUser: ctx.idUser, perms: { cost: false, stock: true }, source: "import" })).id);
		if (p.code) await ctx.links.set("product", keyCode(p.code), id);
		await linkName(ctx, "product", p.name, id, !p.id);
	},
};

/* ═══ Залишки товарів ═══ */
const STOCK = {
	pages: [["products.stock", "add"], ["products.cost", "view"]],
	need: [["name", "sku", "code"], ["qty"]],
	start: true,
	fields: [
		{ key: "code", re: /^(код|code|id)$/i },
		{ key: "sku", re: /(артикул|sku|article)/i },
		{ key: "name", re: /^(найменування|наименование|назва|name|номенклатура|item|product|товар)$/i },
		{ key: "warehouse", re: /(склад|warehouse|місце зберіг|место хран)/i },
		{ key: "qty", re: /(кількість|количество|залишок|остаток|qty|quantity|к-сть|кол-во)/i },
		{ key: "unit_cost", re: /(ціна|цена|собівартість од|себестоимость ед|unit cost|price)/i },
		{ key: "amount", re: /(сума|сумма|вартість|стоимость|собівартість|себестоимость|amount|value)/i },
	],
	options: ["id_warehouse"],
	async load(ctx) {
		const own = await require("./closing-stock").warehousesOf(ctx.org.id);
		const allowed = require("../authorization/access-scope").allowed(ctx.req, "warehouses");
		ctx.warehouses = own.filter((w) => !allowed || allowed.map(Number).includes(Number(w.id)));
		ctx.lines = new Map();
	},
	async plan(ctx, v) {
		const name = text(v.name, 255);
		const qty = amount(v.qty, "qty", { required: true });
		if (D(qty).isZero()) return { skip: true };
		const id = await findItem(ctx, { code: text(v.code, 64), sku: text(v.sku, 128), name });
		if (!id) throw bad("item_not_found", { name: name || text(v.sku || v.code, 64) });
		const linked = v.warehouse ? Number(ctx.links.get("warehouse", keyName(v.warehouse))) : Number(ctx.options.id_warehouse);
		const w = ctx.warehouses.find((x) => Number(x.id) === linked) || (v.warehouse && ctx.warehouses.find((x) => norm(x.name) === norm(v.warehouse)));
		if (!w) throw bad("warehouse_not_found", { name: text(v.warehouse, 100) });
		const sum = amount(v.amount, "amount");
		const cost = sum !== null ? D(sum).div(qty, 8) : D(amount(v.unit_cost, "unit_cost") || "0");
		return { id_product: id, id_warehouse: Number(w.id), qty: D(qty), value: sum !== null ? D(sum) : cost.times(qty) };
	},
	/** Рядки збираються: документ на склад створюється в кінці */
	async write(ctx, p) {
		const k = `${p.id_warehouse}:${p.id_product}`;
		const x = ctx.lines.get(k);
		if (x) (x.qty = x.qty.plus(p.qty)), (x.value = x.value.plus(p.value));
		else ctx.lines.set(k, { ...p });
	},
	async finish(ctx) {
		const docs = require("../catalog/products/stock-documents");
		const out = [];
		for (const idWarehouse of new Set([...ctx.lines.values()].map((x) => x.id_warehouse))) {
			const list = [...ctx.lines.values()].filter((x) => x.id_warehouse === idWarehouse);
			for (let i = 0; i < list.length; i += 5000) {
				// Повторний запуск після збою не створює другого документа
				const key = `job:${ctx.job}:${idWarehouse}:${i}`;
				if (ctx.links.get("stock_document", key)) continue;
				const r = await docs.saveDraft(
					null,
					{ header: { type: "receipt", id_warehouse: idWarehouse, date_document: addDays(ctx.start, -1), external_number: `IMP-${ctx.job}` }, items: list.slice(i, i + 5000).map((x) => ({ id_product: x.id_product, qty: Number(x.qty.round(3).toString()), cost_price: Number(x.value.div(x.qty, 4).toString()) })) },
					{ idUser: ctx.idUser, perms: { cost: true } }
				);
				await ctx.links.set("stock_document", key, r.id);
				out.push(Number(r.id));
			}
		}
		return { documents: out };
	},
	collect: true,
};

/* ═══ Працівники ═══ */
const EMPLOYEES = {
	pages: [["hr.employees", "add"], ["hr.employees", "edit"], ["hr.private", "edit"]],
	need: [["name"]],
	fields: [
		{ key: "tab_number", re: /(табельн|personnel|^код$|^code$)/i },
		{ key: "name", re: /^(піб|пib|фио|фіо|працівник|сотрудник|співробітник|фізична особа|физическое лицо|найменування|наименование|name|full name|employee)$/i },
		{ key: "tax_id", re: /(податков|налогов|tax)/i },
		{ key: "birth_date", re: /(народж|рожден|birth)/i },
		{ key: "gender", re: /^(стать|пол|gender|sex)$/i },
		{ key: "phone", re: /(телефон|phone)/i },
		{ key: "email", re: /(e-?mail|пошта|почта)/i },
		{ key: "address", re: /(адрес|address)/i },
		{ key: "iban", re: /(iban|картк|карточн|рахунок|счет|bank account)/i },
		{ key: "hire_date", re: /(прийом|прийнят|прием|принят|приём|hire|start)/i },
		{ key: "order_number", re: /(наказ|приказ|order)/i },
		{ key: "position", re: /(посада|должность|position)/i },
		{ key: "department", re: /(підрозділ|подразделение|відділ|отдел|department)/i },
		{ key: "salary", re: /(оклад|тариф|ставка,|salary|rate of pay)/i },
		{ key: "rate", re: /(ставк|зайнятіст|занятост|fte)/i },
		{ key: "vacation_left", re: /(відпуст|отпуск|vacation)/i },
	],
	options: ["id_schedule"],
	async load(ctx) {
		await require("../hr/db").ready();
		ctx.types = (await identifierTypes(ctx.org.country)).filter((k) => k.kind === "person");
		const list = (await require("../hr/staff").schedules(ctx.req)).rows.filter((s) => s.active);
		ctx.schedule = Number(ctx.options.id_schedule) || (list[0] ? list[0].id : null);
		ctx.vacationDays = (await require("../hr/providers").forOrg(ctx.org.id)).vacation_days || 0;
	},
	async plan(ctx, v) {
		const hr = require("../hr/db");
		const parts = nameParts(v.name);
		if (!parts) throw bad("person_name", { name: text(v.name, 100) });
		const taxId = String(v.tax_id || "").replace(/\s/g, "");
		const hire = day(v.hire_date, "hire_date");
		const d = {
			...parts, birth_date: day(v.birth_date, "birth_date"), gender: /^(ч|м|m)/i.test(v.gender || "") ? 1 : /^(ж|f|w)/i.test(v.gender || "") ? 2 : 0, tax_id: (identifierOf(taxId, ctx.types) || { value: taxId }).value,
			phone: text(v.phone, 32), email: text(v.email, 255), address: text(v.address, 500), iban: text(v.iban, 64).replace(/\s/g, ""),
		};
		if (d.iban && !require("../clients/accounting").ibanValid(d.iban)) d.iban = "";
		if (hire && !text(v.position, 255)) throw bad("required", { field: "position" });
		let id = null;
		if (d.tax_id) id = (await pool.query(`SELECT id FROM ${hr.T.e} WHERE tax_id_hash = ?`, [hr.print(d.tax_id)]))[0].map((r) => Number(r.id))[0] || null;
		if (!id) {
			const [same] = await pool.query(`SELECT id, tax_id_hash FROM ${hr.T.e} WHERE last_name = ? AND first_name = ? AND patronymic = ? LIMIT 2`, [d.last_name, d.first_name, d.patronymic]);
			// Тезка з іншим податковим номером — інша людина
			if (same.length === 1 && !(d.tax_id && same[0].tax_id_hash)) id = Number(same[0].id);
			if (same.length > 1 && !d.tax_id) throw bad("person_twice", { name: text(v.name, 100) });
		}
		const [[job]] = id ? await pool.query(`SELECT id FROM ${hr.T.m} WHERE id_organization = ? AND id_employee = ? LIMIT 1`, [ctx.org.id, id]) : [[null]];
		const left = String(v.vacation_left || "").trim() ? num(v.vacation_left) : null;
		return {
			id, d, employed: !!job,
			hire: hire && !job ? { date: hire, position: text(v.position, 255), department: text(v.department, 255), number: text(v.order_number, 64), tab_number: text(v.tab_number, 32), rate: amount(v.rate, "rate", { zero: false }) || "1", salary: amount(v.salary, "salary") || "0" } : null,
			vacation: left !== null && ctx.start ? D(left).round(2).toString() : null,
		};
	},
	async write(ctx, p) {
		const employees = require("../hr/employees");
		const orders = require("../hr/orders");
		const staff = require("../hr/staff");
		const id = p.id || Number((await employees.save(ctx.req, p.d)).item.id);
		await ctx.links.set("hr_employee", keyName(`${p.d.last_name} ${p.d.first_name} ${p.d.patronymic}`), id);
		if (!p.hire) return;
		const h = p.hire;
		let pos = (await staff.positions()).rows.find((x) => norm(x.name) === norm(h.position));
		if (!pos) pos = (await staff.savePosition({ name: h.position, active: true })).rows.find((x) => norm(x.name) === norm(h.position));
		const data = { employment_kind: "main", tab_number: h.tab_number, vacation_days: ctx.vacationDays, id_position: pos.id, id_department: await departmentOrNew(ctx, h.department), id_schedule: ctx.schedule, rate: h.rate, pay_kind: "month", pay_amount: h.salary };
		// Чернетка від перерваного запуску проводиться, а не дублюється
		const [[draft]] = await pool.query(`SELECT id FROM ${t("hr_orders")} WHERE id_organization = ? AND id_employee = ? AND kind = 'hire' AND status = 'draft' LIMIT 1`, [ctx.org.id, id]);
		const { item: order } = await orders.save(ctx.req, { ...(draft ? { id: draft.id } : {}), id_organization: ctx.org.id, kind: "hire", date_doc: h.date, date_from: h.date, number: h.number || `IMP-${h.tab_number || id}`, id_employee: id, data });
		await orders.post(ctx.req, order.id);
		if (p.vacation === null) return;
		const [[m]] = await pool.query(`SELECT id, vacation_days, liable FROM ${require("../hr/db").T.m} WHERE id_organization = ? AND id_employee = ? ORDER BY id DESC LIMIT 1`, [ctx.org.id, id]);
		await employees.saveEmployment(ctx.req, { id: Number(m.id), vacation_days: m.vacation_days, vacation_opening: p.vacation, vacation_opening_date: addDays(ctx.start, -1), liable: m.liable });
	},
};

const KINDS = { parties: PARTIES, contracts: CONTRACTS, items: ITEMS, stock: STOCK, assets: ASSETS, employees: EMPLOYEES };

module.exports = {
	KINDS, register, columnsOf, norm, keyCode, keyName, variants, byNames, productsByName, single, currencyOf, contractNumber, saveContract, createParty, setRoles, linkParty, supplierCard, bad, text,
	_test: { identifierOf, monthsBetween, nameParts, amount, day },
};
