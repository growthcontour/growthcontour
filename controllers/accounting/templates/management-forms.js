"use strict";

/**
 * Управлінські звіти (Облік → Фінансова звітність): баланс і рух коштів однакової будови для будь-якого плану рахунків.
 * Рядки й показники — тут, рахунки — від плану: ядро дає їх для Generic IFRS, пакет країни — через sdk.statements.registerManagement.
 *
 * build({ chart, prefix, package, balance, flow }) → [форма балансу, форма руху коштів]
 *   balance — формули рядків (рушій форм, controllers/accounting/statements.js): money, customers, suppliers_adv, stock, taxes_dt,
 *             other_current, fixed, other_noncurrent, suppliers, customers_adv, taxes, payroll, loans_short, other_liabilities,
 *             loans_long, capital, retained, result. Рядка немає — рахунків такого змісту в плані немає.
 *   flow    — маски рахунків: cash, customers, suppliers, payroll, taxes, assets, loans, interest, owner, fx_gain, fx_loss.
 *
 * Рух коштів — прямий метод, виплати з мінусом. Операція належить напряму за кореспондуючим рахунком, а для решти рахунків —
 * за статтею руху коштів (assets, loans, owner). "Інші операційні" — усе, що не потрапило в названі рядки.
 */
const N = (en, uk, de, es, fr, it, pl, nl, pt, ja, ko, zh) => ({ en, uk, de, es, fr, it, pl, nl, pt, ja, ko, zh });
const NAMES = {
	balance: N("Management balance sheet", "Управлінський баланс", "Management-Bilanz", "Balance de gestión", "Bilan de gestion", "Stato patrimoniale gestionale", "Bilans zarządczy", "Managementbalans", "Balanço de gestão", "管理貸借対照表", "관리 재무상태표", "管理资产负债表"),
	flow: N("Management cash flow", "Управлінський рух коштів", "Management-Cashflow", "Flujo de caja de gestión", "Flux de trésorerie de gestion", "Flussi di cassa gestionali", "Zarządcze przepływy pieniężne", "Managementkasstroom", "Fluxo de caixa de gestão", "管理キャッシュフロー", "관리 현금흐름", "管理现金流量"),
	assets: N("Assets", "Активи", "Aktiva", "Activos", "Actifs", "Attività", "Aktywa", "Activa", "Ativos", "資産", "자산", "资产"),
	money: N("Cash and bank", "Гроші", "Zahlungsmittel", "Efectivo y bancos", "Trésorerie", "Cassa e banche", "Środki pieniężne", "Kas en bank", "Caixa e bancos", "現金預金", "현금 및 예금", "货币资金"),
	customers: N("Receivables from customers", "Борг покупців", "Forderungen gegen Kunden", "Cuentas por cobrar de clientes", "Créances clients", "Crediti verso clienti", "Należności od odbiorców", "Vorderingen op klanten", "Contas a receber de clientes", "売掛金", "매출채권", "应收客户款"),
	stock: N("Inventories", "Запаси", "Vorräte", "Existencias", "Stocks", "Rimanenze", "Zapasy", "Voorraden", "Estoques", "棚卸資産", "재고자산", "存货"),
	suppliers_adv: N("Advances to suppliers", "Аванси постачальникам", "Anzahlungen an Lieferanten", "Anticipos a proveedores", "Avances aux fournisseurs", "Anticipi a fornitori", "Zaliczki dla dostawców", "Vooruitbetalingen aan leveranciers", "Adiantamentos a fornecedores", "前渡金", "선급금", "预付供应商款"),
	taxes_dt: N("Tax receivables", "Переплати й кредит з податків", "Steuerforderungen", "Impuestos por recuperar", "Créances fiscales", "Crediti tributari", "Należności podatkowe", "Belastingvorderingen", "Impostos a recuperar", "未収税金", "세금 채권", "应收税款"),
	other_current: N("Other current assets", "Інші оборотні активи", "Sonstige kurzfristige Vermögenswerte", "Otros activos corrientes", "Autres actifs courants", "Altre attività correnti", "Pozostałe aktywa obrotowe", "Overige vlottende activa", "Outros ativos correntes", "その他の流動資産", "기타 유동자산", "其他流动资产"),
	current: N("Current assets", "Оборотні активи", "Kurzfristige Vermögenswerte", "Activos corrientes", "Actifs courants", "Attività correnti", "Aktywa obrotowe", "Vlottende activa", "Ativos correntes", "流動資産", "유동자산", "流动资产"),
	fixed: N("Fixed and intangible assets (net)", "Основні засоби й нематеріальні активи (залишкова вартість)", "Sachanlagen und immaterielle Werte (netto)", "Activos fijos e intangibles (netos)", "Immobilisations (nettes)", "Immobilizzazioni (nette)", "Środki trwałe i wartości niematerialne (netto)", "Vaste en immateriële activa (netto)", "Ativos fixos e intangíveis (líquidos)", "有形・無形固定資産(純額)", "유형·무형자산(순액)", "固定资产和无形资产(净额)"),
	other_noncurrent: N("Other non-current assets", "Інші необоротні активи", "Sonstige langfristige Vermögenswerte", "Otros activos no corrientes", "Autres actifs non courants", "Altre attività non correnti", "Pozostałe aktywa trwałe", "Overige vaste activa", "Outros ativos não correntes", "その他の非流動資産", "기타 비유동자산", "其他非流动资产"),
	noncurrent: N("Non-current assets", "Необоротні активи", "Langfristige Vermögenswerte", "Activos no corrientes", "Actifs non courants", "Attività non correnti", "Aktywa trwałe", "Vaste activa", "Ativos não correntes", "非流動資産", "비유동자산", "非流动资产"),
	total_assets: N("Total assets", "Усього активів", "Summe Aktiva", "Total activos", "Total actif", "Totale attività", "Aktywa razem", "Totaal activa", "Total do ativo", "資産合計", "자산총계", "资产总计"),
	sources: N("Liabilities and equity", "Зобов'язання і капітал", "Schulden und Eigenkapital", "Pasivos y patrimonio", "Passif et capitaux propres", "Passività e patrimonio netto", "Zobowiązania i kapitał własny", "Schulden en eigen vermogen", "Passivo e capital próprio", "負債と資本", "부채와 자본", "负债和权益"),
	suppliers: N("Payables to suppliers", "Борг постачальникам", "Verbindlichkeiten gegenüber Lieferanten", "Cuentas por pagar a proveedores", "Dettes fournisseurs", "Debiti verso fornitori", "Zobowiązania wobec dostawców", "Schulden aan leveranciers", "Contas a pagar a fornecedores", "買掛金", "매입채무", "应付供应商款"),
	customers_adv: N("Advances from customers", "Аванси покупців", "Anzahlungen von Kunden", "Anticipos de clientes", "Avances reçues des clients", "Anticipi da clienti", "Zaliczki od odbiorców", "Vooruitbetalingen van klanten", "Adiantamentos de clientes", "前受金", "선수금", "预收客户款"),
	taxes: N("Tax liabilities", "Борг з податків", "Steuerverbindlichkeiten", "Impuestos por pagar", "Dettes fiscales", "Debiti tributari", "Zobowiązania podatkowe", "Belastingschulden", "Impostos a pagar", "未払税金", "미지급 세금", "应交税费"),
	payroll: N("Payroll liabilities", "Борг із зарплати", "Verbindlichkeiten aus Löhnen", "Remuneraciones por pagar", "Dettes salariales", "Debiti verso dipendenti", "Zobowiązania z wynagrodzeń", "Loonschulden", "Remunerações a pagar", "未払給与", "미지급 급여", "应付职工薪酬"),
	loans_short: N("Short-term loans", "Короткострокові кредити", "Kurzfristige Darlehen", "Préstamos a corto plazo", "Emprunts à court terme", "Finanziamenti a breve termine", "Kredyty krótkoterminowe", "Kortlopende leningen", "Empréstimos de curto prazo", "短期借入金", "단기차입금", "短期借款"),
	other_liabilities: N("Other current liabilities", "Інші поточні зобов'язання", "Sonstige kurzfristige Verbindlichkeiten", "Otros pasivos corrientes", "Autres passifs courants", "Altre passività correnti", "Pozostałe zobowiązania krótkoterminowe", "Overige kortlopende schulden", "Outros passivos correntes", "その他の流動負債", "기타 유동부채", "其他流动负债"),
	current_liabilities: N("Current liabilities", "Поточні зобов'язання", "Kurzfristige Verbindlichkeiten", "Pasivos corrientes", "Passifs courants", "Passività correnti", "Zobowiązania krótkoterminowe", "Kortlopende schulden", "Passivos correntes", "流動負債", "유동부채", "流动负债"),
	loans_long: N("Long-term loans and liabilities", "Довгострокові кредити й зобов'язання", "Langfristige Darlehen und Verbindlichkeiten", "Préstamos y pasivos a largo plazo", "Emprunts et passifs à long terme", "Finanziamenti e passività a lungo termine", "Kredyty i zobowiązania długoterminowe", "Langlopende leningen en schulden", "Empréstimos e passivos de longo prazo", "長期借入金及び固定負債", "장기차입금 및 비유동부채", "长期借款和负债"),
	capital: N("Contributed capital", "Внесений капітал", "Eingezahltes Kapital", "Capital aportado", "Capital apporté", "Capitale versato", "Kapitał wniesiony", "Gestort kapitaal", "Capital realizado", "拠出資本", "납입자본", "投入资本"),
	retained: N("Retained earnings", "Нерозподілений прибуток", "Gewinnrücklagen", "Resultados acumulados", "Résultats non distribués", "Utili portati a nuovo", "Zyski zatrzymane", "Ingehouden winst", "Resultados transitados", "利益剰余金", "이익잉여금", "留存收益"),
	result: N("Result of the current year", "Прибуток поточного року", "Ergebnis des laufenden Jahres", "Resultado del ejercicio", "Résultat de l'exercice", "Risultato dell'esercizio", "Wynik bieżącego roku", "Resultaat lopend jaar", "Resultado do exercício", "当期純損益", "당기손익", "本年利润"),
	equity: N("Equity", "Власний капітал", "Eigenkapital", "Patrimonio neto", "Capitaux propres", "Patrimonio netto", "Kapitał własny", "Eigen vermogen", "Capital próprio", "資本", "자본", "所有者权益"),
	total_sources: N("Total liabilities and equity", "Усього зобов'язань і капіталу", "Summe Schulden und Eigenkapital", "Total pasivos y patrimonio", "Total passif et capitaux propres", "Totale passività e patrimonio netto", "Zobowiązania i kapitał razem", "Totaal schulden en eigen vermogen", "Total do passivo e capital próprio", "負債・資本合計", "부채와 자본 총계", "负债和权益总计"),
	indicators: N("Indicators", "Показники", "Kennzahlen", "Indicadores", "Indicateurs", "Indicatori", "Wskaźniki", "Kengetallen", "Indicadores", "指標", "지표", "指标"),
	working_capital: N("Net working capital", "Чистий оборотний капітал", "Nettoumlaufvermögen", "Capital de trabajo neto", "Fonds de roulement net", "Capitale circolante netto", "Kapitał obrotowy netto", "Netto werkkapitaal", "Fundo de maneio líquido", "正味運転資本", "순운전자본", "净营运资本"),
	net_debt: N("Net debt (loans less cash)", "Чистий борг (кредити мінус гроші)", "Nettoverschuldung (Darlehen abzüglich Zahlungsmittel)", "Deuda neta (préstamos menos efectivo)", "Dette nette (emprunts moins trésorerie)", "Debito netto (finanziamenti meno cassa)", "Dług netto (kredyty minus gotówka)", "Nettoschuld (leningen min kas)", "Dívida líquida (empréstimos menos caixa)", "純有利子負債(借入金-現金)", "순차입금(차입금-현금)", "净负债(借款减货币资金)"),
	current_ratio: N("Current ratio", "Коефіцієнт поточної ліквідності", "Liquidität 3. Grades", "Razón corriente", "Ratio de liquidité générale", "Indice di liquidità corrente", "Wskaźnik bieżącej płynności", "Current ratio", "Liquidez geral", "流動比率", "유동비율", "流动比率"),
	quick_ratio: N("Quick ratio", "Коефіцієнт швидкої ліквідності", "Liquidität 2. Grades", "Prueba ácida", "Ratio de liquidité réduite", "Indice di liquidità immediata", "Wskaźnik szybkiej płynności", "Quick ratio", "Liquidez reduzida", "当座比率", "당좌비율", "速动比率"),
	equity_share: N("Equity share of total assets, %", "Частка власного капіталу в активах, %", "Eigenkapitalquote, %", "Patrimonio sobre activos, %", "Part des capitaux propres, %", "Quota di patrimonio netto, %", "Udział kapitału własnego, %", "Solvabiliteit, %", "Autonomia financeira, %", "自己資本比率 %", "자기자본비율, %", "权益占资产比例,%"),
	opening: N("Cash at the beginning of the period", "Гроші на початок періоду", "Zahlungsmittel am Periodenbeginn", "Efectivo al inicio del periodo", "Trésorerie au début de la période", "Cassa all'inizio del periodo", "Środki pieniężne na początek okresu", "Kasmiddelen aan het begin van de periode", "Caixa no início do período", "期首現金残高", "기초 현금", "期初现金"),
	operating: N("Operating activities", "Операційна діяльність", "Laufende Geschäftstätigkeit", "Actividades de operación", "Activités opérationnelles", "Attività operativa", "Działalność operacyjna", "Operationele activiteiten", "Atividades operacionais", "営業活動", "영업활동", "经营活动"),
	from_customers: N("Received from customers", "Отримано від покупців", "Einzahlungen von Kunden", "Cobros de clientes", "Encaissements des clients", "Incassi da clienti", "Wpływy od odbiorców", "Ontvangen van klanten", "Recebimentos de clientes", "顧客からの収入", "고객으로부터 수취", "收到客户款"),
	to_customers: N("Refunded to customers", "Повернено покупцям", "Rückzahlungen an Kunden", "Devoluciones a clientes", "Remboursements aux clients", "Rimborsi a clienti", "Zwroty dla odbiorców", "Terugbetaald aan klanten", "Reembolsos a clientes", "顧客への返金", "고객 환불", "退还客户款"),
	to_suppliers: N("Paid to suppliers (net of refunds)", "Сплачено постачальникам (за мінусом повернень)", "Zahlungen an Lieferanten (abzüglich Erstattungen)", "Pagos a proveedores (netos de devoluciones)", "Paiements aux fournisseurs (nets de remboursements)", "Pagamenti a fornitori (al netto dei rimborsi)", "Płatności dla dostawców (po zwrotach)", "Betaald aan leveranciers (na terugbetalingen)", "Pagamentos a fornecedores (líquidos de devoluções)", "仕入先への支払(返金控除後)", "공급업체 지급(환불 차감)", "支付供应商款(扣除退款)"),
	to_payroll: N("Paid to employees", "Виплачено працівникам", "Zahlungen an Mitarbeiter", "Pagos a empleados", "Paiements au personnel", "Pagamenti a dipendenti", "Wypłaty dla pracowników", "Betaald aan werknemers", "Pagamentos a empregados", "従業員への支払", "직원 지급", "支付职工款"),
	to_taxes: N("Taxes and contributions paid", "Сплачено податків і внесків", "Gezahlte Steuern und Abgaben", "Impuestos y contribuciones pagados", "Impôts et cotisations payés", "Imposte e contributi pagati", "Zapłacone podatki i składki", "Betaalde belastingen en premies", "Impostos e contribuições pagos", "税金・社会保険料の支払", "세금 및 부담금 납부", "支付税费和社保"),
	other_operating: N("Other operating receipts and payments", "Інші операційні надходження й виплати", "Sonstige betriebliche Ein- und Auszahlungen", "Otros cobros y pagos de operación", "Autres flux opérationnels", "Altri incassi e pagamenti operativi", "Pozostałe wpływy i wydatki operacyjne", "Overige operationele kasstromen", "Outros recebimentos e pagamentos operacionais", "その他の営業収支", "기타 영업 수입·지출", "其他经营收支"),
	net_operating: N("Net cash from operating activities", "Чистий операційний потік", "Netto-Cashflow aus laufender Geschäftstätigkeit", "Flujo neto de operación", "Flux net opérationnel", "Flusso netto operativo", "Przepływy netto z działalności operacyjnej", "Netto operationele kasstroom", "Fluxo líquido operacional", "営業活動による純収支", "영업활동 순현금흐름", "经营活动净现金流"),
	investing: N("Investing activities", "Інвестиційна діяльність", "Investitionstätigkeit", "Actividades de inversión", "Activités d'investissement", "Attività di investimento", "Działalność inwestycyjna", "Investeringsactiviteiten", "Atividades de investimento", "投資活動", "투자활동", "投资活动"),
	assets_in: N("Sale of assets and investments", "Продаж активів та інвестицій", "Verkauf von Vermögenswerten und Anlagen", "Venta de activos e inversiones", "Cession d'actifs et de placements", "Vendita di attività e investimenti", "Sprzedaż aktywów i inwestycji", "Verkoop van activa en beleggingen", "Venda de ativos e investimentos", "資産・投資の売却", "자산 및 투자 매각", "出售资产和投资"),
	assets_out: N("Purchase of assets and investments", "Придбання активів та інвестицій", "Erwerb von Vermögenswerten und Anlagen", "Compra de activos e inversiones", "Acquisition d'actifs et de placements", "Acquisto di attività e investimenti", "Zakup aktywów i inwestycji", "Aankoop van activa en beleggingen", "Compra de ativos e investimentos", "資産・投資の取得", "자산 및 투자 취득", "购买资产和投资"),
	net_investing: N("Net cash from investing activities", "Чистий інвестиційний потік", "Netto-Cashflow aus Investitionstätigkeit", "Flujo neto de inversión", "Flux net d'investissement", "Flusso netto di investimento", "Przepływy netto z działalności inwestycyjnej", "Netto investeringskasstroom", "Fluxo líquido de investimento", "投資活動による純収支", "투자활동 순현금흐름", "投资活动净现金流"),
	financing: N("Financing activities", "Фінансова діяльність", "Finanzierungstätigkeit", "Actividades de financiación", "Activités de financement", "Attività di finanziamento", "Działalność finansowa", "Financieringsactiviteiten", "Atividades de financiamento", "財務活動", "재무활동", "筹资活动"),
	loans_in: N("Loans received", "Отримано кредитів і позик", "Erhaltene Darlehen", "Préstamos recibidos", "Emprunts reçus", "Finanziamenti ricevuti", "Otrzymane kredyty i pożyczki", "Ontvangen leningen", "Empréstimos recebidos", "借入による収入", "차입금 수취", "取得借款"),
	loans_out: N("Loans repaid", "Повернено кредитів і позик", "Getilgte Darlehen", "Préstamos reembolsados", "Emprunts remboursés", "Finanziamenti rimborsati", "Spłacone kredyty i pożyczki", "Afgeloste leningen", "Empréstimos reembolsados", "借入金の返済", "차입금 상환", "偿还借款"),
	interest: N("Interest paid (net)", "Сплачені відсотки", "Gezahlte Zinsen (netto)", "Intereses pagados (netos)", "Intérêts payés (nets)", "Interessi pagati (netti)", "Zapłacone odsetki (netto)", "Betaalde rente (netto)", "Juros pagos (líquidos)", "支払利息(純額)", "이자 지급(순액)", "支付利息(净额)"),
	owner_in: N("Owner contributions", "Внески власників", "Einlagen der Eigentümer", "Aportes de los propietarios", "Apports des propriétaires", "Apporti dei soci", "Wpłaty właścicieli", "Inbreng van eigenaren", "Entradas dos proprietários", "出資者からの払込", "소유주 출자", "所有者投入"),
	owner_out: N("Paid to owners and dividends", "Виплати власникам і дивіденди", "Entnahmen und Dividenden", "Retiros y dividendos", "Prélèvements et dividendes", "Prelievi e dividendi", "Wypłaty dla właścicieli i dywidendy", "Onttrekkingen en dividenden", "Retiradas e dividendos", "引出・配当", "인출 및 배당", "所有者提取和股利"),
	net_financing: N("Net cash from financing activities", "Чистий фінансовий потік", "Netto-Cashflow aus Finanzierungstätigkeit", "Flujo neto de financiación", "Flux net de financement", "Flusso netto di finanziamento", "Przepływy netto z działalności finansowej", "Netto financieringskasstroom", "Fluxo líquido de financiamento", "財務活動による純収支", "재무활동 순현금흐름", "筹资活动净现金流"),
	net_flow: N("Net change in cash", "Зміна грошей за період", "Nettoveränderung der Zahlungsmittel", "Variación neta de efectivo", "Variation nette de trésorerie", "Variazione netta di cassa", "Zmiana stanu środków pieniężnych", "Nettomutatie kasmiddelen", "Variação líquida de caixa", "現金の純増減", "현금 순증감", "现金净变动"),
	fx: N("Exchange rate effect on cash", "Курсові різниці за грошима", "Wechselkurseffekt auf Zahlungsmittel", "Efecto del tipo de cambio en el efectivo", "Effet de change sur la trésorerie", "Effetto cambi sulla cassa", "Różnice kursowe od środków pieniężnych", "Koerseffect op kasmiddelen", "Efeito cambial no caixa", "現金に係る換算差額", "현금 환율변동 효과", "汇率变动对现金的影响"),
	closing: N("Cash at the end of the period", "Гроші на кінець періоду", "Zahlungsmittel am Periodenende", "Efectivo al final del periodo", "Trésorerie à la fin de la période", "Cassa alla fine del periodo", "Środki pieniężne na koniec okresu", "Kasmiddelen aan het einde van de periode", "Caixa no final do período", "期末現金残高", "기말 현금", "期末现金"),
	free_flow: N("Free cash flow (operating and investing)", "Вільний грошовий потік (операційний та інвестиційний)", "Freier Cashflow (operativ und Investition)", "Flujo de caja libre (operación e inversión)", "Flux de trésorerie disponible (opérationnel et investissement)", "Flusso di cassa libero (operativo e investimento)", "Wolne przepływy pieniężne (operacyjne i inwestycyjne)", "Vrije kasstroom (operationeel en investering)", "Fluxo de caixa livre (operacional e investimento)", "フリーキャッシュフロー(営業+投資)", "잉여현금흐름(영업+투자)", "自由现金流(经营和投资)"),
	check: N("Assets equal liabilities and equity", "Активи дорівнюють зобов'язанням і капіталу", "Aktiva gleich Passiva", "Activos igual a pasivos y patrimonio", "Actif égal au passif", "Attività uguali a passività e patrimonio", "Aktywa równe pasywom", "Activa gelijk aan passiva", "Ativo igual ao passivo e capital", "資産と負債・資本の一致", "자산과 부채·자본 일치", "资产等于负债和权益"),
	check_cash: N("Opening cash and movements equal closing cash", "Початковий залишок і рух дорівнюють кінцевому залишку", "Anfangsbestand und Bewegungen gleich Endbestand", "Saldo inicial y movimientos igual al saldo final", "Solde initial et mouvements égaux au solde final", "Saldo iniziale e movimenti uguali al saldo finale", "Stan początkowy i przepływy równe stanowi końcowemu", "Beginsaldo en mutaties gelijk aan eindsaldo", "Saldo inicial e movimentos iguais ao saldo final", "期首残高と増減が期末残高に一致", "기초 잔액과 증감이 기말 잔액과 일치", "期初余额加变动等于期末余额"),
};
const row = (code, name, formula, level = 1, extra = {}) => ({ code, names: NAMES[name], level, ...(formula ? { formula } : {}), ...extra });
const total = (code, name, codes, level = 0) => row(code, name, codes.map((c) => `row("${c}")`).join("+"), level, { bold: true });
const head = (code, name) => row(code, name, "", 0, { bold: true, header: true });
const minus = (mask) => mask.split(",").map((m) => (m.startsWith("-") ? "" : `-${m}`)).filter(Boolean).join(",");

function balanceForm({ chart, prefix, balance: b }) {
	const rows = [];
	const part = (list) => {
		const own = list.filter(([, k]) => b[k]);
		for (const [code, k] of own) rows.push(row(code, k, b[k]));
		return own.map(([code]) => code);
	};
	rows.push(head("A", "assets"));
	const cur = part([["A10", "money"], ["A20", "customers"], ["A30", "stock"], ["A40", "suppliers_adv"], ["A50", "taxes_dt"], ["A60", "other_current"]]);
	rows.push(total("A69", "current", cur));
	const non = part([["A70", "fixed"], ["A80", "other_noncurrent"]]);
	rows.push(total("A89", "noncurrent", non), total("A99", "total_assets", ["A69", "A89"]), head("L", "sources"));
	const lia = part([["L10", "suppliers"], ["L20", "customers_adv"], ["L30", "taxes"], ["L40", "payroll"], ["L50", "loans_short"], ["L60", "other_liabilities"]]);
	rows.push(total("L69", "current_liabilities", lia));
	const long = part([["L70", "loans_long"]]);
	const eq = part([["E10", "capital"], ["E20", "retained"], ["E30", "result"]]);
	rows.push(total("E99", "equity", eq), total("L99", "total_sources", ["L69", ...long, "E99"]));
	const ratio = (a, base, k = "") => `if(number(row("${base}")) == 0, 0, divide((${a})${k}, row("${base}"), 4))`;
	rows.push(
		head("K", "indicators"),
		row("K10", "working_capital", 'row("A69")-row("L69")'),
		row("K20", "net_debt", [b.loans_short ? 'row("L50")' : "0", b.loans_long ? 'row("L70")' : "0"].join("+") + '-row("A10")'),
		row("K30", "current_ratio", ratio('row("A69")', "L69")),
		row("K40", "quick_ratio", ratio('row("A10")+row("A20")', "L69")),
		row("K50", "equity_share", ratio('row("E99")', "A99", "*100"))
	);
	return { code: `${prefix}_mgmt_balance`, kind: "balance", chart, names: NAMES.balance, rows, checks: [{ code: "balanced", names: NAMES.check, formula: 'row("A99")-row("L99")' }] };
}

function flowForm({ chart, prefix, flow: f }) {
	const c = f.cash;
	// Рахунки без власного напряму: напрям задає стаття руху коштів
	const rest = `0,1,2,3,4,5,6,7,8,9,${[c, f.assets, f.loans, f.interest, f.owner, f.fx_gain, f.fx_loss].map(minus).join(",")}`;
	const op = "-assets,-loans,-owner";
	const inn = (mask, item) => `corr("${c}","${mask}"${item ? `,"${item}"` : ""})`;
	const out = (mask, item) => `corr("${mask}","${c}"${item ? `,"${item}"` : ""})`;
	const named = ["F10", "F15", "F20", "F25", "F30", "F50", "F55", "F60", "F65", "F70", "F75", "F80", "F95"];
	const rows = [
		row("F01", "opening", `ob("${c}")`, 0, { bold: true }),
		head("F0", "operating"),
		row("F10", "from_customers", inn(f.customers, op)),
		row("F15", "to_customers", `-${out(f.customers, op)}`),
		row("F20", "to_suppliers", `${inn(f.suppliers, op)}-${out(f.suppliers, op)}`),
		row("F25", "to_payroll", `${inn(f.payroll, op)}-${out(f.payroll, op)}`),
		row("F30", "to_taxes", `${inn(f.taxes, op)}-${out(f.taxes, op)}`),
		row("F35", "other_operating", `net("${c}")${named.map((x) => `-row("${x}")`).join("")}`),
		total("F49", "net_operating", ["F10", "F15", "F20", "F25", "F30", "F35"]),
		head("F5", "investing"),
		row("F50", "assets_in", `${inn(f.assets)}+${inn(rest, "assets")}`),
		row("F55", "assets_out", `-${out(f.assets)}-${out(rest, "assets")}`),
		total("F59", "net_investing", ["F50", "F55"]),
		head("F6", "financing"),
		row("F60", "loans_in", `${inn(f.loans)}+${inn(rest, "loans")}`),
		row("F65", "loans_out", `-${out(f.loans)}-${out(rest, "loans")}`),
		row("F70", "interest", `${inn(f.interest)}-${out(f.interest)}`),
		row("F75", "owner_in", `${inn(f.owner)}+${inn(rest, "owner")}`),
		row("F80", "owner_out", `-${out(f.owner)}-${out(rest, "owner")}`),
		total("F89", "net_financing", ["F60", "F65", "F70", "F75", "F80"]),
		total("F90", "net_flow", ["F49", "F59", "F89"]),
		row("F95", "fx", `${inn(f.fx_gain)}-${out(f.fx_loss)}`, 0),
		row("F99", "closing", `cb("${c}")`, 0, { bold: true }),
		head("K", "indicators"),
		row("K10", "free_flow", 'row("F49")+row("F59")'),
	];
	return { code: `${prefix}_mgmt_cashflow`, kind: "cashflow", chart, names: NAMES.flow, rows, checks: [{ code: "cash", names: NAMES.check_cash, formula: 'row("F01")+row("F90")+row("F95")-row("F99")' }] };
}

const build = (o) => [balanceForm(o), flowForm(o)];
const generic = () =>
	build({
		chart: "generic_ifrs",
		prefix: "ifrs",
		balance: {
			money: 'cbd("10")', customers: 'cbd("110,205")', stock: 'cb("13")', suppliers_adv: 'cbd("115,200")', taxes_dt: 'cbd("122,22")', other_current: 'cbd("12,-122,21,24")+cb("14")',
			fixed: 'cb("15,16")',
			suppliers: 'cbc("115,200")', customers_adv: 'cbc("110,205")', taxes: 'cbc("122,22")', payroll: 'cbc("21")', loans_short: 'cbc("10")-cb("23")', other_liabilities: 'cbc("12,-122,24")',
			loans_long: '-cb("25")', capital: '-cb("30")', retained: '-cb("31,33")', result: '-cb("32,4,5,6,7,8")',
		},
		flow: { cash: "10", customers: "110,205,40", suppliers: "115,200", payroll: "121,21", taxes: "122,22", assets: "15,16", loans: "23,25", interest: "701", owner: "30,31,33", fx_gain: "4110", fx_loss: "7020" },
	});

module.exports = { build, generic, NAMES };
