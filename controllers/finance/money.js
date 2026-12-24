"use strict";

/**
 * Гроші (етап F3 обліку): рахунки грошей і операції з ними.
 *
 * Рахунок грошей (<prefix>money_accounts) — каса, банківський рахунок, платіжна система (LiqPay, Stripe, PayPal…),
 * гроші в підзвіті в працівника. Належить організації, має одну валюту, початковий залишок.
 *
 * Операція (<prefix>money_operations) — один рух грошей:
 *   receipt  — надходження на рахунок (id_account);
 *   payment  — видача з рахунку;
 *   fee      — комісія / списання банку чи платіжної системи;
 *   transfer — переміщення між рахунками (id_account → id_account_to), у тому числі з обміном валюти (amount_to).
 * Операцію не видаляють, а анулюють (status = void, з причиною), щоб лишався слід.
 * Номер — MO-РРРР-000001 у межах організації (лічильник <prefix>money_sequences, атомарно в транзакції).
 *
 * Оплати й повернення замовлень стають операціями автоматично (syncOrder):
 *   orders_payments зі статусом paid / partially_refunded / refunded → надходження (стаття sales);
 *   orders_refunds → видача (стаття refunds).
 * Договір операції — договір замовлення (якщо не вказано, підставляється основний договір клієнта, F4).
 * Ключ (source + source_ref) не дає задвоїти; зникла в джерелі оплата — операція анулюється.
 * Рахунок: спосіб оплати замовлення → рахунок організації (<prefix>money_accounts_methods), інакше основний рахунок
 * організації у валюті оплати, інакше "не визначено" (id_account = NULL — показується окремо, призначається вручну).
 * Призначений вручну рахунок синхронізація не змінює.
 * Виклик: controllers/orders/inboxProcessor.js (кожне створення / оновлення замовлення), повернення,
 * Telegram-магазин; крон reconcile() — страховка для решти джерел.
 *
 * Статті руху коштів (<prefix>money_cashflow_items) — довідник з групами і видом діяльності (операційна,
 * інвестиційна, фінансова) для звіту про рух коштів. Системні статті створюються на старті.
 *
 * Права: finance.money — операції (view / add / edit / delete = анулювати), finance.accounts — рахунки й статті.
 * Користувач з обмеженням організацій (users_organizations) бачить лише їхні рахунки й операції.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const scope = require("../authorization/access-scope");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	acc: `\`${P}money_accounts\``,
	methods: `\`${P}money_accounts_methods\``,
	items: `\`${P}money_cashflow_items\``,
	seq: `\`${P}money_sequences\``,
	ops: `\`${P}money_operations\``,
	org: `\`${P}organizations\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });

const ACCOUNT_TYPES = ["cash", "bank", "payment_system", "imprest", "other"];
const OP_TYPES = ["receipt", "payment", "transfer", "fee"];
const ACTIVITIES = ["operating", "investing", "financing"];
const CUR_RE = /^[A-Z]{3}$/;
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));

/* ═══ Права: розділ "Фінанси" ═══ */
const PAGES = [
	{ slug: "finance", parent: null, sort: 45, names: { en: "Finance", uk: "Фінанси", de: "Finanzen", es: "Finanzas", fr: "Finances", it: "Finanza", pl: "Finanse", nl: "Financiën", pt: "Finanças", ja: "財務", ko: "재무", zh: "财务" } },
	{ slug: "finance.money", parent: "finance", sort: 1, names: { en: "Money operations", uk: "Операції з грошима", de: "Geldbewegungen", es: "Operaciones de dinero", fr: "Opérations de trésorerie", it: "Movimenti di denaro", pl: "Operacje pieniężne", nl: "Geldbewegingen", pt: "Operações financeiras", ja: "資金取引", ko: "자금 거래", zh: "资金业务" } },
	{ slug: "finance.accounts", parent: "finance", sort: 2, names: { en: "Money accounts and cash flow items", uk: "Рахунки грошей і статті", de: "Geldkonten und Cashflow-Posten", es: "Cuentas de dinero y partidas", fr: "Comptes de trésorerie et postes", it: "Conti e voci di cassa", pl: "Rachunki pieniężne i pozycje", nl: "Geldrekeningen en kasstroomposten", pt: "Contas e rubricas de caixa", ja: "資金口座と資金項目", ko: "자금 계정과 현금흐름 항목", zh: "资金账户与现金流项目" } },
];
let pagesReady = null;
function ensurePages() {
	if (!pagesReady)
		pagesReady = (async () => {
			const PG = `\`${P}users_permissions_pages\``;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			let created = false;
			for (const p of PAGES) {
				let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.slug]);
				if (page) continue;
				let parentId = null;
				if (p.parent) {
					const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.parent]);
					parentId = parent ? parent.id : null;
				}
				await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, ?)`, [p.slug, parentId, p.sort]);
				[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.slug]);
				if (!page) continue;
				for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, p.names[l.iso] || p.names.en]);
				await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
				created = true;
			}
			if (created) {
				try {
					require("../authorization/authorization").invalidatePermissions();
				} catch {}
				logging.info({ module: "money" }, "finance permission pages created");
			}
		})().catch((e) => {
			pagesReady = null;
			throw e;
		});
	return pagesReady;
}

/* ═══ Системні статті руху коштів ═══ */
const SYSTEM_ITEMS = [
	{ code: "sales", direction: "in", activity: "operating", names: { en: "Receipts from customers", uk: "Надходження від покупців", de: "Einnahmen von Kunden", es: "Cobros de clientes", fr: "Encaissements clients", it: "Incassi da clienti", pl: "Wpływy od klientów", nl: "Ontvangsten van klanten", pt: "Recebimentos de clientes", ja: "顧客からの入金", ko: "고객 입금", zh: "客户收款" } },
	{ code: "refunds", direction: "out", activity: "operating", names: { en: "Refunds to customers", uk: "Повернення покупцям", de: "Erstattungen an Kunden", es: "Reembolsos a clientes", fr: "Remboursements clients", it: "Rimborsi ai clienti", pl: "Zwroty dla klientów", nl: "Terugbetalingen aan klanten", pt: "Reembolsos a clientes", ja: "顧客への返金", ko: "고객 환불", zh: "退款给客户" } },
	{ code: "suppliers", direction: "out", activity: "operating", names: { en: "Payments to suppliers", uk: "Оплати постачальникам", de: "Zahlungen an Lieferanten", es: "Pagos a proveedores", fr: "Paiements fournisseurs", it: "Pagamenti ai fornitori", pl: "Płatności dla dostawców", nl: "Betalingen aan leveranciers", pt: "Pagamentos a fornecedores", ja: "仕入先への支払", ko: "공급업체 지급", zh: "支付供应商" } },
	{ code: "salary", direction: "out", activity: "operating", names: { en: "Salaries", uk: "Заробітна плата", de: "Löhne und Gehälter", es: "Salarios", fr: "Salaires", it: "Stipendi", pl: "Wynagrodzenia", nl: "Salarissen", pt: "Salários", ja: "給与", ko: "급여", zh: "工资" } },
	{ code: "taxes", direction: "out", activity: "operating", names: { en: "Taxes and duties", uk: "Податки і збори", de: "Steuern und Abgaben", es: "Impuestos y tasas", fr: "Impôts et taxes", it: "Imposte e tasse", pl: "Podatki i opłaty", nl: "Belastingen en heffingen", pt: "Impostos e taxas", ja: "税金・公課", ko: "세금 및 공과금", zh: "税费" } },
	// Податки окремо (D-A): пакет країни відносить сплату на свої податкові рахунки за кодом статті
	{ code: "tax_vat", direction: "out", activity: "operating", names: { en: "VAT / sales tax", uk: "ПДВ", de: "Umsatzsteuer", es: "IVA", fr: "TVA", it: "IVA", pl: "VAT", nl: "Btw", pt: "IVA", ja: "付加価値税・売上税", ko: "부가가치세", zh: "增值税 / 销售税" } },
	{ code: "tax_income", direction: "out", activity: "operating", names: { en: "Corporate income tax", uk: "Податок на прибуток", de: "Körperschaftsteuer", es: "Impuesto sobre sociedades", fr: "Impôt sur les sociétés", it: "Imposta sul reddito delle società", pl: "Podatek dochodowy od osób prawnych", nl: "Vennootschapsbelasting", pt: "Imposto sobre o rendimento das sociedades", ja: "法人所得税", ko: "법인세", zh: "企业所得税" } },
	{ code: "tax_simplified", direction: "out", activity: "operating", names: { en: "Simplified regime tax", uk: "Єдиний податок", de: "Steuer im vereinfachten Regime", es: "Impuesto del régimen simplificado", fr: "Impôt du régime simplifié", it: "Imposta del regime semplificato", pl: "Podatek w uproszczonym systemie", nl: "Belasting vereenvoudigd regime", pt: "Imposto do regime simplificado", ja: "簡易課税制度の税", ko: "간이과세 세금", zh: "简易征收税" } },
	{ code: "tax_social", direction: "out", activity: "operating", names: { en: "Social security contributions", uk: "Єдиний соціальний внесок", de: "Sozialversicherungsbeiträge", es: "Cotizaciones a la seguridad social", fr: "Cotisations sociales", it: "Contributi previdenziali", pl: "Składki na ubezpieczenia społeczne", nl: "Sociale premies", pt: "Contribuições para a segurança social", ja: "社会保険料", ko: "사회보험료", zh: "社会保险费" } },
	{ code: "tax_payroll", direction: "out", activity: "operating", names: { en: "Payroll income tax", uk: "ПДФО із зарплати", de: "Lohnsteuer", es: "Retenciones de nómina", fr: "Impôt sur les salaires", it: "Ritenute sulle paghe", pl: "Podatek od wynagrodzeń", nl: "Loonbelasting", pt: "Imposto sobre salários", ja: "給与所得税", ko: "근로소득세", zh: "工资个人所得税" } },
	{ code: "tax_levy", direction: "out", activity: "operating", names: { en: "Special levies", uk: "Військовий та інші збори", de: "Sonderabgaben", es: "Gravámenes especiales", fr: "Prélèvements spéciaux", it: "Prelievi speciali", pl: "Daniny specjalne", nl: "Bijzondere heffingen", pt: "Contribuições especiais", ja: "特別賦課金", ko: "특별 부과금", zh: "专项征费" } },
	{ code: "bank_fees", direction: "out", activity: "operating", names: { en: "Bank and payment fees", uk: "Комісії банків і платіжних систем", de: "Bank- und Zahlungsgebühren", es: "Comisiones bancarias y de pago", fr: "Frais bancaires et de paiement", it: "Commissioni bancarie e di pagamento", pl: "Prowizje bankowe i płatnicze", nl: "Bank- en betaalkosten", pt: "Taxas bancárias e de pagamento", ja: "銀行・決済手数料", ko: "은행 및 결제 수수료", zh: "银行及支付手续费" } },
	// Претензії, штрафи, пені: пакет країни відносить оплату на розрахунки за претензіями
	{ code: "claims", direction: "both", activity: "operating", names: { en: "Claims, fines and penalties", uk: "Претензії, штрафи, пені", de: "Ansprüche, Vertragsstrafen und Bußgelder", es: "Reclamaciones, multas y penalizaciones", fr: "Réclamations, amendes et pénalités", it: "Reclami, multe e penali", pl: "Roszczenia, kary i odsetki", nl: "Claims, boetes en sancties", pt: "Reclamações, multas e penalizações", ja: "請求・違約金・罰金", ko: "클레임·위약금·벌금", zh: "索赔、罚款和违约金" } },
	// Розрахунки з митницею: мито, акциз, збори, податок на імпорт
	{ code: "customs", direction: "out", activity: "operating", names: { en: "Customs payments", uk: "Митні платежі", de: "Zollzahlungen", es: "Pagos aduaneros", fr: "Paiements douaniers", it: "Pagamenti doganali", pl: "Płatności celne", nl: "Douanebetalingen", pt: "Pagamentos aduaneiros", ja: "関税・通関費用", ko: "통관 비용", zh: "海关付款" } },
	{ code: "acquiring", direction: "out", activity: "operating", names: { en: "Acquiring and payment system fees", uk: "Еквайринг і комісії платіжних систем", de: "Gebühren für Zahlungsabwicklung", es: "Comisiones de adquirencia y sistemas de pago", fr: "Frais d'acquisition et de systèmes de paiement", it: "Commissioni di acquiring e sistemi di pagamento", pl: "Prowizje agentów rozliczeniowych i systemów płatności", nl: "Kosten van betaalsystemen", pt: "Comissões de aquisição e sistemas de pagamento", ja: "決済手数料", ko: "결제 대행 수수료", zh: "收单与支付系统手续费" } },
	{ code: "marketplace_fees", direction: "out", activity: "operating", names: { en: "Marketplace fees", uk: "Комісії маркетплейсів", de: "Marktplatzgebühren", es: "Comisiones de marketplaces", fr: "Commissions des places de marché", it: "Commissioni dei marketplace", pl: "Prowizje platform handlowych", nl: "Marktplaatskosten", pt: "Comissões de marketplaces", ja: "マーケットプレイス手数料", ko: "마켓플레이스 수수료", zh: "电商平台手续费" } },
	{ code: "expenses", direction: "out", activity: "operating", names: { en: "Operating expenses", uk: "Операційні витрати", de: "Betriebsausgaben", es: "Gastos operativos", fr: "Charges d'exploitation", it: "Spese operative", pl: "Wydatki operacyjne", nl: "Bedrijfskosten", pt: "Despesas operacionais", ja: "営業費用", ko: "운영 비용", zh: "经营费用" } },
	{ code: "transfer", direction: "both", activity: "operating", names: { en: "Transfers between accounts", uk: "Переміщення між рахунками", de: "Umbuchungen zwischen Konten", es: "Traspasos entre cuentas", fr: "Virements entre comptes", it: "Giroconti", pl: "Przeniesienia między rachunkami", nl: "Overboekingen tussen rekeningen", pt: "Transferências entre contas", ja: "口座間振替", ko: "계정 간 이체", zh: "账户间划转" } },
	{ code: "loans", direction: "both", activity: "financing", names: { en: "Loans and credits", uk: "Позики і кредити", de: "Darlehen und Kredite", es: "Préstamos y créditos", fr: "Prêts et crédits", it: "Prestiti e finanziamenti", pl: "Pożyczki i kredyty", nl: "Leningen en kredieten", pt: "Empréstimos e créditos", ja: "借入金", ko: "대출 및 차입", zh: "借款与贷款" } },
	{ code: "interest", direction: "out", activity: "financing", names: { en: "Interest on loans", uk: "Відсотки за позиками і кредитами", de: "Zinsen für Darlehen", es: "Intereses de préstamos", fr: "Intérêts d'emprunts", it: "Interessi su prestiti", pl: "Odsetki od pożyczek", nl: "Rente op leningen", pt: "Juros de empréstimos", ja: "借入利息", ko: "차입 이자", zh: "借款利息" } },
	{ code: "owner", direction: "both", activity: "financing", names: { en: "Owner contributions and withdrawals", uk: "Внески і вилучення власника", de: "Einlagen und Entnahmen des Inhabers", es: "Aportaciones y retiradas del propietario", fr: "Apports et retraits de l'exploitant", it: "Apporti e prelievi del titolare", pl: "Wpłaty i wypłaty właściciela", nl: "Stortingen en opnames eigenaar", pt: "Aportes e retiradas do proprietário", ja: "オーナーの出資・引出", ko: "소유주 출자 및 인출", zh: "所有者投入与提取" } },
	{ code: "assets", direction: "both", activity: "investing", names: { en: "Purchase and sale of assets", uk: "Придбання і продаж активів", de: "Kauf und Verkauf von Anlagen", es: "Compra y venta de activos", fr: "Achat et vente d'immobilisations", it: "Acquisto e vendita di beni", pl: "Zakup i sprzedaż aktywów", nl: "Aan- en verkoop van activa", pt: "Compra e venda de ativos", ja: "資産の取得・売却", ko: "자산 취득 및 처분", zh: "资产购置与出售" } },
	{ code: "other_in", direction: "in", activity: "operating", names: { en: "Other receipts", uk: "Інші надходження", de: "Sonstige Einnahmen", es: "Otros cobros", fr: "Autres encaissements", it: "Altri incassi", pl: "Inne wpływy", nl: "Overige ontvangsten", pt: "Outros recebimentos", ja: "その他の入金", ko: "기타 입금", zh: "其他收入" } },
	{ code: "other_out", direction: "out", activity: "operating", names: { en: "Other payments", uk: "Інші видатки", de: "Sonstige Ausgaben", es: "Otros pagos", fr: "Autres décaissements", it: "Altri pagamenti", pl: "Inne wydatki", nl: "Overige betalingen", pt: "Outros pagamentos", ja: "その他の支払", ko: "기타 지급", zh: "其他支出" } },
];
let itemsReady = null;
function ensureItems() {
	if (!itemsReady)
		itemsReady = (async () => {
			const iso = process.env.APP_LOCALE || "uk";
			let sort = 0;
			for (const it of SYSTEM_ITEMS)
				await pool.query(
					`INSERT IGNORE INTO ${T.items} (code, name, direction, activity, is_system, active, sort_order, date_add, date_edit) VALUES (?, ?, ?, ?, 1, 1, ?, NOW(), NOW())`,
					[it.code, it.names[iso] || it.names.en, it.direction, it.activity, (sort += 10)]
				);
			await require("../../helpers/t").systemNames(pool, T.items, SYSTEM_ITEMS);
		})().catch((e) => {
			itemsReady = null;
			throw e;
		});
	return itemsReady;
}

async function ready() {
	await ensurePages();
	await ensureItems();
}

/* ═══ Доступ до організацій ═══ */
const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function orgClause(req, col) {
	const a = allowedOf(req);
	if (!a) return { sql: "", params: [] };
	return a.length ? { sql: ` AND ${col} IN (?)`, params: [a] } : { sql: " AND 1 = 0", params: [] };
}
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "finance.e.forbidden");
}

/* ═══ Допоміжне ═══ */
let itemIds = null;
async function itemId(code) {
	if (!itemIds || Date.now() - itemIds.at > 300000) {
		await ensureItems();
		const [rows] = await pool.query(`SELECT id, code FROM ${T.items}`);
		itemIds = { at: Date.now(), map: new Map(rows.map((r) => [r.code, r.id])) };
	}
	return itemIds.map.get(code) || null;
}

/** Номер операції: MO-РРРР-000001 у межах організації; лічильник атомарний у транзакції conn */
async function nextNumber(conn, idOrg, opDate) {
	const year = Number(String(opDate).slice(0, 4)) || new Date().getFullYear();
	await conn.query(`INSERT INTO ${T.seq} (id_organization, year, value) VALUES (?, ?, LAST_INSERT_ID(1)) ON DUPLICATE KEY UPDATE value = LAST_INSERT_ID(value + 1)`, [idOrg, year]);
	const [[r]] = await conn.query("SELECT LAST_INSERT_ID() AS v");
	return `MO-${year}-${String(r.v).padStart(6, "0")}`;
}

/** Сума в основній валюті системи на дату (курс — основний тип курсів, інакше fallbackRate) */
async function toBase(amount, currency, date, fallbackRate = null) {
	const base = await require("../orders/currency").getBase();
	if (currency === base) return { amount_base: money.D(amount).toFixed(4), rate: "1" };
	try {
		const r = await require("./rates").rateOn(currency, String(date).slice(0, 10), {});
		if (r && r.base === base) return { amount_base: money.D(amount).times(r.rate).toFixed(4), rate: r.rate.toFixed(10) };
		if (r) {
			const c = await require("./rates").convert(amount, currency, base, String(date).slice(0, 10));
			return { amount_base: c.amount.toFixed(4), rate: c.rate.toFixed(10) };
		}
	} catch (e) {
		if (!e.status) logging.error(e);
	}
	if (Number(fallbackRate) > 0) return { amount_base: money.D(amount).times(fallbackRate).toFixed(4), rate: money.D(fallbackRate).toFixed(10) };
	return { amount_base: null, rate: null };
}

/** Дата й час для DATETIME: рядок "РРРР-ММ-ДД[ T]ГГ:ХХ[:СС]" або "РРРР-ММ-ДД" як є; інше — null (база віддає рядки: dateStrings) */
const toDbDate = (v) => {
	if (!v) return null;
	const s = String(v).trim();
	if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s)) return (s.replace("T", " ") + ":00").slice(0, 19);
	if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + " 00:00:00";
	return null;
};
/** Зараз у поясі бізнесу (так само, як NOW() бази на сервері з цим поясом) */
function nowLocal() {
	const tz = require("../../core/timezone").TZ;
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
	return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/* ═══ Рахунки ═══ */

/** Залишки рахунків: Map(id → Dec) на дату (включно) або поточні */
async function balances(ids, asOf = null) {
	const out = new Map();
	if (!ids.length) return out;
	const until = isDate(asOf) ? ` AND o.op_date < DATE_ADD(?, INTERVAL 1 DAY)` : "";
	const up = isDate(asOf) ? [asOf] : [];
	const [rows] = await pool.query(
		`SELECT a.id, a.opening_balance,
		        COALESCE((SELECT SUM(CASE WHEN o.type = 'receipt' THEN o.amount ELSE -o.amount END) FROM ${T.ops} o
		                   WHERE o.id_account = a.id AND o.status = 'posted' AND (a.opening_date IS NULL OR o.op_date >= a.opening_date)${until}), 0)
		      + COALESCE((SELECT SUM(o.amount_to) FROM ${T.ops} o
		                   WHERE o.id_account_to = a.id AND o.type = 'transfer' AND o.status = 'posted' AND (a.opening_date IS NULL OR o.op_date >= a.opening_date)${until}), 0) AS moved
		   FROM ${T.acc} a WHERE a.id IN (?)`,
		[...up, ...up, ids]
	);
	for (const r of rows) out.set(Number(r.id), money.D(r.opening_balance).plus(r.moved));
	return out;
}

async function accounts(req, { activeOnly = false, withBalance = true, asOf = null, idOrganization = null } = {}) {
	await ready();
	const oc = orgClause(req, "a.id_organization");
	const where = [`1 = 1${oc.sql}`];
	const params = [...oc.params];
	if (activeOnly) where.push("a.active = 1");
	if (idOrganization) (where.push("a.id_organization = ?"), params.push(idOrganization));
	// Обмеження за касами й рахунками; підзвітні рахунки працівників — за правом finance.imprest
	const ac = scope.clause(req, "accounts", "a.id");
	if (ac.sql) (where.push(`(a.type = 'imprest' OR ${ac.sql.replace(/^ AND /, "")})`), params.push(...ac.params));
	const [rows] = await pool.query(
		`SELECT a.*, o.name_short AS organization, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name,
		        b.account_number, b.bank_name,
		        (SELECT GROUP_CONCAT(m.id_payment) FROM ${T.methods} m WHERE m.id_account = a.id) AS methods
		   FROM ${T.acc} a JOIN ${T.org} o ON o.id = a.id_organization
		   LEFT JOIN \`${P}users\` u ON u.id = a.id_user
		   LEFT JOIN \`${P}organizations_bank_accounts\` b ON b.id = a.id_bank_account
		  WHERE ${where.join(" AND ")}
		  ORDER BY o.is_default DESC, o.name_short, a.active DESC, a.sort_order, a.name`,
		params
	);
	const bal = withBalance ? await balances(rows.map((r) => Number(r.id)), asOf) : new Map();
	return rows.map((r) => ({
		...r,
		id: Number(r.id),
		is_default: !!r.is_default,
		active: !!r.active,
		opening_balance: money.D(r.opening_balance).toString(),
		opening_date: r.opening_date ? String(r.opening_date).slice(0, 10) : null,
		methods: r.methods ? String(r.methods).split(",").map(Number) : [],
		cash_limit: r.cash_limit == null ? null : money.D(r.cash_limit).toString(),
		fee_percent: r.fee_percent == null ? null : money.D(r.fee_percent).toString(),
		fee_fixed: r.fee_fixed == null ? null : money.D(r.fee_fixed).toString(),
		fee_from: r.fee_from ? String(r.fee_from).slice(0, 10) : null,
		balance: bal.has(Number(r.id)) ? bal.get(Number(r.id)).toFixed(money.decimalsOf(r.currency)) : null,
	}));
}

async function saveAccount(req, id, b) {
	await ready();
	const idOrg = Number(b.id_organization) || 0;
	const [[org]] = await pool.query(`SELECT id FROM ${T.org} WHERE id = ?`, [idOrg]);
	if (!org) throw httpErr(400, "finance.e.organization");
	assertOrg(req, idOrg);
	// Користувач з переліком кас і рахунків нових не створює: інакше він не побачив би власний рахунок
	if (!id && scope.allowed(req, "accounts")) throw httpErr(403, "access.e.account");
	if (!ACCOUNT_TYPES.includes(b.type)) throw httpErr(400, "finance.e.type");
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "finance.e.name");
	const currency = String(b.currency || "").toUpperCase();
	if (!CUR_RE.test(currency)) throw httpErr(400, "finance.e.currency");
	let opening;
	try {
		opening = money.D(b.opening_balance || 0);
	} catch (e) {
		throw httpErr(400, "finance.e.amount");
	}
	let idBank = Number(b.id_bank_account) || null;
	if (idBank) {
		const [[ba]] = await pool.query(`SELECT id, currency FROM \`${P}organizations_bank_accounts\` WHERE id = ? AND id_organization = ?`, [idBank, idOrg]);
		if (!ba) throw httpErr(400, "finance.e.bank_account");
		if (ba.currency !== currency) throw httpErr(400, "finance.e.bank_currency");
	}
	const code = String(b.code || "").trim().slice(0, 32) || null;
	if (code) {
		const [[dup]] = await pool.query(`SELECT id FROM ${T.acc} WHERE id_organization = ? AND code = ? AND id <> ?`, [idOrg, code, id || 0]);
		if (dup) throw httpErr(409, "finance.e.code_taken");
	}
	const dec = (v, max) => {
		const s = String(v == null ? "" : v).replace(",", ".").trim();
		if (!s) return null;
		if (!money.isNumeric(s) || money.D(s).sign() < 0 || (max && money.D(s).gt(max))) throw httpErr(400, "finance.e.amount");
		return money.D(s).toFixed(4);
	};
	const system = b.type === "payment_system";
	const row = {
		cash_limit: b.type === "cash" ? dec(b.cash_limit) : null,
		fee_percent: system ? dec(b.fee_percent, 100) : null,
		fee_fixed: system ? dec(b.fee_fixed) : null,
		fee_from: system && isDate(b.fee_from) ? b.fee_from : null,
		id_organization: idOrg,
		type: b.type,
		code,
		name,
		currency,
		id_bank_account: b.type === "bank" ? idBank : null,
		id_user: Number(b.id_user) || null,
		opening_balance: opening.toFixed(4),
		opening_date: isDate(b.opening_date) ? b.opening_date : null,
		active: b.active === false ? 0 : 1,
		sort_order: Math.max(0, Math.min(9999, parseInt(b.sort_order, 10) || 0)),
		note: String(b.note || "").trim().slice(0, 500) || null,
	};
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		if (id) {
			const [[cur]] = await conn.query(`SELECT id, id_organization, currency FROM ${T.acc} WHERE id = ? FOR UPDATE`, [id]);
			if (!cur) throw httpErr(404, "finance.e.not_found");
			assertOrg(req, cur.id_organization);
			scope.assert(req, "accounts", id);
			// Організацію і валюту рахунку з операціями не міняємо: старі суми стали б неправильними
			if (cur.id_organization !== idOrg || cur.currency !== currency) {
				const [[has]] = await conn.query(`SELECT 1 AS x FROM ${T.ops} WHERE id_account = ? OR id_account_to = ? LIMIT 1`, [id, id]);
				if (has) throw httpErr(409, "finance.e.account_locked");
				await conn.query(`DELETE FROM ${T.methods} WHERE id_account = ?`, [id]);
			}
			await conn.query(`UPDATE ${T.acc} SET ?, date_edit = NOW() WHERE id = ?`, [row, id]);
		} else {
			const [r] = await conn.query(`INSERT INTO ${T.acc} SET ?, is_default = 0, date_add = NOW(), date_edit = NOW()`, [row]);
			id = r.insertId;
			// Перший рахунок організації в цій валюті — основний
			const [[any]] = await conn.query(`SELECT COUNT(*) AS n FROM ${T.acc} WHERE id_organization = ? AND currency = ? AND is_default = 1`, [idOrg, currency]);
			if (!Number(any.n) && row.active) await conn.query(`UPDATE ${T.acc} SET is_default = 1 WHERE id = ?`, [id]);
		}
		if (!row.active) await conn.query(`UPDATE ${T.acc} SET is_default = 0 WHERE id = ?`, [id]);
		// Способи оплати замовлень → цей рахунок (для організації рахунку)
		if (Array.isArray(b.methods)) {
			await conn.query(`DELETE FROM ${T.methods} WHERE id_account = ?`, [id]);
			const ids = [...new Set(b.methods.map(Number).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 200);
			if (ids.length && row.active)
				await conn.query(
					`INSERT INTO ${T.methods} (id_payment, id_organization, id_account) SELECT p.id, ?, ? FROM \`${P}orders_payment\` p WHERE p.id IN (?)
					 ON DUPLICATE KEY UPDATE id_account = VALUES(id_account)`,
					[idOrg, id, ids]
				);
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	const routed = await routeUnassigned(idOrg);
	// Комісія платіжної системи: дата початку обов'язкова, щоб не змінити закриті періоди; оплати від неї перераховуються
	if (system && (row.fee_percent || row.fee_fixed) && !row.fee_from) await pool.query(`UPDATE ${T.acc} SET fee_from = CURDATE() WHERE id = ?`, [id]);
	require("./fees").resyncAccount(id);
	return { id, routed };
}

/**
 * Оплати замовлень без рахунку → рахунок за способом оплати, інакше основний рахунок організації у валюті.
 * Після створення / зміни рахунку (налаштували прив'язку — старі оплати теж розносяться).
 */
async function routeUnassigned(idOrg) {
	const [a] = await pool.query(
		`UPDATE ${T.ops} o JOIN \`${P}orders\` ord ON ord.id = o.id_entity
		   JOIN ${T.methods} m ON m.id_payment = ord.payment AND m.id_organization = o.id_organization
		   JOIN ${T.acc} a ON a.id = m.id_account AND a.currency = o.currency AND a.active = 1
		    SET o.id_account = a.id, o.date_edit = NOW()
		  WHERE o.id_account IS NULL AND o.entity = 'order' AND o.status = 'posted' AND o.id_organization = ?`,
		[idOrg]
	);
	const [b] = await pool.query(
		`UPDATE ${T.ops} o JOIN ${T.acc} a ON a.id_organization = o.id_organization AND a.currency = o.currency AND a.is_default = 1 AND a.active = 1
		    SET o.id_account = a.id, o.date_edit = NOW()
		  WHERE o.id_account IS NULL AND o.source IN ('order_payment', 'order_refund') AND o.status = 'posted' AND o.id_organization = ?`,
		[idOrg]
	);
	return a.affectedRows + b.affectedRows;
}

async function setDefaultAccount(req, id) {
	const [[a]] = await pool.query(`SELECT id, id_organization, currency, active FROM ${T.acc} WHERE id = ?`, [id]);
	if (!a) throw httpErr(404, "finance.e.not_found");
	assertOrg(req, a.id_organization);
	scope.assert(req, "accounts", id);
	if (!a.active) throw httpErr(409, "finance.e.inactive");
	await pool.query(`UPDATE ${T.acc} SET is_default = (id = ?) WHERE id_organization = ? AND currency = ?`, [id, a.id_organization, a.currency]);
	return { id, routed: await routeUnassigned(a.id_organization) };
}

async function removeAccount(req, id) {
	const [[a]] = await pool.query(`SELECT id, id_organization FROM ${T.acc} WHERE id = ?`, [id]);
	if (!a) throw httpErr(404, "finance.e.not_found");
	assertOrg(req, a.id_organization);
	scope.assert(req, "accounts", id);
	const [[has]] = await pool.query(`SELECT 1 AS x FROM ${T.ops} WHERE id_account = ? OR id_account_to = ? LIMIT 1`, [id, id]);
	if (has) throw httpErr(409, "finance.e.account_in_use");
	await pool.query(`DELETE FROM ${T.acc} WHERE id = ?`, [id]);
	return { ok: true };
}

/* ═══ Статті руху коштів ═══ */

/** Назва статті мовою користувача */
const itemName = (code, name, lang) => require("../../helpers/t").systemName(SYSTEM_ITEMS, code, name, lang);
async function items({ activeOnly = false, lang } = {}) {
	await ready();
	const [rows] = await pool.query(
		`SELECT i.*, (SELECT COUNT(*) FROM ${T.ops} o WHERE o.id_cashflow_item = i.id) AS used FROM ${T.items} i ${activeOnly ? "WHERE i.active = 1" : ""} ORDER BY i.sort_order, i.name`
	);
	return rows.map((r) => ({ ...r, id: Number(r.id), name: itemName(r.code, r.name, lang), is_system: !!r.is_system, active: !!r.active, used: Number(r.used) }));
}

async function saveItem(id, b) {
	await ready();
	const code = String(b.code || "").trim().toLowerCase();
	if (!/^[a-z0-9_]{1,32}$/.test(code)) throw httpErr(400, "finance.e.code");
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "finance.e.name");
	if (!["in", "out", "both"].includes(b.direction)) throw httpErr(400, "finance.e.direction");
	if (!ACTIVITIES.includes(b.activity)) throw httpErr(400, "finance.e.activity");
	const idParent = Number(b.id_parent) || null;
	if (idParent && idParent === id) throw httpErr(400, "finance.e.parent");
	const [[dup]] = await pool.query(`SELECT id FROM ${T.items} WHERE code = ? AND id <> ?`, [code, id || 0]);
	if (dup) throw httpErr(409, "finance.e.code_taken");
	const row = { code, name, direction: b.direction, activity: b.activity, id_parent: idParent, active: b.active === false ? 0 : 1, sort_order: Math.max(0, Math.min(9999, parseInt(b.sort_order, 10) || 0)) };
	if (id) {
		const [[cur]] = await pool.query(`SELECT id, is_system, code FROM ${T.items} WHERE id = ?`, [id]);
		if (!cur) throw httpErr(404, "finance.e.not_found");
		// Код системної статті потрібен коду (оплати замовлень, повернення) — не змінюється
		if (cur.is_system) row.code = cur.code;
		await pool.query(`UPDATE ${T.items} SET ?, date_edit = NOW() WHERE id = ?`, [row, id]);
	} else {
		const [r] = await pool.query(`INSERT INTO ${T.items} SET ?, is_system = 0, date_add = NOW(), date_edit = NOW()`, [row]);
		id = r.insertId;
	}
	itemIds = null;
	return { id };
}

async function removeItem(id) {
	const [[cur]] = await pool.query(`SELECT id, is_system FROM ${T.items} WHERE id = ?`, [id]);
	if (!cur) throw httpErr(404, "finance.e.not_found");
	if (cur.is_system) throw httpErr(409, "finance.e.item_system");
	const [[used]] = await pool.query(`SELECT 1 AS x FROM ${T.ops} WHERE id_cashflow_item = ? LIMIT 1`, [id]);
	if (used) throw httpErr(409, "finance.e.item_in_use");
	await pool.query(`DELETE FROM ${T.items} WHERE id = ?`, [id]);
	itemIds = null;
	return { ok: true };
}

/* ═══ Операції ═══ */

const OP_COLS = `o.id, o.id_organization, org.name_short AS organization, o.number, o.type, o.status, o.op_date, o.id_account, a.name AS account, o.amount, o.currency,
	o.id_account_to, a2.name AS account_to, o.amount_to, o.currency_to, o.amount_base, o.rate, o.id_cashflow_item, i.name AS item,
	o.id_client, c.display_name AS client, o.id_supplier, s.name AS supplier, o.id_employee, NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), '') AS employee,
	o.counterparty, o.id_contract, ct.number AS contract_number, o.entity, o.id_entity, ord.reference AS order_reference, o.source, o.source_ref, o.description, o.void_reason, o.date_add, o.date_edit,
	NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name`;
const OP_FROM = `FROM ${T.ops} o JOIN ${T.org} org ON org.id = o.id_organization
	LEFT JOIN ${T.acc} a ON a.id = o.id_account LEFT JOIN ${T.acc} a2 ON a2.id = o.id_account_to
	LEFT JOIN ${T.items} i ON i.id = o.id_cashflow_item LEFT JOIN \`${P}clients\` c ON c.id = o.id_client
	LEFT JOIN \`${P}products_suppliers\` s ON s.id = o.id_supplier LEFT JOIN \`${P}users\` e ON e.id = o.id_employee
	LEFT JOIN \`${P}users\` u ON u.id = o.id_user LEFT JOIN \`${P}orders\` ord ON o.entity = 'order' AND ord.id = o.id_entity
	LEFT JOIN \`${P}contracts\` ct ON ct.id = o.id_contract`;
const opRow = (r) => ({
	...r,
	id: Number(r.id),
	amount: money.D(r.amount).toFixed(money.decimalsOf(r.currency)),
	amount_to: r.amount_to === null ? null : money.D(r.amount_to).toFixed(money.decimalsOf(r.currency_to)),
	amount_base: r.amount_base === null ? null : money.D(r.amount_base).toFixed(2),
});

async function operations(req, f = {}) {
	await ready();
	const oc = orgClause(req, "o.id_organization");
	const ac = scope.clause(req, "accounts", "o.id_account", "o.id_account_to");
	const where = [`1 = 1${oc.sql}${ac.sql}`];
	const params = [...oc.params, ...ac.params];
	const add = (sql, ...p) => (where.push(sql), params.push(...p));
	if (f.id_organization) add("o.id_organization = ?", Number(f.id_organization));
	if (f.id_account === -1) add("o.id_account IS NULL AND o.status = 'posted'");
	else if (f.id_account) add("(o.id_account = ? OR o.id_account_to = ?)", Number(f.id_account), Number(f.id_account));
	if (OP_TYPES.includes(f.type)) add("o.type = ?", f.type);
	if (["posted", "void"].includes(f.status)) add("o.status = ?", f.status);
	if (f.id_cashflow_item) add("o.id_cashflow_item = ?", Number(f.id_cashflow_item));
	if (isDate(f.from)) add("o.op_date >= ?", f.from);
	if (isDate(f.to)) add("o.op_date < DATE_ADD(?, INTERVAL 1 DAY)", f.to);
	if (f.entity && f.id_entity) add("o.entity = ? AND o.id_entity = ?", String(f.entity), Number(f.id_entity));
	if (f.id_contract) add("o.id_contract = ?", Number(f.id_contract));
	const q = String(f.q || "").trim().slice(0, 64);
	if (q) {
		const like = "%" + q.replace(/[%_\\]/g, "\\$&") + "%";
		add("(o.number LIKE ? OR o.description LIKE ? OR o.counterparty LIKE ? OR c.display_name LIKE ? OR ord.reference LIKE ?)", like, like, like, like, like);
	}
	const limit = Math.max(1, Math.min(200, parseInt(f.limit, 10) || 50));
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n ${OP_FROM} WHERE ${where.join(" AND ")}`, params);
	const [rows] = await pool.query(`SELECT ${OP_COLS} ${OP_FROM} WHERE ${where.join(" AND ")} ORDER BY o.op_date DESC, o.id DESC LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit]);
	// Підсумок вибірки по валютах (без анульованих): надійшло / вибуло
	const [tot] = await pool.query(
		`SELECT o.currency, SUM(CASE WHEN o.type = 'receipt' THEN o.amount ELSE 0 END) AS inflow, SUM(CASE WHEN o.type IN ('payment', 'fee') THEN o.amount ELSE 0 END) AS outflow
		 ${OP_FROM} WHERE ${where.join(" AND ")} AND o.status = 'posted' GROUP BY o.currency`,
		params
	);
	const [[unassigned]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.ops} o WHERE o.id_account IS NULL AND o.status = 'posted'${oc.sql}${ac.sql}`, [...oc.params, ...ac.params]);
	// Фіскальні чеки замовлень (controllers/finance/fiscal.js): збій провайдера не приховує операцій
	const receipts = await require("./fiscal")
		.byOrders([...new Set(rows.filter((r) => r.entity === "order" && ["order_payment", "order_refund"].includes(r.source)).map((r) => Number(r.id_entity)))])
		.catch((e) => (logging.error("[fiscal]", e), new Map()));
	return {
		total: Number(n),
		page,
		limit,
		rows: rows.map((r) => ({ ...opRow(r), receipts: r.entity === "order" ? (receipts.get(Number(r.id_entity)) || []).filter((x) => x.type === (r.type === "receipt" ? "sell" : "return")) : [] })),
		totals: tot.map((t) => ({ currency: t.currency, inflow: money.D(t.inflow).toFixed(money.decimalsOf(t.currency)), outflow: money.D(t.outflow).toFixed(money.decimalsOf(t.currency)) })),
		unassigned: Number(unassigned.n),
	};
}

async function operation(req, id) {
	const [[r]] = await pool.query(`SELECT ${OP_COLS} ${OP_FROM} WHERE o.id = ?`, [id]);
	if (!r) throw httpErr(404, "finance.e.not_found");
	assertOrg(req, r.id_organization);
	scope.assert(req, "accounts", r.id_account, r.id_account_to);
	return opRow(r);
}

/** Рахунок, перевірений на доступ, активність і організацію */
async function accountFor(req, id, idOrg, conn = pool) {
	const [[a]] = await conn.query(`SELECT id, id_organization, currency, active FROM ${T.acc} WHERE id = ?`, [Number(id) || 0]);
	if (!a) throw httpErr(400, "finance.e.account");
	assertOrg(req, a.id_organization);
	scope.assert(req, "accounts", a.id);
	if (idOrg && a.id_organization !== Number(idOrg)) throw httpErr(400, "finance.e.account_org");
	if (!a.active) throw httpErr(409, "finance.e.inactive");
	return a;
}

/** Договір тієї ж організації (діючий або вже вибраний) */
async function contractFor(req, id, idOrg, conn = pool) {
	const [[c]] = await conn.query(`SELECT id, id_organization FROM \`${P}contracts\` WHERE id = ?`, [Number(id)]);
	if (!c || c.id_organization !== Number(idOrg)) throw httpErr(400, "finance.e.contract");
	assertOrg(req, c.id_organization);
	return c.id;
}

function parseAmount(v) {
	let d;
	try {
		d = money.D(v);
	} catch (e) {
		throw httpErr(400, "finance.e.amount");
	}
	if (d.sign() <= 0) throw httpErr(400, "finance.e.amount");
	return d;
}

/**
 * Операція від іншого модуля (банківська виписка тощо) у транзакції conn: row — поля money_operations без номера
 * і суми в основній валюті (рахуються тут). Взаєморозрахунки — викликати settlements.syncMoneyOpNow після commit.
 */
async function insertSystem(conn, row) {
	await ready();
	const r = { status: "posted", ...row };
	r.op_date = toDbDate(r.op_date) || nowLocal();
	r.amount = money.D(r.amount).round(money.decimalsOf(r.currency)).toFixed(4);
	if (!r.id_cashflow_item && r.item_code) r.id_cashflow_item = await itemId(r.item_code);
	delete r.item_code;
	Object.assign(r, await toBase(r.amount, r.currency, r.op_date));
	r.number = await nextNumber(conn, r.id_organization, r.op_date);
	const [res] = await conn.query(`INSERT INTO ${T.ops} SET ?, date_add = NOW(), date_edit = NOW()`, [r]);
	return { id: res.insertId, number: r.number };
}

/** Ручна операція. b: type, op_date, id_account, amount, (id_account_to, amount_to), id_cashflow_item, контрагент, description */
async function create(req, b) {
	await ready();
	if (!OP_TYPES.includes(b.type)) throw httpErr(400, "finance.e.type");
	const opDate = toDbDate(b.op_date) || nowLocal();
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const a = await accountFor(req, b.id_account, null, conn);
		const amount = parseAmount(b.amount).round(money.decimalsOf(a.currency));
		const row = {
			id_organization: a.id_organization,
			type: b.type,
			status: "posted",
			op_date: opDate,
			id_account: a.id,
			amount: amount.toFixed(4),
			currency: a.currency,
			id_cashflow_item: Number(b.id_cashflow_item) || (b.type === "transfer" ? await itemId("transfer") : b.type === "fee" ? await itemId("bank_fees") : null),
			id_client: Number(b.id_client) || null,
			id_supplier: Number(b.id_supplier) || null,
			id_employee: Number(b.id_employee) || null,
			counterparty: String(b.counterparty || "").trim().slice(0, 255) || null,
			entity: null,
			id_entity: null,
			source: "manual",
			source_ref: null,
			description: String(b.description || "").trim().slice(0, 1000) || null,
			id_user: req.user.userId || req.user.id,
		};
		if (Number(b.id_contract)) row.id_contract = await contractFor(req, b.id_contract, a.id_organization, conn);
		if (b.entity === "order" && Number(b.id_entity)) {
			const [[o]] = await conn.query(`SELECT id, id_organization FROM \`${P}orders\` WHERE id = ?`, [Number(b.id_entity)]);
			if (o && o.id_organization === a.id_organization) Object.assign(row, { entity: "order", id_entity: o.id });
		}
		if (b.type === "transfer") {
			const to = await accountFor(req, b.id_account_to, a.id_organization, conn);
			if (to.id === a.id) throw httpErr(400, "finance.e.same_account");
			// Та сама валюта — зараховується та сама сума; інша — сума зарахування обов'язкова (обмін)
			const amountTo = to.currency === a.currency ? amount : parseAmount(b.amount_to).round(money.decimalsOf(to.currency));
			Object.assign(row, { id_account_to: to.id, amount_to: amountTo.toFixed(4), currency_to: to.currency });
		}
		if (row.id_cashflow_item) {
			const [[it]] = await conn.query(`SELECT id FROM ${T.items} WHERE id = ? AND active = 1`, [row.id_cashflow_item]);
			if (!it) throw httpErr(400, "finance.e.item");
		}
		Object.assign(row, await toBase(row.amount, row.currency, opDate));
		row.number = await nextNumber(conn, row.id_organization, opDate);
		const [r] = await conn.query(`INSERT INTO ${T.ops} SET ?, date_add = NOW(), date_edit = NOW()`, [row]);
		await conn.commit();
		await require("./settlements").syncMoneyOpNow(r.insertId);
		return { id: r.insertId, number: row.number };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/**
 * Змінити операцію. Будь-якій: рахунок (лише якщо ще не визначено або ручна), статтю, контрагента, опис.
 * Суму, валюту й дату — лише ручній (автоматичні беруться з джерела).
 */
async function update(req, id, b) {
	const [[cur]] = await pool.query(`SELECT * FROM ${T.ops} WHERE id = ?`, [id]);
	if (!cur) throw httpErr(404, "finance.e.not_found");
	assertOrg(req, cur.id_organization);
	scope.assert(req, "accounts", cur.id_account, cur.id_account_to);
	if (cur.status === "void") throw httpErr(409, "finance.e.void");
	const set = {};
	if (b.id_account !== undefined && Number(b.id_account) && Number(b.id_account) !== Number(cur.id_account)) {
		const a = await accountFor(req, b.id_account, cur.id_organization);
		if (a.currency !== cur.currency) throw httpErr(400, "finance.e.account_currency");
		set.id_account = a.id;
	}
	if (b.id_cashflow_item !== undefined) set.id_cashflow_item = Number(b.id_cashflow_item) || null;
	// Договір автоматичної операції — з замовлення; ручної — вибирається
	if (b.id_contract !== undefined && cur.source === "manual") set.id_contract = Number(b.id_contract) ? await contractFor(req, b.id_contract, cur.id_organization) : null;
	if (b.description !== undefined) set.description = String(b.description || "").trim().slice(0, 1000) || null;
	if (b.counterparty !== undefined) set.counterparty = String(b.counterparty || "").trim().slice(0, 255) || null;
	if (cur.source === "manual") {
		if (b.op_date) set.op_date = toDbDate(b.op_date) || cur.op_date;
		if (b.amount !== undefined) set.amount = parseAmount(b.amount).round(money.decimalsOf(cur.currency)).toFixed(4);
		if (cur.type === "transfer" && b.amount_to !== undefined) set.amount_to = cur.currency_to === cur.currency ? set.amount || cur.amount : parseAmount(b.amount_to).round(money.decimalsOf(cur.currency_to)).toFixed(4);
		if (set.amount || set.op_date) Object.assign(set, await toBase(set.amount || cur.amount, cur.currency, set.op_date || cur.op_date));
		if (cur.type === "transfer" && cur.currency_to === cur.currency && set.amount) set.amount_to = set.amount;
	}
	if (!Object.keys(set).length) return { id };
	await pool.query(`UPDATE ${T.ops} SET ?, date_edit = NOW() WHERE id = ?`, [set, id]);
	await require("./settlements").syncMoneyOpNow(id);
	return { id };
}

/** Анулювати (не видаляти): залишки перераховуються без неї, номер лишається зайнятим */
async function voidOperation(req, id, reason) {
	const [[cur]] = await pool.query(`SELECT id, id_organization, status, source, id_account, id_account_to FROM ${T.ops} WHERE id = ?`, [id]);
	if (!cur) throw httpErr(404, "finance.e.not_found");
	assertOrg(req, cur.id_organization);
	scope.assert(req, "accounts", cur.id_account, cur.id_account_to);
	if (cur.status === "void") return { id };
	// Оплату замовлення скасовують у замовленні, інакше синхронізація поверне її назад
	// Оплату замовлення скасовують у замовленні, рядок виписки — скасуванням обробки, звіт — скасуванням затвердження;
	// ручні операції й видачі / повернення підзвітних коштів анулюються тут
	if (!["manual", "imprest", "payment_order"].includes(cur.source)) throw httpErr(409, "finance.e.auto_void");
	await pool.query(`UPDATE ${T.ops} SET status = 'void', void_reason = ?, date_edit = NOW() WHERE id = ?`, [String(reason || "").trim().slice(0, 255) || null, id]);
	// Платіжна інструкція, виконана цією операцією, знову чекає виконання
	if (cur.source === "payment_order") await require("./payments").unexecute(pool, [Number(id)]);
	await require("./settlements").syncMoneyOpNow(id);
	return { id };
}

/** Призначити рахунок операціям без рахунку (масово) */
async function assignAccount(req, ids, idAccount) {
	const list = [...new Set((ids || []).map(Number).filter((x) => x > 0))].slice(0, 500);
	if (!list.length) return { updated: 0 };
	const a = await accountFor(req, idAccount, null);
	const [r] = await pool.query(`UPDATE ${T.ops} SET id_account = ?, date_edit = NOW() WHERE id IN (?) AND id_account IS NULL AND id_organization = ? AND currency = ? AND status = 'posted'`, [a.id, list, a.id_organization, a.currency]);
	const [orders] = await pool.query(`SELECT DISTINCT id_entity FROM ${T.ops} WHERE id IN (?) AND id_account = ? AND entity = 'order'`, [list, a.id]);
	for (const o of orders) await require("./fees").syncOrderNow(o.id_entity);
	return { updated: r.affectedRows };
}

/* ═══ Оплати й повернення замовлень → операції ═══ */

/** Рахунок для оплати: спосіб оплати → рахунок організації; основний рахунок організації у валюті; null */
async function routeAccount(conn, idOrg, idPayment, currency) {
	if (idPayment) {
		const [[m]] = await conn.query(
			`SELECT a.id FROM ${T.methods} m JOIN ${T.acc} a ON a.id = m.id_account WHERE m.id_payment = ? AND m.id_organization = ? AND a.active = 1 AND a.currency = ?`,
			[idPayment, idOrg, currency]
		);
		if (m) return m.id;
	}
	const [[d]] = await conn.query(`SELECT id FROM ${T.acc} WHERE id_organization = ? AND currency = ? AND active = 1 ORDER BY is_default DESC, sort_order, id LIMIT 1`, [idOrg, currency]);
	return d ? d.id : null;
}

/**
 * Привести операції замовлення у відповідність до його оплат і повернень (у транзакції conn).
 * Повертає { added, updated, voided }.
 */
async function syncOrder(conn, orderId) {
	// Договір: замовлення без договору отримує основний договір клієнта (F4)
	await require("./contracts")
		.autoForOrder(conn, orderId)
		.catch((e) => logging.error("[contracts auto]", orderId, e));
	const [[o]] = await conn.query(
		`SELECT id, id_organization, id_client, id_contract, currency_iso, currency_rate, payment, reference, deleted_at, COALESCE(date_order, date_add) AS date_order FROM \`${P}orders\` WHERE id = ?`,
		[orderId]
	);
	const [existing] = await conn.query(`SELECT * FROM ${T.ops} WHERE entity = 'order' AND id_entity = ? AND source IN ('order_payment', 'order_refund')`, [orderId]);
	const want = new Map();
	if (o && !o.deleted_at && o.id_organization) {
		const [pays] = await conn.query(
			`SELECT id, transaction_id, driver, amount, currency_iso, paid_at, id_payment_method FROM \`${P}orders_payments\`
			  WHERE id_order = ? AND status IN ('paid', 'partially_refunded', 'refunded') AND amount > 0 ORDER BY id`,
			[orderId]
		);
		const seen = new Map();
		for (const p of pays) {
			// Ключ стабільний між перезаписами orders_payments: транзакція, інакше сума + час (+ порядковий номер дубля)
			const basis = p.transaction_id ? `${p.driver || "site"}:${p.transaction_id}` : `${money.D(p.amount).toFixed(4)}:${toDbDate(p.paid_at) || ""}`;
			const k = (seen.get(basis) || 0) + 1;
			seen.set(basis, k);
			want.set(`order_payment|${`${orderId}:${basis}${k > 1 ? "#" + k : ""}`.slice(0, 191)}`, {
				type: "receipt",
				source: "order_payment",
				amount: money.D(p.amount),
				currency: String(p.currency_iso || o.currency_iso).toUpperCase(),
				op_date: toDbDate(p.paid_at) || toDbDate(o.date_order) || nowLocal(),
				id_payment: p.id_payment_method || o.payment,
				item: "sales",
			});
		}
		const [refunds] = await conn.query(`SELECT id, amount, date_add FROM \`${P}orders_refunds\` WHERE id_order = ? AND amount > 0`, [orderId]);
		for (const r of refunds)
			want.set(`order_refund|${orderId}:${r.id}`, { type: "payment", source: "order_refund", amount: money.D(r.amount), currency: String(o.currency_iso).toUpperCase(), op_date: toDbDate(r.date_add) || nowLocal(), id_payment: o.payment, item: "refunds" });
	}
	let added = 0;
	let updated = 0;
	let voided = 0;
	const byKey = new Map(existing.map((e) => [`${e.source}|${e.source_ref}`, e]));
	for (const [key, w] of want) {
		const ref = key.slice(key.indexOf("|") + 1);
		const e = byKey.get(`${w.source}|${ref}`);
		const dp = money.decimalsOf(w.currency);
		const amount = w.amount.round(dp).toFixed(4);
		if (!e) {
			const idAccount = await routeAccount(conn, o.id_organization, w.id_payment, w.currency);
			const base = await toBase(amount, w.currency, w.op_date, w.currency === o.currency_iso ? o.currency_rate : null);
			const number = await nextNumber(conn, o.id_organization, w.op_date);
			await conn.query(
				`INSERT INTO ${T.ops} (id_organization, id_contract, number, type, status, op_date, id_account, amount, currency, amount_base, rate, id_cashflow_item, id_client, entity, id_entity, source, source_ref, id_user, date_add, date_edit)
				 VALUES (?, ?, ?, ?, 'posted', ?, ?, ?, ?, ?, ?, ?, ?, 'order', ?, ?, ?, NULL, NOW(), NOW())`,
				[o.id_organization, o.id_contract || null, number, w.type, w.op_date, idAccount, amount, w.currency, base.amount_base, base.rate, await itemId(w.item), o.id_client || null, orderId, w.source, ref]
			);
			added++;
			continue;
		}
		byKey.delete(`${w.source}|${ref}`);
		const set = {};
		if (e.status === "void") Object.assign(set, { status: "posted", void_reason: null });
		if (!money.D(e.amount).eq(amount)) set.amount = amount;
		if (e.currency !== w.currency) set.currency = w.currency;
		if (toDbDate(e.op_date) !== w.op_date && w.op_date) set.op_date = w.op_date;
		if ((e.id_client || null) !== (o.id_client || null)) set.id_client = o.id_client || null;
		if ((e.id_contract || null) !== (o.id_contract || null)) set.id_contract = o.id_contract || null;
		if (e.id_organization !== o.id_organization) {
			// Замовлення перенесли в іншу організацію — рахунок підбирається заново
			Object.assign(set, { id_organization: o.id_organization, id_account: await routeAccount(conn, o.id_organization, w.id_payment, w.currency) });
		} else if (!e.id_account) {
			const idAccount = await routeAccount(conn, o.id_organization, w.id_payment, w.currency);
			if (idAccount) set.id_account = idAccount;
		}
		if (set.currency && !set.id_account && e.id_account) {
			const [[a]] = await conn.query(`SELECT currency FROM ${T.acc} WHERE id = ?`, [e.id_account]);
			if (!a || a.currency !== w.currency) set.id_account = await routeAccount(conn, o.id_organization, w.id_payment, w.currency);
		}
		if (set.amount || set.currency || set.op_date) Object.assign(set, await toBase(set.amount || e.amount, set.currency || e.currency, set.op_date || e.op_date, (set.currency || e.currency) === o.currency_iso ? o.currency_rate : null));
		if (Object.keys(set).length) {
			await conn.query(`UPDATE ${T.ops} SET ?, date_edit = NOW() WHERE id = ?`, [set, e.id]);
			updated++;
		}
	}
	// Зникли в джерелі (оплату скасовано, повернення видалено, замовлення видалено) — анулювати
	for (const e of byKey.values())
		if (e.status !== "void") {
			await conn.query(`UPDATE ${T.ops} SET status = 'void', void_reason = 'source removed', date_edit = NOW() WHERE id = ?`, [e.id]);
			voided++;
		}
	// Комісії платіжних систем з оплат (controllers/finance/fees.js)
	await require("./fees").syncOrder(conn, orderId);
	// Взаєморозрахунки (F5): борг за замовленням, повернення, оплати
	await require("./settlements")
		.syncOrder(conn, orderId)
		.catch((e) => logging.error("[settlements sync]", orderId, e));
	return { added, updated, voided };
}

/**
 * Оплата замовлення, про яку система дізналась не з сайту: фіскальний чек, платіжний модуль. p: { id_order, driver, ref — незмінний номер
 * платежу в джерелі, amount, currency, paid_at, id_account — куди надійшли гроші, cap: true — не більше, ніж лишилось сплатити }.
 * Замовлення вже оплачене (оплату передав сайт) — нічого не створюється. Повторний виклик не задвоює. Повертає { amount } або null.
 * Рядки з driver лишаються, коли сайт оновлює замовлення (controllers/orders/inboxProcessor.js).
 */
async function recordOrderPayment(p) {
	await ready();
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[o]] = await conn.query(`SELECT id, id_integration, id_organization, total, currency_iso, currency_rate FROM \`${P}orders\` WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [p.id_order]);
		const currency = String(p.currency || (o && o.currency_iso) || "").toUpperCase();
		const [rows] = o ? await conn.query(`SELECT driver, transaction_id, amount, status FROM \`${P}orders_payments\` WHERE id_order = ?`, [o.id]) : [[]];
		const paid = rows.filter((r) => ["paid", "partially_refunded", "refunded"].includes(r.status)).reduce((s, r) => s.plus(r.amount), money.D(0));
		const left = o ? money.D(o.total).minus(paid) : money.D(0);
		let amount = money.D(p.amount).round(money.decimalsOf(currency));
		if (p.cap && amount.gt(left)) amount = left;
		if (!o || currency !== String(o.currency_iso).toUpperCase() || rows.some((r) => r.driver === p.driver && r.transaction_id === String(p.ref)) || left.sign() <= 0 || amount.sign() <= 0) {
			await conn.rollback();
			return null;
		}
		const base = amount.div(Number(o.currency_rate) || 1, 4);
		await conn.query(
			`INSERT INTO \`${P}orders_payments\` (id_order, id_integration, driver, transaction_id, amount, amount_base, currency_iso, status, paid_at, date_add) VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', ?, NOW())`,
			[o.id, o.id_integration || null, p.driver, String(p.ref), amount.toFixed(4), base.toFixed(4), currency, toDbDate(p.paid_at) || nowLocal()]
		);
		const total = paid.plus(amount);
		await conn.query(`UPDATE \`${P}orders\` SET total_paid_base = CASE WHEN total_paid < ? THEN ? ELSE total_paid_base END, total_paid = CASE WHEN total_paid < ? THEN ? ELSE total_paid END WHERE id = ?`, [total.toFixed(4), total.div(Number(o.currency_rate) || 1, 4).toFixed(4), total.toFixed(4), total.toFixed(4), o.id]);
		await syncOrder(conn, o.id);
		if (p.id_account && o.id_organization)
			await conn.query(
				`UPDATE ${T.ops} SET id_account = ?, date_edit = NOW() WHERE source = 'order_payment' AND source_ref = ? AND EXISTS (SELECT 1 FROM ${T.acc} a WHERE a.id = ? AND a.id_organization = ? AND a.currency = ?)`,
				[p.id_account, `${o.id}:${p.driver}:${p.ref}`.slice(0, 191), p.id_account, o.id_organization, currency]
			);
		await conn.query(`INSERT INTO \`${P}orders_events\` (id_order, id_user, type, payload, source, date_add) VALUES (?, NULL, 'payment', ?, 'system', NOW())`, [o.id, JSON.stringify({ via: p.driver, amount: amount.toFixed(2), currency })]);
		await conn.commit();
		return { amount: amount.toFixed(2) };
	} catch (e) {
		await conn.rollback().catch(() => {});
		// Паралельний виклик (вебхук і звірка) уже записав цю оплату
		if (e.code === "ER_DUP_ENTRY") return null;
		throw e;
	} finally {
		conn.release();
	}
}

/** Окремою транзакцією (після змін поза транзакцією замовлення) */
async function syncOrderNow(orderId) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const r = await syncOrder(conn, orderId);
		await conn.commit();
		return r;
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/**
 * Крон-страховка: замовлення, змінені за останні sinceMinutes (або всі з оплатами — full),
 * яких могла не зачепити синхронізація (модулі, прямі записи).
 */
async function reconcile({ sinceMinutes = 30, full = false } = {}) {
	await ready();
	const [rows] = full
		? await pool.query(
				`SELECT DISTINCT id_order AS id FROM \`${P}orders_payments\` WHERE status IN ('paid', 'partially_refunded', 'refunded')
				 UNION SELECT DISTINCT id_order FROM \`${P}orders_refunds\` UNION SELECT DISTINCT id_entity FROM ${T.ops} WHERE entity = 'order' AND status = 'posted' AND source <> 'manual'`
			)
		: await pool.query(
				`SELECT id FROM \`${P}orders\` WHERE date_edit >= NOW() - INTERVAL ? MINUTE
				 UNION SELECT DISTINCT id_order FROM \`${P}orders_refunds\` WHERE date_add >= NOW() - INTERVAL ? MINUTE`,
				[sinceMinutes, sinceMinutes]
			);
	let n = 0;
	for (const r of rows) {
		try {
			const res = await syncOrderNow(Number(r.id));
			if (res.added || res.updated || res.voided) n++;
		} catch (e) {
			logging.error("[money reconcile]", r.id, e);
		}
	}
	if (n) logging.info({ module: "money" }, `reconcile: ${n} orders changed`);
	return { orders: rows.length, changed: n };
}

/**
 * Старт (лідер): права, статті; перший запуск після встановлення F3 — перенести наявні оплати й повернення
 * замовлень в операції (у фоні; рахунок — за налаштуваннями, інакше "не визначено").
 */
async function bootstrap() {
	await ready();
	const [[done]] = await pool.query(`SELECT 1 AS x FROM ${T.ops} WHERE source IN ('order_payment', 'order_refund') LIMIT 1`);
	if (done) return;
	const [[has]] = await pool.query(`SELECT 1 AS x FROM \`${P}orders_payments\` WHERE status IN ('paid', 'partially_refunded', 'refunded') LIMIT 1`);
	if (!has) return;
	logging.info({ module: "money" }, "initial import of order payments started");
	reconcile({ full: true })
		.then((r) => logging.info({ module: "money" }, `initial import of order payments done: ${r.orders} orders`))
		.catch((e) => logging.error("[money bootstrap]", e));
}

/** Способи оплати замовлень (для прив'язки до рахунків) */
async function paymentMethods(idLang) {
	const [rows] = await pool.query(
		`SELECT p.id, p.code, COALESCE(l.text, p.code) AS name, p.active FROM \`${P}orders_payment\` p
		   LEFT JOIN \`${P}orders_payment_lang\` l ON l.id_payment = p.id AND l.id_lang = ? ORDER BY p.active DESC, p.sort_order, p.id`,
		[idLang || 1]
	);
	return rows;
}

module.exports = {
	ACCOUNT_TYPES, OP_TYPES, ACTIVITIES, ready, bootstrap, allowedOf,
	accounts, balances, saveAccount, setDefaultAccount, removeAccount,
	items, itemName, saveItem, removeItem,
	operations, operation, create, insertSystem, update, voidOperation, assignAccount, itemId,
	syncOrder, syncOrderNow, recordOrderPayment, reconcile, paymentMethods, nextNumber,
};
