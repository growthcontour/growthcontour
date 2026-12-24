"use strict";

/**
 * Автоматизації: облікові документи.
 *   journal   — проведені операції: posted, reversed (сторно). Фільтр — джерело операції.
 *   approvals — погодження: submitted, approved, rejected; overdue — минув строк рішення кроку. Фільтр — тип документа.
 *   budgets, payment_orders, purchase_requisitions, purchase_bills, contracts, stock_documents — created і status (фільтр — новий стан).
 * Дії документів: doc_approval — подати на погодження (маршрут шукається, як під час подання людиною);
 *   bill_payment — чернетка платіжної інструкції на погоджений рахунок; contract_responsible — відповідальний за договір.
 */
const C = require("./common");
const { pool, P, ev, field, sel } = C;
const A = () => require("../../approvals/approvals");
const t$ = (name) => `\`${P}${name}\``;

/* ═══ Проводки ═══ */
const J = t$("accounting_journal");
/** Джерела операцій: зареєстровані в обробнику документів, ручні операції; нові коди з журналу показуються як є */
async function sources(t) {
	const [rows] = await pool.query(`SELECT DISTINCT source_type AS id FROM ${J} WHERE source_type IS NOT NULL ORDER BY source_type`);
	return rows.map((r) => {
		const known = [`rules.source.${r.id}`, `journal.source.${r.id}`].map((k) => [k, t(k)]).find(([k, name]) => name && name !== k);
		return { id: r.id, name: known ? known[1] : r.id };
	});
}
const journal = {
	key: "journal",
	group: "accounting",
	events: [ev("posted", { filter: "sources" }), ev("reversed", { filter: "sources" })],
	fields: [field("organization", "enum", { source: "organizations" }), field("source", "enum", { source: "sources" }), field("amount_base", "number"), field("backdated_days", "number"), field("is_manual", "bool"), field("description", "text")],
	actions: {},
	varKeys: ["id", "number", "date", "amount", "currency", "description", "organization", "url"],
	ready: () => require("../../accounting/journal").ready(),
	dicts: async (idLang) => ({ organizations: await C.organizations(), sources: await sources(await C.translator(idLang)) }),
	async load(id) {
		const [[j]] = await pool.query(`SELECT j.id, j.id_organization, j.id_ledger, j.number, j.date_op, j.date_posted, j.source_type, j.source_id, j.op_type, j.description, j.status, j.reversal_of, j.total, j.created_by, l.currency FROM ${J} j JOIN ${t$("accounting_ledgers")} l ON l.id = j.id_ledger WHERE j.id = ?`, [id]);
		return j ? { ...j, organization: await C.orgName(j.id_organization) } : null;
	},
	async value(key, j) {
		switch (key) {
			case "organization": return j.id_organization;
			case "source": return j.source_type;
			case "amount_base": { const v = await C.base(j.total, j.currency, C.ymd(j.date_op)); return v === null ? null : Math.abs(v); }
			// На скільки днів дата операції раніша за день проведення — проведення "заднім числом"
			case "backdated_days": return Math.max(0, C.between(C.ymd(j.date_op), C.ymd(j.date_posted)) || 0);
			case "is_manual": return !j.source_type || j.source_type === "manual";
			case "description": return j.description || "";
		}
		return null;
	},
	vars: (j) => ({ id: j.id, number: j.number, date: C.ymd(j.date_op), amount: C.D(j.total).abs().toFixed(2), currency: j.currency, description: j.description || "", organization: j.organization, url: C.appUrl(journal.url(j)) }),
	payload: (j) => ({ ...j }),
	responsible: (j) => j.created_by || null,
	title: (j) => [j.number, j.description].filter(Boolean).join(" · ").slice(0, 200),
	url: (j) => `/finance/journal/?id=${j.id}`,
	matches: (event, filter, extra, j) => !filter || filter === j.source_type,
	sample: () => C.latest(J, "status = 'posted'"),
	watch: {
		events: ["posted", "reversed"],
		table: J, id: "id", at: "date_posted", state: "IF(reversal_of IS NULL, 'posted', 'reversal')",
		where: "status IN ('posted', 'reversed') AND date_posted IS NOT NULL", prune: true,
		on: (prev, state) => (prev !== null ? [] : [{ event: state === "reversal" ? "reversed" : "posted" }]),
	},
};

/* ═══ Погодження ═══ */
const AP = t$("approvals");
const approvals = {
	key: "approvals",
	group: "accounting",
	events: [ev("submitted", { filter: "doc_types" }), ev("approved", { filter: "doc_types" }), ev("rejected", { filter: "doc_types" }), ev("step_overdue", { filter: "doc_types", params: [C.days("days_after", 1)] })],
	fields: [field("doc_type", "enum", { source: "doc_types" }), field("organization", "enum", { source: "organizations" }), field("amount_base", "number"), field("route", "text"), field("title", "text")],
	actions: {},
	varKeys: ["id", "title", "doc_type", "amount", "currency", "route", "comment", "organization", "url"],
	ready: () => A().ready(),
	async dicts(idLang) {
		const t = await C.translator(idLang);
		return { organizations: await C.organizations(), doc_types: A().typeList().map((x) => ({ id: x.type, name: t(x.label) })) };
	},
	async load(id) {
		const [[a]] = await pool.query(`SELECT a.*, (SELECT d.comment FROM ${t$("approvals_decisions")} d WHERE d.id_approval = a.id ORDER BY d.id DESC LIMIT 1) AS decision_comment FROM ${AP} a WHERE a.id = ?`, [id]);
		if (!a) return null;
		const x = A().typeList().find((y) => y.type === a.doc_type);
		return { ...a, type_name: x ? await C.text(x.label) : a.doc_type, organization: await C.orgName(a.id_organization) };
	},
	async value(key, a) {
		if (key === "amount_base") return C.base(a.amount, a.currency);
		return { doc_type: a.doc_type, organization: a.id_organization, route: a.route_name, title: a.title }[key] ?? null;
	},
	vars: (a) => ({ id: a.id_doc, title: a.title, doc_type: a.type_name, amount: a.amount === null ? "" : C.D(a.amount).toFixed(2), currency: a.currency || "", route: a.route_name, comment: a.decision_comment || a.comment || "", organization: a.organization, url: C.appUrl(approvals.url(a)) }),
	payload: ({ steps, fingerprint, active_key, ...a }) => a,
	// Кому важливий результат: автор документа, інакше той, хто подав
	responsible: (a) => a.id_author || a.id_user || null,
	title: (a) => `${a.type_name}: ${a.title}`,
	url: (a) => a.url || "/approvals/",
	matches: (event, filter, extra, a) => !filter || filter === a.doc_type,
	sample: () => C.latest(AP),
	watch: {
		events: ["submitted", "approved", "rejected"],
		table: AP, id: "id", state: "status", at: "COALESCE(date_done, date_add)", baseline: true,
		on: (prev, state) => [...(prev === null ? [{ event: "submitted" }] : []), ...(["approved", "rejected"].includes(state) ? [{ event: state }] : [])],
	},
	polled: {
		async step_overdue(rule) {
			const [rows] = await pool.query(`SELECT id, step, steps, doc_type, DATE_FORMAT(date_step, '%Y-%m-%d') AS d FROM ${AP} WHERE status = 'pending' ORDER BY id LIMIT 5000`);
			const n = Math.max(1, C.dayParam(rule, "days_after"));
			return rows
				.filter((a) => {
					if (rule.compiled.filter && rule.compiled.filter !== a.doc_type) return false;
					const s = (typeof a.steps === "string" ? JSON.parse(a.steps) : a.steps)[Number(a.step)];
					return s && s.days > 0 && -C.left(C.addDays(a.d, s.days)) >= n;
				})
				.map((a) => ({ id: a.id, ref: `step:${a.step}:${a.d}` }));
		},
	},
	every: { step_overdue: C.HOUR / 2 },
};

/* ═══ Документи з чернеткою і станами ═══ */
/** Подати документ на погодження від імені людини; документ без маршруту або вже погоджений — пропуск */
async function submit(type, id, user) {
	const req = await C.asUser(user);
	const a = A();
	if (!(await a.needs(type, id))) return "skip";
	const s = await a.state(req, type, id);
	if (!s.can_submit) return "skip";
	await C.call(() => a.submit(req, type, id, ""));
	return "ok";
}
/**
 * Сутність документа. o: { key, table, type — тип у погодженнях, statuses, statusPrefix — ключі назв станів,
 *   fields, value(key, row), join, cols, at, actions, act, page }
 * Назва, сума, адреса й автор — з того самого опису, що його бачить погоджувач (approvals.typeOf(type).load).
 */
function documentProvider(o) {
	const table = t$(o.table);
	const p = {
		key: o.key,
		group: "accounting",
		events: [ev("created"), ev("status", { filter: "statuses" })],
		fields: [field("organization", "enum", { source: "organizations" }), field("status", "enum", { source: "statuses" }), field("amount_base", "number"), field("currency", "text"), field("party", "text"), field("title", "text"), ...(o.kinds ? [field("doc_kind", "enum", { source: "kinds" })] : []), ...(o.fields || [])],
		actions: {
			...(o.type ? { doc_approval: { kind: "act", params: [{ key: "as", type: "select", options: ["author", "user"], required: true }, { ...sel("user", "users", false), label_key: "automations.p.on_behalf" }] } } : {}),
			...(o.actions || {}),
		},
		varKeys: ["id", "title", "status", "date", "amount", "currency", "party", "organization", "url"],
		ready: o.ready,
		async dicts(idLang) {
			const t = await C.translator(idLang);
			return { organizations: await C.organizations(), statuses: C.list(t, o.statusPrefix, o.statuses), ...(o.kinds ? { kinds: o.kinds.map((k) => ({ id: k, name: t(`${o.kindPrefix}.${k}`) })) } : {}) };
		},
		async load(id) {
			const [[r]] = await pool.query(`SELECT * FROM ${table} WHERE id = ?`, [id]);
			if (!r) return null;
			const d = await A().typeOf(o.type).load(Number(id));
			if (!d) return null;
			return { id: Number(r.id), status: r.status, kind: r.kind || r.type || null, id_organization: Number(d.id_organization) || null, title: d.title, url: d.url, date: d.date, amount: d.amount, currency: d.currency, author: d.author || null, party: r.receiver_name || (await C.partyName(r)), organization: await C.orgName(d.id_organization), status_name: await C.text(`${o.statusPrefix}.${r.status}`), row: r };
		},
		async value(key, x) {
			switch (key) {
				case "organization": return x.id_organization;
				case "status": return x.status;
				case "amount_base": return C.base(x.amount, x.currency, x.date);
				case "currency": return x.currency || "";
				case "party": return x.party;
				case "title": return x.title;
				case "doc_kind": return x.kind;
			}
			return o.value ? o.value(key, x.row) : null;
		},
		vars: (x) => ({ id: x.id, title: x.title, status: x.status_name, date: x.date || "", amount: x.amount === null || x.amount === undefined ? "" : C.D(x.amount).toFixed(2), currency: x.currency || "", party: x.party, organization: x.organization, url: C.appUrl(x.url) }),
		payload: ({ row, status_name, ...x }) => x,
		responsible: (x) => (o.responsible && o.responsible(x.row)) || x.author || null,
		title: (x) => x.title,
		url: (x) => x.url || o.page + (o.pageId ? o.pageId(x.id) : ""),
		matches: (event, filter, extra, x) => !filter || event !== "status" || filter === x.status,
		sample: () => C.latest(table),
		watch: {
			events: ["created", "status"],
			table, id: "id", state: "status", at: "date_edit", baseline: true,
			on: (prev, state) => (prev === null ? [{ event: "created" }, ...(state !== "draft" ? [{ event: "status" }] : [])] : [{ event: "status" }]),
		},
		async act(type, d, x, ctx) {
			if (type === "doc_approval") return submit(o.type, x.id, d.as === "user" ? d.user : x.author);
			return o.act ? o.act(type, d, x, ctx) : "skip";
		},
	};
	return p;
}

/** Платіжна інструкція на весь неоплачений залишок рахунку: рахунок і отримувач — ті самі, що пропонує картка рахунку */
async function billPayment(p, x) {
	if (x.status !== "approved") return "skip";
	const req = await C.asUser(p.user, "finance.payments", "add");
	const B = require("../../purchasing/bills");
	const o = await C.call(() => B.payOptions(req, x.id));
	if (!(Number(o.amount) > 0)) return "skip";
	const account = Number(p.account) || (o.accounts[0] && o.accounts[0].id);
	if (!account) throw new Error(await C.text("automations.x.account"));
	if (!o.receiver.receiver_account) throw new Error(await C.text("automations.x.receiver"));
	const purpose = await C.text("automations.x.purpose", { number: x.row.number, date: C.ymd(x.row.date_doc).split("-").reverse().join(".") });
	await C.call(() => B.pay(req, { id: x.id, id_account: account, date_doc: C.today(), amount: String(o.amount), ...o.receiver, receiver_country: o.country || null, purpose }));
	return "ok";
}
const CONTRACT_KINDS = ["sale", "purchase", "service", "agency", "loan", "lease", "other"];
const STOCK_KINDS = ["receipt", "transfer", "writeoff", "inventory", "return", "supplier_return", "adjustment", "assembly", "disassembly", "revaluation", "issue", "processing"];

const documents = [
	documentProvider({
		key: "budgets", table: "budgets", type: "budget", page: "/finance/budgets/", ready: () => require("../../finance/budgets").ready(),
		statuses: ["draft", "approved", "archived"], statusPrefix: "budgets.status", kinds: Object.keys(require("../../finance/budgets").KINDS), kindPrefix: "budgets.kind",
	}),
	documentProvider({
		key: "payment_orders", table: "payment_orders", type: "payment_order", page: "/finance/payments/", ready: () => require("../../finance/payments").ready(),
		statuses: ["draft", "ready", "exported", "executed", "cancelled"], statusPrefix: "payments.status", kinds: ["supplier", "tax", "employee", "client", "other"], kindPrefix: "payments.kind",
	}),
	documentProvider({
		key: "purchase_requisitions", table: "purchase_requisitions", type: "purchase_requisition", page: "/catalog/stock/requisitions/", ready: () => require("../../purchasing/common").ready(),
		statuses: ["draft", "approved", "closed", "cancelled"], statusPrefix: "purchasing.status",
		fields: [field("days_left", "number")], value: (key, r) => (key === "days_left" ? C.left(r.need_date) : null),
	}),
	documentProvider({
		key: "purchase_bills", table: "purchase_bills", type: "purchase_bill", page: "/finance/bills/", ready: () => require("../../purchasing/common").ready(),
		statuses: ["draft", "approved", "cancelled"], statusPrefix: "purchasing.status",
		fields: [field("days_left", "number"), field("has_order", "bool")], value: (key, r) => (key === "days_left" ? C.left(r.due_date) : key === "has_order" ? !!r.id_po : null),
		actions: { bill_payment: { kind: "act", params: [{ ...sel("user", "users"), label_key: "automations.p.on_behalf" }] } },
		act: (type, p, x) => (type === "bill_payment" ? billPayment(p, x) : "skip"),
	}),
	documentProvider({
		key: "contracts", table: "contracts", type: "contract", page: "/finance/contracts/",
		statuses: ["draft", "active", "suspended", "closed", "terminated"], statusPrefix: "contracts.status", kinds: CONTRACT_KINDS, kindPrefix: "contracts.kind",
		fields: [field("days_left", "number"), field("has_responsible", "bool")], value: (key, r) => (key === "days_left" ? C.left(r.date_end) : key === "has_responsible" ? !!r.id_user : null),
		responsible: (r) => r.id_user,
		actions: { contract_responsible: { kind: "act", params: [sel("user", "users"), { key: "only_empty", type: "select", options: ["", "1"] }] } },
		async act(type, p, x) {
			if (type !== "contract_responsible") return "skip";
			const user = Number(p.user) || 0;
			if ((p.only_empty && x.row.id_user) || Number(x.row.id_user) === user) return "skip";
			const [[u]] = await pool.query(`SELECT id FROM \`${P}users\` WHERE id = ? AND active = 1`, [user]);
			if (!u) throw new Error(await C.text("automations.x.user"));
			await pool.query(`UPDATE ${t$("contracts")} SET id_user = ?, date_edit = NOW() WHERE id = ?`, [user, x.id]);
			x.row.id_user = user;
			return "ok";
		},
	}),
	documentProvider({
		key: "stock_documents", table: "products_stock_documents", type: "stock_document", page: "/catalog/stock/documents/",
		statuses: ["draft", "posted", "cancelled"], statusPrefix: "automations.o.stock_status", kinds: STOCK_KINDS, kindPrefix: "catalog.stock.types",
	}),
];

module.exports = [journal, approvals, ...documents];
