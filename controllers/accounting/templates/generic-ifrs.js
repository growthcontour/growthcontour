"use strict";

/**
 * Шаблон плану рахунків ядра "Generic IFRS" (етап L2): для країн без власного пакета.
 * Чотирицифрові коди: 1 — активи, 2 — зобов'язання, 3 — капітал, 4 — доходи, 5 — собівартість, 6 — операційні витрати,
 * 7 — фінансові витрати, 8 — податок на прибуток, 9 — позабалансові. Назви — 12 мовами інтерфейсу.
 * Поля рахунку: code, parent, type (asset / liability / equity / income / expense / off_balance), kind (за замовчуванням
 * з типу), currency (валютний облік), quantity (кількісний), dims (коди типів вимірів, до 5).
 */
module.exports = {
	code: "generic_ifrs",
	standard: "IFRS",
	country: "",
	names: { en: "Generic IFRS", uk: "Загальний МСФЗ", de: "Allgemein IFRS", es: "NIIF genérico", fr: "IFRS générique", it: "IFRS generico", pl: "Ogólny MSSF", nl: "Algemeen IFRS", pt: "IFRS genérico", ja: "汎用 IFRS", ko: "일반 IFRS", zh: "通用 IFRS" },
	accounts: [
		{
			"code": "1000",
			"parent": null,
			"type": "asset",
			"names": {
				"en": "Cash and cash equivalents",
				"uk": "Грошові кошти та їх еквіваленти",
				"de": "Zahlungsmittel und Zahlungsmitteläquivalente",
				"es": "Efectivo y equivalentes",
				"fr": "Trésorerie et équivalents",
				"it": "Disponibilità liquide",
				"pl": "Środki pieniężne i ekwiwalenty",
				"nl": "Liquide middelen",
				"pt": "Caixa e equivalentes de caixa",
				"ja": "現金及び現金同等物",
				"ko": "현금 및 현금성자산",
				"zh": "现金及现金等价物"
			}
		},
		{
			"code": "1010",
			"parent": "1000",
			"type": "asset",
			"names": {
				"en": "Cash on hand",
				"uk": "Готівка в касі",
				"de": "Kassenbestand",
				"es": "Caja",
				"fr": "Caisse",
				"it": "Cassa",
				"pl": "Gotówka w kasie",
				"nl": "Kas",
				"pt": "Caixa",
				"ja": "手元現金",
				"ko": "현금 시재",
				"zh": "库存现金"
			},
			"currency": true,
			"dims": [
				"money_account"
			]
		},
		{
			"code": "1020",
			"parent": "1000",
			"type": "asset",
			"names": {
				"en": "Bank accounts",
				"uk": "Рахунки в банках",
				"de": "Bankkonten",
				"es": "Cuentas bancarias",
				"fr": "Comptes bancaires",
				"it": "Conti bancari",
				"pl": "Rachunki bankowe",
				"nl": "Bankrekeningen",
				"pt": "Contas bancárias",
				"ja": "銀行預金",
				"ko": "은행 예금",
				"zh": "银行存款"
			},
			"currency": true,
			"dims": [
				"money_account"
			]
		},
		{
			"code": "1030",
			"parent": "1000",
			"type": "asset",
			"names": {
				"en": "Payment systems",
				"uk": "Платіжні системи",
				"de": "Zahlungssysteme",
				"es": "Sistemas de pago",
				"fr": "Systèmes de paiement",
				"it": "Sistemi di pagamento",
				"pl": "Systemy płatności",
				"nl": "Betaalsystemen",
				"pt": "Sistemas de pagamento",
				"ja": "決済サービス",
				"ko": "결제 시스템",
				"zh": "支付平台"
			},
			"currency": true,
			"dims": [
				"money_account"
			]
		},
		{
			"code": "1040",
			"parent": "1000",
			"type": "asset",
			"names": {
				"en": "Cash in transit",
				"uk": "Гроші в дорозі",
				"de": "Geldtransit",
				"es": "Efectivo en tránsito",
				"fr": "Fonds en transit",
				"it": "Denaro in transito",
				"pl": "Środki w drodze",
				"nl": "Geld onderweg",
				"pt": "Dinheiro em trânsito",
				"ja": "未達現金",
				"ko": "운송 중 현금",
				"zh": "在途资金"
			},
			"currency": true,
			"dims": [
				"money_account"
			]
		},
		{
			"code": "1100",
			"parent": null,
			"type": "asset",
			"names": {
				"en": "Trade receivables",
				"uk": "Розрахунки з покупцями",
				"de": "Forderungen aus Lieferungen und Leistungen",
				"es": "Clientes",
				"fr": "Créances clients",
				"it": "Crediti verso clienti",
				"pl": "Należności od odbiorców",
				"nl": "Handelsdebiteuren",
				"pt": "Contas a receber de clientes",
				"ja": "売掛金",
				"ko": "매출채권",
				"zh": "应收账款"
			},
			"currency": true,
			"dims": [
				"client",
				"contract",
				"document"
			]
		},
		{
			"code": "1150",
			"parent": null,
			"type": "asset",
			"names": {
				"en": "Advances paid to suppliers",
				"uk": "Аванси видані постачальникам",
				"de": "Geleistete Anzahlungen",
				"es": "Anticipos a proveedores",
				"fr": "Avances versés aux fournisseurs",
				"it": "Anticipi a fornitori",
				"pl": "Zaliczki dla dostawców",
				"nl": "Vooruitbetalingen aan leveranciers",
				"pt": "Adiantamentos a fornecedores",
				"ja": "前渡金",
				"ko": "선급금",
				"zh": "预付账款"
			},
			"currency": true,
			"dims": [
				"supplier",
				"contract",
				"document"
			]
		},
		{
			"code": "1200",
			"parent": null,
			"type": "asset",
			"names": {
				"en": "Other receivables",
				"uk": "Інша дебіторська заборгованість",
				"de": "Sonstige Forderungen",
				"es": "Otros deudores",
				"fr": "Autres créances",
				"it": "Altri crediti",
				"pl": "Pozostałe należności",
				"nl": "Overige vorderingen",
				"pt": "Outras contas a receber",
				"ja": "その他の債権",
				"ko": "기타 채권",
				"zh": "其他应收款"
			}
		},
		{
			"code": "1210",
			"parent": "1200",
			"type": "asset",
			"names": {
				"en": "Employee advances",
				"uk": "Розрахунки з підзвітними особами",
				"de": "Vorschüsse an Mitarbeiter",
				"es": "Anticipos a empleados",
				"fr": "Avances au personnel",
				"it": "Anticipi ai dipendenti",
				"pl": "Rozrachunki z pracownikami (zaliczki)",
				"nl": "Voorschotten aan medewerkers",
				"pt": "Adiantamentos a funcionários",
				"ja": "従業員仮払金",
				"ko": "직원 가지급금",
				"zh": "员工备用金"
			},
			"currency": true,
			"dims": [
				"employee"
			]
		},
		{
			"code": "1220",
			"parent": "1200",
			"type": "asset",
			"names": {
				"en": "Input tax receivable",
				"uk": "Податковий кредит",
				"de": "Vorsteuer",
				"es": "Impuesto soportado",
				"fr": "Taxe déductible",
				"it": "Imposta a credito",
				"pl": "Podatek naliczony",
				"nl": "Voorbelasting",
				"pt": "Imposto a recuperar",
				"ja": "仮払消費税",
				"ko": "선급 부가세",
				"zh": "进项税额"
			},
			"dims": [
				"tax"
			]
		},
		{
			"code": "1300",
			"parent": null,
			"type": "asset",
			"names": {
				"en": "Inventories",
				"uk": "Запаси",
				"de": "Vorräte",
				"es": "Existencias",
				"fr": "Stocks",
				"it": "Rimanenze",
				"pl": "Zapasy",
				"nl": "Voorraden",
				"pt": "Estoques",
				"ja": "棚卸資産",
				"ko": "재고자산",
				"zh": "存货"
			}
		},
		{
			"code": "1310",
			"parent": "1300",
			"type": "asset",
			"names": {
				"en": "Goods for resale",
				"uk": "Товари",
				"de": "Handelswaren",
				"es": "Mercaderías",
				"fr": "Marchandises",
				"it": "Merci",
				"pl": "Towary",
				"nl": "Handelsgoederen",
				"pt": "Mercadorias",
				"ja": "商品",
				"ko": "상품",
				"zh": "库存商品"
			},
			"quantity": true,
			"dims": [
				"warehouse",
				"product"
			]
		},
		{
			"code": "1320",
			"parent": "1300",
			"type": "asset",
			"names": {
				"en": "Raw materials",
				"uk": "Сировина і матеріали",
				"de": "Rohstoffe",
				"es": "Materias primas",
				"fr": "Matières premières",
				"it": "Materie prime",
				"pl": "Materiały",
				"nl": "Grondstoffen",
				"pt": "Matérias-primas",
				"ja": "原材料",
				"ko": "원재료",
				"zh": "原材料"
			},
			"quantity": true,
			"dims": [
				"warehouse",
				"product"
			]
		},
		{
			"code": "1330",
			"parent": "1300",
			"type": "asset",
			"names": {
				"en": "Finished goods",
				"uk": "Готова продукція",
				"de": "Fertige Erzeugnisse",
				"es": "Productos terminados",
				"fr": "Produits finis",
				"it": "Prodotti finiti",
				"pl": "Wyroby gotowe",
				"nl": "Gereed product",
				"pt": "Produtos acabados",
				"ja": "製品",
				"ko": "제품",
				"zh": "产成品"
			},
			"quantity": true,
			"dims": [
				"warehouse",
				"product"
			]
		},
		{
			"code": "1340",
			"parent": "1300",
			"type": "asset",
			"names": {
				"en": "Goods in transit",
				"uk": "Товари в дорозі",
				"de": "Waren unterwegs",
				"es": "Mercancías en tránsito",
				"fr": "Marchandises en transit",
				"it": "Merci in viaggio",
				"pl": "Towary w drodze",
				"nl": "Goederen onderweg",
				"pt": "Mercadorias em trânsito",
				"ja": "未着品",
				"ko": "미착품",
				"zh": "在途物资"
			},
			"quantity": true,
			"dims": [
				"supplier",
				"product"
			]
		},
		{
			"code": "1350",
			"parent": "1300",
			"type": "asset",
			"names": {
				"en": "Goods held by commission agents",
				"uk": "Товари в комісіонерів",
				"de": "Ware bei Kommissionären",
				"es": "Mercancías en poder de comisionistas",
				"fr": "Marchandises chez les commissionnaires",
				"it": "Merci presso commissionari",
				"pl": "Towary u komisantów",
				"nl": "Goederen bij commissionairs",
				"pt": "Mercadorias em poder de comissários",
				"ja": "受託者への積送品",
				"ko": "수탁자 보관 상품",
				"zh": "存放于受托人的商品"
			},
			"quantity": true,
			"dims": [
				"warehouse",
				"product"
			]
		},
		{
			"code": "1360",
			"parent": "1300",
			"type": "asset",
			"names": {
				"en": "Materials sent for processing",
				"uk": "Матеріали в переробці",
				"de": "Material bei Lohnbearbeitern",
				"es": "Materiales en transformación externa",
				"fr": "Matières confiées au façonnier",
				"it": "Materiali in conto lavorazione",
				"pl": "Materiały w przerobie",
				"nl": "Materialen in loonbewerking",
				"pt": "Materiais em transformação externa",
				"ja": "外注加工材料",
				"ko": "외주가공 자재",
				"zh": "委托加工物资"
			},
			"quantity": true,
			"dims": [
				"warehouse",
				"product"
			]
		},
		{
			"code": "1370",
			"parent": "1300",
			"type": "asset",
			"names": {
				"en": "Work in progress",
				"uk": "Незавершене виробництво",
				"de": "Unfertige Erzeugnisse",
				"es": "Producción en curso",
				"fr": "Travaux en cours",
				"it": "Lavori in corso",
				"pl": "Produkcja w toku",
				"nl": "Onderhanden werk",
				"pt": "Produção em curso",
				"ja": "仕掛品",
				"ko": "재공품",
				"zh": "在产品"
			}
		},
		{
			"code": "1400",
			"parent": null,
			"type": "asset",
			"names": {
				"en": "Prepaid expenses",
				"uk": "Витрати майбутніх періодів",
				"de": "Aktive Rechnungsabgrenzung",
				"es": "Gastos anticipados",
				"fr": "Charges constatées d'avance",
				"it": "Risconti attivi",
				"pl": "Rozliczenia międzyokresowe czynne",
				"nl": "Vooruitbetaalde kosten",
				"pt": "Despesas antecipadas",
				"ja": "前払費用",
				"ko": "선급비용",
				"zh": "待摊费用"
			}
		},
		{
			"code": "1500",
			"parent": null,
			"type": "asset",
			"names": {
				"en": "Property, plant and equipment",
				"uk": "Основні засоби",
				"de": "Sachanlagen",
				"es": "Inmovilizado material",
				"fr": "Immobilisations corporelles",
				"it": "Immobilizzazioni materiali",
				"pl": "Rzeczowe aktywa trwałe",
				"nl": "Materiële vaste activa",
				"pt": "Ativo imobilizado",
				"ja": "有形固定資産",
				"ko": "유형자산",
				"zh": "固定资产"
			}
		},
		{
			"code": "1510",
			"parent": "1500",
			"type": "asset",
			"names": {
				"en": "PP&E at cost",
				"uk": "Основні засоби за первісною вартістю",
				"de": "Sachanlagen zu Anschaffungskosten",
				"es": "Inmovilizado a coste",
				"fr": "Immobilisations au coût",
				"it": "Immobilizzazioni al costo",
				"pl": "Środki trwałe w cenie nabycia",
				"nl": "Materiële vaste activa tegen kostprijs",
				"pt": "Imobilizado ao custo",
				"ja": "有形固定資産（取得原価）",
				"ko": "유형자산 취득원가",
				"zh": "固定资产原值"
			},
			"dims": [
				"department"
			]
		},
		{
			"code": "1520",
			"parent": "1500",
			"type": "asset",
			"names": {
				"en": "Accumulated depreciation",
				"uk": "Знос основних засобів",
				"de": "Kumulierte Abschreibungen",
				"es": "Amortización acumulada",
				"fr": "Amortissements cumulés",
				"it": "Fondo ammortamento",
				"pl": "Umorzenie środków trwałych",
				"nl": "Cumulatieve afschrijvingen",
				"pt": "Depreciação acumulada",
				"ja": "減価償却累計額",
				"ko": "감가상각누계액",
				"zh": "累计折旧"
			},
			"kind": "passive",
			"dims": [
				"department"
			]
		},
		{
			"code": "1600",
			"parent": null,
			"type": "asset",
			"names": {
				"en": "Intangible assets",
				"uk": "Нематеріальні активи",
				"de": "Immaterielle Vermögenswerte",
				"es": "Inmovilizado intangible",
				"fr": "Immobilisations incorporelles",
				"it": "Immobilizzazioni immateriali",
				"pl": "Wartości niematerialne",
				"nl": "Immateriële vaste activa",
				"pt": "Ativo intangível",
				"ja": "無形資産",
				"ko": "무형자산",
				"zh": "无形资产"
			}
		},
		{
			"code": "1610",
			"parent": "1600",
			"type": "asset",
			"names": {
				"en": "Intangible assets at cost",
				"uk": "Нематеріальні активи за первісною вартістю",
				"de": "Immaterielle Vermögenswerte zu Anschaffungskosten",
				"es": "Intangible a coste",
				"fr": "Incorporels au coût",
				"it": "Immateriali al costo",
				"pl": "Wartości niematerialne w cenie nabycia",
				"nl": "Immateriële activa tegen kostprijs",
				"pt": "Intangível ao custo",
				"ja": "無形資産（取得原価）",
				"ko": "무형자산 취득원가",
				"zh": "无形资产原值"
			}
		},
		{
			"code": "1620",
			"parent": "1600",
			"type": "asset",
			"names": {
				"en": "Accumulated amortization",
				"uk": "Накопичена амортизація НМА",
				"de": "Kumulierte Amortisation",
				"es": "Amortización acumulada del intangible",
				"fr": "Amortissements cumulés des incorporels",
				"it": "Fondo ammortamento immateriali",
				"pl": "Umorzenie wartości niematerialnych",
				"nl": "Cumulatieve amortisatie",
				"pt": "Amortização acumulada",
				"ja": "無形資産償却累計額",
				"ko": "무형자산 상각누계액",
				"zh": "累计摊销"
			},
			"kind": "passive"
		},
		{
			"code": "2000",
			"parent": null,
			"type": "liability",
			"names": {
				"en": "Trade payables",
				"uk": "Розрахунки з постачальниками",
				"de": "Verbindlichkeiten aus Lieferungen und Leistungen",
				"es": "Proveedores",
				"fr": "Dettes fournisseurs",
				"it": "Debiti verso fornitori",
				"pl": "Zobowiązania wobec dostawców",
				"nl": "Handelscrediteuren",
				"pt": "Fornecedores",
				"ja": "買掛金",
				"ko": "매입채무",
				"zh": "应付账款"
			},
			"currency": true,
			"dims": [
				"supplier",
				"contract",
				"document"
			]
		},
		{
			"code": "2050",
			"parent": null,
			"type": "liability",
			"names": {
				"en": "Advances received from customers",
				"uk": "Аванси отримані від покупців",
				"de": "Erhaltene Anzahlungen",
				"es": "Anticipos de clientes",
				"fr": "Avances reçues des clients",
				"it": "Anticipi da clienti",
				"pl": "Zaliczki otrzymane od odbiorców",
				"nl": "Vooruitontvangen bedragen",
				"pt": "Adiantamentos de clientes",
				"ja": "前受金",
				"ko": "선수금",
				"zh": "预收账款"
			},
			"currency": true,
			"dims": [
				"client",
				"contract",
				"document"
			]
		},
		{
			"code": "2100",
			"parent": null,
			"type": "liability",
			"names": {
				"en": "Payroll payable",
				"uk": "Розрахунки з оплати праці",
				"de": "Verbindlichkeiten aus Löhnen und Gehältern",
				"es": "Remuneraciones pendientes",
				"fr": "Rémunérations dues",
				"it": "Debiti verso dipendenti",
				"pl": "Zobowiązania z tytułu wynagrodzeń",
				"nl": "Te betalen salarissen",
				"pt": "Salários a pagar",
				"ja": "未払給与",
				"ko": "미지급 급여",
				"zh": "应付职工薪酬"
			},
			"dims": [
				"employee"
			]
		},
		{
			"code": "2200",
			"parent": null,
			"type": "liability",
			"names": {
				"en": "Taxes payable",
				"uk": "Розрахунки з бюджетом",
				"de": "Steuerverbindlichkeiten",
				"es": "Impuestos a pagar",
				"fr": "Dettes fiscales",
				"it": "Debiti tributari",
				"pl": "Zobowiązania podatkowe",
				"nl": "Te betalen belastingen",
				"pt": "Impostos a pagar",
				"ja": "未払税金",
				"ko": "미지급 세금",
				"zh": "应交税费"
			}
		},
		{
			"code": "2210",
			"parent": "2200",
			"type": "liability",
			"names": {
				"en": "Output tax payable",
				"uk": "Податкові зобов'язання з непрямих податків",
				"de": "Umsatzsteuer",
				"es": "Impuesto repercutido",
				"fr": "Taxe collectée",
				"it": "Imposta a debito",
				"pl": "Podatek należny",
				"nl": "Af te dragen omzetbelasting",
				"pt": "Imposto sobre vendas a pagar",
				"ja": "仮受消費税",
				"ko": "예수 부가세",
				"zh": "销项税额"
			},
			"dims": [
				"tax"
			]
		},
		{
			"code": "2220",
			"parent": "2200",
			"type": "liability",
			"names": {
				"en": "Income tax payable",
				"uk": "Податок на прибуток до сплати",
				"de": "Ertragsteuerverbindlichkeiten",
				"es": "Impuesto sobre beneficios a pagar",
				"fr": "Impôt sur les bénéfices à payer",
				"it": "Imposte sul reddito da pagare",
				"pl": "Podatek dochodowy do zapłaty",
				"nl": "Te betalen winstbelasting",
				"pt": "Imposto de renda a pagar",
				"ja": "未払法人税等",
				"ko": "미지급 법인세",
				"zh": "应交所得税"
			}
		},
		{
			"code": "2230",
			"parent": "2200",
			"type": "liability",
			"names": {
				"en": "Payroll taxes payable",
				"uk": "Податки і внески із зарплати",
				"de": "Lohnsteuer und Sozialabgaben",
				"es": "Retenciones y cotizaciones a pagar",
				"fr": "Charges sociales et retenues à payer",
				"it": "Ritenute e contributi da versare",
				"pl": "Podatki i składki od wynagrodzeń",
				"nl": "Loonheffingen en premies",
				"pt": "Encargos e retenções sobre salários",
				"ja": "源泉税・社会保険料預り金",
				"ko": "급여 원천세 및 사회보험료",
				"zh": "应交个税及社保"
			},
			"dims": [
				"tax"
			]
		},
		{
			"code": "2300",
			"parent": null,
			"type": "liability",
			"names": {
				"en": "Short-term borrowings",
				"uk": "Короткострокові позики",
				"de": "Kurzfristige Darlehen",
				"es": "Préstamos a corto plazo",
				"fr": "Emprunts à court terme",
				"it": "Finanziamenti a breve termine",
				"pl": "Krótkoterminowe pożyczki",
				"nl": "Kortlopende leningen",
				"pt": "Empréstimos de curto prazo",
				"ja": "短期借入金",
				"ko": "단기차입금",
				"zh": "短期借款"
			},
			"currency": true,
			"dims": [
				"contract"
			]
		},
		{
			"code": "2400",
			"parent": null,
			"type": "liability",
			"names": {
				"en": "Other payables",
				"uk": "Інша кредиторська заборгованість",
				"de": "Sonstige Verbindlichkeiten",
				"es": "Otros acreedores",
				"fr": "Autres dettes",
				"it": "Altri debiti",
				"pl": "Pozostałe zobowiązania",
				"nl": "Overige schulden",
				"pt": "Outras contas a pagar",
				"ja": "その他の債務",
				"ko": "기타 채무",
				"zh": "其他应付款"
			}
		},
		{
			"code": "2500",
			"parent": null,
			"type": "liability",
			"names": {
				"en": "Long-term borrowings",
				"uk": "Довгострокові позики",
				"de": "Langfristige Darlehen",
				"es": "Préstamos a largo plazo",
				"fr": "Emprunts à long terme",
				"it": "Finanziamenti a lungo termine",
				"pl": "Długoterminowe pożyczki",
				"nl": "Langlopende leningen",
				"pt": "Empréstimos de longo prazo",
				"ja": "長期借入金",
				"ko": "장기차입금",
				"zh": "长期借款"
			},
			"currency": true,
			"dims": [
				"contract"
			]
		},
		{
			"code": "3000",
			"parent": null,
			"type": "equity",
			"names": {
				"en": "Share capital",
				"uk": "Статутний капітал",
				"de": "Gezeichnetes Kapital",
				"es": "Capital social",
				"fr": "Capital social",
				"it": "Capitale sociale",
				"pl": "Kapitał zakładowy",
				"nl": "Aandelenkapitaal",
				"pt": "Capital social",
				"ja": "資本金",
				"ko": "자본금",
				"zh": "实收资本"
			}
		},
		{
			"code": "3100",
			"parent": null,
			"type": "equity",
			"names": {
				"en": "Retained earnings",
				"uk": "Нерозподілений прибуток",
				"de": "Gewinnrücklagen",
				"es": "Resultados acumulados",
				"fr": "Report à nouveau",
				"it": "Utili portati a nuovo",
				"pl": "Zyski zatrzymane",
				"nl": "Ingehouden winst",
				"pt": "Lucros acumulados",
				"ja": "利益剰余金",
				"ko": "이익잉여금",
				"zh": "未分配利润"
			},
			"kind": "active_passive"
		},
		{
			"code": "3200",
			"parent": null,
			"type": "equity",
			"names": {
				"en": "Current year result",
				"uk": "Фінансовий результат поточного року",
				"de": "Jahresergebnis",
				"es": "Resultado del ejercicio",
				"fr": "Résultat de l'exercice",
				"it": "Risultato d'esercizio",
				"pl": "Wynik bieżącego roku",
				"nl": "Resultaat lopend jaar",
				"pt": "Resultado do exercício",
				"ja": "当期純損益",
				"ko": "당기순손익",
				"zh": "本年利润"
			},
			"kind": "active_passive"
		},
		{
			"code": "3300",
			"parent": null,
			"type": "equity",
			"names": {
				"en": "Owner drawings",
				"uk": "Вилучення власника",
				"de": "Privatentnahmen",
				"es": "Retiradas del propietario",
				"fr": "Prélèvements de l'exploitant",
				"it": "Prelievi del titolare",
				"pl": "Wypłaty właściciela",
				"nl": "Privéopnamen",
				"pt": "Retiradas do proprietário",
				"ja": "事業主貸",
				"ko": "소유주 인출",
				"zh": "业主提款"
			}
		},
		{
			"code": "4000",
			"parent": null,
			"type": "income",
			"names": {
				"en": "Revenue",
				"uk": "Доходи від реалізації",
				"de": "Umsatzerlöse",
				"es": "Ingresos ordinarios",
				"fr": "Chiffre d'affaires",
				"it": "Ricavi",
				"pl": "Przychody ze sprzedaży",
				"nl": "Omzet",
				"pt": "Receita",
				"ja": "売上高",
				"ko": "매출",
				"zh": "营业收入"
			}
		},
		{
			"code": "4010",
			"parent": "4000",
			"type": "income",
			"names": {
				"en": "Sales of goods",
				"uk": "Дохід від продажу товарів",
				"de": "Erlöse aus Warenverkauf",
				"es": "Venta de mercaderías",
				"fr": "Ventes de marchandises",
				"it": "Vendita di merci",
				"pl": "Sprzedaż towarów",
				"nl": "Verkoop van goederen",
				"pt": "Venda de mercadorias",
				"ja": "商品売上高",
				"ko": "상품 매출",
				"zh": "商品销售收入"
			},
			"dims": [
				"department",
				"project"
			]
		},
		{
			"code": "4020",
			"parent": "4000",
			"type": "income",
			"names": {
				"en": "Revenue from services",
				"uk": "Дохід від надання послуг",
				"de": "Erlöse aus Dienstleistungen",
				"es": "Prestación de servicios",
				"fr": "Prestations de services",
				"it": "Ricavi da servizi",
				"pl": "Przychody z usług",
				"nl": "Opbrengst uit diensten",
				"pt": "Receita de serviços",
				"ja": "役務収益",
				"ko": "용역 매출",
				"zh": "服务收入"
			},
			"dims": [
				"department",
				"project"
			]
		},
		{
			"code": "4030",
			"parent": "4000",
			"type": "income",
			"names": {
				"en": "Sales returns and discounts",
				"uk": "Повернення і знижки",
				"de": "Erlösschmälerungen",
				"es": "Devoluciones y descuentos sobre ventas",
				"fr": "Retours et remises sur ventes",
				"it": "Resi e sconti su vendite",
				"pl": "Zwroty i rabaty od sprzedaży",
				"nl": "Retouren en kortingen",
				"pt": "Devoluções e descontos sobre vendas",
				"ja": "売上返品・値引",
				"ko": "매출 환입 및 할인",
				"zh": "销售退回与折让"
			},
			"kind": "active",
			"dims": [
				"department",
				"project"
			]
		},
		{
			"code": "4100",
			"parent": null,
			"type": "income",
			"names": {
				"en": "Other income",
				"uk": "Інші доходи",
				"de": "Sonstige Erträge",
				"es": "Otros ingresos",
				"fr": "Autres produits",
				"it": "Altri proventi",
				"pl": "Pozostałe przychody",
				"nl": "Overige opbrengsten",
				"pt": "Outras receitas",
				"ja": "その他の収益",
				"ko": "기타 수익",
				"zh": "其他收益"
			}
		},
		{
			"code": "4110",
			"parent": "4100",
			"type": "income",
			"names": {
				"en": "Foreign exchange gains",
				"uk": "Позитивні курсові різниці",
				"de": "Kursgewinne",
				"es": "Diferencias positivas de cambio",
				"fr": "Gains de change",
				"it": "Utili su cambi",
				"pl": "Dodatnie różnice kursowe",
				"nl": "Koerswinsten",
				"pt": "Ganhos cambiais",
				"ja": "為替差益",
				"ko": "외환차익",
				"zh": "汇兑收益"
			}
		},
		{
			"code": "4120",
			"parent": "4100",
			"type": "income",
			"names": {
				"en": "Other operating income",
				"uk": "Інші операційні доходи",
				"de": "Sonstige betriebliche Erträge",
				"es": "Otros ingresos de explotación",
				"fr": "Autres produits d'exploitation",
				"it": "Altri proventi operativi",
				"pl": "Pozostałe przychody operacyjne",
				"nl": "Overige bedrijfsopbrengsten",
				"pt": "Outras receitas operacionais",
				"ja": "その他の営業収益",
				"ko": "기타 영업수익",
				"zh": "其他业务收入"
			}
		},
		{
			"code": "5000",
			"parent": null,
			"type": "expense",
			"names": {
				"en": "Cost of sales",
				"uk": "Собівартість реалізації",
				"de": "Umsatzkosten",
				"es": "Coste de ventas",
				"fr": "Coût des ventes",
				"it": "Costo del venduto",
				"pl": "Koszt sprzedaży",
				"nl": "Kostprijs van de omzet",
				"pt": "Custo das vendas",
				"ja": "売上原価",
				"ko": "매출원가",
				"zh": "营业成本"
			}
		},
		{
			"code": "5010",
			"parent": "5000",
			"type": "expense",
			"names": {
				"en": "Cost of goods sold",
				"uk": "Собівартість реалізованих товарів",
				"de": "Wareneinsatz",
				"es": "Coste de mercaderías vendidas",
				"fr": "Coût des marchandises vendues",
				"it": "Costo delle merci vendute",
				"pl": "Wartość sprzedanych towarów",
				"nl": "Kostprijs verkochte goederen",
				"pt": "Custo das mercadorias vendidas",
				"ja": "商品売上原価",
				"ko": "상품 매출원가",
				"zh": "商品销售成本"
			},
			"dims": [
				"department",
				"project"
			]
		},
		{
			"code": "5020",
			"parent": "5000",
			"type": "expense",
			"names": {
				"en": "Cost of services",
				"uk": "Собівартість послуг",
				"de": "Kosten der Dienstleistungen",
				"es": "Coste de servicios",
				"fr": "Coût des services",
				"it": "Costo dei servizi",
				"pl": "Koszt usług",
				"nl": "Kostprijs van diensten",
				"pt": "Custo dos serviços",
				"ja": "役務原価",
				"ko": "용역 원가",
				"zh": "服务成本"
			},
			"dims": [
				"department",
				"project"
			]
		},
		{
			"code": "6000",
			"parent": null,
			"type": "expense",
			"names": {
				"en": "Operating expenses",
				"uk": "Операційні витрати",
				"de": "Betriebliche Aufwendungen",
				"es": "Gastos de explotación",
				"fr": "Charges d'exploitation",
				"it": "Costi operativi",
				"pl": "Koszty operacyjne",
				"nl": "Bedrijfskosten",
				"pt": "Despesas operacionais",
				"ja": "営業費用",
				"ko": "영업비용",
				"zh": "营业费用"
			}
		},
		{
			"code": "6010",
			"parent": "6000",
			"type": "expense",
			"names": {
				"en": "Salaries and wages",
				"uk": "Витрати на оплату праці",
				"de": "Löhne und Gehälter",
				"es": "Sueldos y salarios",
				"fr": "Salaires et traitements",
				"it": "Salari e stipendi",
				"pl": "Wynagrodzenia",
				"nl": "Lonen en salarissen",
				"pt": "Salários e ordenados",
				"ja": "給料手当",
				"ko": "급여",
				"zh": "工资费用"
			},
			"dims": [
				"department",
				"project"
			]
		},
		{
			"code": "6015",
			"parent": "6000",
			"type": "expense",
			"names": {
				"en": "Social contributions",
				"uk": "Соціальні внески",
				"de": "Sozialabgaben",
				"es": "Seguridad social a cargo de la empresa",
				"fr": "Charges sociales",
				"it": "Oneri sociali",
				"pl": "Składki na ubezpieczenia społeczne",
				"nl": "Sociale lasten",
				"pt": "Encargos sociais",
				"ja": "法定福利費",
				"ko": "사회보험료",
				"zh": "社会保险费"
			},
			"dims": [
				"department",
				"project"
			]
		},
		{
			"code": "6020",
			"parent": "6000",
			"type": "expense",
			"names": {
				"en": "Rent",
				"uk": "Оренда",
				"de": "Miete",
				"es": "Arrendamientos",
				"fr": "Loyers",
				"it": "Affitti",
				"pl": "Czynsz",
				"nl": "Huur",
				"pt": "Aluguéis",
				"ja": "地代家賃",
				"ko": "임차료",
				"zh": "租金"
			},
			"dims": [
				"department",
				"project"
			]
		},
		{
			"code": "6030",
			"parent": "6000",
			"type": "expense",
			"names": {
				"en": "Marketing and advertising",
				"uk": "Маркетинг і реклама",
				"de": "Marketing und Werbung",
				"es": "Marketing y publicidad",
				"fr": "Marketing et publicité",
				"it": "Marketing e pubblicità",
				"pl": "Marketing i reklama",
				"nl": "Marketing en reclame",
				"pt": "Marketing e publicidade",
				"ja": "広告宣伝費",
				"ko": "마케팅 및 광고비",
				"zh": "市场推广费"
			},
			"dims": [
				"department",
				"project"
			]
		},
		{
			"code": "6040",
			"parent": "6000",
			"type": "expense",
			"names": {
				"en": "Bank and payment fees",
				"uk": "Банківські та платіжні комісії",
				"de": "Bank- und Zahlungsgebühren",
				"es": "Comisiones bancarias y de pago",
				"fr": "Frais bancaires et de paiement",
				"it": "Commissioni bancarie e di pagamento",
				"pl": "Opłaty bankowe i płatnicze",
				"nl": "Bank- en betaalkosten",
				"pt": "Taxas bancárias e de pagamento",
				"ja": "支払手数料",
				"ko": "은행 및 결제 수수료",
				"zh": "银行及支付手续费"
			},
			"dims": [
				"money_account"
			]
		},
		{
			"code": "6050",
			"parent": "6000",
			"type": "expense",
			"names": {
				"en": "Depreciation and amortization",
				"uk": "Амортизація",
				"de": "Abschreibungen",
				"es": "Amortizaciones",
				"fr": "Dotations aux amortissements",
				"it": "Ammortamenti",
				"pl": "Amortyzacja",
				"nl": "Afschrijvingen",
				"pt": "Depreciação e amortização",
				"ja": "減価償却費",
				"ko": "감가상각비",
				"zh": "折旧与摊销"
			},
			"dims": [
				"department"
			]
		},
		{
			"code": "6060",
			"parent": "6000",
			"type": "expense",
			"names": {
				"en": "Delivery and logistics",
				"uk": "Доставка і логістика",
				"de": "Versand und Logistik",
				"es": "Envíos y logística",
				"fr": "Livraison et logistique",
				"it": "Spedizioni e logistica",
				"pl": "Dostawa i logistyka",
				"nl": "Verzending en logistiek",
				"pt": "Entrega e logística",
				"ja": "運送費",
				"ko": "배송 및 물류비",
				"zh": "运输物流费"
			},
			"dims": [
				"department",
				"project"
			]
		},
		{
			"code": "6070",
			"parent": "6000",
			"type": "expense",
			"names": {
				"en": "Office and utilities",
				"uk": "Офісні та комунальні витрати",
				"de": "Büro- und Nebenkosten",
				"es": "Oficina y suministros",
				"fr": "Frais de bureau et charges",
				"it": "Spese d'ufficio e utenze",
				"pl": "Koszty biurowe i media",
				"nl": "Kantoor- en nutskosten",
				"pt": "Escritório e utilidades",
				"ja": "事務所費・水道光熱費",
				"ko": "사무 및 공과금",
				"zh": "办公及水电费"
			},
			"dims": [
				"department"
			]
		},
		{
			"code": "6090",
			"parent": "6000",
			"type": "expense",
			"names": {
				"en": "Other operating expenses",
				"uk": "Інші операційні витрати",
				"de": "Sonstige betriebliche Aufwendungen",
				"es": "Otros gastos de explotación",
				"fr": "Autres charges d'exploitation",
				"it": "Altri costi operativi",
				"pl": "Pozostałe koszty operacyjne",
				"nl": "Overige bedrijfskosten",
				"pt": "Outras despesas operacionais",
				"ja": "その他の営業費用",
				"ko": "기타 영업비용",
				"zh": "其他营业费用"
			},
			"dims": [
				"department",
				"project"
			]
		},
		{
			"code": "7000",
			"parent": null,
			"type": "expense",
			"names": {
				"en": "Finance costs",
				"uk": "Фінансові витрати",
				"de": "Finanzaufwendungen",
				"es": "Gastos financieros",
				"fr": "Charges financières",
				"it": "Oneri finanziari",
				"pl": "Koszty finansowe",
				"nl": "Financiële lasten",
				"pt": "Despesas financeiras",
				"ja": "金融費用",
				"ko": "금융비용",
				"zh": "财务费用"
			}
		},
		{
			"code": "7010",
			"parent": "7000",
			"type": "expense",
			"names": {
				"en": "Interest expense",
				"uk": "Відсотки за позиками",
				"de": "Zinsaufwand",
				"es": "Intereses",
				"fr": "Charges d'intérêts",
				"it": "Interessi passivi",
				"pl": "Odsetki",
				"nl": "Rentelasten",
				"pt": "Despesas com juros",
				"ja": "支払利息",
				"ko": "이자비용",
				"zh": "利息支出"
			},
			"dims": [
				"contract"
			]
		},
		{
			"code": "7020",
			"parent": "7000",
			"type": "expense",
			"names": {
				"en": "Foreign exchange losses",
				"uk": "Негативні курсові різниці",
				"de": "Kursverluste",
				"es": "Diferencias negativas de cambio",
				"fr": "Pertes de change",
				"it": "Perdite su cambi",
				"pl": "Ujemne różnice kursowe",
				"nl": "Koersverliezen",
				"pt": "Perdas cambiais",
				"ja": "為替差損",
				"ko": "외환차손",
				"zh": "汇兑损失"
			}
		},
		{
			"code": "8000",
			"parent": null,
			"type": "expense",
			"names": {
				"en": "Income tax expense",
				"uk": "Витрати з податку на прибуток",
				"de": "Ertragsteueraufwand",
				"es": "Gasto por impuesto sobre beneficios",
				"fr": "Charge d'impôt sur les bénéfices",
				"it": "Imposte sul reddito",
				"pl": "Podatek dochodowy",
				"nl": "Winstbelasting",
				"pt": "Despesa de imposto de renda",
				"ja": "法人税等",
				"ko": "법인세비용",
				"zh": "所得税费用"
			}
		},
		{
			"code": "9000",
			"parent": null,
			"type": "off_balance",
			"names": {
				"en": "Off-balance accounts",
				"uk": "Позабалансові рахунки",
				"de": "Außerbilanzielle Konten",
				"es": "Cuentas de orden",
				"fr": "Comptes hors bilan",
				"it": "Conti d'ordine",
				"pl": "Konta pozabilansowe",
				"nl": "Posten buiten de balans",
				"pt": "Contas extrapatrimoniais",
				"ja": "オフバランス勘定",
				"ko": "부외 계정",
				"zh": "表外科目"
			}
		},
		{
			"code": "9010",
			"parent": "9000",
			"type": "off_balance",
			"names": {
				"en": "Goods received on consignment",
				"uk": "Товари на відповідальному зберіганні",
				"de": "Kommissionsware",
				"es": "Mercancías en depósito",
				"fr": "Marchandises en consignation",
				"it": "Merci in conto deposito",
				"pl": "Towary w komisie",
				"nl": "Consignatiegoederen",
				"pt": "Mercadorias em consignação",
				"ja": "受託商品",
				"ko": "수탁 상품",
				"zh": "代管商品"
			},
			"quantity": true,
			"dims": [
				"supplier",
				"product"
			]
		},
		{
			"code": "9020",
			"parent": "9000",
			"type": "off_balance",
			"names": {
				"en": "Guarantees issued and received",
				"uk": "Гарантії видані й отримані",
				"de": "Bürgschaften und Garantien",
				"es": "Garantías concedidas y recibidas",
				"fr": "Garanties données et reçues",
				"it": "Garanzie prestate e ricevute",
				"pl": "Gwarancje udzielone i otrzymane",
				"nl": "Verstrekte en ontvangen garanties",
				"pt": "Garantias prestadas e recebidas",
				"ja": "保証債務",
				"ko": "지급 및 수취 보증",
				"zh": "担保事项"
			},
			"dims": [
				"contract"
			]
		},
		{
			"code": "9030",
			"parent": "9000",
			"type": "off_balance",
			"names": {
				"en": "Goods of others in custody",
				"uk": "Чужі товари на зберіганні",
				"de": "Fremde Ware in Verwahrung",
				"es": "Mercancías ajenas en custodia",
				"fr": "Marchandises de tiers en dépôt",
				"it": "Merci di terzi in custodia",
				"pl": "Obce towary na przechowaniu",
				"nl": "Goederen van derden in bewaring",
				"pt": "Mercadorias de terceiros à guarda",
				"ja": "保管中の他社商品",
				"ko": "보관 중인 타사 상품",
				"zh": "代保管他方商品"
			},
			"quantity": true,
			"dims": [
				"supplier",
				"product"
			]
		},
		{
			"code": "9040",
			"parent": "9000",
			"type": "off_balance",
			"names": {
				"en": "Materials of customers for processing",
				"uk": "Матеріали замовників у переробці",
				"de": "Beigestelltes Kundenmaterial",
				"es": "Materiales de clientes para transformar",
				"fr": "Matières des clients à façonner",
				"it": "Materiali di clienti in lavorazione",
				"pl": "Materiały klientów do przerobu",
				"nl": "Materiaal van klanten voor bewerking",
				"pt": "Materiais de clientes para transformação",
				"ja": "受託加工材料",
				"ko": "수탁가공 자재",
				"zh": "受托加工物资"
			},
			"quantity": true,
			"dims": [
				"supplier",
				"product"
			]
		},
		{
			"code": "9090",
			"parent": "9000",
			"type": "off_balance",
			"names": {
				"en": "Off-balance contra account",
				"uk": "Допоміжний позабалансовий рахунок",
				"de": "Gegenkonto außerbilanziell",
				"es": "Contrapartida de cuentas de orden",
				"fr": "Contrepartie hors bilan",
				"it": "Contropartita conti d'ordine",
				"pl": "Konto przeciwstawne pozabilansowe",
				"nl": "Tegenrekening buiten de balans",
				"pt": "Contrapartida extrapatrimonial",
				"ja": "オフバランス対照勘定",
				"ko": "부외 상대 계정",
				"zh": "表外对应科目"
			}
		}
	],
};
