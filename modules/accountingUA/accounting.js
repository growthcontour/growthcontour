"use strict";

/**
 * Хуки пакета України (accounting.json → hooks): перевірка контрольних сум номерів.
 *   edrpou — код ЄДРПОУ (8 цифр), ipn — РНОКПП (10 цифр), vat_ua — індивідуальний податковий номер платника ПДВ (12 цифр).
 * Набори відомостей за планом 291 (звіт "Відомість") і залежність облікових змін: податкові звіти, сформовані за періоди,
 * які зачіпає зміна "заднім числом"; рахунки управлінських звітів.
 * Коди — типи з довідника "Типи ідентифікаторів" (системні типи ядра). Алгоритми — controllers/validators.js модуля.
 */
const v = require("./controllers/validators");

module.exports = (sdk) => {
	// Податковий календар: строки, суми, сплата, пеня і штраф
	require("./controllers/taxcal").register(sdk);
	// Початкові залишки: рахунки за видом каси / рахунку (у гривні, у валюті), розрахунків, запасів і зносу
	sdk.opening.registerAccounts("ua_291", {
		money: { cash: ["301", "302"], bank: ["311", "312"], payment_system: ["333", "334"], other: ["301", "302"], imprest: ["372", "372"] },
		client: ["361", "362"], supplier: ["631", "632"], stock: "281", transit: "", depreciation: { tangible: "131", intangible: "133", low_value: "132" }, off: "00",
	});
	// Імпорт з BAS, 1С, M.E.Doc: назви колонок і валют
	sdk.import.register({
		columns: {
			parties: { tax_code: ["ЄДРПОУ", "ЕДРПОУ", "РНОКПП", "ДРФО"], vat_number: ["ІПН", "ИНН"], bank_name: ["МФО"] },
			contracts: { party_tax: ["ЄДРПОУ", "ЕДРПОУ", "РНОКПП"] },
			items: { hs_code: ["УКТЗЕД", "УКТ ЗЕД", "УКТВЭД"], product_code: ["ДКПП"] },
			employees: { tax_id: ["РНОКПП", "ДРФО", "ІПН", "ИНН"] },
		},
		currencies: { грн: "UAH", "980": "UAH", "840": "USD", "978": "EUR", "985": "PLN", "826": "GBP" },
	});
	// Майстер початку роботи: податковий профіль і типові рахунки закриття місяця
	sdk.start.registerClosing("ua_291", { account_fx_gain: "714", account_fx_loss: "945", account_result: "791", account_retained: "441", account_reserve: "38", account_reserve_expense: "944", account_stock_diff: "949" });
	sdk.start.registerSteps("UA", async (org) => [
		{ code: "ua_tax", status: (await require("./controllers/fop").profileAt(org.id, require("./controllers/db").today())) ? "done" : "todo", name: "modules.accountingUA.start.tax", hint: "modules.accountingUA.start.tax_hint", url: "/modules/accountingUA/taxes/", page: "accounting.taxes" },
	]);
	// Меню "Фінанси"
	sdk.menu.register({
		name: "modules.accountingUA.title",
		links: [["taxes", "tx.title"], ["reports", "rp.title"], ["forms", "fm.title"], ["persons", "pi.title"], ["other-taxes", "ot.title"]].map(([page, key]) => [`/modules/accountingUA/${page}/`, `modules.accountingUA.${key}`, "accounting.taxes"]),
	});
	// Робочий стіл: ризики поточного року; те, що стіл показує сам (проведення, чернетки, строки сплати), і переглянуте — без повтору
	const OWN = ["docs_unposted", "journal_drafts", "tax_overdue"];
	sdk.desk.registerSignals("UA", async (org) => {
		const { orgFor, today } = require("./controllers/db");
		const { rows } = await require("./controllers/risks").check(await orgFor({ user: { organizations: null } }, org.id), today().slice(0, 4));
		return rows.filter((r) => !r.note && r.level !== "info" && !OWN.includes(r.code)).map((r) => ({ level: r.level, key: `modules.accountingUA.rk.c.${r.code}`, vars: r.vars, url: r.link || "/modules/accountingUA/reports/" }));
	});
	// Автоматизації: податкові накладні і звіти
	require("./controllers/automation").register(sdk);
	// Кадри: табель, відпустки, святкові дні, підстави звільнення
	require("./controllers/hr").register(sdk);
	sdk.identifiers.registerValidator("edrpou", v.edrpou);
	sdk.identifiers.registerValidator("ipn", v.rnokpp);
	sdk.identifiers.registerValidator("vat_ua", v.vatIpn);
	// Рахунки запасів, собівартості й доходу за типом номенклатури (Інструкція № 291); групи обліку номенклатури мають перевагу
	const other = (stock) => ({ stock, cogs: "943", revenue: "712" });
	sdk.itemAccounts.registerDefaults("ua_291", {
		goods: { stock: "281", cogs: "902", revenue: "702" }, kit: { stock: "281", cogs: "902", revenue: "702" },
		material: other("201"), packaging: other("204"), low_value: other("22"), semi_finished: other("25"),
	});
	// Склади: товари в комісіонера, матеріали в переробника; чужі цінності — поза балансом
	sdk.itemAccounts.registerWarehouses("ua_291", { consignee: { stock: "283" }, processing: { stock: "206" }, tolling: { off: "022" }, custody: { off: "023" }, consigned: { off: "024" } });
	// Рахунки обліку необоротних активів за класами; інвестиційна нерухомість має власний рахунок зносу
	sdk.assets.registerAccounts("ua_291", {
		kinds: {
			tangible: ["100", "101", "102", "103", "104", "105", "106", "107", "108", "109", "111", "113", "114", "115", "116", "117"],
			intangible: ["121", "122", "123", "124", "125", "127"],
			low_value: ["112"],
		},
		defaults: { tangible: "104", intangible: "127", low_value: "112" },
		depreciation: { 100: "135", 111: "132", 113: "132", 115: "132", 116: "132", 117: "132" },
	});
	const names = (uk, en) => ({ uk, en });
	// Розподіл загальновиробничих витрат на собівартість і закриття собівартості послуг (НП(С)БО 16)
	sdk.allocations.registerTemplates("ua_291", [
		{ names: names("Загальновиробничі витрати на об'єкти", "Production overheads to cost objects"), kind: "distribute", source_accounts: "91", target_account: "23", base: "turnover", base_accounts: "23", base_side: "debit" },
		{ names: names("Собівартість завершених робіт і послуг", "Cost of completed works and services"), kind: "close", source_accounts: "23", target_account: "903", only_done: true },
	]);
	sdk.reports.registerPresets("ua_291", [
		{ code: "clients", names: names("Розрахунки з покупцями", "Settlements with customers"), group: ["client", "contract"], accounts: "36,681" },
		{ code: "suppliers", names: names("Розрахунки з постачальниками", "Settlements with suppliers"), group: ["supplier", "contract"], accounts: "63,371,685" },
		{ code: "contracts", names: names("Розрахунки за договорами", "Settlements by contract"), group: ["contract"] },
		{ code: "stock", names: names("Запаси за складами", "Inventory by warehouse"), group: ["warehouse", "product"], accounts: "20,22,25,26,27,28" },
		{ code: "assets", names: names("Необоротні активи за підрозділами", "Non-current assets by department"), group: ["department"], accounts: "10,11,13" },
		{ code: "payroll", names: names("Розрахунки з персоналом", "Payroll settlements"), group: ["employee"], accounts: "66" },
		{ code: "imprest", names: names("Підзвітні особи", "Accountable persons"), group: ["employee"], accounts: "372", currency: true },
		{ code: "money", names: names("Грошові кошти", "Cash and bank"), group: ["money_account"], accounts: "30,31,33", currency: true },
		{ code: "taxes", names: names("Розрахунки за податками", "Taxes"), group: [], accounts: "64,65" },
		{ code: "currency", names: names("Валютні операції", "Foreign currency operations"), group: [], accounts: "302,312,314,316,332,334,362,371,372,632,681,685", currency: true },
		{ code: "reserves", names: names("Резерви й забезпечення", "Reserves and provisions"), group: [], accounts: "38,47" },
		{ code: "costs", names: names("Витрати за підрозділами і проєктами", "Costs by department and project"), group: ["department", "project"], accounts: "91,92,93,94" },
	]);
	// Управлінські баланс і рух коштів
	sdk.statements.registerManagement({
		chart: "ua_291",
		prefix: "ua",
		balance: {
			money: 'cbd("30,31,33,351")', customers: 'cbd("34,36,681")+cb("38")', stock: 'cb("2,-286")', suppliers_adv: 'cbd("371,63")', taxes_dt: 'cbd("64,65")',
			other_current: 'cbd("37,66,67,68,-371,-681")+cb("35,-351,39,286")', fixed: 'cb("10,11,12,13,15,16")', other_noncurrent: 'cb("14,17,18,19")',
			suppliers: 'cbc("371,63")-cb("62")', customers_adv: 'cbc("34,36,681")', taxes: 'cbc("64,65")', payroll: 'cbc("66")', loans_short: 'cbc("30,31,33,351")-cb("60,61")',
			other_liabilities: 'cbc("37,67,68,-371,-681")-cb("47,69")', loans_long: '-cb("48,5")', capital: '-cb("40,41,42,43,45,46")', retained: '-cb("44")', result: '-cb("7,8,9")',
		},
		flow: {
			cash: "30,31,33,351", customers: "34,36,681,70", suppliers: "371,62,63", payroll: "66", taxes: "64,65", assets: "10,11,12,13,14,15,16,18,19,286,35,-351,731,732,741,971",
			loans: "50,51,52,53,55,60,61", interest: "684,95", owner: "40,41,42,43,44,45,46,67", fx_gain: "714,744", fx_loss: "945,974",
		},
	});
	// Податкові звіти за періоди, що закінчуються на дату зміни або пізніше
	sdk.impact.registerDependency("reports", (idOrg, date) => require("./controllers/reports").dependents(idOrg, date));
};
