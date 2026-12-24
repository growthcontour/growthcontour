"use strict";

/**
 * Форми фінзвітності ядра для плану "Generic IFRS" (L12): баланс, P&L, рух коштів (прямий і непрямий методи), зміни капіталу.
 * Рядок: code, names, formula (функції cb / ob / dt / ct / net / corr / row — див. controllers/accounting/statements.js), level, bold, header.
 * Пакети країн ставлять свої форми через statements.registerForm(form).
 */
module.exports = [
	{
		"code": "ifrs_balance",
		"kind": "balance",
		"standard": "IFRS",
		"names": {
			"en": "Statement of financial position",
			"uk": "Баланс (звіт про фінансовий стан)",
			"de": "Bilanz",
			"es": "Estado de situación financiera",
			"fr": "État de la situation financière",
			"it": "Situazione patrimoniale-finanziaria",
			"pl": "Sprawozdanie z sytuacji finansowej",
			"nl": "Balans",
			"pt": "Demonstração da posição financeira",
			"ja": "財政状態計算書",
			"ko": "재무상태표",
			"zh": "财务状况表"
		},
		"rows": [
			{
				"code": "A",
				"names": {
					"en": "Assets",
					"uk": "Активи",
					"de": "Aktiva",
					"es": "Activos",
					"fr": "Actifs",
					"it": "Attività",
					"pl": "Aktywa",
					"nl": "Activa",
					"pt": "Ativos",
					"ja": "資産",
					"ko": "자산",
					"zh": "资产"
				},
				"level": 0,
				"bold": true,
				"header": true
			},
			{
				"code": "A10",
				"names": {
					"en": "Cash and cash equivalents",
					"uk": "Гроші та їх еквіваленти",
					"de": "Zahlungsmittel",
					"es": "Efectivo y equivalentes",
					"fr": "Trésorerie",
					"it": "Disponibilità liquide",
					"pl": "Środki pieniężne",
					"nl": "Liquide middelen",
					"pt": "Caixa e equivalentes",
					"ja": "現金及び現金同等物",
					"ko": "현금및현금성자산",
					"zh": "现金及现金等价物"
				},
				"level": 1,
				"formula": "cb(\"10\")"
			},
			{
				"code": "A20",
				"names": {
					"en": "Trade and other receivables",
					"uk": "Дебіторська заборгованість",
					"de": "Forderungen",
					"es": "Deudores comerciales",
					"fr": "Créances",
					"it": "Crediti commerciali",
					"pl": "Należności",
					"nl": "Vorderingen",
					"pt": "Contas a receber",
					"ja": "売掛金及びその他の債権",
					"ko": "매출채권 및 기타채권",
					"zh": "应收款项"
				},
				"level": 1,
				"formula": "cb(\"11\")+cb(\"12\")"
			},
			{
				"code": "A30",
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
				},
				"level": 1,
				"formula": "cb(\"13\")"
			},
			{
				"code": "A40",
				"names": {
					"en": "Prepaid expenses",
					"uk": "Витрати майбутніх періодів",
					"de": "Aktive Rechnungsabgrenzung",
					"es": "Gastos anticipados",
					"fr": "Charges constatées d'avance",
					"it": "Risconti attivi",
					"pl": "Rozliczenia międzyokresowe",
					"nl": "Vooruitbetaalde kosten",
					"pt": "Despesas antecipadas",
					"ja": "前払費用",
					"ko": "선급비용",
					"zh": "预付费用"
				},
				"level": 1,
				"formula": "cb(\"14\")"
			},
			{
				"code": "A50",
				"names": {
					"en": "Property, plant and equipment",
					"uk": "Основні засоби",
					"de": "Sachanlagen",
					"es": "Inmovilizado material",
					"fr": "Immobilisations corporelles",
					"it": "Immobili, impianti e macchinari",
					"pl": "Rzeczowe aktywa trwałe",
					"nl": "Materiële vaste activa",
					"pt": "Ativo fixo tangível",
					"ja": "有形固定資産",
					"ko": "유형자산",
					"zh": "固定资产"
				},
				"level": 1,
				"formula": "cb(\"15\")"
			},
			{
				"code": "A60",
				"names": {
					"en": "Intangible assets",
					"uk": "Нематеріальні активи",
					"de": "Immaterielle Vermögenswerte",
					"es": "Activos intangibles",
					"fr": "Immobilisations incorporelles",
					"it": "Attività immateriali",
					"pl": "Wartości niematerialne",
					"nl": "Immateriële activa",
					"pt": "Ativos intangíveis",
					"ja": "無形資産",
					"ko": "무형자산",
					"zh": "无形资产"
				},
				"level": 1,
				"formula": "cb(\"16\")"
			},
			{
				"code": "A99",
				"names": {
					"en": "Total assets",
					"uk": "Усього активів",
					"de": "Summe Aktiva",
					"es": "Total activos",
					"fr": "Total actifs",
					"it": "Totale attività",
					"pl": "Aktywa razem",
					"nl": "Totaal activa",
					"pt": "Total do ativo",
					"ja": "資産合計",
					"ko": "자산총계",
					"zh": "资产总计"
				},
				"level": 0,
				"formula": "row(\"A10\")+row(\"A20\")+row(\"A30\")+row(\"A40\")+row(\"A50\")+row(\"A60\")",
				"bold": true
			},
			{
				"code": "L",
				"names": {
					"en": "Liabilities",
					"uk": "Зобов'язання",
					"de": "Verbindlichkeiten",
					"es": "Pasivos",
					"fr": "Passifs",
					"it": "Passività",
					"pl": "Zobowiązania",
					"nl": "Verplichtingen",
					"pt": "Passivos",
					"ja": "負債",
					"ko": "부채",
					"zh": "负债"
				},
				"level": 0,
				"bold": true,
				"header": true
			},
			{
				"code": "L10",
				"names": {
					"en": "Trade payables and advances received",
					"uk": "Кредиторська заборгованість і отримані аванси",
					"de": "Verbindlichkeiten aus L. u. L. und erhaltene Anzahlungen",
					"es": "Acreedores comerciales y anticipos",
					"fr": "Dettes fournisseurs et avances reçues",
					"it": "Debiti commerciali e anticipi",
					"pl": "Zobowiązania handlowe i zaliczki",
					"nl": "Handelsschulden en ontvangen voorschotten",
					"pt": "Fornecedores e adiantamentos",
					"ja": "買掛金及び前受金",
					"ko": "매입채무 및 선수금",
					"zh": "应付账款及预收款"
				},
				"level": 1,
				"formula": "-cb(\"20\")"
			},
			{
				"code": "L20",
				"names": {
					"en": "Payroll payable",
					"uk": "Розрахунки з оплати праці",
					"de": "Lohnverbindlichkeiten",
					"es": "Sueldos a pagar",
					"fr": "Dettes salariales",
					"it": "Debiti verso dipendenti",
					"pl": "Zobowiązania płacowe",
					"nl": "Te betalen lonen",
					"pt": "Salários a pagar",
					"ja": "未払給与",
					"ko": "미지급급여",
					"zh": "应付职工薪酬"
				},
				"level": 1,
				"formula": "-cb(\"21\")"
			},
			{
				"code": "L30",
				"names": {
					"en": "Taxes payable",
					"uk": "Розрахунки з податків",
					"de": "Steuerverbindlichkeiten",
					"es": "Impuestos a pagar",
					"fr": "Dettes fiscales",
					"it": "Debiti tributari",
					"pl": "Zobowiązania podatkowe",
					"nl": "Te betalen belastingen",
					"pt": "Impostos a pagar",
					"ja": "未払税金",
					"ko": "미지급세금",
					"zh": "应交税费"
				},
				"level": 1,
				"formula": "-cb(\"22\")"
			},
			{
				"code": "L40",
				"names": {
					"en": "Borrowings",
					"uk": "Позики",
					"de": "Finanzverbindlichkeiten",
					"es": "Préstamos",
					"fr": "Emprunts",
					"it": "Finanziamenti",
					"pl": "Kredyty i pożyczki",
					"nl": "Leningen",
					"pt": "Empréstimos",
					"ja": "借入金",
					"ko": "차입금",
					"zh": "借款"
				},
				"level": 1,
				"formula": "-cb(\"23\")-cb(\"25\")"
			},
			{
				"code": "L50",
				"names": {
					"en": "Other payables",
					"uk": "Інші зобов'язання",
					"de": "Sonstige Verbindlichkeiten",
					"es": "Otros acreedores",
					"fr": "Autres dettes",
					"it": "Altri debiti",
					"pl": "Pozostałe zobowiązania",
					"nl": "Overige schulden",
					"pt": "Outras contas a pagar",
					"ja": "その他の債務",
					"ko": "기타채무",
					"zh": "其他应付款"
				},
				"level": 1,
				"formula": "-cb(\"24\")"
			},
			{
				"code": "L99",
				"names": {
					"en": "Total liabilities",
					"uk": "Усього зобов'язань",
					"de": "Summe Verbindlichkeiten",
					"es": "Total pasivos",
					"fr": "Total passifs",
					"it": "Totale passività",
					"pl": "Zobowiązania razem",
					"nl": "Totaal verplichtingen",
					"pt": "Total do passivo",
					"ja": "負債合計",
					"ko": "부채총계",
					"zh": "负债合计"
				},
				"level": 0,
				"formula": "row(\"L10\")+row(\"L20\")+row(\"L30\")+row(\"L40\")+row(\"L50\")",
				"bold": true
			},
			{
				"code": "E",
				"names": {
					"en": "Equity",
					"uk": "Власний капітал",
					"de": "Eigenkapital",
					"es": "Patrimonio neto",
					"fr": "Capitaux propres",
					"it": "Patrimonio netto",
					"pl": "Kapitał własny",
					"nl": "Eigen vermogen",
					"pt": "Capital próprio",
					"ja": "純資産",
					"ko": "자본",
					"zh": "所有者权益"
				},
				"level": 0,
				"bold": true,
				"header": true
			},
			{
				"code": "E10",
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
				},
				"level": 1,
				"formula": "-cb(\"30\")"
			},
			{
				"code": "E20",
				"names": {
					"en": "Retained earnings",
					"uk": "Нерозподілений прибуток",
					"de": "Gewinnrücklagen",
					"es": "Resultados acumulados",
					"fr": "Report à nouveau",
					"it": "Utili portati a nuovo",
					"pl": "Zyski zatrzymane",
					"nl": "Overige reserves",
					"pt": "Resultados transitados",
					"ja": "利益剰余金",
					"ko": "이익잉여금",
					"zh": "未分配利润"
				},
				"level": 1,
				"formula": "-cb(\"31\")-cb(\"33\")"
			},
			{
				"code": "E30",
				"names": {
					"en": "Current year result",
					"uk": "Фінрезультат поточного року",
					"de": "Jahresergebnis",
					"es": "Resultado del ejercicio",
					"fr": "Résultat de l'exercice",
					"it": "Risultato dell'esercizio",
					"pl": "Wynik bieżącego roku",
					"nl": "Resultaat lopend jaar",
					"pt": "Resultado do exercício",
					"ja": "当期純損益",
					"ko": "당기순손익",
					"zh": "本年利润"
				},
				"level": 1,
				"formula": "-(cb(\"32\")+cb(\"4\")+cb(\"5\")+cb(\"6\")+cb(\"7\")+cb(\"8\"))"
			},
			{
				"code": "E99",
				"names": {
					"en": "Total equity",
					"uk": "Усього власного капіталу",
					"de": "Summe Eigenkapital",
					"es": "Total patrimonio neto",
					"fr": "Total capitaux propres",
					"it": "Totale patrimonio netto",
					"pl": "Kapitał własny razem",
					"nl": "Totaal eigen vermogen",
					"pt": "Total do capital próprio",
					"ja": "純資産合計",
					"ko": "자본총계",
					"zh": "所有者权益合计"
				},
				"level": 0,
				"formula": "row(\"E10\")+row(\"E20\")+row(\"E30\")",
				"bold": true
			},
			{
				"code": "LE99",
				"names": {
					"en": "Total liabilities and equity",
					"uk": "Усього зобов'язань і капіталу",
					"de": "Summe Passiva",
					"es": "Total pasivos y patrimonio",
					"fr": "Total passifs et capitaux propres",
					"it": "Totale passività e patrimonio",
					"pl": "Pasywa razem",
					"nl": "Totaal passiva",
					"pt": "Total do passivo e capital",
					"ja": "負債純資産合計",
					"ko": "부채와자본총계",
					"zh": "负债和所有者权益总计"
				},
				"level": 0,
				"formula": "row(\"L99\")+row(\"E99\")",
				"bold": true
			}
		],
		"checks": [
			{
				"code": "balanced",
				"names": {
					"en": "Assets equal liabilities and equity",
					"uk": "Активи дорівнюють пасивам",
					"de": "Aktiva gleich Passiva",
					"es": "Activos igual a pasivos y patrimonio",
					"fr": "Actif égal au passif",
					"it": "Attività pari a passività e patrimonio",
					"pl": "Aktywa równe pasywom",
					"nl": "Activa gelijk aan passiva",
					"pt": "Ativo igual a passivo e capital",
					"ja": "資産と負債純資産が一致",
					"ko": "자산과 부채·자본 일치",
					"zh": "资产等于负债和所有者权益"
				},
				"formula": "row(\"A99\")-row(\"LE99\")"
			}
		],
		"chart": "generic_ifrs"
	},
	{
		"code": "ifrs_pl",
		"kind": "pl",
		"standard": "IFRS",
		"names": {
			"en": "Statement of profit or loss",
			"uk": "Звіт про фінансові результати",
			"de": "Gewinn- und Verlustrechnung",
			"es": "Cuenta de resultados",
			"fr": "Compte de résultat",
			"it": "Conto economico",
			"pl": "Rachunek zysków i strat",
			"nl": "Winst-en-verliesrekening",
			"pt": "Demonstração dos resultados",
			"ja": "損益計算書",
			"ko": "손익계산서",
			"zh": "利润表"
		},
		"rows": [
			{
				"code": "P10",
				"names": {
					"en": "Revenue",
					"uk": "Дохід від реалізації",
					"de": "Umsatzerlöse",
					"es": "Ingresos ordinarios",
					"fr": "Chiffre d'affaires",
					"it": "Ricavi",
					"pl": "Przychody ze sprzedaży",
					"nl": "Omzet",
					"pt": "Receitas",
					"ja": "売上高",
					"ko": "매출액",
					"zh": "营业收入"
				},
				"level": 0,
				"formula": "-net(\"40\")",
				"bold": true
			},
			{
				"code": "P20",
				"names": {
					"en": "Cost of sales",
					"uk": "Собівартість реалізації",
					"de": "Umsatzkosten",
					"es": "Coste de ventas",
					"fr": "Coût des ventes",
					"it": "Costo del venduto",
					"pl": "Koszt własny sprzedaży",
					"nl": "Kostprijs van de omzet",
					"pt": "Custo das vendas",
					"ja": "売上原価",
					"ko": "매출원가",
					"zh": "营业成本"
				},
				"level": 1,
				"formula": "-net(\"5\")"
			},
			{
				"code": "P30",
				"names": {
					"en": "Gross profit",
					"uk": "Валовий прибуток",
					"de": "Bruttoergebnis",
					"es": "Margen bruto",
					"fr": "Marge brute",
					"it": "Margine lordo",
					"pl": "Zysk brutto ze sprzedaży",
					"nl": "Brutowinst",
					"pt": "Lucro bruto",
					"ja": "売上総利益",
					"ko": "매출총이익",
					"zh": "毛利"
				},
				"level": 0,
				"formula": "row(\"P10\")+row(\"P20\")",
				"bold": true
			},
			{
				"code": "P40",
				"names": {
					"en": "Other income",
					"uk": "Інші доходи",
					"de": "Sonstige Erträge",
					"es": "Otros ingresos",
					"fr": "Autres produits",
					"it": "Altri ricavi",
					"pl": "Pozostałe przychody",
					"nl": "Overige opbrengsten",
					"pt": "Outros rendimentos",
					"ja": "その他の収益",
					"ko": "기타수익",
					"zh": "其他收益"
				},
				"level": 1,
				"formula": "-net(\"41\")"
			},
			{
				"code": "P50",
				"names": {
					"en": "Operating expenses",
					"uk": "Операційні витрати",
					"de": "Betriebliche Aufwendungen",
					"es": "Gastos de explotación",
					"fr": "Charges d'exploitation",
					"it": "Costi operativi",
					"pl": "Koszty operacyjne",
					"nl": "Bedrijfskosten",
					"pt": "Gastos operacionais",
					"ja": "営業費用",
					"ko": "영업비용",
					"zh": "营业费用"
				},
				"level": 1,
				"formula": "-net(\"6\")"
			},
			{
				"code": "P60",
				"names": {
					"en": "Operating profit",
					"uk": "Операційний прибуток",
					"de": "Betriebsergebnis",
					"es": "Resultado de explotación",
					"fr": "Résultat d'exploitation",
					"it": "Risultato operativo",
					"pl": "Zysk operacyjny",
					"nl": "Bedrijfsresultaat",
					"pt": "Resultado operacional",
					"ja": "営業利益",
					"ko": "영업이익",
					"zh": "营业利润"
				},
				"level": 0,
				"formula": "row(\"P30\")+row(\"P40\")+row(\"P50\")",
				"bold": true
			},
			{
				"code": "P70",
				"names": {
					"en": "Finance costs",
					"uk": "Фінансові витрати",
					"de": "Finanzaufwendungen",
					"es": "Gastos financieros",
					"fr": "Charges financières",
					"it": "Oneri finanziari",
					"pl": "Koszty finansowe",
					"nl": "Financiële lasten",
					"pt": "Gastos financeiros",
					"ja": "金融費用",
					"ko": "금융비용",
					"zh": "财务费用"
				},
				"level": 1,
				"formula": "-net(\"7\")"
			},
			{
				"code": "P80",
				"names": {
					"en": "Profit before tax",
					"uk": "Прибуток до оподаткування",
					"de": "Ergebnis vor Steuern",
					"es": "Resultado antes de impuestos",
					"fr": "Résultat avant impôt",
					"it": "Risultato ante imposte",
					"pl": "Zysk przed opodatkowaniem",
					"nl": "Resultaat voor belasting",
					"pt": "Resultado antes de impostos",
					"ja": "税引前利益",
					"ko": "법인세차감전순이익",
					"zh": "利润总额"
				},
				"level": 0,
				"formula": "row(\"P60\")+row(\"P70\")",
				"bold": true
			},
			{
				"code": "P90",
				"names": {
					"en": "Income tax expense",
					"uk": "Податок на прибуток",
					"de": "Ertragsteuern",
					"es": "Impuesto sobre beneficios",
					"fr": "Impôt sur le résultat",
					"it": "Imposte sul reddito",
					"pl": "Podatek dochodowy",
					"nl": "Winstbelasting",
					"pt": "Imposto sobre o rendimento",
					"ja": "法人税等",
					"ko": "법인세비용",
					"zh": "所得税费用"
				},
				"level": 1,
				"formula": "-net(\"8\")"
			},
			{
				"code": "P99",
				"names": {
					"en": "Profit for the period",
					"uk": "Чистий прибуток (збиток)",
					"de": "Periodenergebnis",
					"es": "Resultado del periodo",
					"fr": "Résultat net",
					"it": "Utile (perdita) del periodo",
					"pl": "Zysk (strata) netto",
					"nl": "Nettoresultaat",
					"pt": "Resultado líquido",
					"ja": "当期純利益",
					"ko": "당기순이익",
					"zh": "净利润"
				},
				"level": 0,
				"formula": "row(\"P80\")+row(\"P90\")",
				"bold": true
			}
		],
		"checks": [
			{
				"code": "result",
				"names": {
					"en": "Profit equals net income and expenses",
					"uk": "Прибуток дорівнює доходам мінус витрати",
					"de": "Ergebnis gleich Erträge minus Aufwendungen",
					"es": "Resultado igual a ingresos menos gastos",
					"fr": "Résultat égal produits moins charges",
					"it": "Risultato pari a ricavi meno costi",
					"pl": "Wynik równy przychodom minus koszty",
					"nl": "Resultaat gelijk aan opbrengsten min kosten",
					"pt": "Resultado igual a receitas menos gastos",
					"ja": "利益は収益から費用を引いた額",
					"ko": "이익은 수익에서 비용을 뺀 값",
					"zh": "利润等于收入减费用"
				},
				"formula": "row(\"P99\")-(-(net(\"4\")+net(\"5\")+net(\"6\")+net(\"7\")+net(\"8\")))"
			}
		],
		"chart": "generic_ifrs"
	},
	{
		"code": "ifrs_cashflow",
		"kind": "cashflow",
		"standard": "IFRS",
		"names": {
			"en": "Statement of cash flows (direct method)",
			"uk": "Звіт про рух грошових коштів (прямий метод)",
			"de": "Kapitalflussrechnung (direkte Methode)",
			"es": "Estado de flujos de efectivo (método directo)",
			"fr": "Tableau des flux de trésorerie (méthode directe)",
			"it": "Rendiconto finanziario (metodo diretto)",
			"pl": "Rachunek przepływów pieniężnych (metoda bezpośrednia)",
			"nl": "Kasstroomoverzicht (directe methode)",
			"pt": "Demonstração dos fluxos de caixa (método direto)",
			"ja": "キャッシュ・フロー計算書（直接法）",
			"ko": "현금흐름표(직접법)",
			"zh": "现金流量表（直接法）"
		},
		"rows": [
			{
				"code": "C0",
				"names": {
					"en": "Cash at the beginning of the period",
					"uk": "Залишок коштів на початок періоду",
					"de": "Zahlungsmittel am Periodenanfang",
					"es": "Efectivo al inicio del periodo",
					"fr": "Trésorerie à l'ouverture",
					"it": "Disponibilità a inizio periodo",
					"pl": "Środki pieniężne na początek okresu",
					"nl": "Liquide middelen begin periode",
					"pt": "Caixa no início do período",
					"ja": "期首現金残高",
					"ko": "기초 현금",
					"zh": "期初现金余额"
				},
				"level": 0,
				"formula": "ob(\"10\")",
				"bold": true
			},
			{
				"code": "C1",
				"names": {
					"en": "Operating activities",
					"uk": "Операційна діяльність",
					"de": "Betriebliche Tätigkeit",
					"es": "Actividades de explotación",
					"fr": "Activités opérationnelles",
					"it": "Attività operativa",
					"pl": "Działalność operacyjna",
					"nl": "Operationele activiteiten",
					"pt": "Atividades operacionais",
					"ja": "営業活動",
					"ko": "영업활동",
					"zh": "经营活动"
				},
				"level": 0,
				"bold": true,
				"header": true
			},
			{
				"code": "C10",
				"names": {
					"en": "Receipts from customers",
					"uk": "Надходження від покупців",
					"de": "Einzahlungen von Kunden",
					"es": "Cobros de clientes",
					"fr": "Encaissements clients",
					"it": "Incassi da clienti",
					"pl": "Wpływy od odbiorców",
					"nl": "Ontvangsten van klanten",
					"pt": "Recebimentos de clientes",
					"ja": "顧客からの収入",
					"ko": "고객으로부터의 유입",
					"zh": "销售商品收到的现金"
				},
				"level": 1,
				"formula": "corr(\"10\",\"110\")+corr(\"10\",\"205\")+corr(\"10\",\"40\")"
			},
			{
				"code": "C20",
				"names": {
					"en": "Payments to suppliers",
					"uk": "Оплата постачальникам",
					"de": "Auszahlungen an Lieferanten",
					"es": "Pagos a proveedores",
					"fr": "Décaissements fournisseurs",
					"it": "Pagamenti a fornitori",
					"pl": "Płatności dla dostawców",
					"nl": "Betalingen aan leveranciers",
					"pt": "Pagamentos a fornecedores",
					"ja": "仕入先への支出",
					"ko": "공급자에 대한 지급",
					"zh": "购买商品支付的现金"
				},
				"level": 1,
				"formula": "-corr(\"200\",\"10\")-corr(\"115\",\"10\")"
			},
			{
				"code": "C30",
				"names": {
					"en": "Payments to employees",
					"uk": "Виплати працівникам",
					"de": "Auszahlungen an Beschäftigte",
					"es": "Pagos a empleados",
					"fr": "Décaissements salariés",
					"it": "Pagamenti a dipendenti",
					"pl": "Płatności na rzecz pracowników",
					"nl": "Betalingen aan werknemers",
					"pt": "Pagamentos a empregados",
					"ja": "従業員への支出",
					"ko": "종업원에 대한 지급",
					"zh": "支付给职工的现金"
				},
				"level": 1,
				"formula": "-corr(\"21\",\"10\")-corr(\"121\",\"10\")"
			},
			{
				"code": "C40",
				"names": {
					"en": "Taxes paid",
					"uk": "Сплачені податки",
					"de": "Gezahlte Steuern",
					"es": "Impuestos pagados",
					"fr": "Impôts payés",
					"it": "Imposte pagate",
					"pl": "Zapłacone podatki",
					"nl": "Betaalde belastingen",
					"pt": "Impostos pagos",
					"ja": "税金の支払額",
					"ko": "납부한 세금",
					"zh": "支付的税费"
				},
				"level": 1,
				"formula": "-corr(\"22\",\"10\")"
			},
			{
				"code": "C50",
				"names": {
					"en": "Other operating cash flows",
					"uk": "Інші операційні надходження і виплати",
					"de": "Sonstige betriebliche Zahlungen",
					"es": "Otros flujos de explotación",
					"fr": "Autres flux opérationnels",
					"it": "Altri flussi operativi",
					"pl": "Pozostałe przepływy operacyjne",
					"nl": "Overige operationele kasstromen",
					"pt": "Outros fluxos operacionais",
					"ja": "その他の営業キャッシュ・フロー",
					"ko": "기타 영업현금흐름",
					"zh": "其他经营活动现金"
				},
				"level": 1,
				"formula": "row(\"C99\")-row(\"C0\")-row(\"C10\")-row(\"C20\")-row(\"C30\")-row(\"C40\")-row(\"C60\")-row(\"C70\")"
			},
			{
				"code": "C59",
				"names": {
					"en": "Net cash from operating activities",
					"uk": "Чистий рух коштів від операційної діяльності",
					"de": "Cashflow aus betrieblicher Tätigkeit",
					"es": "Flujo neto de explotación",
					"fr": "Flux net opérationnel",
					"it": "Flusso netto operativo",
					"pl": "Przepływy netto z działalności operacyjnej",
					"nl": "Netto operationele kasstroom",
					"pt": "Fluxo líquido operacional",
					"ja": "営業活動によるキャッシュ・フロー",
					"ko": "영업활동 순현금흐름",
					"zh": "经营活动现金流量净额"
				},
				"level": 0,
				"formula": "row(\"C10\")+row(\"C20\")+row(\"C30\")+row(\"C40\")+row(\"C50\")",
				"bold": true
			},
			{
				"code": "C60",
				"names": {
					"en": "Investing activities: purchase and sale of fixed and intangible assets",
					"uk": "Інвестиційна діяльність: придбання і продаж ОЗ і НМА",
					"de": "Investitionstätigkeit: Erwerb und Verkauf von Anlagen",
					"es": "Inversión: compra y venta de activos fijos e intangibles",
					"fr": "Investissement : acquisition et cession d'immobilisations",
					"it": "Investimento: acquisto e vendita di immobilizzazioni",
					"pl": "Działalność inwestycyjna: nabycie i sprzedaż aktywów trwałych",
					"nl": "Investeringen: aankoop en verkoop vaste activa",
					"pt": "Investimento: aquisição e venda de ativos fixos",
					"ja": "投資活動: 固定資産の取得・売却",
					"ko": "투자활동: 유·무형자산 취득 및 처분",
					"zh": "投资活动：购建和处置长期资产"
				},
				"level": 0,
				"formula": "corr(\"10\",\"15,16\")-corr(\"15,16\",\"10\")",
				"bold": true
			},
			{
				"code": "C70",
				"names": {
					"en": "Financing activities",
					"uk": "Фінансова діяльність",
					"de": "Finanzierungstätigkeit",
					"es": "Actividades de financiación",
					"fr": "Activités de financement",
					"it": "Attività di finanziamento",
					"pl": "Działalność finansowa",
					"nl": "Financieringsactiviteiten",
					"pt": "Atividades de financiamento",
					"ja": "財務活動",
					"ko": "재무활동",
					"zh": "筹资活动"
				},
				"level": 0,
				"formula": "corr(\"10\",\"23,25,30,31,33\")-corr(\"23,25,30,31,33,70\",\"10\")",
				"bold": true
			},
			{
				"code": "C99",
				"names": {
					"en": "Cash at the end of the period",
					"uk": "Залишок коштів на кінець періоду",
					"de": "Zahlungsmittel am Periodenende",
					"es": "Efectivo al final del periodo",
					"fr": "Trésorerie à la clôture",
					"it": "Disponibilità a fine periodo",
					"pl": "Środki pieniężne na koniec okresu",
					"nl": "Liquide middelen einde periode",
					"pt": "Caixa no fim do período",
					"ja": "期末現金残高",
					"ko": "기말 현금",
					"zh": "期末现金余额"
				},
				"level": 0,
				"formula": "cb(\"10\")",
				"bold": true
			}
		],
		"checks": [],
		"chart": "generic_ifrs"
	},
	{
		"code": "ifrs_cashflow_indirect",
		"kind": "cashflow",
		"standard": "IFRS",
		"names": {
			"en": "Statement of cash flows (indirect method)",
			"uk": "Звіт про рух грошових коштів (непрямий метод)",
			"de": "Kapitalflussrechnung (indirekte Methode)",
			"es": "Estado de flujos de efectivo (método indirecto)",
			"fr": "Tableau des flux de trésorerie (méthode indirecte)",
			"it": "Rendiconto finanziario (metodo indiretto)",
			"pl": "Rachunek przepływów pieniężnych (metoda pośrednia)",
			"nl": "Kasstroomoverzicht (indirecte methode)",
			"pt": "Demonstração dos fluxos de caixa (método indireto)",
			"ja": "キャッシュ・フロー計算書（間接法）",
			"ko": "현금흐름표(간접법)",
			"zh": "现金流量表（间接法）"
		},
		"rows": [
			{
				"code": "N10",
				"names": {
					"en": "Profit before tax",
					"uk": "Прибуток до оподаткування",
					"de": "Ergebnis vor Steuern",
					"es": "Resultado antes de impuestos",
					"fr": "Résultat avant impôt",
					"it": "Risultato prima delle imposte",
					"pl": "Wynik przed opodatkowaniem",
					"nl": "Resultaat voor belasting",
					"pt": "Resultado antes de impostos",
					"ja": "税引前利益",
					"ko": "세전이익",
					"zh": "税前利润"
				},
				"level": 0,
				"formula": "-net(\"4,5,6,7\")",
				"bold": true
			},
			{
				"code": "N15",
				"names": {
					"en": "Depreciation and amortization",
					"uk": "Амортизація",
					"de": "Abschreibungen",
					"es": "Amortización",
					"fr": "Amortissements",
					"it": "Ammortamenti",
					"pl": "Amortyzacja",
					"nl": "Afschrijvingen",
					"pt": "Depreciações e amortizações",
					"ja": "減価償却費",
					"ko": "감가상각비",
					"zh": "折旧和摊销"
				},
				"level": 1,
				"formula": "corr(\"11,12,13,14,20,21,22,24,4,5,6,7,8\",\"1520,1620\")-corr(\"1520,1620\",\"11,12,13,14,20,21,22,24,4,5,6,7,8\")"
			},
			{
				"code": "N20",
				"names": {
					"en": "Non-operating and non-cash items",
					"uk": "Неопераційні й негрошові операції",
					"de": "Nicht operative und zahlungsunwirksame Posten",
					"es": "Partidas no operativas y sin efectivo",
					"fr": "Éléments non opérationnels et sans effet de trésorerie",
					"it": "Partite non operative e non monetarie",
					"pl": "Pozycje nieoperacyjne i niepieniężne",
					"nl": "Niet-operationele en niet-kasposten",
					"pt": "Itens não operacionais e não monetários",
					"ja": "営業外・非資金項目",
					"ko": "영업외 및 비현금 항목",
					"zh": "非经营和非现金项目"
				},
				"level": 1,
				"formula": "corr(\"4,5,6\",\"15,16,-1520,-1620,23,25,30,31,33\")-corr(\"15,16,-1520,-1620,23,25,30,31,33\",\"4,5,6\")"
			},
			{
				"code": "N25",
				"names": {
					"en": "Finance costs",
					"uk": "Фінансові витрати",
					"de": "Finanzierungsaufwendungen",
					"es": "Costes financieros",
					"fr": "Charges financières",
					"it": "Oneri finanziari",
					"pl": "Koszty finansowe",
					"nl": "Financieringslasten",
					"pt": "Custos financeiros",
					"ja": "金融費用",
					"ko": "금융비용",
					"zh": "财务费用"
				},
				"level": 1,
				"formula": "corr(\"7\",\"15,16,-1520,-1620,23,25,30,31,33\")-corr(\"15,16,-1520,-1620,23,25,30,31,33\",\"7\")+corr(\"70\",\"10\")"
			},
			{
				"code": "N40",
				"names": {
					"en": "Change in inventories",
					"uk": "Зміна запасів",
					"de": "Veränderung der Vorräte",
					"es": "Variación de existencias",
					"fr": "Variation des stocks",
					"it": "Variazione delle rimanenze",
					"pl": "Zmiana stanu zapasów",
					"nl": "Mutatie voorraden",
					"pt": "Variação de inventários",
					"ja": "棚卸資産の増減",
					"ko": "재고자산의 변동",
					"zh": "存货变动"
				},
				"level": 1,
				"formula": "-net(\"13\")+corr(\"13\",\"15,16,-1520,-1620,23,25,30,31,33\")-corr(\"15,16,-1520,-1620,23,25,30,31,33\",\"13\")"
			},
			{
				"code": "N45",
				"names": {
					"en": "Change in receivables and advances",
					"uk": "Зміна дебіторської заборгованості й авансів",
					"de": "Veränderung der Forderungen und Anzahlungen",
					"es": "Variación de deudores y anticipos",
					"fr": "Variation des créances et avances",
					"it": "Variazione di crediti e anticipi",
					"pl": "Zmiana stanu należności i zaliczek",
					"nl": "Mutatie vorderingen en voorschotten",
					"pt": "Variação de contas a receber e adiantamentos",
					"ja": "債権・前渡金の増減",
					"ko": "매출채권 및 선급금의 변동",
					"zh": "应收款和预付款变动"
				},
				"level": 1,
				"formula": "-net(\"11,12\")+corr(\"11,12\",\"15,16,-1520,-1620,23,25,30,31,33\")-corr(\"15,16,-1520,-1620,23,25,30,31,33\",\"11,12\")"
			},
			{
				"code": "N50",
				"names": {
					"en": "Change in prepaid expenses",
					"uk": "Зміна витрат майбутніх періодів",
					"de": "Veränderung der Rechnungsabgrenzung",
					"es": "Variación de gastos anticipados",
					"fr": "Variation des charges constatées d'avance",
					"it": "Variazione dei risconti attivi",
					"pl": "Zmiana stanu rozliczeń międzyokresowych",
					"nl": "Mutatie vooruitbetaalde kosten",
					"pt": "Variação de gastos diferidos",
					"ja": "前払費用の増減",
					"ko": "선급비용의 변동",
					"zh": "待摊费用变动"
				},
				"level": 1,
				"formula": "-net(\"14\")+corr(\"14\",\"15,16,-1520,-1620,23,25,30,31,33\")-corr(\"15,16,-1520,-1620,23,25,30,31,33\",\"14\")"
			},
			{
				"code": "N60",
				"names": {
					"en": "Change in trade payables and advances received",
					"uk": "Зміна кредиторської заборгованості й отриманих авансів",
					"de": "Veränderung der Verbindlichkeiten und erhaltenen Anzahlungen",
					"es": "Variación de acreedores y anticipos recibidos",
					"fr": "Variation des dettes fournisseurs et avances reçues",
					"it": "Variazione di debiti e anticipi ricevuti",
					"pl": "Zmiana stanu zobowiązań i otrzymanych zaliczek",
					"nl": "Mutatie crediteuren en ontvangen voorschotten",
					"pt": "Variação de fornecedores e adiantamentos recebidos",
					"ja": "仕入債務・前受金の増減",
					"ko": "매입채무 및 선수금의 변동",
					"zh": "应付款和预收款变动"
				},
				"level": 1,
				"formula": "-net(\"20\")+corr(\"20\",\"15,16,-1520,-1620,23,25,30,31,33\")-corr(\"15,16,-1520,-1620,23,25,30,31,33\",\"20\")"
			},
			{
				"code": "N65",
				"names": {
					"en": "Change in payroll payables",
					"uk": "Зміна розрахунків з оплати праці",
					"de": "Veränderung der Lohnverbindlichkeiten",
					"es": "Variación de remuneraciones pendientes",
					"fr": "Variation des dettes envers le personnel",
					"it": "Variazione dei debiti verso il personale",
					"pl": "Zmiana stanu zobowiązań z tytułu wynagrodzeń",
					"nl": "Mutatie loonschulden",
					"pt": "Variação de remunerações a pagar",
					"ja": "未払給与の増減",
					"ko": "미지급급여의 변동",
					"zh": "应付职工薪酬变动"
				},
				"level": 1,
				"formula": "-net(\"21\")+corr(\"21\",\"15,16,-1520,-1620,23,25,30,31,33\")-corr(\"15,16,-1520,-1620,23,25,30,31,33\",\"21\")"
			},
			{
				"code": "N70",
				"names": {
					"en": "Change in other liabilities",
					"uk": "Зміна інших зобов'язань",
					"de": "Veränderung sonstiger Verbindlichkeiten",
					"es": "Variación de otros pasivos",
					"fr": "Variation des autres dettes",
					"it": "Variazione di altre passività",
					"pl": "Zmiana stanu innych zobowiązań",
					"nl": "Mutatie overige schulden",
					"pt": "Variação de outros passivos",
					"ja": "その他負債の増減",
					"ko": "기타 부채의 변동",
					"zh": "其他负债变动"
				},
				"level": 1,
				"formula": "-net(\"24\")+corr(\"24\",\"15,16,-1520,-1620,23,25,30,31,33\")-corr(\"15,16,-1520,-1620,23,25,30,31,33\",\"24\")"
			},
			{
				"code": "N80",
				"names": {
					"en": "Change in taxes payable, income tax",
					"uk": "Зміна податкових розрахунків, податок на прибуток",
					"de": "Veränderung der Steuerverbindlichkeiten, Ertragsteuern",
					"es": "Variación de impuestos a pagar, impuesto sobre beneficios",
					"fr": "Variation des dettes fiscales, impôt sur le résultat",
					"it": "Variazione dei debiti tributari, imposte sul reddito",
					"pl": "Zmiana stanu rozrachunków podatkowych, podatek dochodowy",
					"nl": "Mutatie belastingschulden, winstbelasting",
					"pt": "Variação de impostos a pagar, imposto sobre o rendimento",
					"ja": "未払税金の増減・法人税等",
					"ko": "미지급세금의 변동, 법인세",
					"zh": "应交税费变动、所得税"
				},
				"level": 1,
				"formula": "-net(\"22,8\")+corr(\"22,8\",\"15,16,-1520,-1620,23,25,30,31,33\")-corr(\"15,16,-1520,-1620,23,25,30,31,33\",\"22,8\")"
			},
			{
				"code": "N89",
				"names": {
					"en": "Net cash from operating activities",
					"uk": "Чистий рух коштів від операційної діяльності",
					"de": "Cashflow aus betrieblicher Tätigkeit",
					"es": "Flujo neto de las actividades de explotación",
					"fr": "Flux net des activités opérationnelles",
					"it": "Flusso netto dell'attività operativa",
					"pl": "Przepływy netto z działalności operacyjnej",
					"nl": "Netto kasstroom uit operationele activiteiten",
					"pt": "Fluxo líquido das atividades operacionais",
					"ja": "営業活動によるキャッシュ・フロー",
					"ko": "영업활동 순현금흐름",
					"zh": "经营活动现金流量净额"
				},
				"level": 0,
				"formula": "row(\"N10\")+row(\"N15\")+row(\"N20\")+row(\"N25\")+row(\"N40\")+row(\"N45\")+row(\"N50\")+row(\"N60\")+row(\"N65\")+row(\"N70\")+row(\"N80\")",
				"bold": true
			},
			{
				"code": "N92",
				"names": {
					"en": "Investing activities",
					"uk": "Інвестиційна діяльність",
					"de": "Investitionstätigkeit",
					"es": "Actividades de inversión",
					"fr": "Activités d'investissement",
					"it": "Attività di investimento",
					"pl": "Działalność inwestycyjna",
					"nl": "Investeringsactiviteiten",
					"pt": "Atividades de investimento",
					"ja": "投資活動",
					"ko": "투자활동",
					"zh": "投资活动"
				},
				"level": 0,
				"formula": "corr(\"10\",\"15,16\")-corr(\"15,16\",\"10\")",
				"bold": true
			},
			{
				"code": "N94",
				"names": {
					"en": "Financing activities",
					"uk": "Фінансова діяльність",
					"de": "Finanzierungstätigkeit",
					"es": "Actividades de financiación",
					"fr": "Activités de financement",
					"it": "Attività di finanziamento",
					"pl": "Działalność finansowa",
					"nl": "Financieringsactiviteiten",
					"pt": "Atividades de financiamento",
					"ja": "財務活動",
					"ko": "재무활동",
					"zh": "筹资活动"
				},
				"level": 0,
				"formula": "corr(\"10\",\"23,25,30,31,33\")-corr(\"23,25,30,31,33,70\",\"10\")",
				"bold": true
			},
			{
				"code": "N96",
				"names": {
					"en": "Cash at the beginning of the period",
					"uk": "Залишок коштів на початок періоду",
					"de": "Zahlungsmittel am Periodenanfang",
					"es": "Efectivo al inicio del periodo",
					"fr": "Trésorerie au début de la période",
					"it": "Disponibilità a inizio periodo",
					"pl": "Środki pieniężne na początek okresu",
					"nl": "Geldmiddelen aan het begin van de periode",
					"pt": "Caixa no início do período",
					"ja": "期首現金残高",
					"ko": "기초 현금",
					"zh": "期初现金"
				},
				"level": 0,
				"formula": "ob(\"10\")"
			},
			{
				"code": "N99",
				"names": {
					"en": "Cash at the end of the period",
					"uk": "Залишок коштів на кінець періоду",
					"de": "Zahlungsmittel am Periodenende",
					"es": "Efectivo al final del periodo",
					"fr": "Trésorerie à la fin de la période",
					"it": "Disponibilità a fine periodo",
					"pl": "Środki pieniężne na koniec okresu",
					"nl": "Geldmiddelen aan het einde van de periode",
					"pt": "Caixa no fim do período",
					"ja": "期末現金残高",
					"ko": "기말 현금",
					"zh": "期末现金"
				},
				"level": 0,
				"formula": "cb(\"10\")",
				"bold": true
			}
		],
		"checks": [
			{
				"code": "cash",
				"names": {
					"en": "Cash flow equals change in cash",
					"uk": "Рух коштів дорівнює зміні залишку",
					"de": "Cashflow entspricht der Veränderung der Zahlungsmittel",
					"es": "El flujo equivale a la variación de efectivo",
					"fr": "Le flux égale la variation de trésorerie",
					"it": "Il flusso è pari alla variazione di cassa",
					"pl": "Przepływ równa się zmianie stanu środków",
					"nl": "Kasstroom is gelijk aan mutatie geldmiddelen",
					"pt": "O fluxo é igual à variação de caixa",
					"ja": "収支が残高の増減と一致",
					"ko": "현금흐름과 잔액 변동 일치",
					"zh": "现金流量等于现金变动"
				},
				"formula": "row(\"N96\")+row(\"N89\")+row(\"N92\")+row(\"N94\")-row(\"N99\")"
			}
		]
	},
	{
		"code": "ifrs_equity",
		"kind": "equity",
		"standard": "IFRS",
		"names": {
			"en": "Statement of changes in equity",
			"uk": "Звіт про власний капітал",
			"de": "Eigenkapitalveränderungsrechnung",
			"es": "Estado de cambios en el patrimonio neto",
			"fr": "Tableau de variation des capitaux propres",
			"it": "Prospetto delle variazioni del patrimonio netto",
			"pl": "Zestawienie zmian w kapitale własnym",
			"nl": "Mutatieoverzicht eigen vermogen",
			"pt": "Demonstração das alterações no capital próprio",
			"ja": "株主資本等変動計算書",
			"ko": "자본변동표",
			"zh": "所有者权益变动表"
		},
		"rows": [
			{
				"code": "Q10",
				"names": {
					"en": "Equity at the beginning of the period",
					"uk": "Власний капітал на початок періоду",
					"de": "Eigenkapital am Periodenanfang",
					"es": "Patrimonio al inicio del periodo",
					"fr": "Capitaux propres à l'ouverture",
					"it": "Patrimonio a inizio periodo",
					"pl": "Kapitał własny na początek okresu",
					"nl": "Eigen vermogen begin periode",
					"pt": "Capital próprio no início do período",
					"ja": "期首純資産",
					"ko": "기초 자본",
					"zh": "期初所有者权益"
				},
				"level": 0,
				"formula": "-(ob(\"3\")+ob(\"4\")+ob(\"5\")+ob(\"6\")+ob(\"7\")+ob(\"8\"))",
				"bold": true
			},
			{
				"code": "Q20",
				"names": {
					"en": "Profit for the period",
					"uk": "Чистий прибуток (збиток)",
					"de": "Periodenergebnis",
					"es": "Resultado del periodo",
					"fr": "Résultat net",
					"it": "Utile (perdita) del periodo",
					"pl": "Zysk (strata) netto",
					"nl": "Nettoresultaat",
					"pt": "Resultado líquido",
					"ja": "当期純利益",
					"ko": "당기순이익",
					"zh": "净利润"
				},
				"level": 1,
				"formula": "-(net(\"4\")+net(\"5\")+net(\"6\")+net(\"7\")+net(\"8\"))"
			},
			{
				"code": "Q30",
				"names": {
					"en": "Capital contributions",
					"uk": "Внески до капіталу",
					"de": "Kapitaleinlagen",
					"es": "Aportaciones de capital",
					"fr": "Apports en capital",
					"it": "Conferimenti di capitale",
					"pl": "Wkłady do kapitału",
					"nl": "Kapitaalstortingen",
					"pt": "Entradas de capital",
					"ja": "資本の払込",
					"ko": "자본 납입",
					"zh": "资本投入"
				},
				"level": 1,
				"formula": "-net(\"30\")"
			},
			{
				"code": "Q40",
				"names": {
					"en": "Owner drawings and dividends",
					"uk": "Вилучення власника і дивіденди",
					"de": "Entnahmen und Dividenden",
					"es": "Retiradas y dividendos",
					"fr": "Prélèvements et dividendes",
					"it": "Prelievi e dividendi",
					"pl": "Wypłaty właściciela i dywidendy",
					"nl": "Opnames en dividenden",
					"pt": "Levantamentos e dividendos",
					"ja": "引出金及び配当",
					"ko": "인출 및 배당",
					"zh": "提取与股利"
				},
				"level": 1,
				"formula": "-net(\"33\")-net(\"31\")"
			},
			{
				"code": "Q50",
				"names": {
					"en": "Other changes",
					"uk": "Інші зміни",
					"de": "Sonstige Veränderungen",
					"es": "Otros cambios",
					"fr": "Autres variations",
					"it": "Altre variazioni",
					"pl": "Pozostałe zmiany",
					"nl": "Overige mutaties",
					"pt": "Outras alterações",
					"ja": "その他の変動",
					"ko": "기타 변동",
					"zh": "其他变动"
				},
				"level": 1,
				"formula": "row(\"Q99\")-row(\"Q10\")-row(\"Q20\")-row(\"Q30\")-row(\"Q40\")"
			},
			{
				"code": "Q99",
				"names": {
					"en": "Equity at the end of the period",
					"uk": "Власний капітал на кінець періоду",
					"de": "Eigenkapital am Periodenende",
					"es": "Patrimonio al final del periodo",
					"fr": "Capitaux propres à la clôture",
					"it": "Patrimonio a fine periodo",
					"pl": "Kapitał własny na koniec okresu",
					"nl": "Eigen vermogen einde periode",
					"pt": "Capital próprio no fim do período",
					"ja": "期末純資産",
					"ko": "기말 자본",
					"zh": "期末所有者权益"
				},
				"level": 0,
				"formula": "-(cb(\"3\")+cb(\"4\")+cb(\"5\")+cb(\"6\")+cb(\"7\")+cb(\"8\"))",
				"bold": true
			}
		],
		"checks": [],
		"chart": "generic_ifrs"
	}
];
