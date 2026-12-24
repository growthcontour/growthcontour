"use strict";

/**
 * Шаблони документів за замовчуванням (мова шаблонів — controllers/documents/template.js).
 * Підписи беруться з перекладів ({{ t.* }}, locales/{мова}/documents.json), тож один шаблон працює для будь-якої мови.
 * У налаштуваннях їх можна змінити або створити власні; "Скинути" повертає ці.
 */
const CSS = `* { box-sizing: border-box; }
body { font: 12px/1.45 Arial, Helvetica, sans-serif; color: #000; margin: 0; }
.doc { max-width: 190mm; margin: 0 auto; }
.head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
.logo img { max-height: 60px; max-width: 220px; }
h1 { font-size: 17px; margin: 14px 0 2px; }
h3 { font-size: 13px; margin: 14px 0 4px; }
.muted { color: #555; }
.req { display: grid; grid-template-columns: 130px 1fr; gap: 3px 12px; margin: 12px 0; }
.req b { font-weight: 600; }
table { width: 100%; border-collapse: collapse; margin-top: 10px; }
th, td { border: 1px solid #000; padding: 4px 6px; vertical-align: top; }
th { background: #f0f0f0; font-weight: 600; }
.r { text-align: right; white-space: nowrap; }
.c { text-align: center; }
.totals { margin: 8px 0 0 auto; width: 300px; }
.totals div { display: flex; justify-content: space-between; padding: 2px 0; }
.totals .big { font-weight: 700; font-size: 14px; border-top: 1px solid #000; margin-top: 4px; padding-top: 4px; }
.words { margin-top: 10px; }
.note { margin-top: 14px; font-size: 11px; }
.sign { display: flex; justify-content: space-between; gap: 32px; margin-top: 44px; }
.sign div { flex: 1; border-top: 1px solid #000; padding-top: 4px; }
.box { display: inline-block; width: 12px; height: 12px; border: 1px solid #000; }
.sign div { position: relative; }
.sig { position: absolute; left: 45%; bottom: 8px; max-height: 48px; max-width: 160px; }
.stamp { position: absolute; right: 0; bottom: -40px; max-height: 120px; max-width: 120px; opacity: 0.9; }
@page { size: A4; margin: 12mm; }`;

const SELLER = `{{ seller.name }}{{# seller.code }}, {{ t.code }} {{ seller.code }}{{/ seller.code }}
{{# seller.address }}<br>{{ seller.address }}{{/ seller.address }}
{{# seller.phone }}<br>{{ t.phone }} {{ seller.phone }}{{/ seller.phone }}`;

const BUYER = `{{ buyer.name }}
{{# buyer.phone }}<br>{{ t.phone }} {{ buyer.phone }}{{/ buyer.phone }}
{{# buyer.email }}<br>{{ buyer.email }}{{/ buyer.email }}`;

const HEAD = `<div class="head">
<div>
<h1>{{ doc.title }} {{ t.no }} {{ doc.number }}</h1>
<div class="muted">{{ t.from }} {{ doc.date | date }}{{# doc.valid_to }} · {{ t.valid_to }} {{ doc.valid_to | date }}{{/ doc.valid_to }}</div>
</div>
{{# seller.logo }}<div class="logo"><img src="{{ seller.logo }}" alt=""></div>{{/ seller.logo }}
</div>`;

const ORDER = `<b>{{ t.order }}:</b>
<div>{{ order.reference }}{{# order.external_number }} ({{ order.external_number }}){{/ order.external_number }}{{# order.payment }} · {{ order.payment }}{{/ order.payment }}{{# order.delivery }} · {{ order.delivery }}{{/ order.delivery }}</div>`;

const LINES = `<table>
<thead><tr><th class="c">№</th><th>{{ t.item }}</th><th>{{ t.sku }}</th><th class="r">{{ t.qty }}</th><th class="r">{{ t.price }}, {{ doc.currency }}</th><th class="r">{{ t.sum }}, {{ doc.currency }}</th></tr></thead>
<tbody>
{{# items }}<tr><td class="c">{{ @n }}</td><td>{{ name }}</td><td>{{ sku }}</td><td class="r">{{ qty | qty }}</td><td class="r">{{ price | money }}</td><td class="r">{{ total | money }}</td></tr>
{{/ items }}
</tbody>
</table>
<div class="totals">
{{# doc.discount }}<div><span>{{ t.discount }}</span><span>−{{ doc.discount | money }}</span></div>{{/ doc.discount }}
<div class="big"><span>{{ t.total }}</span><span>{{ doc.total | money }} {{ doc.currency }}</span></div>
{{# seller.vat_payer }}<div><span>{{ t.incl_vat }}</span><span>{{ doc.tax | money }}</span></div>{{/ seller.vat_payer }}
{{^ seller.vat_payer }}<div><span>{{ t.without_vat }}</span><span></span></div>{{/ seller.vat_payer }}
</div>
<div class="words">{{ t.lines_total }} {{ doc.count }}, {{ t.on_sum }} {{ doc.total | money }} {{ doc.currency }}{{# doc.words }}<br><b>{{ doc.words }}</b>{{/ doc.words }}</div>`;

// Підпис і печатка продавця (Налаштування → Документи → Оформлення)
const SEAL = `{{# seller.signature }}<img class="sig" src="{{ seller.signature }}" alt="">{{/ seller.signature }}{{# seller.stamp }}<img class="stamp" src="{{ seller.stamp }}" alt="">{{/ seller.stamp }}`;

const VAT = `<br>{{# seller.vat_payer }}{{ t.vat_payer }}{{/ seller.vat_payer }}{{^ seller.vat_payer }}{{ t.no_vat_payer }}{{/ seller.vat_payer }}`;

const TEMPLATES = {
	invoice: `<div class="doc">
${HEAD}
<div class="req">
<b>{{ t.seller }}:</b>
<div>${SELLER}
{{# seller.iban }}<br>{{ t.iban }} {{ seller.iban }}{{# seller.bank }}, {{ seller.bank }}{{/ seller.bank }}{{/ seller.iban }}${VAT}</div>
<b>{{ t.buyer }}:</b>
<div>${BUYER}</div>
${ORDER}
</div>
${LINES}
{{# seller.note }}<div class="note">{{ seller.note | nl2br }}</div>{{/ seller.note }}
<div class="sign"><div>{{ t.issued }}{{# seller.signer }}: {{ seller.signer }}{{/ seller.signer }}${SEAL}</div></div>
</div>`,

	delivery: `<div class="doc">
${HEAD}
<div class="req">
<b>{{ t.supplier }}:</b>
<div>${SELLER}${VAT}</div>
<b>{{ t.receiver }}:</b>
<div>${BUYER}{{# buyer.address }}<br>{{ buyer.address }}{{/ buyer.address }}</div>
${ORDER}
</div>
${LINES}
<div class="sign">
<div>{{ t.released }}{{# seller.signer }}: {{ seller.signer }}{{/ seller.signer }}${SEAL}</div>
<div>{{ t.received }}</div>
</div>
</div>`,

	act: `<div class="doc">
${HEAD}
<div class="req">
<b>{{ t.contractor }}:</b>
<div>${SELLER}${VAT}</div>
<b>{{ t.customer }}:</b>
<div>${BUYER}</div>
${ORDER}
</div>
<p>{{ t.act_text }}</p>
${LINES}
<p>{{ t.act_claims }}</p>
<div class="sign">
<div>{{ t.from_contractor }}{{# seller.signer }}: {{ seller.signer }}{{/ seller.signer }}${SEAL}</div>
<div>{{ t.from_customer }}</div>
</div>
</div>`,

	// Акт приймання-передачі: товари, матеріали, майно — без посилання на виконані роботи
	handover: `<div class="doc">
${HEAD}
<div class="req">
<b>{{ t.handover_from }}:</b>
<div>${SELLER}</div>
<b>{{ t.handover_to }}:</b>
<div>${BUYER}{{# buyer.address }}<br>{{ buyer.address }}{{/ buyer.address }}</div>
${ORDER}
</div>
<p>{{ t.handover_text }}</p>
${LINES}
<p>{{ t.handover_state }}</p>
<div class="sign">
<div>{{ t.handover_handed }}{{# seller.signer }}: {{ seller.signer }}{{/ seller.signer }}${SEAL}</div>
<div>{{ t.handover_accepted }}</div>
</div>
</div>`,

	packing: `<div class="doc">
${HEAD}
<div class="req">
<b>{{ t.receiver }}:</b>
<div>${BUYER}{{# buyer.address }}<br>{{ buyer.address }}{{/ buyer.address }}</div>
${ORDER}
{{# order.comment }}<b>{{ t.comment }}:</b><div>{{ order.comment | nl2br }}</div>{{/ order.comment }}
</div>
<table>
<thead><tr><th class="c">№</th><th>{{ t.item }}</th><th>{{ t.sku }}</th><th class="r">{{ t.qty }}</th><th class="c">{{ t.packed }}</th></tr></thead>
<tbody>
{{# goods }}<tr><td class="c">{{ @n }}</td><td>{{ name }}</td><td>{{ sku }}</td><td class="r">{{ qty | qty }}</td><td class="c"><span class="box"></span></td></tr>
{{/ goods }}
</tbody>
</table>
<div class="words">{{ t.places_total }} {{ doc.goods_qty | qty }}</div>
<div class="sign">
<div>{{ t.packed_by }}</div>
<div>{{ t.checked_by }}</div>
</div>
</div>`,

	// Комерційна пропозиція (угоди): позиції з цінами, умови, термін дії
	quote: `<div class="doc">
${HEAD}
<div class="req">
<b>{{ t.from_whom }}:</b>
<div>${SELLER}</div>
<b>{{ t.to_whom }}:</b>
<div>${BUYER}{{# buyer.contact }}<br>{{ buyer.contact }}{{/ buyer.contact }}</div>
{{# deal.title }}<b>{{ t.subject }}:</b><div>{{ deal.title }}</div>{{/ deal.title }}
</div>
<p>{{ t.quote_intro }}</p>
<table>
<thead><tr><th class="c">№</th><th>{{ t.item }}</th><th class="r">{{ t.qty }}</th><th class="r">{{ t.price }}, {{ doc.currency }}</th><th class="r">{{ t.sum }}, {{ doc.currency }}</th></tr></thead>
<tbody>
{{# items }}<tr><td class="c">{{ @n }}</td><td>{{ name }}{{# description }}<div class="muted">{{ description | nl2br }}</div>{{/ description }}</td><td class="r">{{ qty | qty }}</td><td class="r">{{ price | money }}</td><td class="r">{{ total | money }}</td></tr>
{{/ items }}
</tbody>
</table>
<div class="totals">
{{# doc.discount }}<div><span>{{ t.discount }}</span><span>−{{ doc.discount | money }}</span></div>{{/ doc.discount }}
<div class="big"><span>{{ t.total }}</span><span>{{ doc.total | money }} {{ doc.currency }}</span></div>
{{# seller.vat_payer }}<div><span>{{ t.incl_vat }}</span><span>{{ doc.tax | money }}</span></div>{{/ seller.vat_payer }}
</div>
{{# deal.description }}<div class="note">{{ deal.description | nl2br }}</div>{{/ deal.description }}
{{# doc.valid_to }}<p>{{ t.quote_valid }} {{ doc.valid_to | date }}.</p>{{/ doc.valid_to }}
<div class="sign"><div>{{ t.respectfully }}{{# seller.signer }}, {{ seller.signer }}{{/ seller.signer }}${SEAL}</div></div>
</div>`,

	// Договір поставки (угоди): загальний текст з підписів перекладу — змініть під свої умови в налаштуваннях
	contract: `<div class="doc">
${HEAD}
<p>{{ seller.name }}{{# seller.code }} ({{ t.code }} {{ seller.code }}){{/ seller.code }}, {{ t.contract_seller_role }}, {{ t.contract_and }} {{ buyer.name }}{{# buyer.code }} ({{ t.code }} {{ buyer.code }}){{/ buyer.code }}, {{ t.contract_buyer_role }}, {{ t.contract_intro }}</p>
<h3>1. {{ t.contract_s1 }}</h3>
<p>{{ t.contract_p1 }}</p>
<table>
<thead><tr><th class="c">№</th><th>{{ t.item }}</th><th class="r">{{ t.qty }}</th><th class="r">{{ t.price }}, {{ doc.currency }}</th><th class="r">{{ t.sum }}, {{ doc.currency }}</th></tr></thead>
<tbody>
{{# items }}<tr><td class="c">{{ @n }}</td><td>{{ name }}</td><td class="r">{{ qty | qty }}</td><td class="r">{{ price | money }}</td><td class="r">{{ total | money }}</td></tr>
{{/ items }}
</tbody>
</table>
<h3>2. {{ t.contract_s2 }}</h3>
<p>{{ t.contract_p2 }} {{ doc.total | money }} {{ doc.currency }}{{# doc.words }} ({{ doc.words }}){{/ doc.words }}{{# seller.vat_payer }}, {{ t.incl_vat }} {{ doc.tax | money }}{{/ seller.vat_payer }}.</p>
<h3>3. {{ t.contract_s3 }}</h3>
<p>{{ t.contract_p3 }}</p>
<h3>4. {{ t.contract_s4 }}</h3>
<p>{{ t.contract_p4 }}</p>
<h3>5. {{ t.contract_s5 }}</h3>
<p>{{ t.contract_p5 }}</p>
<h3>6. {{ t.contract_s6 }}</h3>
<div class="req">
<b>{{ t.supplier }}:</b>
<div>${SELLER}{{# seller.iban }}<br>{{ t.iban }} {{ seller.iban }}{{# seller.bank }}, {{ seller.bank }}{{/ seller.bank }}{{/ seller.iban }}</div>
<b>{{ t.buyer }}:</b>
<div>${BUYER}{{# buyer.address }}<br>{{ buyer.address }}{{/ buyer.address }}</div>
</div>
<div class="sign">
<div>{{ t.supplier }}{{# seller.signer }}: {{ seller.signer }}{{/ seller.signer }}${SEAL}</div>
<div>{{ t.buyer }}</div>
</div>
</div>`,
};

/* ─── Чек і етикетка: свої стилі ─── */
const SMALL_CSS = `* { box-sizing: border-box; }
body { font: 11px/1.35 Arial, Helvetica, sans-serif; color: #000; margin: 0; }
h1 { font-size: 13px; margin: 4px 0; text-align: center; }
.c { text-align: center; }
.r { text-align: right; white-space: nowrap; }
.muted { color: #333; }
.line { border-top: 1px dashed #000; margin: 5px 0; }
.row { display: flex; justify-content: space-between; gap: 8px; }
.big { font-size: 14px; font-weight: 700; }
.name { font-size: 17px; font-weight: 700; }
.ref { font-size: 22px; font-weight: 700; }
.code { display: block; margin: 5px auto; }
.code-barcode, .code-ean13 { width: 100%; height: 48px; }
.code-qr { width: 28mm; height: 28mm; }`;

// Товарний чек на рулон 80 або 58 мм. Фіскальний чек друкує сервіс ПРРО
TEMPLATES.receipt = `<div class="doc">
<div class="c"><b>{{ seller.name }}</b>{{# seller.code }}<br>{{ t.code }} {{ seller.code }}{{/ seller.code }}{{# seller.address }}<br>{{ seller.address }}{{/ seller.address }}{{# seller.phone }}<br>{{ t.phone }} {{ seller.phone }}{{/ seller.phone }}</div>
<div class="line"></div>
<h1>{{ doc.title }} {{ t.no }} {{ doc.number }}</h1>
<div class="c">{{ doc.date | date }}</div>
<div class="line"></div>
{{# items }}<div>{{ name }}</div>
<div class="row"><span>{{ qty | qty }} × {{ price | money }}</span><span class="r">{{ total | money }}</span></div>
{{/ items }}
<div class="line"></div>
{{# doc.discount }}<div class="row"><span>{{ t.discount }}</span><span class="r">−{{ doc.discount | money }}</span></div>{{/ doc.discount }}
<div class="row big"><span>{{ t.total }}</span><span class="r">{{ doc.total | money }} {{ doc.currency }}</span></div>
{{# order.payment }}<div>{{ order.payment }}</div>{{/ order.payment }}
<div class="line"></div>
<div class="c">{{ t.receipt_thanks }}</div>
<div class="c muted">{{ t.receipt_not_fiscal }}</div>
</div>`;

TEMPLATES.label = `<div class="doc">
<div class="ref c">{{ order.reference }}</div>
{{ order.reference | barcode }}
<div class="name">{{ buyer.name }}</div>
<div class="big">{{ buyer.phone }}</div>
<div>{{ buyer.address }}</div>
{{# order.delivery }}<div class="muted">{{ order.delivery }}</div>{{/ order.delivery }}
<div class="line"></div>
<div>{{ t.places_total }} {{ doc.goods_qty | qty }}</div>
{{# order.comment }}<div><i>{{ order.comment }}</i></div>{{/ order.comment }}
</div>`;

const TYPES = [...Object.keys(TEMPLATES), "form"];
const FORMATS = { receipt: "receipt80", label: "label100x150" };
const formatFor = (type) => FORMATS[type] || "a4";
const cssFor = (type) => (FORMATS[type] ? SMALL_CSS : CSS);

/** Готові блоки для редактора: вставляються в шаблон на місце курсора */
const BLOCKS = {
	head: HEAD,
	seller: `<div>${SELLER}</div>`,
	bank: "{{# seller.iban }}<div>{{ t.iban }} {{ seller.iban }}{{# seller.bank }}, {{ seller.bank }}{{/ seller.bank }}</div>{{/ seller.iban }}",
	buyer: `<div>${BUYER}{{# buyer.address }}<br>{{ buyer.address }}{{/ buyer.address }}</div>`,
	parties: `<div class="req">
<b>{{ t.seller }}:</b>
<div>${SELLER}</div>
<b>{{ t.buyer }}:</b>
<div>${BUYER}</div>
</div>`,
	totals: LINES.slice(LINES.indexOf('<div class="totals">'), LINES.indexOf('<div class="words">')).trim(),
	words: LINES.slice(LINES.indexOf('<div class="words">')).trim(),
	sign: `<div class="sign">
<div>{{ t.issued }}{{# seller.signer }}: {{ seller.signer }}{{/ seller.signer }}${SEAL}</div>
<div>{{ t.received }}</div>
</div>`,
	barcode: "{{ doc.number | barcode }}",
	qr: "{{ doc.number | qr }}",
	columns: '<table style="border: 0"><tbody><tr><td style="border: 0; width: 50%">…</td><td style="border: 0">…</td></tr></tbody></table>',
	page_break: '<div style="page-break-after: always"></div>',
};

/** Порожня основа довільної форми */
const FORM = `<div class="doc">
${HEAD}
${BLOCKS.parties}
<p>…</p>
${BLOCKS.sign}
</div>`;

module.exports = { CSS, SMALL_CSS, TEMPLATES, TYPES, BLOCKS, FORM, formatFor, cssFor };
