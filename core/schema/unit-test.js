"use strict";

/**
 * Модульні тести без бази (npm test → CI, крок "Unit tests"):
 * мова шаблонів документів, умови автоматизацій, розбір database.sql, підписи LiqPay.
 * Тест установки бази — окремо: install-test.js (npm run test:install).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

/* ═══ Мова шаблонів документів ═══ */
// Мова шаблонів документів: екранування, цикли, умови, перевірка синтаксису
const tpl = require("../../controllers/documents/template");

test("значення екрануються", () => {
	assert.equal(tpl.renderTemplate("{{ a }}", { a: "<b>&" }), "&lt;b&gt;&amp;");
});

test("цикл по масиву з номером рядка", () => {
	assert.equal(tpl.renderTemplate("{{# items }}{{ @n }}:{{ name }};{{/ items }}", { items: [{ name: "A" }, { name: "B" }] }), "1:A;2:B;");
});

test("інвертована секція показується для порожнього значення", () => {
	assert.equal(tpl.renderTemplate("{{^ d }}нема{{/ d }}", { d: 0 }), "нема");
	assert.equal(tpl.renderTemplate("{{^ d }}нема{{/ d }}", { d: 5 }), "");
});

test("значення шукаються від елемента циклу до кореня", () => {
	assert.equal(tpl.renderTemplate("{{# items }}{{ cur }}{{/ items }}", { cur: "UAH", items: [{}] }), "UAH");
});

test("validate знаходить незакриту секцію і рядок помилки", () => {
	assert.equal(tpl.validate("{{ a }}"), null);
	const e = tpl.validate("рядок\n{{# items }}");
	assert.ok(e);
	assert.equal(e.line, 2);
});

test("nl2br — єдиний фільтр, що додає HTML", () => {
	assert.equal(tpl.renderTemplate("{{ t | nl2br }}", { t: "a\n<b>" }), "a<br>&lt;b&gt;");
});

/* ═══ Умови автоматизацій ═══ */
// Рушій автоматизацій: умови (test), підстановка змінних (render), час очікування (waitUntil)
const G = require("../../controllers/automation/graph");

test("in / not_in без урахування регістру", () => {
	assert.equal(G.test({ type: "text" }, "in", "Kyiv", "lviv, kyiv"), true);
	assert.equal(G.test({ type: "text" }, "not_in", "Kyiv", "lviv, kyiv"), false);
	assert.equal(G.test({ type: "text" }, "not_in", "", "lviv"), true);
});

test("between через північ", () => {
	assert.equal(G.test({ type: "time" }, "between", "23:30", "22:00-06:00"), true);
	assert.equal(G.test({ type: "time" }, "between", "12:00", "22:00-06:00"), false);
	assert.equal(G.test({ type: "time" }, "between", "10:00", "09:00-18:00"), true);
});

test("render підставляє змінні, невідомі — порожньо", () => {
	assert.equal(G.render("Замовлення {{reference}} на {{ total }}{{nope}}", { reference: "A-1", total: 10 }), "Замовлення A-1 на 10");
});

test("waitUntil: затримка і час доби (наступного дня, якщо час минув)", () => {
	const now = new Date(2026, 0, 1, 10, 0, 0);
	assert.equal(G.waitUntil({ mode: "delay", amount: 2, unit: Object.keys(G.UNITS).find((u) => G.UNITS[u] === 3600) || "hours" }, now).getTime(), now.getTime() + 2 * 3600 * 1000);
	assert.equal(G.waitUntil({ mode: "until", time: "09:00" }, now).getDate(), 2);
	assert.equal(G.waitUntil({ mode: "until", time: "11:00" }, now).getDate(), 1);
});

/* ═══ Розбір схеми database.sql ═══ */
// Розбір схеми database.sql (на ньому тримаються установка й оновлення бази)
const S = require("./schema");

const sql = fs.readFileSync(path.join(__dirname, "..", "..", "database.sql"), "utf8");

test("database.sql розбирається, у кожної таблиці є колонки й первинний ключ", () => {
	const map = S.parseSchema(S.withPrefix(sql, S.sqlPrefix(sql), "t_"));
	assert.ok(map.size > 100, "таблиць: " + map.size);
	for (const [name, t] of map) {
		assert.ok(t.columns.size > 0, name + ": немає колонок");
		assert.ok(t.indexes.has("PRIMARY"), name + ": немає PRIMARY KEY");
	}
});

test("префікс замінюється в усіх таблицях", () => {
	const map = S.parseSchema(S.withPrefix(sql, S.sqlPrefix(sql), "zz_"));
	for (const name of map.keys()) assert.ok(String(name).startsWith("zz_"), name);
});

test("splitStatements не ріже рядки з крапкою з комою", () => {
	const parts = S.splitStatements("INSERT INTO a VALUES ('x;y'); SELECT 1;");
	assert.equal(parts.length, 2);
});

/* ═══ LiqPay: підписи й статуси ═══ */
// LiqPay: підпис запитів і перевірка підпису callback (без бази — common.js підмінено)

const commonPath = require.resolve(path.join(__dirname, "..", "..", "modules", "liqpay", "controllers", "common.js"));
require.cache[commonPath] = { id: commonPath, filename: commonPath, loaded: true, exports: { httpErr: (s, m) => Object.assign(new Error(m), { status: s }) } };
const api = require("../../modules/liqpay/controllers/api");

const acc = { public_key: "sandbox_pub", private_key: "sandbox_priv" };

test("посилання на оплату: data — base64 JSON з public_key, підпис = base64(sha1(private + data + private))", () => {
	const url = new URL(api.checkoutUrl(acc, { action: "pay", amount: 10, currency: "UAH", order_id: "A-1" }));
	const data = url.searchParams.get("data");
	const sig = url.searchParams.get("signature");
	const params = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
	assert.equal(params.public_key, "sandbox_pub");
	assert.equal(params.version, 3);
	assert.equal(params.order_id, "A-1");
	assert.equal(sig, crypto.createHash("sha1").update("sandbox_priv" + data + "sandbox_priv").digest("base64"));
});

test("callback: правильний підпис приймається, підроблений — ні", () => {
	const data = Buffer.from(JSON.stringify({ order_id: "A-1", status: "success" })).toString("base64");
	const sig = crypto.createHash("sha1").update("sandbox_priv" + data + "sandbox_priv").digest("base64");
	assert.equal(api.verify("sandbox_priv", data, sig), true);
	assert.equal(api.verify("sandbox_priv", data, sig.replace(/^./, "A") === sig ? "B" + sig.slice(1) : "A" + sig.slice(1)), false);
	assert.equal(api.verify("sandbox_priv", data, ""), false);
	assert.deepEqual(api.decode(data), { order_id: "A-1", status: "success" });
});

test("статуси LiqPay зводяться до станів системи", () => {
	assert.equal(api.state("success"), "success");
	assert.equal(api.state("sandbox"), "success");
	assert.equal(api.state("hold_wait"), "hold");
	assert.equal(api.state("reversed"), "reversed");
	assert.equal(api.state("failure"), "failure");
	assert.equal(api.state("wait_secure"), "processing");
	assert.equal(api.state(""), null);
});

/* ═══ Точна арифметика грошей (helpers/money.js) ═══ */
const money = require("../../helpers/money");
const MD = money.D;

test("гроші: додавання без похибки float", () => {
	assert.equal(MD(0.1).plus(0.2).toString(), "0.3");
	assert.equal(money.sum(["0.1", "0.2", "0.3"]).toString(), "0.6");
	assert.equal(MD("12.3400").toString(), "12.34");
	assert.equal(MD("1.5e-3").toString(), "0.0015");
});

test("гроші: правила округлення", () => {
	assert.equal(MD("1.005").round(2).toString(), "1.01");
	assert.equal(MD("-2.5").round(0).toString(), "-3");
	assert.equal(MD("2.5").round(0, "half_even").toString(), "2");
	assert.equal(MD("3.5").round(0, "half_even").toString(), "4");
	assert.equal(MD("2.5").round(0, "half_down").toString(), "2");
	assert.equal(MD("1.01").round(0, "up").toString(), "2");
	assert.equal(MD("-1.01").round(0, "ceiling").toString(), "-1");
	assert.equal(MD("-1.01").round(0, "floor").toString(), "-2");
	assert.equal(MD("5").toFixed(2), "5.00");
	assert.equal(MD("-0.001").toFixed(2), "0.00");
});

test("гроші: ділення до заданих знаків", () => {
	assert.equal(MD("100").div(3, 2).toString(), "33.33");
	assert.equal(MD("2").div("3", 3).toString(), "0.667");
	assert.throws(() => MD(1).div(0));
});

test("гроші: розподіл без втрати копійок", () => {
	assert.deepEqual(money.allocate("100", [1, 1, 1]).map(String), ["33.34", "33.33", "33.33"]);
	assert.deepEqual(money.allocate("-10", [1, 2]).map(String), ["-3.33", "-6.67"]);
	assert.deepEqual(money.allocate("0.05", [0, 0]).map(String), ["0.03", "0.02"]);
});

test("гроші: точність валют і перерахунок за курсом", () => {
	assert.equal(money.roundCurrency("10.5", "JPY").toString(), "11");
	assert.equal(money.roundCurrency("1.2345", "KWD").toString(), "1.235");
	assert.equal(money.decimalsOf("EUR"), 2);
	assert.equal(money.convert("100", "41.2345", { to: "UAH" }).toString(), "4123.45");
	assert.equal(money.convert("1000", "3.95", { units: 100, to: "UAH" }).toString(), "39.5");
});
