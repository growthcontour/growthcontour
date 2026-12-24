"use strict";

/**
 * Модуль "Облік: пакет України" (accountingUA).
 *
 * Пакет країни для облікового ядра (accounting.json, docs/accounting-pack-sdk.md):
 *   charts/ua-291.json        — план рахунків за Наказом Мінфіну № 291 (класи 0–9, субрахунки, виміри)
 *   rules/ua-291.json         — правила проведення: продаж, повернення, гроші, склад, ОЗ і НМА
 *   data/params.json          — мінімальна зарплата, прожитковий мінімум, ставки ПДВ / ПДФО / ВЗ / ЄСВ / ЄП, ліміти груп
 *   data/taxes.json           — ПДВ: ставки 20 / 14 / 7 / 0, звільнення, не об'єкт; групи і правила визначення
 *   accounting.js             — хуки: контрольні суми ЄДРПОУ, РНОКПП, ІПН платника ПДВ
 *   tests/ua-291.json         — золоті сценарії правил
 * Встановлення даних — сторінка "Пакети країн"; план рахунків — сторінка "План рахунків" (шаблон ua_291);
 * правила — "Типові правила" на сторінці "Правила проведення".
 *
 * Сторінка модуля /modules/accountingUA/ (право accounting.packs): класифікатори (імпорт файлів, пошук) і перевірка номерів.
 * API (/api/module/accountingUA/): classifiers/, classifiers/import/, classifiers/search/, validate/.
 *
 * Сторінка /modules/accountingUA/taxes/ (право accounting.taxes) — етапи UA2 і UA4:
 *   профілі (податковий режим з датами), книга доходів ФОП, ліміти груп, податки кварталів, календар строків;
 *   ПДВ: ПН / РК з першої події, реєстр вихідних і вхідних, XML для ДПС, квитанції, перевірки, контроль, таблиця даних платника.
 * API: tax/orgs/, fop/*, vat/* (у кожному запиті — id_organization, доступ перевіряється).
 *
 * Сторінка /modules/accountingUA/forms/ (право accounting.taxes) — етап UA5, первинні документи за українськими формами:
 *   ПКО / ВКО з операцій по касах, журнал КО-3, касова книга КО-4, прибуткова накладна, авансовий звіт (наказ № 841).
 *   Друк: /modules/accountingUA/forms/print/?doc=pko|vko|ko3|ko4|receipt|advance&org=…&id=… (ko3 / ko4 — &account=&from=&to=).
 *   Друк зі сторінок ядра (controllers/primary.js, хук displayPrintForms): fa_in|fa_event|fa_card|memo|stock|pay, cash_inv (&id=каса&date=).
 *   API: forms/accounts/, forms/cash/, forms/cash/assign/, forms/cash/save/, forms/cash/get/, forms/receipts/, forms/advances/.
 *   Рахунок, видаткова накладна, акт — Документи замовлень ядра; акт звірки — Взаєморозрахунки ядра.
 *
 * Сторінка /modules/accountingUA/reports/ (право accounting.taxes) — етап UA6, звітність: декларації ПДВ, єдиного податку
 *   3 групи, податку на прибуток з різницями, фінзвітність малого підприємства (1-м, 2-м), XML, квитанції, звірка з Кабінетом.
 *   API: reports/list/, reports/get/, reports/build/, reports/status/, reports/stan/, reports/remove/, reports/export/,
 *        reports/receipts/, reports/receipts/get/, reports/submissions/ (save/, file/) — подання з файлами і квитанціями;
 *        reports/cabinet/ (get/, run/, remove/) — звірки з Кабінетом; reports/letters/ (save/, remove/, file/) — листи ДПС.
 *   Етап A: податкові різниці (reports/diffs/, diffs/mode/, diffs/save/, diffs/remove/, reports/fa/, fa/save/),
 *   податки в обліку (reports/taxes/), контроль ризиків (reports/risks/, risks/note/), друк декларації (/modules/accountingUA/reports/print/).
 *
 * Сторінка /modules/accountingUA/persons/ (право accounting.taxes): виплати фізособам і отримувачі — ще й право hr.payroll;
 *   доходи нерезидентів — юридичних осіб для додатка ПН. API: persons/ (preview/, save/, act/, person/save/, person/remove/), nonres/ (save/, remove/).
 *
 * Сторінка /modules/accountingUA/other-taxes/ (право accounting.taxes): інші податки і збори (об'єкти, обсяги, нарахування) і реєстри до
 *   додатків БД, ТЦ, ЦП декларації з прибутку. API: other/ (save/, terms/remove/, remove/, volumes/, accrue/, cancel/), registers/ (save/, prev/, remove/).
 */
const path = require("path");
const BaseModule = require("../../core/modules/modules");
const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const classifiers = require("./controllers/classifiers");
const validators = require("./controllers/validators");
const db = require("./controllers/db");
const fop = require("./controllers/fop");
const income = require("./controllers/income");
const general = require("./controllers/general");
const vat = require("./controllers/vat");
const vatXml = require("./controllers/xml");
const scope = require("../../controllers/authorization/access-scope");
const forms = require("./controllers/forms");
const reports = require("./controllers/reports");
const profit = require("./controllers/profit");
const uaLedger = require("./controllers/ledger");
const risks = require("./controllers/risks");
const submissions = require("./controllers/submissions");
const uploads = require("./controllers/uploads");
/** Кабінети банків, через які організації користувача можуть підписати й подати звіт */
const channelsOf = async (req) => require("../../controllers/finance/bank-api").reportChannels((await db.orgs(req)).map((o) => o.id));
const cabinet = require("./controllers/cabinet");
const letters = require("./controllers/letters");
const hr = require("./controllers/hr");
const persons = require("./controllers/persons");
const nonres = require("./controllers/nonres");
const otherTaxes = require("./controllers/other-taxes");
const profitRegisters = require("./controllers/profit-registers");
const vatIn = require("./controllers/vatin");
const vatReports = require("./controllers/vat-reports");
const documents = require("../../controllers/documents/documents");
const primary = require("./controllers/primary");
const FORM_TEXT = require("./data/forms-uk.json");

/** Щоденна задача реєструється один раз на процес */
let scheduled = false;
const PERM = "accounting.packs";
const PERM_TAX = "accounting.taxes";

/** Сторінка друку або той самий документ у PDF (?format=pdf) через Chromium сервера */
async function sendPrint(req, res, view, data, name) {
	const file = path.join(__dirname, "views", view);
	if (String((req.query || {}).format) !== "pdf") return res.render(file, data);
	const html = await new Promise((ok, no) => res.render(file, data, (e, h) => (e ? no(e) : ok(h))));
	const buf = await require("../../controllers/documents/pdf").fromHtml(html);
	res.setHeader("Content-Type", "application/pdf");
	res.setHeader("Content-Disposition", `attachment; filename="${name.replace(/[^\w.-]/g, "_")}.pdf"`);
	res.send(buf);
}

class AccountingUAModule extends BaseModule {
	constructor(config) {
		super(config);
		this._registerRoutes();
		this._registerHooks();
		// Крок закриття періоду "Податкові зобов'язання": нарахування з поданих декларацій (controllers/ledger.js)
		require("../../controllers/accounting/closing").registerTaxHook("ua", uaLedger.closingHook);
		// Вхідні ПН / РК: податковий кредит у книзі (vat_in_credit, vat_in_confirm) і рядки "input" податкового регістру
		vatIn.registerProvider();
		// Виплати фізособам і доходи нерезидентів: нарахування й податки
		persons.registerProvider();
		nonres.registerProvider();
		// Земля, нерухомість, транспорт, екологічний, рента, туристичний збір, акциз
		otherTaxes.registerProvider();
		// Зведені ПН за п. 198.5 / 199.1 і річний перерахунок частки (vat_comp)
		require("./controllers/vat199").registerProvider();
		// Файли обміну з банками: iBank 2 UA, 1CClientBankExchange; перевірка реквізитів платіжних інструкцій
		require("./controllers/bankfiles").register();
		// Видані ПН / РК: зобов'язання в книзі (vat_out); щоденне формування чернеток з першої події
		const vatOut = require("./controllers/vatout");
		vatOut.registerProvider();
		if (!scheduled) require("../../core/cluster").schedule("35 4 * * *", () => vatOut.daily().catch((e) => logging.error("[accountingUA vat daily]", e)), { timezone: require("../../core/timezone").TZ });
		// Книги доходів платників єдиного податку і пороги ліміту
		if (!scheduled) require("../../core/cluster").schedule("20 5 * * *", () => require("./controllers/single-tax").daily().catch((e) => logging.error("[accountingUA single tax daily]", e)), { timezone: require("../../core/timezone").TZ });
		scheduled = true;
		// Права на дії і шаблони ролей: маршрути модуля (controllers/authorization/actions.js)
		const A = "/api/module/accountingUA";
		require("../../controllers/authorization/actions").register([
			["POST", `${A}/(vat|reports)/upload/`, "submit"],
			["POST", `${A}/vat/export/`, "submit"],
			["POST", `${A}/vat/status/`, (b) => (["sent", "registered"].includes(String(b.status)) ? "submit" : null)],
			["POST", `${A}/reports/status/`, (b) => (["sent", "accepted"].includes(String(b.status)) ? "submit" : null)],
			["POST", `${A}/reports/submissions/save/`, "submit"],
			["POST", `${A}/reports/export/`, "export"],
			["POST", `${A}/reports/(submissions|letters)/file/`, "export"],
			["POST", `${A}/other/accrue/`, "post"],
			["POST", `${A}/other/cancel/`, "reverse"],
			["GET", "/modules/accountingUA/(forms|reports|hr|fop/general)/print/", "print"],
		]);
		// Картка організації: КОПФГ і КВЕД з класифікаторів пакета; облікова політика: стандарт НП(С)БО
		const orgs = require("../../controllers/organizations/organizations");
		// Поки класифікатор не завантажено, коди не перевіряються (вводяться вручну)
		const lookupOf = (cl) => ({
			search: async (q, limit) => (await classifiers.search(cl, q, limit)).rows,
			byCode: async (code) => ((await classifiers.isLoaded(cl)) ? classifiers.byCode(cl, code) : { code, name: "" }),
		});
		orgs.registerLookup("UA", "legal_form", lookupOf("kopfg"));
		orgs.registerLookup("UA", "activity", lookupOf("kved"));
		// Податкові режими контрагентів (статус з датами в картці клієнта) — ті самі режими, що в профілях організацій
		try {
			const fs = require("fs");
			const names = {};
			const risks = {};
			const badIpn = { en: "Invalid VAT number" };
			for (const f of fs.readdirSync(path.join(__dirname, "locales"))) {
				const lang = f.replace(/\.json$/, "");
				const m = (JSON.parse(fs.readFileSync(path.join(__dirname, "locales", f), "utf8")).modules || {}).accountingUA || {};
				for (const [code, name] of Object.entries(m.regime || {})) (names[code] = names[code] || {})[lang] = name;
				if (m.sc && m.sc.bad_ipn) badIpn[lang] = m.sc.bad_ipn;
				for (const [code, name] of Object.entries(m.rf || {})) (risks[code] = risks[code] || {})[lang] = name;
			}
			const clientAcc = require("../../controllers/clients/accounting");
			clientAcc.registerTaxRegimes("UA", fop.REGIMES.map((code) => ({ code, names: { en: code, ...(names[code] || {}) } })));
			// Ризикові ознаки України: ризиковий платник за критеріями СМКОР, ПН якого зупинялись, анульована реєстрація ПДВ за рішенням
			// Реєстри ПН / РК — у каталозі фонових звітів
			vatReports.register();
			// Вхідні ПН надходжень — у картці замовлення постачальнику і рахунку
			require("../../controllers/purchasing/bills").registerTaxDocs("UA", vatIn.forReceipts);
			clientAcc.registerRiskFlags("UA", ["smkor_risky", "invoices_blocked"].map((code) => ({ code, names: { en: code, ...(risks[code] || {}) } })));
			// Продаж покупцю — платнику ПДВ: з неправильним номером платника податкову накладну не зареєструють
			require("../../controllers/clients/sale-check").registerCheck("UA", async ({ status }) => (status && status.vat_payer && !validators.vatIpn(status.vat_number) ? [{ level: "danger", names: badIpn }] : []));
		} catch (e) {
			logging.error("[accountingUA regimes]", e);
		}
		// Пеня за договорами: не більше подвійної облікової ставки НБУ (Закон № 543/96-ВР)
		require("../../controllers/finance/contract-terms").registerPenaltyLimit("UA", async (date) => {
			const r = await income.pv("UA_NBU_RATE", date);
			return r ? r.times(2) : null;
		});
		// Одиниці виміру: коди КСПОВО (довідник для вибору); коди штуки і послуги, які вже використовують ПН
		const units = require("../../controllers/catalog/products/units");
		units.registerNationalClassifier("UA", lookupOf("kspovo"));
		setImmediate(() => units.ensureNationalCodes("UA", { pcs: { code: "2009", name: "шт" }, service: { code: "2454", name: "послуга" } }).catch((e) => logging.error("[accountingUA units]", e)));
		require("../../controllers/accounting/policies").registerStandard("UA", "ua_npsbo", {
			uk: "НП(С)БО (національні положення (стандарти) бухгалтерського обліку)", en: "Ukrainian national accounting standards (NP(S)BO)", de: "Ukrainische nationale Rechnungslegungsstandards (NP(S)BO)",
			es: "Normas contables nacionales de Ucrania (NP(S)BO)", fr: "Normes comptables nationales ukrainiennes (NP(S)BO)", it: "Principi contabili nazionali ucraini (NP(S)BO)", pl: "Ukraińskie krajowe standardy rachunkowości (NP(S)BO)",
			nl: "Oekraïense nationale verslaggevingsstandaarden (NP(S)BO)", pt: "Normas contabilísticas nacionais da Ucrânia (NP(S)BO)", ja: "ウクライナ国家会計基準（NP(S)BO）", ko: "우크라이나 국가 회계기준(NP(S)BO)", zh: "乌克兰国家会计准则（NP(S)BO）",
		});
	}

	/** Українські форми на сторінках ядра: посилання на друк і поля платежу до бюджету */
	_registerHooks() {
		const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
		const FORMS = {
			payment_order: [{ doc: "pay", label: "pay" }],
			asset: [{ doc: "fa_in", label: "fa_in" }, { doc: "fa_card", label: "fa_card" }],
			asset_event: [{ doc: "fa_event", label: "act", types: "improvement,revaluation,impairment,transfer,disposal,conservation,reactivation" }],
			journal_entry: [{ doc: "memo", label: "memo" }],
			stock_document: [{ doc: "stock", label: "form", types: "writeoff,transfer,inventory,revaluation,issue,processing" }],
		};
		this.registerHook("displayPrintForms", (p) => {
			if (!p || !FORMS[p.entity] || !p.can || !p.can(primary.PERMS[FORMS[p.entity][0].doc], "view")) return null;
			return FORMS[p.entity].map((f) => `<span data-url="/modules/accountingUA/forms/print/?doc=${f.doc}&amp;org={org}&amp;id={id}" data-types="${f.types || ""}">${esc(p.i18n.__("modules.accountingUA.pf." + f.label))}</span>`).join("");
		});
		this.registerHook("displayPaymentOrderFields", (p) => {
			if (!p || !p.i18n) return null;
			const t = (k) => esc(p.i18n.__("modules.accountingUA.pay." + k));
			return `<div class="col-md-4 d-none" data-kinds="tax"><label class="form-label small mb-1" for="ua-tax-code">${t("tax_code")}</label><input class="form-control form-control-sm rounded-0" id="ua-tax-code" data-meta="tax_code" data-default="101" maxlength="3" inputmode="numeric" list="ua-tax-codes" /><datalist id="ua-tax-codes"><option value="101">${t("c101")}</option><option value="121">${t("c121")}</option></datalist></div>
<div class="col-md-4"><label class="form-label small mb-1" for="ua-actual-code">${t("actual_code")}</label><input class="form-control form-control-sm rounded-0" id="ua-actual-code" data-meta="actual_code" maxlength="10" /></div>
<div class="col-md-4"><label class="form-label small mb-1" for="ua-actual-name">${t("actual_name")}</label><input class="form-control form-control-sm rounded-0" id="ua-actual-name" data-meta="actual_name" maxlength="140" /></div>`;
		});
	}

	_registerRoutes() {
		const can = (req, action) => auth.hasPermission(req, PERM, action);
		const need = (action) => (req, res, next) => (can(req, action) ? next() : res.status(403).json({ ok: false, error: req.__("modules.accountingUA.e.forbidden") }));
		const json = (fn) => async (req, res) => {
			try {
				res.json({ ok: true, ...(await fn(req)) });
			} catch (e) {
				if (!e.status) logging.error("[accountingUA]", e);
				res.status(e.status || 500).json({ ok: false, error: req.__(e.status ? e.message : "modules.accountingUA.e.server", e.vars || {}) });
			}
		};
		const authed = [auth.isAuthenticated];

		this.registerRoute({
			method: "GET",
			path: "/",
			page: true,
			middlewares: authed,
			handler: async (req, res) => {
				if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("modules.accountingUA.e.forbidden"), error: { status: 403 } });
				res.render(path.join(__dirname, "views", "admin.ejs"), {
					i18n: req,
					user: req.user,
					header: { navbar: "modules", subnavbar: "accountingUA" },
					perm: { edit: can(req, "edit") },
					classifiers: Object.keys(classifiers.CLASSIFIERS),
				});
			},
		});
		this.registerRoute({ method: "POST", path: "/classifiers/", middlewares: [...authed, need("view")], handler: json(async () => ({ rows: await classifiers.list() })) });
		this.registerRoute({
			method: "POST",
			path: "/classifiers/import/",
			middlewares: [...authed, need("edit")],
			handler: json((req) => classifiers.importChunk(req.body || {}, Number(req.user.userId || req.user.id) || null)),
		});
		this.registerRoute({ method: "POST", path: "/classifiers/search/", middlewares: [...authed, need("view")], handler: json((req) => classifiers.search(String((req.body || {}).classifier || ""), (req.body || {}).q)) });
		this.registerRoute({
			method: "POST",
			path: "/validate/",
			middlewares: [...authed, need("view")],
			handler: json(async (req) => {
				const b = req.body || {};
				const value = String(b.value || "").replace(/[\s\-./]/g, "");
				const fn = { edrpou: validators.edrpou, rnokpp: validators.rnokpp, vat_ipn: validators.vatIpn }[b.type];
				if (!fn) throw Object.assign(new Error("modules.accountingUA.e.type"), { status: 400 });
				return { valid: fn(value), value };
			}),
		});
		this._registerTaxRoutes(json, authed);
	}

	/* ═══ UA2 (профілі, ФОП) і UA4 (ПДВ) ═══ */
	_registerTaxRoutes(json, authed) {
		const can = (req, action) => auth.hasPermission(req, PERM_TAX, action);
		const need = (action) => (req, res, next) => (can(req, action) ? next() : res.status(403).json({ ok: false, error: req.__("modules.accountingUA.e.forbidden") }));
		this.registerRoute({
			method: "GET",
			path: "/taxes/",
			page: true,
			middlewares: authed,
			handler: async (req, res) => {
				if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("modules.accountingUA.e.forbidden"), error: { status: 403 } });
				res.render(path.join(__dirname, "views", "taxes.ejs"), {
					i18n: req,
					user: req.user,
					header: { navbar: "modules", subnavbar: "accountingUA" },
					perm: { edit: can(req, "edit") },
					regimes: fop.REGIMES,
					pdf: require("../../controllers/documents/pdf").available(),
					expense: { categories: general.CATEGORIES, excluded: general.EXCLUDED },
					income: { types: income.TYPES, rates: income.RATES, excluded: income.EXCLUDED },
					statuses: vat.STATUSES,
					channels: await channelsOf(req),
					orgs: await db.orgs(req),
				});
			},
		});
		// Маршрут з організацією: доступ до неї перевіряється, обробник отримує (org, body, req)
		const route = (sub, action, fn) =>
			this.registerRoute({
				method: "POST",
				path: `/${sub}/`,
				middlewares: [...authed, need(action)],
				handler: json(async (req) => {
					const b = req.body || {};
					const org = await db.orgFor(req, b.id_organization);
					return fn(org, b, req);
				}),
			});
		this.registerRoute({ method: "POST", path: "/tax/orgs/", middlewares: [...authed, need("view")], handler: json(async (req) => ({ rows: await db.orgs(req) })) });
		const year = (b) => {
			const y = parseInt(b.year, 10);
			if (!(y >= 2000 && y <= 2100)) throw Object.assign(new Error("modules.accountingUA.e.date"), { status: 400 });
			return y;
		};
		route("fop/profiles", "view", async (org) => ({ rows: await fop.profiles(org.id) }));
		route("fop/profiles/save", "edit", (org, b) => fop.saveProfile(org.id, b));
		route("fop/profiles/remove", "edit", (org, b) => fop.removeProfile(org.id, b.id));
		route("fop/book", "view", (org, b) => income.book(org, year(b)));
		route("fop/general", "view", (org, b) => general.book(org, year(b)));
		// Доходи оновлюються разом з витратами: собівартість визнається за оплатами
		route("fop/general/rebuild", "edit", async (org, b) => (await income.rebuild(org, year(b)), general.rebuild(org, year(b))));
		route("fop/general/save", "edit", (org, b) => general.save(org, b));
		route("fop/general/remove", "edit", (org, b) => general.remove(org, b.id));
		this.registerRoute({
			method: "GET",
			path: "/fop/general/print/",
			page: true,
			middlewares: authed,
			handler: async (req, res) => {
				try {
					if (!can(req, "view")) throw Object.assign(new Error("modules.accountingUA.e.forbidden"), { status: 403 });
					const org = await db.orgFor(req, (req.query || {}).org);
					await sendPrint(req, res, "general-print.ejs", { org, x: await general.printData(org, year(req.query || {})), L: FORM_TEXT }, `book-261-${year(req.query || {})}`);
				} catch (e) {
					if (!e.status) logging.error("[accountingUA general print]", e);
					res.status(e.status || 500).render("pages/error/404", { message: req.__(e.status ? e.message : "modules.accountingUA.e.server"), error: { status: e.status || 500 } });
				}
			},
		});
		route("fop/book/rebuild", "edit", (org, b) => income.rebuild(org, year(b)));
		route("fop/book/save", "edit", (org, b) => income.save(org, b));
		route("fop/book/remove", "edit", (org, b) => income.remove(org, b.id));
		route("vat/build", "edit", (org, b) => vat.build(org.id, b.from, b.to));
		route("vat/create", "edit", (org, b) => vat.create(org.id, b));
		route("vat/reconcile", "view", (org, b) => require("./controllers/vatout").reconcile(org, b.month));
		route("vat/list", "view", (org, b) => vat.list(org.id, b));
		route("vat/get", "view", async (org, b) => ({ item: await vat.get(org.id, b.id) }));
		route("vat/save", "edit", (org, b) => vat.save(org.id, b.id, b));
		route("vat/status", "edit", (org, b) => vat.setStatus(org.id, b.id, b));
		route("vat/remove", "edit", (org, b) => vat.remove(org.id, b.id));
		route("vat/export", "edit", (org, b) => vatXml.exportXml(org, b.ids, b));
		// Кабінет банку: підписує і подає людина
		const say = (req) => (e) => req.__(e.status ? e.message : "modules.accountingUA.e.server", e.vars || {});
		route("vat/upload", "edit", (org, b, req) => uploads.invoices(req, org, b, say(req)));
		route("vat/import", "edit", async (org, b) => {
			const r = await vatXml.importIncoming(org, b.files);
			r.posted = await vatIn.afterImport(org.id, r.source_ids);
			delete r.source_ids;
			return r;
		});
		route("vat/sea/get", "view", (org, b) => require("./controllers/vatsea").state(org.id, b.date));
		route("vat/sea/save", "edit", (org, b, req) => require("./controllers/vatsea").saveEntry(org.id, b, req && req.user ? req.user.id : null));
		route("vat/sea/remove", "edit", (org, b) => require("./controllers/vatsea").removeEntry(org.id, b.id, b.state_date));
		route("vat/199/get", "view", (org, b) => require("./controllers/vat199").state(org.id, b.month));
		route("vat/199/build", "edit", (org, b) => require("./controllers/vat199").build(org.id, b.month));
		route("vat/199/recalc", "edit", (org, b) => require("./controllers/vat199").recalc(org.id, b.year));
		route("vat/199/year", "edit", (org, b, req) => require("./controllers/vat199").saveYear(org.id, b, req && req.user ? Number(req.user.userId || req.user.id) || null : null));
		route("vat/block/get", "view", (org, b) => require("./controllers/vatblock").get(org.id, b.id));
		route("vat/block/save", "edit", (org, b, req) => require("./controllers/vatblock").save(org.id, b.id, b, req && req.user ? req.user.id : null));
		route("vat/in/candidates", "view", (org, b) => vatIn.candidates(org.id, b.id));
		route("vat/in/link", "edit", (org, b) => vatIn.link(org.id, b.id, b.id_stock_doc ? Number(b.id_stock_doc) : null));
		route("vat/in/usage", "edit", (org, b) => vatIn.setUsage(org.id, b.id, b));
		route("vat/in/match", "edit", (org, b) => vatIn.match(org.id, b.from, b.to));
		route("vat/receipts", "edit", (org, b, req) => vatXml.importReceipts(req, org, b.files));
		route("vat/checks", "view", (org, b) => vat.checks(org.id, b.from, b.to));
		route("vat/control", "view", (org, b) => vat.control(org.id, b.month));
		route("vat/tdp", "view", (org) => vat.tdp(org.id));
		route("vat/tdp/save", "edit", (org, b) => vat.saveTdp(org.id, b));
		route("vat/tdp/remove", "edit", (org, b) => vat.removeTdp(org.id, b.id));
		this._registerFormRoutes(json, authed, route, can);
		this._registerReportRoutes(authed, route, can);
	}

	/* ═══ UA6 (звітність) ═══ */
	_registerReportRoutes(authed, route, can) {
		const reportYear = (b) => {
			const y = parseInt(b.year, 10);
			if (!(y >= 2000 && y <= 2100)) throw Object.assign(new Error("modules.accountingUA.e.date"), { status: 400 });
			return y;
		};
		this.registerRoute({
			method: "GET",
			path: "/reports/",
			page: true,
			middlewares: authed,
			handler: async (req, res) => {
				if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("modules.accountingUA.e.forbidden"), error: { status: 403 } });
				res.render(path.join(__dirname, "views", "reports.ejs"), {
					i18n: req,
					user: req.user,
					header: { navbar: "modules", subnavbar: "accountingUA" },
					perm: { edit: can(req, "edit") },
					orgs: await db.orgs(req),
					channels: await channelsOf(req),
					defs: reports.defs(),
					diff_rows: profit.ROWS.map((r) => ({ code: r.code, dir: r.dir, name: r.name, article: r.article, calc: r.calc || "" })),
					pdf: require("../../controllers/documents/pdf").available(),
				});
			},
		});
		route("reports/list", "view", (org, b) => reports.list(org.id, b));
		route("reports/get", "view", async (org, b, req) => ({ item: await reports.reveal(req, await reports.get(org.id, b.id)) }));
		route("reports/build", "edit", async (org, b, req) => ({ item: await reports.reveal(req, await reports.build(req, org, b)) }));
		route("reports/status", "edit", async (org, b, req) => ({ item: await reports.reveal(req, await reports.setStatus(org.id, b)) }));
		route("reports/stan", "edit", async (org, b, req) => ({ item: await reports.reveal(req, await reports.setStan(req, org, b)) }));
		route("reports/remove", "edit", (org, b) => reports.remove(org.id, b.id));
		route("reports/export", "view", (org, b, req) => reports.exportXml(req, org, b.id, { sti: b.sti, signer: b.signer, signer_code: b.signer_code }));
		route("reports/upload", "edit", (org, b, req) => uploads.report(req, org, b));
		route("reports/receipts", "edit", (org, b, req) => submissions.importReceipts(req, org, b.files));
		route("reports/receipts/get", "view", (org, b) => submissions.receiptText(org.id, b.id));
		route("reports/submissions", "view", (org, b) => submissions.list(org.id, b.id_report));
		route("reports/submissions/save", "edit", (org, b) => submissions.save(org.id, b));
		route("reports/submissions/file", "view", (org, b, req) => submissions.file(req, org.id, b.id));
		route("reports/cabinet", "view", (org, b) => cabinet.log(org.id, b.year));
		route("reports/cabinet/get", "view", (org, b) => cabinet.get(org.id, b.id));
		route("reports/cabinet/run", "edit", (org, b, req) => cabinet.run(req, org, b));
		route("reports/cabinet/remove", "edit", (org, b) => cabinet.remove(org.id, b.id));
		route("reports/letters", "view", (org, b) => letters.list(org.id, b.year));
		route("reports/letters/save", "edit", (org, b, req) => letters.save(req, org.id, b));
		route("reports/letters/remove", "edit", (org, b) => letters.remove(org.id, b));
		route("reports/letters/file", "view", (org, b) => letters.file(org.id, b.id));
		route("reports/diffs", "view", (org, b, req) => {
			const p = reports.periodOf(reports.defOf("profit"), b.year, 0);
			const q = Number(b.n) || 0;
			return profit.diffs(org, b.year, b.n, () => reports.ledgerResult(req, org, q ? reports.periodOf(reports.defOf("profit_q"), b.year, q) : p));
		});
		route("reports/diffs/calc", "view", (org, b, req) => profit.calc(req, org, b));
		route("reports/parties/search", "view", (org, b) => profit.searchParties(org, b));
		route("reports/parties/save", "edit", (org, b) => profit.saveParty(org, b));
		route("reports/parties/remove", "edit", (org, b) => profit.removeParty(org, b.id));
		route("reports/diffs/mode", "edit", (org, b) => profit.saveMode(org, b));
		route("reports/diffs/save", "edit", (org, b, req) => profit.saveManual(org, b, req.user && req.user.userId));
		route("reports/diffs/remove", "edit", (org, b) => profit.removeManual(org, b));
		route("reports/fa", "view", (org, b) => profit.faCards(org, b.year));
		route("reports/fa/save", "edit", (org, b) => profit.saveFaCard(org, b));
		this.registerRoute({
			method: "GET",
			path: "/hr/print/",
			page: true,
			middlewares: authed,
			handler: async (req, res) => {
				try {
					const q = req.query || {};
					// Штатний розпис містить оклади
					if (!auth.hasPermission(req, q.doc === "staffing" ? "hr.private" : "hr.employees", "view")) throw Object.assign(new Error("modules.accountingUA.e.forbidden"), { status: 403 });
					const org = await db.orgFor(req, q.org);
					res.render(path.join(__dirname, "views", "primary.ejs"), { ...(await hr.print(req, org, q, forms.orgDetails)), L: FORM_TEXT, P: primary.L });
				} catch (e) {
					if (!e.status) logging.error("[accountingUA hr print]", e);
					res.status(e.status || 500).render("pages/error/404", { message: req.__(e.status ? e.message : "modules.accountingUA.e.server", e.vars || {}), error: { status: e.status || 500 } });
				}
			},
		});
		this.registerRoute({
			method: "POST",
			path: "/hr/notice/",
			middlewares: [...authed, (req, res, next) => (auth.hasPermission(req, "hr.private", "view") ? next() : res.status(403).json({ ok: false, error: req.__("modules.accountingUA.e.forbidden") }))],
			handler: json(async (req) => hr.notice(req, await db.orgFor(req, (req.body || {}).id_organization), req.body || {})),
		});
		// Виплати фізособам: суми й податкові номери людей
		const hrDb = require("../../controllers/hr/db");
		const audit = require("../../controllers/common/audit");
		const pay = (sub, action, fn, log) =>
			route(sub, action, async (org, b, req) => {
				if (!hrDb.can(req, action, hrDb.PAYROLL)) throw Object.assign(new Error("modules.accountingUA.e.payroll_right"), { status: 403 });
				const r = await fn(org, b, req);
				if (log) audit.log(req, { action: log, module: "accountingUA", entity: "person_income", id_entity: Number(b.id) || null, count: 1 });
				return r;
			});
		pay("persons", "view", (org, b) => persons.list(org, reportYear(b)), "view");
		pay("persons/preview", "view", (org, b) => persons.preview(org, b));
		pay("persons/save", "edit", (org, b, req) => persons.save(req, org, b), "save");
		pay("persons/act", "edit", (org, b, req) => persons.act(req, org, b), "update");
		pay("persons/person/save", "edit", (org, b) => persons.savePerson(org, b), "save");
		pay("persons/person/remove", "edit", (org, b) => persons.removePerson(org, b.id), "delete");
		route("nonres", "view", (org, b) => nonres.list(org, reportYear(b)));
		route("nonres/save", "edit", (org, b, req) => nonres.save(req, org, b));
		route("nonres/remove", "edit", (org, b, req) => nonres.remove(req, org, b.id));
		route("other", "view", (org, b) => otherTaxes.list(org, reportYear(b)));
		route("other/save", "edit", (org, b) => otherTaxes.saveObject(org, b, reportYear(b)));
		route("other/terms/remove", "edit", (org, b) => otherTaxes.removeTerms(org, b, reportYear(b)));
		route("other/remove", "edit", (org, b) => otherTaxes.removeObject(org, b.id, reportYear(b)));
		route("other/volumes", "edit", (org, b) => otherTaxes.saveVolumes(org, b, reportYear(b)));
		route("other/accrue", "edit", (org, b, req) => otherTaxes.accrue(req, org, b, reportYear(b)));
		route("other/cancel", "edit", (org, b, req) => otherTaxes.cancel(req, org, b.id, reportYear(b)));
		route("registers", "view", (org, b) => profitRegisters.list(org, reportYear(b)));
		route("registers/save", "edit", (org, b, req) => profitRegisters.save(req, org, b));
		route("registers/prev", "edit", (org, b, req) => profitRegisters.savePrev(req, org, b, reportYear(b)));
		route("registers/remove", "edit", (org, b) => profitRegisters.remove(org, b.id, reportYear(b)));
		this.registerRoute({
			method: "GET",
			path: "/other-taxes/",
			page: true,
			middlewares: authed,
			handler: async (req, res) => {
				if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("modules.accountingUA.e.forbidden"), error: { status: 403 } });
				res.render(path.join(__dirname, "views", "other-taxes.ejs"), {
					i18n: req, user: req.user, header: { navbar: "modules", subnavbar: "accountingUA" }, orgs: await db.orgs(req), kinds: otherTaxes.KINDS, costs: otherTaxes.COSTS,
					registers: Object.fromEntries(Object.entries(profitRegisters.KINDS).map(([k, x]) => [k, x.fields.map(({ re, ...f }) => f)])), securities: profitRegisters.SECURITIES.map((s) => ({ code: s.code, name: s.name })), perm: { edit: can(req, "edit") },
				});
			},
		});
		this.registerRoute({
			method: "GET",
			path: "/persons/",
			page: true,
			middlewares: authed,
			handler: async (req, res) => {
				if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("modules.accountingUA.e.forbidden"), error: { status: 403 } });
				res.render(path.join(__dirname, "views", "persons.ejs"), {
					i18n: req, user: req.user, header: { navbar: "modules", subnavbar: "accountingUA" }, orgs: await db.orgs(req), kinds: persons.KINDS, costs: persons.COSTS, nr_rows: nonres.ROWS,
					perm: { edit: can(req, "edit"), payroll: hrDb.can(req, "view", hrDb.PAYROLL), payroll_edit: can(req, "edit") && hrDb.can(req, "edit", hrDb.PAYROLL) },
				});
			},
		});
		route("reports/taxes", "view", (org, b) => uaLedger.taxesReport(org, b.year));
		route("reports/risks", "view", (org, b) => risks.check(org, b.year));
		route("reports/risks/note", "edit", (org, b, req) => risks.saveNote(req, org, b));
		this.registerRoute({
			method: "GET",
			path: "/reports/print/",
			page: true,
			middlewares: authed,
			handler: async (req, res) => {
				try {
					if (!can(req, "view")) throw Object.assign(new Error("modules.accountingUA.e.forbidden"), { status: 403 });
					const org = await db.orgFor(req, (req.query || {}).org);
					const x = await reports.reveal(req, await reports.get(org.id, (req.query || {}).id));
					await sendPrint(req, res, "report-print.ejs", { x, org, name: req.__("modules.accountingUA.rp.c_" + x.code), L: FORM_TEXT, t: (k, v) => req.__("modules.accountingUA." + k, v || {}) }, `${x.form ? x.form.split(",")[0] : x.code}-${x.year}${x.n ? `-${x.n}` : ""}`);
				} catch (e) {
					if (!e.status) logging.error("[accountingUA report print]", e);
					res.status(e.status || 500).render("pages/error/404", { message: req.__(e.status ? e.message : "modules.accountingUA.e.server"), error: { status: e.status || 500 } });
				}
			},
		});
	}

	/* ═══ UA5 (первинні документи) ═══ */
	_registerFormRoutes(json, authed, route, can) {
		this.registerRoute({
			method: "GET",
			path: "/forms/",
			page: true,
			middlewares: authed,
			handler: async (req, res) => {
				if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("modules.accountingUA.e.forbidden"), error: { status: 403 } });
				res.render(path.join(__dirname, "views", "forms.ejs"), {
					i18n: req,
					user: req.user,
					header: { navbar: "modules", subnavbar: "accountingUA" },
					perm: { edit: can(req, "edit") },
					orgs: await db.orgs(req),
				});
			},
		});
		this.registerRoute({
			method: "GET",
			path: "/forms/print/",
			page: true,
			middlewares: authed,
			handler: async (req, res) => {
				try {
					const q = req.query || {};
					const kind = String(q.doc || "");
					// Документ розділу ядра друкує той, хто бачить цей розділ; решту — право "Податки"
					if (!auth.hasPermission(req, primary.PERMS[kind] || PERM_TAX, "view")) throw Object.assign(new Error("modules.accountingUA.e.forbidden"), { status: 403 });
					const org = await db.orgFor(req, q.org);
					if (kind === "cash_inv") scope.assert(req, "accounts", q.id || q.account);
					if (primary.KINDS.includes(kind)) {
						const r = await primary.build(kind, org, q, req, (v, cur) => documents.amountInWords(v, cur || "UAH", "uk"), forms.orgDetails);
						return res.render(path.join(__dirname, "views", "primary.ejs"), { ...r, L: FORM_TEXT, P: primary.L });
					}
					let doc;
					if (kind === "pko" || kind === "vko") doc = await forms.cashDoc(org.id, q.id, scope.allowed(req, "accounts"));
					else if (kind === "ko3" || kind === "ko4") scope.assert(req, "accounts", q.account), (doc = await forms.cashBook(org.id, { from: q.from, to: q.to, id_account: q.account }));
					else if (kind === "receipt") doc = await forms.receiptDoc(org.id, q.id);
					else if (kind === "advance") doc = await forms.advanceDoc(org.id, q.id);
					else throw Object.assign(new Error("modules.accountingUA.e.not_found"), { status: 404 });
					if ((kind === "pko" || kind === "vko") && doc.kind !== kind) throw Object.assign(new Error("modules.accountingUA.e.not_found"), { status: 404 });
					const words = (v, cur) => documents.amountInWords(v, cur || "UAH", "uk");
					res.render(path.join(__dirname, "views", "print.ejs"), { kind, doc, org: await forms.orgDetails(org, doc.date || (kind === "ko3" || kind === "ko4" ? q.to : null)), L: FORM_TEXT, words });
				} catch (e) {
					if (!e.status) logging.error("[accountingUA print]", e);
					res.status(e.status || 500).render("pages/error/404", { message: req.__(e.status ? e.message : "modules.accountingUA.e.server"), error: { status: e.status || 500 } });
				}
			},
		});
		route("forms/accounts", "view", async (org, b, req) => ({ rows: scope.filter(req, "accounts", await forms.cashAccounts(org.id)) }));
		route("forms/cash", "view", (org, b, req) => forms.cashList(org.id, b, scope.allowed(req, "accounts")));
		route("forms/cash/assign", "edit", (org, b, req) => forms.cashAssign(org.id, b, scope.allowed(req, "accounts")));
		route("forms/cash/get", "view", async (org, b, req) => ({ item: await forms.cashDoc(org.id, b.id, scope.allowed(req, "accounts")) }));
		route("forms/cash/save", "edit", async (org, b, req) => (await forms.cashDoc(org.id, b.id, scope.allowed(req, "accounts")), forms.cashSave(org.id, b)));
		route("forms/receipts", "view", (org, b) => forms.receipts(org.id, b));
		route("forms/advances", "view", (org, b) => forms.advances(org.id, b));
	}
}

module.exports = AccountingUAModule;
