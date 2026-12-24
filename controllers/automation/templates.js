"use strict";

/**
 * Готові сценарії автоматизацій (Налаштування → Автоматизації → "Готові сценарії").
 * Кожен — схема для того самого редактора (Drawflow): тригер → умови / паузи → дії. Створюється вимкненою,
 * відкривається в редакторі — перевірити, підлаштувати й увімкнути. Тексти дій — мовою системи (APP_LOCALE),
 * змінні {{…}} — ті самі, що й у ручних сценаріях. Без прив'язки до статусів чи сайтів конкретної установки:
 * адресати — відповідальний менеджер або група "Адміністратор" (id 1, створюється при встановленні).
 */
const i18n = require("../../config/i18n/i18n");

const ADMIN_GROUP = "1";
const t = (key) => i18n.__({ phrase: "automations.tpl." + key, locale: process.env.APP_LOCALE || "uk" });

/**
 * Збирає Drawflow-граф зі списку вузлів: [{ name, data, next: [індекси], no: [індекси] }], 0 — тригер.
 * Розкладка — зліва направо по глибині, гілка "ні" — нижче.
 */
function graph(nodes) {
	const data = {};
	const depth = new Map([[0, 0]]);
	const row = new Map([[0, 0]]);
	nodes.forEach((n, i) => {
		[...(n.next || []), ...(n.no || [])].forEach((j, k) => {
			if (!depth.has(j)) {
				depth.set(j, depth.get(i) + 1);
				row.set(j, row.get(i) + ((n.no || []).includes(j) ? 1 : k > 0 ? 1 : 0));
			}
		});
	});
	nodes.forEach((n, i) => {
		const id = String(i + 1);
		const out1 = (n.next || []).map((j) => ({ node: String(j + 1), output: "input_1" }));
		const out2 = (n.no || []).map((j) => ({ node: String(j + 1), output: "input_1" }));
		const inputs = {};
		nodes.forEach((m, mi) => {
			if ((m.next || []).includes(i)) (inputs.input_1 = inputs.input_1 || { connections: [] }).connections.push({ node: String(mi + 1), input: "output_1" });
			if ((m.no || []).includes(i)) (inputs.input_1 = inputs.input_1 || { connections: [] }).connections.push({ node: String(mi + 1), input: "output_2" });
		});
		if (i > 0 && !inputs.input_1) inputs.input_1 = { connections: [] };
		const outputs = n.name === "if" ? { output_1: { connections: out1 }, output_2: { connections: out2 } } : { output_1: { connections: out1 } };
		data[id] = {
			id: Number(id),
			name: n.name,
			data: n.data || {},
			class: n.name,
			html: "",
			typenode: false,
			inputs: i === 0 ? {} : inputs,
			outputs,
			pos_x: 40 + (depth.get(i) || 0) * 320,
			pos_y: 60 + (row.get(i) || 0) * 340,
		};
	});
	return { drawflow: { Home: { data } } };
}

const trigger = (entity, event, extra = {}) => ({ name: "trigger", data: { entity, event, filter: "", ...extra } });
const notifyResponsible = (text) => ({ name: "a_notify", data: { to: "responsible", user: "", group: "", text } });
const notifyAdmins = (text) => ({ name: "a_notify", data: { to: "group", user: "", group: ADMIN_GROUP, text } });
const task = (title, text, hours) => ({ name: "a_task", data: { to: "responsible", user: "", title, text: text || "", due_hours: String(hours || 0) } });
const cond = (field, op, value) => ({ name: "if", data: { field, op, value: value === undefined ? "" : String(value) } });
const wait = (amount, unit) => ({ name: "wait", data: { mode: "delay", amount: String(amount), unit, time: "" } });

/** Каталог: key → { entity, icon, build() } */
const LIST = {
	order_new_alert: {
		entity: "orders",
		icon: "fa-bell",
		build: () => [{ ...trigger("orders", "new"), next: [1] }, { ...cond("has_manager", "is_true"), next: [2], no: [3] }, notifyResponsible(t("order_new_alert.text")), notifyAdmins(t("order_new_alert.text_admin"))],
	},
	order_unpaid: {
		entity: "orders",
		icon: "fa-money-bill-wave",
		build: () => [
			{ ...trigger("orders", "new"), next: [1] },
			{ ...wait(1, "day"), next: [2] },
			{ ...cond("is_paid", "is_false"), next: [3] },
			task(t("order_unpaid.title"), t("order_unpaid.text"), 0),
		],
	},
	order_first: {
		entity: "orders",
		icon: "fa-handshake",
		build: () => [{ ...trigger("orders", "new"), next: [1] }, { ...cond("first_order", "is_true"), next: [2] }, task(t("order_first.title"), t("order_first.text"), 4)],
	},
	order_idle: {
		entity: "orders",
		icon: "fa-hourglass-half",
		build: () => [{ ...trigger("orders", "idle", { days: "3" }), next: [1] }, notifyResponsible(t("order_idle.text"))],
	},
	order_risk: {
		entity: "orders",
		icon: "fa-shield-halved",
		build: () => [{ ...trigger("orders", "new"), next: [1] }, { ...cond("risk", "eq", "high"), next: [2] }, notifyAdmins(t("order_risk.text"))],
	},
	order_repeat: {
		entity: "orders",
		icon: "fa-rotate",
		build: () => [{ ...trigger("orders", "repeat", { repeat_days: "30", skus: "" }), next: [1] }, task(t("order_repeat.title"), t("order_repeat.text"), 0)],
	},
	order_delivered_thanks: {
		entity: "orders",
		icon: "fa-box-open",
		build: () => [{ ...trigger("orders", "delivered"), next: [1] }, { ...wait(2, "day"), next: [2] }, task(t("order_delivered_thanks.title"), t("order_delivered_thanks.text"), 0)],
	},
	order_nps_detractor: {
		entity: "orders",
		icon: "fa-face-frown",
		build: () => [{ ...trigger("orders", "nps_detractor"), next: [1, 2] }, task(t("order_nps_detractor.title"), t("order_nps_detractor.text"), 2), notifyAdmins(t("order_nps_detractor.text_admin"))],
	},
	lead_unassigned: {
		entity: "leads",
		icon: "fa-user-plus",
		build: () => [{ ...trigger("leads", "created"), next: [1] }, { ...cond("has_manager", "is_false"), next: [2] }, notifyAdmins(t("lead_unassigned.text"))],
	},
	// Перший контакт: через 5 хвилин після нового ліда, якщо ще не відповіли — лист клієнту й задача менеджеру
	lead_first_touch: {
		entity: "leads",
		icon: "fa-paper-plane",
		build: () => [
			{ ...trigger("leads", "created"), next: [1] },
			{ ...wait(5, "min"), next: [2] },
			{ ...cond("has_response", "is_false"), next: [3] },
			{ ...cond("has_email", "is_true"), next: [4, 5], no: [5] },
			{ name: "leads_email", data: { subject: t("lead_first_touch.subject"), text: t("lead_first_touch.text") } },
			task(t("lead_first_touch.title"), t("lead_first_touch.task"), 1),
		],
	},
	lead_idle: {
		entity: "leads",
		icon: "fa-phone",
		build: () => [{ ...trigger("leads", "idle", { days: "2" }), next: [1] }, task(t("lead_idle.title"), t("lead_idle.text"), 0)],
	},
	cc_no_answer: {
		entity: "conversations",
		icon: "fa-comment-slash",
		build: () => [{ ...trigger("conversations", "idle", { minutes: "15" }), next: [1] }, { ...cond("has_manager", "is_true"), next: [2], no: [3] }, notifyResponsible(t("cc_no_answer.text")), notifyAdmins(t("cc_no_answer.text"))],
	},
	cc_low_rating: {
		entity: "conversations",
		icon: "fa-star-half-stroke",
		build: () => [{ ...trigger("conversations", "rated"), next: [1] }, { ...cond("rating", "lte", 2), next: [2] }, notifyAdmins(t("cc_low_rating.text"))],
	},
	cart_abandoned: {
		entity: "carts",
		icon: "fa-cart-arrow-down",
		build: () => [{ ...trigger("carts", "idle", { hours: "2" }), next: [1] }, { ...cond("has_phone", "is_true"), next: [2] }, notifyAdmins(t("cart_abandoned.text"))],
	},
	debt_overdue: {
		entity: "settlements",
		icon: "fa-hand-holding-dollar",
		build: () => [
			{ ...trigger("settlements", "overdue", { filter: "receivable", days_after: "3" }), next: [1, 2] },
			task(t("debt_overdue.title"), t("debt_overdue.text"), 24),
			{ ...cond("has_email", "is_true"), next: [3] },
			{ name: "settlements_email", data: { subject: t("debt_overdue.subject"), text: t("debt_overdue.mail") } },
		],
	},
	tax_due: {
		entity: "tax_calendar",
		icon: "fa-landmark",
		build: () => [{ ...trigger("tax_calendar", "due_soon", { days_before: "3" }), next: [1] }, { ...cond("has_responsible", "is_true"), next: [2], no: [3] }, task(t("tax_due.title"), t("tax_due.text"), 0), notifyAdmins(t("tax_due.text"))],
	},
	approval_rejected: {
		entity: "approvals",
		icon: "fa-circle-xmark",
		build: () => [{ ...trigger("approvals", "rejected"), next: [1] }, task(t("approval_rejected.title"), t("approval_rejected.text"), 8)],
	},
	entry_backdated: {
		entity: "journal",
		icon: "fa-clock-rotate-left",
		build: () => [{ ...trigger("journal", "posted"), next: [1] }, { ...cond("is_manual", "is_true"), next: [2] }, { ...cond("backdated_days", "gte", 30), next: [3] }, notifyAdmins(t("entry_backdated.text"))],
	},
	vat_blocked: {
		entity: "ua_vat_invoices",
		icon: "fa-ban",
		build: () => [{ ...trigger("ua_vat_invoices", "status", { filter: "blocked" }), next: [1] }, notifyAdmins(t("vat_blocked.text"))],
	},
	vat_deadline: {
		entity: "ua_vat_invoices",
		icon: "fa-file-invoice",
		build: () => [{ ...trigger("ua_vat_invoices", "due_soon", { days_before: "2" }), next: [1] }, notifyAdmins(t("vat_deadline.text"))],
	},
	report_rejected: {
		entity: "ua_tax_reports",
		icon: "fa-file-circle-xmark",
		build: () => [{ ...trigger("ua_tax_reports", "status", { filter: "rejected" }), next: [1] }, notifyAdmins(t("report_rejected.text"))],
	},
	client_sleeping: {
		entity: "clients",
		icon: "fa-bed",
		build: () => [{ ...trigger("clients", "idle", { days: "90" }), next: [1] }, task(t("client_sleeping.title"), t("client_sleeping.text"), 0)],
	},
};

/** Для сторінки: список шаблонів із назвою й описом мовою користувача */
function list(req) {
	// Сценарій розділу, якого немає (вимкнений пакет країни), не показується
	const { providers } = require("./engine");
	return Object.entries(LIST).filter(([, x]) => providers[x.entity]).map(([key, x]) => ({ key, entity: x.entity, icon: x.icon, name: req.__("automations.tpl." + key + ".name"), desc: req.__("automations.tpl." + key + ".desc") }));
}

/** Граф шаблону (без збереження — збереження й перевірка схеми як у звичайного сценарію) */
function build(key) {
	const x = LIST[key];
	if (!x) throw Object.assign(new Error("automations.e.not_found"), { status: 404 });
	return { entity: x.entity, graph: graph(x.build()) };
}

module.exports = { LIST, list, build, graph };
