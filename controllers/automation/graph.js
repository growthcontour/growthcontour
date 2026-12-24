"use strict";

/**
 * Автоматизації: каталог вузлів і компіляція схеми візуального редактора (Drawflow). Без бази й залежностей —
 * використовують рушій (engine.js), сторінка налаштувань і міграція правил замовлень.
 *
 * Схема — граф вузлів:
 *   trigger  — подія сутності (entity + event + необов'язковий фільтр), рівно один, без входу;
 *   if       — умова "поле — оператор — значення", два виходи: 1 — так, 2 — ні;
 *   wait     — пауза: на N хвилин / годин / днів або до найближчого часу доби (HH:MM);
 *   дії      — спільні (a_notify, a_task, a_webhook) і дії сутності (orders_status, orders_manager…).
 * Компіляція перевіряє схему й дає дерево для виконання: { entity, event, filter, start: [id], nodes: { id: { type, data, next, no } } }.
 */

const MAX_NODES = 80;
const UNITS = { min: 60, hour: 3600, day: 86400 };
const OPS = {
	number: ["eq", "neq", "gt", "gte", "lt", "lte", "empty", "not_empty"],
	text: ["eq", "neq", "contains", "not_contains", "starts_with", "in", "empty", "not_empty"],
	enum: ["eq", "neq", "in", "not_in", "empty", "not_empty"],
	rank: ["eq", "gte", "lte"],
	bool: ["is_true", "is_false"],
	time: ["between"],
};
// Поля, що є в кожної сутності: день тижня (1 — понеділок … 7 — неділя) і час доби на сервері
const CONTEXT_FIELDS = [
	{ key: "weekday", type: "enum", options: ["1", "2", "3", "4", "5", "6", "7"], context: true },
	{ key: "time", type: "time", context: true },
];

/**
 * Параметри вузла: key, type (select | text | textarea | number | time | url), source — довідник сутності
 * (statuses, users, groups, templates…) або options — фіксований список; required — обов'язковий.
 */
const COMMON = {
	if: { kind: "if", params: [] },
	wait: {
		kind: "wait",
		params: [
			{ key: "mode", type: "select", options: ["delay", "until"], required: true },
			{ key: "amount", type: "number", min: 1, max: 100000 },
			{ key: "unit", type: "select", options: Object.keys(UNITS) },
			{ key: "time", type: "time" },
		],
	},
	a_notify: {
		kind: "act",
		params: [
			{ key: "to", type: "select", options: ["responsible", "user", "group"], required: true },
			{ key: "user", type: "select", source: "users" },
			{ key: "group", type: "select", source: "groups" },
			{ key: "text", type: "textarea", required: true, max: 1000 },
		],
	},
	a_task: {
		kind: "act",
		params: [
			{ key: "to", type: "select", options: ["responsible", "user"], required: true },
			{ key: "user", type: "select", source: "users" },
			{ key: "title", type: "text", required: true, max: 255 },
			{ key: "text", type: "textarea", max: 5000 },
			{ key: "due_hours", type: "number", min: 0, max: 8760 },
		],
	},
	a_webhook: {
		kind: "act",
		params: [
			{ key: "url", type: "url", required: true, max: 1000 },
			{ key: "secret", type: "text", max: 200 },
		],
	},
};

const httpErr = (status, message) => Object.assign(new Error(message), { status });
/** Неправильний параметр вузла: маршрут перекладає як "automations.e.param" з назвами вузла й параметра */
const paramErr = (node, param) => Object.assign(new Error("automations.e.param"), { status: 400, node, param });

/** Перевірка й очищення параметрів вузла за описом */
function cleanParams(def, data, type) {
	const out = {};
	for (const p of def.params || []) {
		let v = data[p.key];
		if (v === undefined || v === null) v = "";
		v = String(v).trim();
		if (p.max) v = v.slice(0, p.max);
		if (p.type === "number" && v !== "") {
			const n = Number(v);
			if (!Number.isFinite(n) || (p.min !== undefined && n < p.min) || (p.max !== undefined && n > p.max)) throw paramErr(type, p.key);
			v = n;
		}
		if (p.options && v !== "" && !p.options.includes(v)) throw paramErr(type, p.key);
		if (p.type === "time" && v !== "" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw paramErr(type, p.key);
		if (p.type === "url" && v !== "" && !/^https?:\/\/[^\s]+$/i.test(v)) throw paramErr(type, p.key);
		if (p.required && v === "") throw paramErr(type, p.key);
		out[p.key] = v;
	}
	return out;
}

/** Залежні поля: кому сповіщення, режим паузи, умова */
function checkNode(type, d, provider) {
	const bad = (k) => {
		throw paramErr(type, k);
	};
	if (type === "doc_approval" && d.as === "user" && !d.user) bad("user");
	if ((type === "a_notify" || type === "a_task") && d.to === "user" && !d.user) bad("user");
	if (type === "a_notify" && d.to === "group" && !d.group) bad("group");
	if (type === "wait") {
		if (d.mode === "delay" && !(d.amount > 0 && UNITS[d.unit])) bad("amount");
		if (d.mode === "until" && !d.time) bad("time");
	}
	if (type === "if") {
		const f = [...(provider.fields || []), ...CONTEXT_FIELDS].find((x) => x.key === d.field);
		if (!f) bad("field");
		if (!(OPS[f.type] || []).includes(d.op)) bad("op");
		if (!["empty", "not_empty", "is_true", "is_false"].includes(d.op) && String(d.value ?? "").trim() === "") bad("value");
		if (d.op === "between" && !/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(String(d.value))) bad("value");
	}
}

/**
 * Drawflow export → дерево для виконання. providers — { entity: опис сутності } з engine.js.
 * Рівно один тригер; від нього досяжні всі вузли; цикли, невідомі вузли й вузли без шляху від тригера — помилка; хоча б одна дія.
 */
function compile(graph, providers) {
	const raw = (((graph || {}).drawflow || {}).Home || {}).data || {};
	const nodes = Object.values(raw);
	if (!nodes.length || nodes.length > MAX_NODES) throw httpErr(400, "automations.e.empty");
	const triggers = nodes.filter((n) => n.name === "trigger");
	if (triggers.length !== 1) throw httpErr(400, "automations.e.trigger");
	const t = triggers[0];
	const td = t.data || {};
	const provider = providers[td.entity];
	if (!provider) throw httpErr(400, "automations.e.entity");
	const ev = (provider.events || []).find((e) => e.key === td.event);
	if (!ev) throw httpErr(400, "automations.e.event");
	const filter = ev.filter && td.filter !== undefined && td.filter !== null && String(td.filter) !== "" ? String(td.filter) : null;
	// Параметри події (наприклад, "без змін N днів")
	const params = ev.params ? cleanParams({ params: ev.params }, td, "trigger") : {};

	const outs = (n, k) => ((n.outputs || {})[k] || { connections: [] }).connections.map((c) => String(c.node));
	const out = {};
	const visit = (id, path) => {
		if (path.includes(id)) throw httpErr(400, "automations.e.cycle");
		if (out[id]) return;
		const n = raw[id];
		if (!n) throw httpErr(400, "automations.e.node");
		const def = COMMON[n.name] || (provider.actions || {})[n.name];
		if (!def) throw httpErr(400, "automations.e.node");
		let data;
		if (n.name === "if") {
			const d = n.data || {};
			data = { field: String(d.field || ""), op: String(d.op || ""), value: d.value === undefined || d.value === null ? "" : String(d.value).slice(0, 500) };
		} else data = cleanParams(def, n.data || {}, n.name);
		checkNode(n.name, data, provider);
		const next = outs(n, "output_1");
		const no = n.name === "if" ? outs(n, "output_2") : [];
		out[id] = { type: n.name, kind: def.kind, data, next, no };
		[...next, ...no].forEach((x) => visit(x, [...path, id]));
	};
	const start = outs(t, "output_1");
	if (!start.length) throw httpErr(400, "automations.e.actions");
	start.forEach((x) => visit(x, []));
	if (!Object.values(out).some((n) => n.kind === "act")) throw httpErr(400, "automations.e.actions");
	if (Object.keys(out).length !== nodes.length - 1) throw httpErr(400, "automations.e.orphan");
	return { entity: td.entity, event: td.event, filter, params, start, nodes: out };
}

/** Коли закінчиться пауза (Date) */
function waitUntil(d, now = new Date()) {
	if (d.mode === "delay") return new Date(now.getTime() + Number(d.amount) * UNITS[d.unit] * 1000);
	const [h, m] = String(d.time).split(":").map(Number);
	const at = new Date(now);
	at.setHours(h, m, 0, 0);
	if (at <= now) at.setDate(at.getDate() + 1);
	return at;
}

const list = (v) =>
	String(v ?? "")
		.split(",")
		.map((x) => x.trim().toLowerCase())
		.filter(Boolean);

/** Умова "поле — оператор — значення"; rank — впорядкований перелік (ranks: ["ok","warn","high"]) */
function test(field, op, actual, expected) {
	const isEmpty = actual === null || actual === undefined || String(actual).trim() === "";
	if (op === "in") return !isEmpty && list(expected).includes(String(actual).toLowerCase());
	if (op === "not_in") return isEmpty || !list(expected).includes(String(actual).toLowerCase());
	if (op === "starts_with") {
		const a = String(actual ?? "").toLowerCase();
		return list(expected).some((p) => a.startsWith(p));
	}
	if (op === "between") {
		// "22:00-06:00" — нічний проміжок через північ
		const [from, to] = String(expected).split("-");
		const cur = String(actual);
		return from <= to ? cur >= from && cur < to : cur >= from || cur < to;
	}
	if (op === "empty") return isEmpty;
	if (op === "not_empty") return !isEmpty;
	if (op === "is_true") return !!actual && actual !== "0";
	if (op === "is_false") return !actual || actual === "0";
	if (field.type === "number") {
		if (isEmpty) return false;
		const a = Number(actual);
		const b = Number(expected);
		return { eq: a === b, neq: a !== b, gt: a > b, gte: a >= b, lt: a < b, lte: a <= b }[op] === true;
	}
	if (field.type === "rank") {
		const ranks = field.ranks || [];
		const a = ranks.indexOf(String(actual));
		const b = ranks.indexOf(String(expected));
		if (a < 0 || b < 0) return false;
		return { eq: a === b, gte: a >= b, lte: a <= b }[op] === true;
	}
	const a = String(actual ?? "").toLowerCase();
	const b = String(expected ?? "").toLowerCase();
	if (op === "eq") return a === b;
	if (op === "neq") return a !== b;
	if (op === "contains") return b !== "" && a.includes(b);
	if (op === "not_contains") return b === "" || !a.includes(b);
	return false;
}

/** {{змінна}} → значення з vars; невідомі — порожньо */
function render(text, vars) {
	return String(text || "").replace(/\{\{\s*([a-z0-9_.]+)\s*\}\}/gi, (m, k) => (vars[k] === undefined || vars[k] === null ? "" : String(vars[k])));
}

/**
 * Старі правила замовлень (orders_rules, вузли cond_* / act_*) → нова схема (міграція).
 * Умови-фільтри стають if з виходом "так"; дії — orders_*.
 */
function fromOrdersRule(graph) {
	const g = JSON.parse(JSON.stringify(graph || {}));
	const data = (((g.drawflow || {}).Home || {}).data || {});
	const COND = {
		cond_site: (d) => ({ field: "integration", op: "eq", value: d.site }),
		cond_status: (d) => ({ field: "status", op: "eq", value: d.status }),
		cond_total: (d) => ({ field: "total", op: d.op === "lte" ? "lte" : "gte", value: d.value }),
		cond_payment: (d) => ({ field: "payment", op: "contains", value: d.text }),
		cond_delivery: (d) => ({ field: "delivery", op: "contains", value: d.text }),
		cond_risk: (d) => ({ field: "risk", op: "gte", value: d.level === "high" ? "high" : "warn" }),
		cond_first: () => ({ field: "first_order", op: "is_true", value: "" }),
	};
	const ACT = { act_status: "orders_status", act_manager: "orders_manager", act_message: "orders_message", act_note: "orders_note" };
	for (const n of Object.values(data)) {
		if (n.name === "trigger") {
			n.data = { entity: "orders", event: (n.data || {}).event, filter: (n.data || {}).status || "" };
			n.class = "trigger";
		} else if (COND[n.name]) {
			n.data = COND[n.name](n.data || {});
			n.name = "if";
			n.class = "if";
			n.outputs = { output_1: (n.outputs || {}).output_1 || { connections: [] }, output_2: { connections: [] } };
		} else if (ACT[n.name]) {
			n.name = ACT[n.name];
			n.class = n.name;
		}
		n.html = "";
	}
	return g;
}

/**
 * Автоматизація лідів (leads_automations: trigger, conditions, actions, delay_min) → схема редактора (міграція).
 * Умови стають ланцюжком кроків "Якщо" (вихід "так"), затримка — кроком "Пауза", дії — по черзі.
 */
function fromLeadsAutomation(a) {
	const t = a.trigger || {};
	const c = a.conditions || {};
	const data = {};
	let id = 0;
	let prev = null;
	const add = (name, d, outputs = 1) => {
		id++;
		const n = { id, name, data: d, class: name, html: "", typenode: false, inputs: name === "trigger" ? {} : { input_1: { connections: [] } }, outputs: {}, pos_x: 40 + ((id - 1) % 3) * 320, pos_y: 40 + Math.floor((id - 1) / 3) * 200 };
		for (let i = 1; i <= outputs; i++) n.outputs["output_" + i] = { connections: [] };
		data[id] = n;
		if (prev) {
			data[prev].outputs.output_1.connections.push({ node: String(id), output: "input_1" });
			n.inputs.input_1.connections.push({ node: String(prev), input: "output_1" });
		}
		prev = id;
	};
	add("trigger", { entity: "leads", event: t.event, filter: t.event === "stage_enter" || t.event === "idle" ? t.id_stage || "" : t.event === "status_change" ? t.id_status || "" : "", days: t.days || "" });
	const cond = (field, op, value) => add("if", { field, op, value: String(value) }, 2);
	const ids = (x) => (Array.isArray(x) && x.length ? x.join(",") : null);
	if (ids(c.sources)) cond("source", "in", ids(c.sources));
	if (ids(c.capture)) cond("capture", "in", ids(c.capture));
	if (ids(c.pipelines)) cond("pipeline", "in", ids(c.pipelines));
	if (ids(c.phone_prefix)) cond("phone", "starts_with", ids(c.phone_prefix));
	if (c.value_min !== null && c.value_min !== undefined && c.value_min !== "") cond("value", "gte", c.value_min);
	if (c.value_max !== null && c.value_max !== undefined && c.value_max !== "") cond("value", "lte", c.value_max);
	if (ids(c.days)) cond("weekday", "in", ids(c.days));
	if (c.time_from && c.time_to) cond("time", "between", c.time_from + "-" + c.time_to);
	if (Number(a.delay_min) > 0) add("wait", { mode: "delay", amount: Number(a.delay_min), unit: "min", time: "" });
	const FIELD_ACT = { id_priority: ["leads_priority", "priority"], id_temperature: ["leads_temperature", "temperature"], id_qualification: ["leads_qualification", "qualification"], id_source: ["leads_source", "source"] };
	for (const x of a.actions || []) {
		if (x.type === "task") add("leads_task", { title: x.subject, text: x.body || "", due_hours: x.due_hours || 0 });
		else if (x.type === "notify") add("a_notify", { to: x.to === "manager" ? "responsible" : x.to, user: x.to === "user" ? x.ref : "", group: x.to === "group" ? x.ref : "", text: x.text });
		else if (x.type === "set_manager") add("leads_manager", x.rules ? { assign: "rules", user: "", only_empty: "" } : { assign: "user", user: x.id_user, only_empty: x.only_empty ? "1" : "" });
		else if (x.type === "set_stage") add("leads_stage", { stage: x.id_stage });
		else if (x.type === "set_status") add("leads_status", { status: x.id_status });
		else if (x.type === "set_field" && FIELD_ACT[x.field]) add(FIELD_ACT[x.field][0], { [FIELD_ACT[x.field][1]]: x.value });
		else if (x.type === "tag_add" || x.type === "tag_remove") add("leads_" + x.type, { tag: x.id_tag });
		else if (x.type === "comment") add("leads_comment", { text: x.text });
	}
	return { drawflow: { Home: { data } } };
}

module.exports = { COMMON, OPS, CONTEXT_FIELDS, UNITS, MAX_NODES, compile, waitUntil, test, render, fromOrdersRule, fromLeadsAutomation };