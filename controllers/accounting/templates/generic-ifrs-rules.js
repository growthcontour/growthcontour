"use strict";

/**
 * Типові правила проведення для шаблону плану "Generic IFRS" (етап L5). Ставляться кнопкою "Типові правила".
 * Рахунки — коди шаблону (templates/generic-ifrs.js); dt / ct з "=" — формула. Змінні:
 *   order (order_sale, order_refund): net_base, tax_base, net_services_base, tax_services_base (частка послуг і робіт, доставки), total_base, fees_base, cogs, client, contract, warehouse, reference …
 *     goods_by [{ net, tax }], cogs_by [{ amount }], refund.cogs_by, doc.by [{ amount, surplus, shortage, matched }], cost.by — суми за рахунками груп
 *     номенклатури (item-groups.js): рядок з each повторюється для кожного елемента line (acc_stock, acc_cogs, acc_revenue — "" без групи)
 *   refund (order_refund): net_base, tax_base, net_services_base, tax_services_base, amount_base, cogs, number
 *   doc (stock_*): id, number, type, warehouse, warehouse_to, supplier, amount, surplus, shortage, transit, from_transit, to_transit (склад типу transit — товари в дорозі)
 *   cost (stock_landed_cost): amount_base, supplier, document, warehouse, transit, number, description
 *   asset (fa_*): id, code, name, intangible, department, employee, supplier, cost; event (fa_* документи): amount, proceeds, cost, accumulated, book, department_from, department_to
 *   (asset.low_value — малоцінний актив, asset.purpose — призначення витрат; event.final_depreciation — донарахування під час вибуття)
 *   pay (payroll_*): period, type, source, cost, department, amount, negative; payroll_deposit: period, amount, release
 *   dep (fa_depreciation): amount, period, intangible, low_value, purpose, department, assets
 *   repair (fa_repair): amount, kind, title, supplier; doc.purpose, doc.department, doc.employee (stock_issue)
 *   debt (debt_*, payable_writeoff, claim_*): amount, party_* / dt_* / ct_* (type, client, supplier, contract), reserve, expense, reserve_account
 *   doc (stock_transfer): by [{ acc_from, acc_to }]; doc (stock_processing): inputs, outputs [{ acc_stock, amount }], fee; doc (stock_foreign): by [{ account, supplier, in, out }]
 *   report (commission_issued, commission_received): net, vat, gross, commission, commission_net, commission_vat, supplier, client, number
 *   customs (customs_vat): number, vat, duty, excise, fee, value; order / doc / cost / debt: foreign, currency, rate — розрахунки у валюті
 *   op (money_*): amount, amount_base, currency, account_type, account_type_to, item (код статті), party_type, client,
 *                 supplier, employee, contract, order, money_account, money_account_to, number
 */
module.exports = [
	{
		"code": "order_sale_revenue",
		"doc_type": "order_sale",
		"sort_order": 10,
		"names": {
			"en": "Sale: revenue",
			"uk": "Продаж: дохід",
			"de": "Verkauf: Erlös",
			"es": "Venta: ingreso",
			"fr": "Vente : produit",
			"it": "Vendita: ricavo",
			"pl": "Sprzedaż: przychód",
			"nl": "Verkoop: opbrengst",
			"pt": "Venda: receita",
			"ja": "販売: 売上",
			"ko": "판매: 매출",
			"zh": "销售：收入"
		},
		"lines": [
			{
				"dt": "1100",
				"ct": "= line.acc_revenue != '' ? line.acc_revenue : '4010'",
				"amount": "line.net",
				"dt_dims": {
					"client": "order.client",
					"contract": "order.contract",
					"document": "order.id"
				},
				"comment": "=order.reference",
				"each": "order.goods_by",
				"currency": "order.foreign ? order.currency : ''",
				"amount_cur": "order.foreign ? number(line.net) / number(order.rate) : 0"
			},
			{
				"dt": "1100",
				"ct": "4020",
				"amount": "order.net_services_base",
				"dt_dims": {
					"client": "order.client",
					"contract": "order.contract",
					"document": "order.id"
				},
				"comment": "=order.reference",
				"currency": "order.foreign ? order.currency : ''",
				"amount_cur": "order.foreign ? number(order.net_services_base) / number(order.rate) : 0"
			},
			{
				"dt": "1100",
				"ct": "2210",
				"amount": "order.tax_base",
				"dt_dims": {
					"client": "order.client",
					"contract": "order.contract",
					"document": "order.id"
				},
				"comment": "=order.reference",
				"currency": "order.foreign ? order.currency : ''",
				"amount_cur": "order.foreign ? number(order.tax_base) / number(order.rate) : 0"
			}
		]
	},
	{
		"code": "order_sale_cogs",
		"doc_type": "order_sale",
		"sort_order": 20,
		"names": {
			"en": "Sale: cost of goods sold",
			"uk": "Продаж: собівартість",
			"de": "Verkauf: Wareneinsatz",
			"es": "Venta: coste de ventas",
			"fr": "Vente : coût des ventes",
			"it": "Vendita: costo del venduto",
			"pl": "Sprzedaż: koszt własny",
			"nl": "Verkoop: kostprijs",
			"pt": "Venda: custo",
			"ja": "販売: 売上原価",
			"ko": "판매: 매출원가",
			"zh": "销售：成本"
		},
		"lines": [
			{
				"dt": "= line.acc_cogs != '' ? line.acc_cogs : '5010'",
				"ct": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"amount": "line.amount",
				"ct_dims": {
					"warehouse": "order.warehouse"
				},
				"comment": "=order.reference",
				"each": "order.cogs_by"
			}
		]
	},
	{
		"code": "order_sale_fees",
		"doc_type": "order_sale",
		"sort_order": 30,
		"names": {
			"en": "Sale: marketplace fees",
			"uk": "Продаж: комісії маркетплейсу",
			"de": "Verkauf: Marktplatzgebühren",
			"es": "Venta: comisiones del marketplace",
			"fr": "Vente : commissions de la marketplace",
			"it": "Vendita: commissioni del marketplace",
			"pl": "Sprzedaż: prowizje marketplace",
			"nl": "Verkoop: marktplaatskosten",
			"pt": "Venda: comissões do marketplace",
			"ja": "販売: マーケットプレイス手数料",
			"ko": "판매: 마켓플레이스 수수료",
			"zh": "销售：平台佣金"
		},
		"lines": [
			{
				"dt": "6090",
				"ct": "1100",
				"amount": "order.fees_base",
				"ct_dims": {
					"client": "order.client",
					"contract": "order.contract",
					"document": "order.id"
				},
				"comment": "=order.reference",
				"currency": "order.foreign ? order.currency : ''",
				"amount_cur": "order.foreign ? number(order.fees_base) / number(order.rate) : 0"
			}
		]
	},
	{
		"code": "order_refund",
		"doc_type": "order_refund",
		"sort_order": 10,
		"names": {
			"en": "Return to customer",
			"uk": "Повернення покупцю",
			"de": "Rückgabe des Kunden",
			"es": "Devolución del cliente",
			"fr": "Retour client",
			"it": "Reso del cliente",
			"pl": "Zwrot od klienta",
			"nl": "Retour van klant",
			"pt": "Devolução do cliente",
			"ja": "顧客からの返品",
			"ko": "고객 반품",
			"zh": "客户退货"
		},
		"lines": [
			{
				"dt": "4030",
				"ct": "1100",
				"amount": "refund.net_base",
				"ct_dims": {
					"client": "order.client",
					"contract": "order.contract",
					"document": "order.id"
				},
				"comment": "=refund.number",
				"currency": "order.foreign ? order.currency : ''",
				"amount_cur": "order.foreign ? number(refund.net_base) / number(order.rate) : 0"
			},
			{
				"dt": "2210",
				"ct": "1100",
				"amount": "refund.tax_base",
				"ct_dims": {
					"client": "order.client",
					"contract": "order.contract",
					"document": "order.id"
				},
				"comment": "=refund.number",
				"currency": "order.foreign ? order.currency : ''",
				"amount_cur": "order.foreign ? number(refund.tax_base) / number(order.rate) : 0"
			},
			{
				"dt": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"ct": "= line.acc_cogs != '' ? line.acc_cogs : '5010'",
				"amount": "line.amount",
				"dt_dims": {
					"warehouse": "order.warehouse"
				},
				"comment": "=refund.number",
				"each": "refund.cogs_by"
			}
		]
	},
	{
		"code": "money_receipt",
		"doc_type": "money_receipt",
		"sort_order": 10,
		"names": {
			"en": "Money receipt",
			"uk": "Надходження грошей",
			"de": "Geldeingang",
			"es": "Cobro",
			"fr": "Encaissement",
			"it": "Incasso",
			"pl": "Wpływ środków",
			"nl": "Ontvangst",
			"pt": "Recebimento",
			"ja": "入金",
			"ko": "입금",
			"zh": "收款"
		},
		"lines": [
			{
				"dt": "= op.account_type == 'bank' ? '1020' : op.account_type == 'payment_system' ? '1030' : op.account_type == 'imprest' ? '1210' : '1010'",
				"ct": "= op.item == 'claims' ? '1200' : op.party_type == 'client' ? '1100' : op.party_type == 'supplier' ? '2000' : op.party_type == 'employee' ? '1210' : op.item == 'loans' ? '2300' : op.item == 'owner' ? '3000' : '4120'",
				"amount": "coalesce(op.amount_base, op.amount)",
				"currency": "op.currency",
				"amount_cur": "op.amount",
				"dt_dims": {
					"money_account": "op.money_account"
				},
				"ct_dims": {
					"client": "op.client",
					"supplier": "op.supplier",
					"contract": "op.contract",
					"employee": "op.employee",
					"document": "coalesce(op.order, 0)"
				},
				"comment": "=op.number"
			}
		]
	},
	{
		"code": "money_payment",
		"doc_type": "money_payment",
		"sort_order": 10,
		"names": {
			"en": "Money payment",
			"uk": "Видача грошей",
			"de": "Geldausgang",
			"es": "Pago",
			"fr": "Décaissement",
			"it": "Pagamento",
			"pl": "Wypływ środków",
			"nl": "Betaling",
			"pt": "Pagamento",
			"ja": "出金",
			"ko": "출금",
			"zh": "付款"
		},
		"lines": [
			{
				"dt": "= op.item == 'customs' or op.item == 'claims' ? '2400' : op.party_type == 'client' ? '1100' : op.party_type == 'supplier' ? '2000' : op.party_type == 'employee' ? (op.item == 'salary' ? '2100' : '1210') : op.item == 'salary' ? '2100' : op.item == 'tax_vat' ? '2210' : op.item == 'tax_social' or op.item == 'tax_payroll' ? '2230' : op.item == 'tax_levy' or op.item == 'tax_simplified' ? '2200' : op.item == 'taxes' or op.item == 'tax_income' ? '2220' : op.item == 'bank_fees' ? '6040' : op.item == 'loans' ? '2300' : op.item == 'owner' ? '3300' : op.item == 'assets' ? '1510' : '6090'",
				"ct": "= op.account_type == 'bank' ? '1020' : op.account_type == 'payment_system' ? '1030' : op.account_type == 'imprest' ? '1210' : '1010'",
				"amount": "coalesce(op.amount_base, op.amount)",
				"currency": "op.currency",
				"amount_cur": "op.amount",
				"dt_dims": {
					"client": "op.client",
					"supplier": "op.supplier",
					"contract": "op.contract",
					"employee": "op.employee",
					"document": "coalesce(op.order, 0)"
				},
				"ct_dims": {
					"money_account": "op.money_account"
				},
				"comment": "=op.number"
			}
		]
	},
	{
		"code": "money_transfer",
		"doc_type": "money_transfer",
		"sort_order": 10,
		"names": {
			"en": "Transfer between money accounts",
			"uk": "Переміщення між рахунками грошей",
			"de": "Umbuchung zwischen Geldkonten",
			"es": "Traspaso entre cuentas",
			"fr": "Virement entre comptes",
			"it": "Giroconto tra conti",
			"pl": "Przeniesienie między rachunkami",
			"nl": "Overboeking tussen rekeningen",
			"pt": "Transferência entre contas",
			"ja": "資金口座間の振替",
			"ko": "자금 계정 간 이체",
			"zh": "资金账户间划转"
		},
		"lines": [
			{
				"dt": "= op.account_type_to == 'bank' ? '1020' : op.account_type_to == 'payment_system' ? '1030' : op.account_type_to == 'imprest' ? '1210' : '1010'",
				"ct": "= op.account_type == 'bank' ? '1020' : op.account_type == 'payment_system' ? '1030' : op.account_type == 'imprest' ? '1210' : '1010'",
				"amount": "coalesce(op.amount_base, op.amount)",
				"currency": "op.currency",
				"amount_cur": "op.amount",
				"dt_dims": {
					"money_account": "op.money_account_to",
					"employee": "op.employee"
				},
				"ct_dims": {
					"money_account": "op.money_account",
					"employee": "op.employee"
				},
				"comment": "=op.number"
			}
		]
	},
	{
		"code": "money_fee",
		"doc_type": "money_fee",
		"sort_order": 10,
		"names": {
			"en": "Bank and payment fee",
			"uk": "Комісія банку чи платіжної системи",
			"de": "Bank- oder Zahlungsgebühr",
			"es": "Comisión bancaria o de pago",
			"fr": "Frais bancaires ou de paiement",
			"it": "Commissione bancaria o di pagamento",
			"pl": "Prowizja bankowa lub płatnicza",
			"nl": "Bank- of betaalkosten",
			"pt": "Taxa bancária ou de pagamento",
			"ja": "銀行・決済手数料",
			"ko": "은행 또는 결제 수수료",
			"zh": "银行或支付手续费"
		},
		"lines": [
			{
				"dt": "6040",
				"ct": "= op.account_type == 'bank' ? '1020' : op.account_type == 'payment_system' ? '1030' : op.account_type == 'imprest' ? '1210' : '1010'",
				"amount": "coalesce(op.amount_base, op.amount)",
				"currency": "op.currency",
				"amount_cur": "op.amount",
				"dt_dims": {
					"money_account": "op.money_account"
				},
				"ct_dims": {
					"money_account": "op.money_account"
				},
				"comment": "=op.number"
			}
		]
	},
	{
		"code": "debt_offset",
		"doc_type": "debt_offset",
		"sort_order": 10,
		"names": {
			"en": "Offset of debts",
			"uk": "Взаємозалік",
			"de": "Verrechnung",
			"es": "Compensación de saldos",
			"fr": "Compensation",
			"it": "Compensazione",
			"pl": "Kompensata",
			"nl": "Verrekening",
			"pt": "Compensação de saldos",
			"ja": "債権債務の相殺",
			"ko": "채권·채무 상계",
			"zh": "往来抵销"
		},
		"lines": [
			{
				"dt": "= debt.dt_type == 'client' ? '1100' : '2000'",
				"ct": "= debt.ct_type == 'client' ? '1100' : '2000'",
				"amount": "debt.amount",
				"dt_dims": {
					"client": "debt.dt_client",
					"supplier": "debt.dt_supplier",
					"contract": "debt.dt_contract"
				},
				"ct_dims": {
					"client": "debt.ct_client",
					"supplier": "debt.ct_supplier",
					"contract": "debt.ct_contract"
				},
				"comment": "=debt.document",
				"currency": "debt.foreign ? debt.currency : ''",
				"amount_cur": "debt.foreign ? number(debt.amount) / number(debt.rate) : 0"
			}
		]
	},
	{
		"code": "debt_writeoff",
		"doc_type": "debt_writeoff",
		"sort_order": 10,
		"names": {
			"en": "Bad debt write-off",
			"uk": "Списання безнадійного боргу",
			"de": "Ausbuchung uneinbringlicher Forderungen",
			"es": "Baja de deuda incobrable",
			"fr": "Passage en perte de créance",
			"it": "Stralcio di crediti inesigibili",
			"pl": "Odpisanie nieściągalnej należności",
			"nl": "Afboeking oninbare vordering",
			"pt": "Abate de dívida incobrável",
			"ja": "貸倒処理",
			"ko": "대손 처리",
			"zh": "坏账核销"
		},
		"lines": [
			{
				"dt": "= debt.reserve_account",
				"ct": "= debt.party_type == 'client' ? '1100' : '2000'",
				"amount": "debt.reserve",
				"ct_dims": {
					"client": "debt.party_client",
					"supplier": "debt.party_supplier",
					"contract": "debt.party_contract"
				},
				"comment": "=debt.document",
				"currency": "debt.foreign ? debt.currency : ''",
				"amount_cur": "debt.foreign ? number(debt.reserve) / number(debt.rate) : 0"
			},
			{
				"dt": "6090",
				"ct": "= debt.party_type == 'client' ? '1100' : '2000'",
				"amount": "debt.expense",
				"ct_dims": {
					"client": "debt.party_client",
					"supplier": "debt.party_supplier",
					"contract": "debt.party_contract"
				},
				"comment": "=debt.document",
				"currency": "debt.foreign ? debt.currency : ''",
				"amount_cur": "debt.foreign ? number(debt.expense) / number(debt.rate) : 0"
			}
		]
	},
	{
		"code": "payable_writeoff",
		"doc_type": "payable_writeoff",
		"sort_order": 10,
		"names": {
			"en": "Payables written off",
			"uk": "Списання кредиторської заборгованості",
			"de": "Ausbuchung von Verbindlichkeiten",
			"es": "Baja de deudas a pagar",
			"fr": "Annulation de dette",
			"it": "Stralcio di debiti",
			"pl": "Odpisanie zobowiązania",
			"nl": "Afboeking van schuld",
			"pt": "Abate de dívida a pagar",
			"ja": "買掛金の消却",
			"ko": "채무 소멸 처리",
			"zh": "应付款项核销"
		},
		"lines": [
			{
				"dt": "= debt.party_type == 'client' ? '1100' : '2000'",
				"ct": "4120",
				"amount": "debt.amount",
				"dt_dims": {
					"client": "debt.party_client",
					"supplier": "debt.party_supplier",
					"contract": "debt.party_contract"
				},
				"comment": "=debt.document",
				"currency": "debt.foreign ? debt.currency : ''",
				"amount_cur": "debt.foreign ? number(debt.amount) / number(debt.rate) : 0"
			}
		]
	},
	{
		"code": "claim_issued",
		"doc_type": "claim_issued",
		"sort_order": 10,
		"names": {
			"en": "Claim or fine to a counterparty",
			"uk": "Претензія, штраф контрагенту",
			"de": "Forderung oder Vertragsstrafe an Geschäftspartner",
			"es": "Reclamación o penalización a un tercero",
			"fr": "Réclamation ou pénalité à un tiers",
			"it": "Reclamo o penale alla controparte",
			"pl": "Roszczenie lub kara wobec kontrahenta",
			"nl": "Claim of boete aan relatie",
			"pt": "Reclamação ou penalização a terceiro",
			"ja": "取引先への請求・違約金",
			"ko": "거래처에 대한 클레임·위약금",
			"zh": "向往来单位索赔或罚款"
		},
		"lines": [
			{
				"dt": "1200",
				"ct": "4120",
				"amount": "debt.amount",
				"comment": "=debt.document"
			}
		]
	},
	{
		"code": "claim_received",
		"doc_type": "claim_received",
		"sort_order": 10,
		"names": {
			"en": "Accepted claim or fine",
			"uk": "Визнана претензія, штраф",
			"de": "Anerkannte Forderung oder Vertragsstrafe",
			"es": "Reclamación o penalización aceptada",
			"fr": "Réclamation ou pénalité acceptée",
			"it": "Reclamo o penale accettati",
			"pl": "Uznane roszczenie lub kara",
			"nl": "Erkende claim of boete",
			"pt": "Reclamação ou penalização aceite",
			"ja": "承認した請求・違約金",
			"ko": "인정한 클레임·위약금",
			"zh": "已确认的索赔或罚款"
		},
		"lines": [
			{
				"dt": "6090",
				"ct": "2400",
				"amount": "debt.amount",
				"comment": "=debt.document"
			}
		]
	},
	{
		"code": "stock_receipt",
		"doc_type": "stock_receipt",
		"sort_order": 10,
		"names": {
			"en": "Goods receipt",
			"uk": "Надходження товарів",
			"de": "Wareneingang",
			"es": "Entrada de mercancías",
			"fr": "Réception de marchandises",
			"it": "Ricevimento merci",
			"pl": "Przyjęcie towarów",
			"nl": "Goederenontvangst",
			"pt": "Entrada de mercadorias",
			"ja": "入荷",
			"ko": "입고",
			"zh": "商品入库"
		},
		"lines": [
			{
				"dt": "= doc.transit ? '1340' : line.acc_stock != '' ? line.acc_stock : '1310'",
				"ct": "2000",
				"amount": "line.amount",
				"dt_dims": {
					"warehouse": "doc.warehouse",
					"supplier": "doc.supplier"
				},
				"ct_dims": {
					"supplier": "doc.supplier",
					"document": "doc.id"
				},
				"comment": "=doc.number + (doc.external_number != '' ? ' · ' + doc.external_number : '')",
				"each": "doc.by",
				"currency": "doc.foreign ? doc.currency : ''",
				"amount_cur": "doc.foreign ? number(line.amount) / number(doc.rate) : 0"
			}
		]
	},
	{
		"code": "stock_landed_cost",
		"doc_type": "stock_landed_cost",
		"sort_order": 10,
		"names": {
			"en": "Landed costs of a receipt",
			"uk": "Додаткові витрати на надходження",
			"de": "Anschaffungsnebenkosten",
			"es": "Costes adicionales de la entrada",
			"fr": "Frais accessoires d'achat",
			"it": "Oneri accessori di acquisto",
			"pl": "Koszty dodatkowe przyjęcia",
			"nl": "Bijkomende inkoopkosten",
			"pt": "Custos adicionais da entrada",
			"ja": "付随費用",
			"ko": "부대비용",
			"zh": "入库附加费用"
		},
		"lines": [
			{
				"dt": "= cost.transit ? '1340' : line.acc_stock != '' ? line.acc_stock : '1310'",
				"ct": "= cost.customs ? '2400' : '2000'",
				"amount": "line.amount",
				"dt_dims": {
					"warehouse": "cost.warehouse",
					"supplier": "cost.supplier"
				},
				"ct_dims": {
					"supplier": "cost.supplier",
					"document": "cost.document"
				},
				"comment": "=cost.number + ' · ' + cost.description",
				"each": "cost.by",
				"currency": "cost.foreign ? cost.currency : ''",
				"amount_cur": "cost.foreign ? number(line.amount) / number(cost.rate) : 0"
			}
		]
	},
	{
		"code": "customs_vat",
		"doc_type": "customs_vat",
		"sort_order": 10,
		"names": {
			"en": "Import tax by customs declaration",
			"uk": "Податок на імпорт за митною декларацією",
			"de": "Einfuhrsteuer laut Zollanmeldung",
			"es": "Impuesto a la importación según declaración",
			"fr": "Taxe à l'importation selon la déclaration",
			"it": "Imposta all'importazione da dichiarazione",
			"pl": "Podatek importowy według zgłoszenia celnego",
			"nl": "Invoerbelasting volgens douaneaangifte",
			"pt": "Imposto na importação por declaração",
			"ja": "輸入申告による輸入税",
			"ko": "수입신고에 따른 수입세",
			"zh": "按报关单的进口税"
		},
		"lines": [
			{
				"dt": "1220",
				"ct": "2400",
				"amount": "customs.vat",
				"comment": "=customs.number"
			}
		]
	},
	{
		"code": "stock_return",
		"doc_type": "stock_return",
		"sort_order": 10,
		"names": {
			"en": "Goods returned to stock",
			"uk": "Повернення товарів на склад",
			"de": "Warenrücknahme ins Lager",
			"es": "Devolución de mercancías al almacén",
			"fr": "Retour de marchandises en stock",
			"it": "Rientro merci in magazzino",
			"pl": "Zwrot towarów na magazyn",
			"nl": "Retour van goederen naar voorraad",
			"pt": "Devolução de mercadorias ao estoque",
			"ja": "在庫への返品",
			"ko": "재고 반품",
			"zh": "退货入库"
		},
		"lines": [
			{
				"dt": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"ct": "= line.acc_cogs != '' ? line.acc_cogs : '5010'",
				"amount": "line.amount",
				"dt_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			}
		]
	},
	{
		"code": "stock_writeoff",
		"doc_type": "stock_writeoff",
		"sort_order": 10,
		"names": {
			"en": "Goods write-off",
			"uk": "Списання товарів",
			"de": "Warenabschreibung",
			"es": "Baja de mercancías",
			"fr": "Mise au rebut de marchandises",
			"it": "Dismissione merci",
			"pl": "Likwidacja towarów",
			"nl": "Afboeking van goederen",
			"pt": "Baixa de mercadorias",
			"ja": "商品の廃棄",
			"ko": "상품 폐기",
			"zh": "商品报废"
		},
		"lines": [
			{
				"dt": "6090",
				"ct": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"amount": "line.amount",
				"ct_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			}
		]
	},
	{
		"code": "stock_issue",
		"doc_type": "stock_issue",
		"sort_order": 10,
		"names": {
			"en": "Goods issued for use",
			"uk": "Видача у використання",
			"de": "Ausgabe zur Verwendung",
			"es": "Salida para uso interno",
			"fr": "Sortie pour utilisation",
			"it": "Consegna per uso interno",
			"pl": "Wydanie do użytku",
			"nl": "Uitgifte voor gebruik",
			"pt": "Saída para uso interno",
			"ja": "社内使用のための払出",
			"ko": "사용을 위한 출고",
			"zh": "领用出库"
		},
		"lines": [
			{
				"dt": "6090",
				"ct": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"amount": "line.amount",
				"dt_dims": {
					"department": "doc.department"
				},
				"ct_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			}
		]
	},
	{
		"code": "stock_supplier_return",
		"doc_type": "stock_supplier_return",
		"sort_order": 10,
		"names": {
			"en": "Return to supplier",
			"uk": "Повернення постачальнику",
			"de": "Rücksendung an den Lieferanten",
			"es": "Devolución al proveedor",
			"fr": "Retour au fournisseur",
			"it": "Reso al fornitore",
			"pl": "Zwrot do dostawcy",
			"nl": "Retour aan leverancier",
			"pt": "Devolução ao fornecedor",
			"ja": "仕入先への返品",
			"ko": "공급업체 반품",
			"zh": "退货给供应商"
		},
		"lines": [
			{
				"dt": "2000",
				"ct": "= doc.transit ? '1340' : line.acc_stock != '' ? line.acc_stock : '1310'",
				"amount": "line.amount",
				"dt_dims": {
					"supplier": "doc.supplier",
					"document": "doc.id"
				},
				"ct_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number + (doc.external_number != '' ? ' · ' + doc.external_number : '')",
				"each": "doc.by",
				"currency": "doc.foreign ? doc.currency : ''",
				"amount_cur": "doc.foreign ? number(line.amount) / number(doc.rate) : 0"
			},
			{
				"dt": "2000",
				"ct": "4120",
				"amount": "max(number(doc.return_total) - number(doc.amount), 0)",
				"dt_dims": {
					"supplier": "doc.supplier",
					"document": "doc.id"
				},
				"comment": "=doc.number",
				"currency": "doc.foreign ? doc.currency : ''",
				"amount_cur": "doc.foreign ? number(max(number(doc.return_total) - number(doc.amount), 0)) / number(doc.rate) : 0"
			},
			{
				"dt": "6090",
				"ct": "2000",
				"amount": "max(-(number(doc.return_total) - number(doc.amount)), 0)",
				"ct_dims": {
					"supplier": "doc.supplier",
					"document": "doc.id"
				},
				"comment": "=doc.number",
				"currency": "doc.foreign ? doc.currency : ''",
				"amount_cur": "doc.foreign ? number(max(-(number(doc.return_total) - number(doc.amount)), 0)) / number(doc.rate) : 0"
			}
		]
	},
	{
		"code": "stock_assembly",
		"doc_type": "stock_assembly",
		"sort_order": 10,
		"names": {
			"en": "Kit assembly",
			"uk": "Комплектація",
			"de": "Set-Montage",
			"es": "Montaje de kits",
			"fr": "Assemblage de kits",
			"it": "Assemblaggio kit",
			"pl": "Kompletacja",
			"nl": "Set samenstellen",
			"pt": "Montagem de kits",
			"ja": "セット組立",
			"ko": "세트 조립",
			"zh": "套装组装"
		},
		"lines": [
			{
				"dt": "= doc.main_stock != '' ? doc.main_stock : '1310'",
				"ct": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"amount": "line.matched",
				"dt_dims": {
					"warehouse": "doc.warehouse"
				},
				"ct_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			},
			{
				"dt": "= doc.main_stock != '' ? doc.main_stock : '1310'",
				"ct": "4120",
				"amount": "max(number(doc.surplus) - number(doc.shortage), 0)",
				"dt_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number"
			},
			{
				"dt": "6090",
				"ct": "= doc.main_stock != '' ? doc.main_stock : '1310'",
				"amount": "max(number(doc.shortage) - number(doc.surplus), 0)",
				"ct_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number"
			}
		]
	},
	{
		"code": "stock_disassembly",
		"doc_type": "stock_disassembly",
		"sort_order": 10,
		"names": {
			"en": "Kit disassembly",
			"uk": "Розкомплектація",
			"de": "Set-Auflösung",
			"es": "Desmontaje de kits",
			"fr": "Désassemblage de kits",
			"it": "Disassemblaggio kit",
			"pl": "Dekompletacja",
			"nl": "Set uit elkaar halen",
			"pt": "Desmontagem de kits",
			"ja": "セット分解",
			"ko": "세트 분해",
			"zh": "套装拆分"
		},
		"lines": [
			{
				"dt": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"ct": "= doc.main_stock != '' ? doc.main_stock : '1310'",
				"amount": "line.matched",
				"dt_dims": {
					"warehouse": "doc.warehouse"
				},
				"ct_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			},
			{
				"dt": "= doc.main_stock != '' ? doc.main_stock : '1310'",
				"ct": "4120",
				"amount": "max(number(doc.surplus) - number(doc.shortage), 0)",
				"dt_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number"
			},
			{
				"dt": "6090",
				"ct": "= doc.main_stock != '' ? doc.main_stock : '1310'",
				"amount": "max(number(doc.shortage) - number(doc.surplus), 0)",
				"ct_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number"
			}
		]
	},
	{
		"code": "stock_transfer",
		"doc_type": "stock_transfer",
		"sort_order": 10,
		"names": {
			"en": "Transfer between warehouses",
			"uk": "Переміщення між складами",
			"de": "Umlagerung",
			"es": "Traslado entre almacenes",
			"fr": "Transfert entre entrepôts",
			"it": "Trasferimento tra magazzini",
			"pl": "Przesunięcie między magazynami",
			"nl": "Overboeking tussen magazijnen",
			"pt": "Transferência entre armazéns",
			"ja": "倉庫間移動",
			"ko": "창고 간 이동",
			"zh": "仓库调拨"
		},
		"lines": [
			{
				"dt": "= doc.to_transit ? '1340' : line.acc_to != '' ? line.acc_to : '1310'",
				"ct": "= doc.from_transit ? '1340' : line.acc_from != '' ? line.acc_from : '1310'",
				"amount": "line.amount",
				"dt_dims": {
					"warehouse": "doc.warehouse_to",
					"supplier": "doc.supplier"
				},
				"ct_dims": {
					"warehouse": "doc.warehouse",
					"supplier": "doc.supplier"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			}
		]
	},
	{
		"code": "stock_inventory",
		"doc_type": "stock_inventory",
		"sort_order": 10,
		"names": {
			"en": "Stocktake: surplus and shortage",
			"uk": "Інвентаризація: надлишки і нестачі",
			"de": "Inventur: Mehr- und Fehlmengen",
			"es": "Inventario: sobrantes y faltantes",
			"fr": "Inventaire : excédents et manquants",
			"it": "Inventario: eccedenze e ammanchi",
			"pl": "Inwentaryzacja: nadwyżki i niedobory",
			"nl": "Inventarisatie: overschotten en tekorten",
			"pt": "Inventário: sobras e faltas",
			"ja": "棚卸: 過剰と不足",
			"ko": "재고조사: 잉여와 부족",
			"zh": "盘点：盘盈和盘亏"
		},
		"lines": [
			{
				"dt": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"ct": "4120",
				"amount": "line.surplus",
				"dt_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			},
			{
				"dt": "6090",
				"ct": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"amount": "line.shortage",
				"ct_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			}
		]
	},
	{
		"code": "stock_adjustment",
		"doc_type": "stock_adjustment",
		"sort_order": 10,
		"names": {
			"en": "Stock adjustment",
			"uk": "Коригування залишків",
			"de": "Bestandskorrektur",
			"es": "Ajuste de existencias",
			"fr": "Ajustement de stock",
			"it": "Rettifica delle scorte",
			"pl": "Korekta stanów",
			"nl": "Voorraadcorrectie",
			"pt": "Ajuste de estoque",
			"ja": "在庫調整",
			"ko": "재고 조정",
			"zh": "库存调整"
		},
		"lines": [
			{
				"dt": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"ct": "4120",
				"amount": "line.surplus",
				"dt_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			},
			{
				"dt": "6090",
				"ct": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"amount": "line.shortage",
				"ct_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			}
		]
	},
	{
		"code": "stock_revaluation",
		"doc_type": "stock_revaluation",
		"sort_order": 10,
		"names": {
			"uk": "Уцінка запасів і відновлення вартості",
			"en": "Inventory write-down and reversal",
			"de": "Abwertung und Wertaufholung von Vorräten",
			"es": "Depreciación de existencias y su reversión",
			"fr": "Dépréciation des stocks et reprise",
			"it": "Svalutazione delle scorte e ripristino",
			"pl": "Odpis wartości zapasów i jego odwrócenie",
			"nl": "Afwaardering van voorraden en terugname",
			"pt": "Desvalorização de existências e reversão",
			"ja": "棚卸資産の評価減と戻入れ",
			"ko": "재고자산 평가손실과 환입",
			"zh": "存货跌价及转回"
		},
		"lines": [
			{
				"each": "doc.by",
				"dt": "6090",
				"ct": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"amount": "line.shortage",
				"ct_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number"
			},
			{
				"each": "doc.by",
				"dt": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"ct": "4120",
				"amount": "line.surplus",
				"dt_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number"
			}
		]
	},
	{
		"code": "fa_in_service",
		"doc_type": "fa_in_service",
		"sort_order": 10,
		"names": {
			"en": "Asset put into service",
			"uk": "Введення в експлуатацію",
			"de": "Inbetriebnahme",
			"es": "Puesta en servicio",
			"fr": "Mise en service",
			"it": "Messa in servizio",
			"pl": "Przyjęcie do używania",
			"nl": "Ingebruikname",
			"pt": "Entrada em serviço",
			"ja": "供用開始",
			"ko": "사용 개시",
			"zh": "投入使用"
		},
		"lines": [
			{
				"dt": "=asset.account != '' ? asset.account : asset.intangible ? '1610' : '1510'",
				"ct": "2000",
				"amount": "asset.cost",
				"dt_dims": {
					"department": "asset.department"
				},
				"ct_dims": {
					"supplier": "asset.supplier"
				},
				"comment": "=asset.code + ' · ' + asset.name"
			}
		]
	},
	{
		"code": "fa_improvement",
		"doc_type": "fa_improvement",
		"sort_order": 10,
		"names": {
			"en": "Asset improvement",
			"uk": "Модернізація",
			"de": "Modernisierung",
			"es": "Mejora del activo",
			"fr": "Amélioration",
			"it": "Miglioria",
			"pl": "Modernizacja",
			"nl": "Verbetering",
			"pt": "Melhoria",
			"ja": "資本的支出",
			"ko": "자본적 지출",
			"zh": "改良"
		},
		"lines": [
			{
				"dt": "=asset.account != '' ? asset.account : asset.intangible ? '1610' : '1510'",
				"ct": "2000",
				"amount": "event.amount",
				"dt_dims": {
					"department": "asset.department"
				},
				"ct_dims": {
					"supplier": "asset.supplier"
				},
				"comment": "=asset.code + ' · ' + asset.name"
			}
		]
	},
	{
		"code": "fa_revaluation_up",
		"doc_type": "fa_revaluation",
		"sort_order": 10,
		"condition": "event.amount > 0",
		"names": {
			"en": "Revaluation: increase",
			"uk": "Дооцінка",
			"de": "Zuschreibung",
			"es": "Revalorización: aumento",
			"fr": "Réévaluation : hausse",
			"it": "Rivalutazione: aumento",
			"pl": "Aktualizacja wyceny: wzrost",
			"nl": "Herwaardering: stijging",
			"pt": "Reavaliação: aumento",
			"ja": "再評価: 増加",
			"ko": "재평가: 증가",
			"zh": "重估：增值"
		},
		"lines": [
			{
				"dt": "=asset.account != '' ? asset.account : asset.intangible ? '1610' : '1510'",
				"ct": "4120",
				"amount": "event.amount",
				"dt_dims": {
					"department": "asset.department"
				},
				"comment": "=asset.code + ' · ' + asset.name"
			}
		]
	},
	{
		"code": "fa_revaluation_down",
		"doc_type": "fa_revaluation",
		"sort_order": 20,
		"condition": "event.amount < 0",
		"names": {
			"en": "Revaluation: decrease",
			"uk": "Уцінка",
			"de": "Abwertung",
			"es": "Revalorización: disminución",
			"fr": "Réévaluation : baisse",
			"it": "Rivalutazione: diminuzione",
			"pl": "Aktualizacja wyceny: spadek",
			"nl": "Herwaardering: daling",
			"pt": "Reavaliação: redução",
			"ja": "再評価: 減少",
			"ko": "재평가: 감소",
			"zh": "重估：减值"
		},
		"lines": [
			{
				"dt": "6090",
				"ct": "=asset.account != '' ? asset.account : asset.intangible ? '1610' : '1510'",
				"amount": "abs(event.amount)",
				"ct_dims": {
					"department": "asset.department"
				},
				"comment": "=asset.code + ' · ' + asset.name"
			}
		]
	},
	{
		"code": "fa_impairment",
		"doc_type": "fa_impairment",
		"sort_order": 10,
		"names": {
			"en": "Impairment",
			"uk": "Зменшення корисності",
			"de": "Wertminderung",
			"es": "Deterioro",
			"fr": "Dépréciation",
			"it": "Svalutazione",
			"pl": "Utrata wartości",
			"nl": "Bijzondere waardevermindering",
			"pt": "Perda por imparidade",
			"ja": "減損",
			"ko": "손상",
			"zh": "减值"
		},
		"lines": [
			{
				"dt": "6090",
				"ct": "=asset.intangible ? '1620' : '1520'",
				"amount": "event.amount",
				"ct_dims": {
					"department": "asset.department"
				},
				"comment": "=asset.code + ' · ' + asset.name"
			}
		]
	},
	{
		"code": "fa_transfer",
		"doc_type": "fa_transfer",
		"sort_order": 10,
		"condition": "not asset.intangible and event.department_from != event.department_to",
		"names": {
			"en": "Transfer between departments",
			"uk": "Переміщення між підрозділами",
			"de": "Umsetzung zwischen Abteilungen",
			"es": "Traslado entre departamentos",
			"fr": "Transfert entre services",
			"it": "Trasferimento tra reparti",
			"pl": "Przeniesienie między działami",
			"nl": "Overboeking tussen afdelingen",
			"pt": "Transferência entre departamentos",
			"ja": "部門間移動",
			"ko": "부서 간 이동",
			"zh": "部门间调拨"
		},
		"lines": [
			{
				"dt": "1510",
				"ct": "1510",
				"amount": "event.cost",
				"dt_dims": {
					"department": "event.department_to"
				},
				"ct_dims": {
					"department": "event.department_from"
				},
				"comment": "=asset.code + ' · ' + asset.name"
			},
			{
				"dt": "1520",
				"ct": "1520",
				"amount": "event.accumulated",
				"dt_dims": {
					"department": "event.department_from"
				},
				"ct_dims": {
					"department": "event.department_to"
				},
				"comment": "=asset.code + ' · ' + asset.name"
			}
		]
	},
	{
		"code": "fa_disposal",
		"doc_type": "fa_disposal",
		"sort_order": 10,
		"names": {
			"en": "Asset disposal",
			"uk": "Ліквідація / вибуття",
			"de": "Anlagenabgang",
			"es": "Baja del activo",
			"fr": "Sortie d'immobilisation",
			"it": "Dismissione del cespite",
			"pl": "Likwidacja środka trwałego",
			"nl": "Buitengebruikstelling",
			"pt": "Abate do ativo",
			"ja": "資産の除却",
			"ko": "자산 처분",
			"zh": "资产处置"
		},
		"lines": [
			{
				"dt": "6050",
				"ct": "=asset.intangible ? '1620' : '1520'",
				"amount": "event.final_depreciation",
				"dt_dims": {
					"department": "asset.department"
				},
				"ct_dims": {
					"department": "asset.department"
				},
				"comment": "=asset.code + ' · ' + asset.name"
			},
			{
				"dt": "=asset.intangible ? '1620' : '1520'",
				"ct": "=asset.account != '' ? asset.account : asset.intangible ? '1610' : '1510'",
				"amount": "event.accumulated",
				"dt_dims": {
					"department": "asset.department"
				},
				"ct_dims": {
					"department": "asset.department"
				},
				"comment": "=asset.code + ' · ' + asset.name"
			},
			{
				"dt": "6090",
				"ct": "=asset.account != '' ? asset.account : asset.intangible ? '1610' : '1510'",
				"amount": "event.book",
				"ct_dims": {
					"department": "asset.department"
				},
				"comment": "=asset.code + ' · ' + asset.name"
			}
		]
	},
	{
		"code": "fa_depreciation",
		"doc_type": "fa_depreciation",
		"sort_order": 10,
		"names": {
			"en": "Depreciation and amortization",
			"uk": "Амортизація",
			"de": "Abschreibungen",
			"es": "Amortización",
			"fr": "Dotations aux amortissements",
			"it": "Ammortamento",
			"pl": "Amortyzacja",
			"nl": "Afschrijving",
			"pt": "Depreciação e amortização",
			"ja": "減価償却",
			"ko": "감가상각",
			"zh": "折旧与摊销"
		},
		"lines": [
			{
				"dt": "6050",
				"ct": "=dep.intangible ? '1620' : '1520'",
				"amount": "dep.amount",
				"dt_dims": {
					"department": "dep.department"
				},
				"ct_dims": {
					"department": "dep.department"
				},
				"comment": "=dep.period"
			}
		]
	},
	{
		"code": "fa_repair",
		"doc_type": "fa_repair",
		"sort_order": 10,
		"names": {
			"en": "Asset repair and maintenance",
			"uk": "Ремонт і технічне обслуговування",
			"de": "Reparatur und Wartung",
			"es": "Reparación y mantenimiento",
			"fr": "Réparation et entretien",
			"it": "Riparazione e manutenzione",
			"pl": "Remont i konserwacja",
			"nl": "Reparatie en onderhoud",
			"pt": "Reparação e manutenção",
			"ja": "修繕・保守",
			"ko": "수선 및 유지보수",
			"zh": "维修与保养"
		},
		"lines": [
			{
				"dt": "6090",
				"ct": "2000",
				"amount": "repair.amount",
				"dt_dims": {
					"department": "asset.department"
				},
				"ct_dims": {
					"supplier": "repair.supplier"
				},
				"comment": "=asset.code + ' · ' + repair.title"
			}
		]
	},
	{
		"code": "stock_processing",
		"doc_type": "stock_processing",
		"sort_order": 10,
		"names": {
			"en": "Processing: materials and services into products",
			"uk": "Переробка: матеріали й послуги у продукцію",
			"de": "Lohnbearbeitung: Material und Leistung in Erzeugnisse",
			"es": "Transformación: materiales y servicios en productos",
			"fr": "Façonnage : matières et services en produits",
			"it": "Lavorazione: materiali e servizi in prodotti",
			"pl": "Przerób: materiały i usługi w produkty",
			"nl": "Loonbewerking: materialen en diensten naar producten",
			"pt": "Transformação: materiais e serviços em produtos",
			"ja": "加工: 材料と加工費から製品へ",
			"ko": "가공: 자재와 용역을 제품으로",
			"zh": "加工：材料和服务转为产品"
		},
		"lines": [
			{
				"dt": "1370",
				"ct": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"amount": "line.amount",
				"ct_dims": {
					"warehouse": "doc.warehouse"
				},
				"comment": "=doc.number",
				"each": "doc.inputs"
			},
			{
				"dt": "1370",
				"ct": "2000",
				"amount": "doc.fee",
				"ct_dims": {
					"supplier": "doc.supplier",
					"document": "doc.id"
				},
				"comment": "=doc.number"
			},
			{
				"dt": "= line.acc_stock != '' ? line.acc_stock : '1310'",
				"ct": "1370",
				"amount": "line.amount",
				"dt_dims": {
					"warehouse": "doc.warehouse_to"
				},
				"comment": "=doc.number",
				"each": "doc.outputs"
			}
		]
	},
	{
		"code": "stock_foreign",
		"doc_type": "stock_foreign",
		"sort_order": 10,
		"names": {
			"en": "Goods of others: off-balance movement",
			"uk": "Чужі товари: рух поза балансом",
			"de": "Fremde Ware: außerbilanzielle Bewegung",
			"es": "Mercancías ajenas: movimiento en cuentas de orden",
			"fr": "Marchandises de tiers : mouvement hors bilan",
			"it": "Merci di terzi: movimento in conti d'ordine",
			"pl": "Obce towary: ruch pozabilansowy",
			"nl": "Goederen van derden: mutatie buiten de balans",
			"pt": "Mercadorias de terceiros: movimento extrapatrimonial",
			"ja": "他社商品: オフバランスの動き",
			"ko": "타사 상품: 부외 이동",
			"zh": "他方商品：表外变动"
		},
		"lines": [
			{
				"dt": "= line.account != '' ? line.account : '9010'",
				"ct": "9090",
				"amount": "line.in",
				"dt_dims": {
					"supplier": "line.supplier"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			},
			{
				"dt": "9090",
				"ct": "= line.account != '' ? line.account : '9010'",
				"amount": "line.out",
				"ct_dims": {
					"supplier": "line.supplier"
				},
				"comment": "=doc.number",
				"each": "doc.by"
			}
		]
	},
	{
		"code": "commission_issued",
		"doc_type": "commission_issued",
		"sort_order": 10,
		"names": {
			"en": "Commission report: debt to the principal and commission",
			"uk": "Звіт комісіонера: борг комітенту і винагорода",
			"de": "Kommissionsbericht: Schuld gegenüber dem Kommittenten und Provision",
			"es": "Informe de comisión: deuda con el comitente y comisión",
			"fr": "Compte rendu de commission : dette envers le commettant et commission",
			"it": "Rendiconto di commissione: debito verso il committente e provvigione",
			"pl": "Raport komisanta: dług wobec komitenta i prowizja",
			"nl": "Commissieverslag: schuld aan de principaal en commissie",
			"pt": "Relatório de comissão: dívida ao comitente e comissão",
			"ja": "受託販売報告: 委託者への債務と手数料",
			"ko": "위탁판매 보고: 위탁자에 대한 채무와 수수료",
			"zh": "代销报告：对委托人的债务和佣金"
		},
		"lines": [
			{
				"dt": "4030",
				"ct": "2000",
				"amount": "report.net",
				"ct_dims": {
					"supplier": "report.supplier"
				},
				"comment": "=report.number"
			},
			{
				"dt": "1220",
				"ct": "2000",
				"amount": "report.vat",
				"ct_dims": {
					"supplier": "report.supplier"
				},
				"comment": "=report.number"
			},
			{
				"dt": "2000",
				"ct": "4020",
				"amount": "report.commission_net",
				"dt_dims": {
					"supplier": "report.supplier"
				},
				"comment": "=report.number"
			},
			{
				"dt": "2000",
				"ct": "2210",
				"amount": "report.commission_vat",
				"dt_dims": {
					"supplier": "report.supplier"
				},
				"comment": "=report.number"
			}
		]
	},
	{
		"code": "commission_received",
		"doc_type": "commission_received",
		"sort_order": 10,
		"names": {
			"en": "Commission report: agent's commission",
			"uk": "Звіт комісіонера: винагорода комісіонера",
			"de": "Kommissionsbericht: Provision des Kommissionärs",
			"es": "Informe de comisión: comisión del comisionista",
			"fr": "Compte rendu de commission : commission du commissionnaire",
			"it": "Rendiconto di commissione: provvigione del commissionario",
			"pl": "Raport komisanta: prowizja komisanta",
			"nl": "Commissieverslag: commissie van de commissionair",
			"pt": "Relatório de comissão: comissão do comissário",
			"ja": "受託販売報告: 受託者の手数料",
			"ko": "위탁판매 보고: 수탁자 수수료",
			"zh": "代销报告：受托人佣金"
		},
		"lines": [
			{
				"dt": "6090",
				"ct": "1100",
				"amount": "report.commission_net",
				"ct_dims": {
					"client": "report.client"
				},
				"comment": "=report.number"
			},
			{
				"dt": "1220",
				"ct": "1100",
				"amount": "report.commission_vat",
				"ct_dims": {
					"client": "report.client"
				},
				"comment": "=report.number"
			}
		]
	},
	{
		"code": "payroll_accrual",
		"doc_type": "payroll_accrual",
		"sort_order": 10,
		"names": {
			"en": "Payroll accrual",
			"uk": "Нарахування зарплати",
			"de": "Lohnabrechnung",
			"es": "Devengo de nómina",
			"fr": "Comptabilisation de la paie",
			"it": "Competenza paghe",
			"pl": "Naliczenie płac",
			"nl": "Loonboeking",
			"pt": "Processamento de salários",
			"ja": "給与計上",
			"ko": "급여 계상",
			"zh": "工资计提"
		},
		"lines": [
			{
				"dt": "= pay.negative ? ('2100') : (pay.source == 'fund' ? '1200' : pay.source == 'reserve' ? '2400' : '6010')",
				"ct": "= pay.negative ? (pay.source == 'fund' ? '1200' : pay.source == 'reserve' ? '2400' : '6010') : ('2100')",
				"amount": "pay.amount",
				"comment": "=pay.period"
			}
		]
	},
	{
		"code": "payroll_deduction",
		"doc_type": "payroll_deduction",
		"sort_order": 10,
		"names": {
			"en": "Payroll deductions",
			"uk": "Утримання із зарплати",
			"de": "Lohnabzüge",
			"es": "Retenciones de nómina",
			"fr": "Retenues sur salaire",
			"it": "Trattenute",
			"pl": "Potrącenia z płac",
			"nl": "Inhoudingen op loon",
			"pt": "Descontos salariais",
			"ja": "給与控除",
			"ko": "급여 공제",
			"zh": "工资扣款"
		},
		"lines": [
			{
				"dt": "= pay.negative ? (pay.type == 'garnish' or pay.type == 'damage' or pay.type == 'other' ? '2400' : '2230') : ('2100')",
				"ct": "= pay.negative ? ('2100') : (pay.type == 'garnish' or pay.type == 'damage' or pay.type == 'other' ? '2400' : '2230')",
				"amount": "pay.amount",
				"comment": "=pay.period"
			}
		]
	},
	{
		"code": "payroll_charge",
		"doc_type": "payroll_charge",
		"sort_order": 10,
		"names": {
			"en": "Employer contributions",
			"uk": "Внески роботодавця",
			"de": "Arbeitgeberbeiträge",
			"es": "Cotizaciones del empleador",
			"fr": "Charges patronales",
			"it": "Contributi del datore di lavoro",
			"pl": "Składki pracodawcy",
			"nl": "Werkgeverspremies",
			"pt": "Contribuições do empregador",
			"ja": "事業主負担",
			"ko": "사업주 부담금",
			"zh": "雇主缴费"
		},
		"lines": [
			{
				"dt": "= pay.negative ? ('2230') : (pay.source == 'reserve' ? '2400' : '6010')",
				"ct": "= pay.negative ? (pay.source == 'reserve' ? '2400' : '6010') : ('2230')",
				"amount": "pay.amount",
				"comment": "=pay.period"
			}
		]
	},
	{
		"code": "payroll_reserve",
		"doc_type": "payroll_reserve",
		"sort_order": 10,
		"names": {
			"en": "Vacation provision",
			"uk": "Забезпечення відпусток",
			"de": "Urlaubsrückstellung",
			"es": "Provisión de vacaciones",
			"fr": "Provision pour congés",
			"it": "Accantonamento ferie",
			"pl": "Rezerwa urlopowa",
			"nl": "Vakantievoorziening",
			"pt": "Provisão para férias",
			"ja": "有給休暇引当金",
			"ko": "휴가 충당금",
			"zh": "休假准备"
		},
		"lines": [
			{
				"dt": "= pay.negative ? ('2400') : ('6010')",
				"ct": "= pay.negative ? ('6010') : ('2400')",
				"amount": "pay.amount",
				"comment": "=pay.period"
			}
		]
	},
	{
		"code": "payroll_deposit",
		"doc_type": "payroll_deposit",
		"sort_order": 10,
		"names": {
			"en": "Unclaimed wages",
			"uk": "Депонована зарплата",
			"de": "Nicht abgeholte Löhne",
			"es": "Salarios no cobrados",
			"fr": "Salaires non réclamés",
			"it": "Salari non ritirati",
			"pl": "Niepodjęte płace",
			"nl": "Niet-opgehaald loon",
			"pt": "Salários não levantados",
			"ja": "未払給与",
			"ko": "미수령 급여",
			"zh": "未领工资"
		},
		"lines": [
			{
				"dt": "= pay.release ? '2400' : '2100'",
				"ct": "= pay.release ? '2100' : '2400'",
				"amount": "pay.amount",
				"comment": "=pay.period"
			}
		]
	},
];
