"use strict";

/** Права на дії, обмеження за об'єктами, шаблони ролей. Запуск: node --test controllers/authorization/access-test.js */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const Module = require("module");

const load = Module._load;
Module._load = function (request, ...rest) {
	if (/connection_pool$/.test(request)) return { query: async () => [[]], execute: async () => [[]] };
	if (/config\/config$/.test(request)) return { get: () => ({ prefix: "t_" }) };
	return load.call(this, request, ...rest);
};
const actions = require("./actions");
const scope = require("./access-scope");
const roles = require("./roles");
Module._load = load;

const ROOT = path.join(__dirname, "..", "..");
/** Шляхи всіх маршрутів ядра: рядки router.get / post у routes (зі сталими префіксами) */
function routes() {
	const out = { GET: [], POST: [] };
	const walk = (dir) => {
		for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, f.name);
			if (f.isDirectory()) walk(p);
			else if (f.name.endsWith(".js")) {
				const s = fs.readFileSync(p, "utf8");
				for (const m of s.matchAll(/router\.(get|post)\(\s*["`]([^"`]+)["`]/g)) out[m[1].toUpperCase()].push(m[2].replace("${P}", "/api/finance/payments/"));
				// Помічник файлу: post("save/", …) → router.post(`/api/hr/${path}`, …)
				const base = (/router\.post\(`([^`$]+)\$\{path\}`/.exec(s) || [])[1] || "";
				for (const m of s.matchAll(/^\s*(post|pay|api)\(\s*"([^"]+)"/gm)) out.POST.push((m[1] === "pay" ? "/api/finance/payroll/" : base) + m[2]);
			}
		}
	};
	walk(path.join(ROOT, "routes"));
	out.POST.push("/api/finance/payments/execute/");
	return out;
}

test("кожне правило відповідає наявному маршруту", () => {
	const all = routes();
	const concrete = (p) => p.replace(/:\w+/g, "7").replace(/\/$/, "");
	for (const r of actions.RULES) {
		// Кожен варіант "(a|b)" має вести на маршрут: перейменований шлях не лишиться без перевірки
		const variants = r.path.replace(/\/$/, "").split(/(\([^)]*\))/).reduce((acc, part) => (part.startsWith("(") ? acc.flatMap((a) => part.slice(1, -1).split("|").map((x) => a + x)) : acc.map((a) => a + part)), [""]);
		for (const v of variants) {
			const re = new RegExp(`^${v.replace(/\./g, "\\.").replace(/\*/g, "[^/]+")}$`);
			assert.ok(all[r.method].some((p) => re.test(concrete(p))), `${r.method} ${v}`);
		}
	}
});

test("дія запиту: регістр, кінцева риска, параметри, тіло", () => {
	const a = actions.actionOf;
	assert.equal(a("POST", "/api/finance/journal/reverse/"), "reverse");
	assert.equal(a("POST", "/API/Finance/Journal/Reverse"), "reverse");
	assert.equal(a("GET", "/api/finance/journal/reverse/"), null);
	assert.equal(a("POST", "/api/catalog/products/stock/documents/12/post/"), "post");
	assert.equal(a("HEAD", "/orders/12/print/invoice/"), "print");
	assert.equal(a("GET", "/orders/documents/export/?from=1"), "export");
	assert.equal(a("GET", "/orders/documents/"), null);
	assert.equal(a("POST", "/api/catalog/products/purchase-orders/5/receive/", { post: true }), "post");
	assert.equal(a("POST", "/api/catalog/products/purchase-orders/5/receive/", {}), null);
	assert.equal(a("POST", "/api/finance/assets/run/", { preview: true }), null);
	assert.equal(a("POST", "/api/finance/assets/run/", { preview: "no" }), "post");
	assert.equal(a("POST", "/api/reports/presets/save/", { schedule: { freq: "day" } }), "export");
	assert.equal(a("POST", "/api/reports/presets/save/", null), null);
	assert.throws(() => actions.register([["POST", "/x/", "fly"]]));
});

test("право на дію: лише явний дозвіл", () => {
	const req = (p) => ({ user: { permissions: p } });
	assert.ok(actions.can(req({ "action.post": { view: true } }), "post"));
	assert.ok(!actions.can(req({ "action.post": { view: false } }), "post"));
	assert.ok(!actions.can(req({}), "post"));
	assert.ok(!actions.can({}, "post"));
	for (const c of actions.CODES) assert.equal(Object.keys(actions.ACTIONS[c].names).length, 12);
});

test("обмеження за об'єктами", () => {
	assert.deepEqual(scope.compose({ tfa: 1, orgs: 0 }, [], [], []), { organizations: null, accounts: null, warehouses: null, require_tfa: true });
	// Група вимагає організацій, а їх не призначено — доступу немає, а не "усі"
	assert.deepEqual(scope.compose({ tfa: null, orgs: 1 }, [], [], []).organizations, [0]);
	assert.deepEqual(scope.compose({ orgs: 1 }, [{ id: "3" }], [{ id: 5 }], []), { organizations: [3], accounts: [5], warehouses: null, require_tfa: false });
	const req = { user: { accounts: [5, 6], warehouses: null } };
	assert.deepEqual(scope.clause(req, "accounts", "a", "b"), { sql: " AND (a IN (?) OR b IN (?))", params: [[5, 6], [5, 6]] });
	assert.deepEqual(scope.clause(req, "warehouses", "a"), { sql: "", params: [] });
	assert.deepEqual(scope.clause({ user: { accounts: [] } }, "accounts", "a").params, [[0]]);
	assert.doesNotThrow(() => scope.assert(req, "accounts", 9, "6"));
	assert.throws(() => scope.assert(req, "accounts", 9, null), (e) => e.status === 403 && e.message === "access.e.account");
	assert.doesNotThrow(() => scope.assert(undefined, "accounts", 9));
	assert.deepEqual(scope.filter(req, "accounts", [{ id: 5 }, { id: 7 }]), [{ id: 5 }]);
});

test("шаблони ролей", () => {
	const slugs = ["orders.list", "orders.all", "clients.list", "accounting.journal", "accounting.taxes", "accounting.periods", "accounting.policy", "finance.money", "finance.accounts", "hr.private", "hr.payroll", "users.groups", "users.list", "settings.general", "settings.organizations", "system.audit", "projects.vault", "products.stock", "chat", "actions", ...actions.CODES.map((c) => "action." + c)];
	const of = (code) => roles.resolve(roles.TEMPLATES.find((t) => t.code === code), slugs);
	assert.equal(roles.TEMPLATES.length, 17);
	assert.ok(!of("owner").has("actions"));
	assert.equal(of("owner").size, slugs.length - 1);
	// Права на користувачів дають лише шаблони, доступні адміністратору
	for (const t of roles.TEMPLATES) {
		const r = roles.resolve(t, slugs);
		if (!t.admin) assert.ok(!r.has("users.groups") && !r.has("users.list") && !r.has("projects.vault") && !r.has("settings.general"), t.code);
		// 30.4: облік зі змінами або відправлення звітів — лише з 2FA
		if ([...r].some(([s, x]) => s.startsWith("accounting.") && x.edit) || r.has("action.submit")) assert.ok(t.tfa, t.code);
		assert.ok(t.actions === "*" || t.actions.every((a) => actions.ACTIONS[a]), t.code);
	}
	assert.deepEqual(of("accountant").get("accounting.policy"), { view: 1, add: 0, edit: 0, delete: 0 });
	assert.ok(!of("accountant").has("action.reopen") && of("chief_accountant").has("action.reopen"));
	assert.ok(of("cashier").get("finance.money").add && !of("cashier").get("finance.money").edit && !of("cashier").has("accounting.journal"));
	for (const [s, x] of of("auditor")) if (s !== "chat") assert.ok(!x.add && !x.edit && !x.delete, s);
	assert.ok(!of("auditor").has("hr.private") && of("auditor").has("system.audit"));
	assert.ok(roles.TEMPLATES.find((t) => t.code === "external_accountant").orgs);
	for (const l of fs.readdirSync(path.join(ROOT, "locales")).filter((x) => x.length === 2)) {
		const d = JSON.parse(fs.readFileSync(path.join(ROOT, "locales", l, "access.json"), "utf8")).access;
		for (const t of roles.TEMPLATES) assert.ok(d.roles[t.code].name.length <= 100 && d.roles[t.code].hint, `${l} ${t.code}`);
		for (const c of actions.CODES) assert.ok(d.actions[c], `${l} ${c}`);
	}
});
