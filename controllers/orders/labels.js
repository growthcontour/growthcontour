"use strict";

/**
 * Етикетки замовлень пачкою (друк на термопринтері 100×150 мм або на аркуші A4 по 4).
 * На етикетці: номер замовлення зі штрихкодом Code 128 (сканується на сторінці пакування), отримувач, телефон,
 * адреса доставки, спосіб доставки, номер відправлення (якщо є), кількість позицій і примітка.
 * Етикетки служб доставки (ТТН) друкують модулі служб доставки — тут етикетка складу.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const codes = require("../documents/codes");

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const NON_PRODUCT = ["shipping", "fee", "tip", "discount", "gift_card", "wrapping"];

/** Штрихкод на всю ширину етикетки */
const code128 = (text, height) => {
	const c = codes.code128(text, height);
	return c ? c.svg.replace("<svg ", `<svg style="width:100%;height:${height}px" `) : "";
};

async function data(ids, idLang) {
	const list = [...new Set((ids || []).map(Number).filter((x) => x > 0))].slice(0, 500);
	if (!list.length) return [];
	const [orders] = await pool.query(
		`SELECT o.id, o.reference, o.external_number, o.note, o.client,
		        COALESCE((SELECT dl.title FROM \`${P}orders_delivery_lang\` dl WHERE dl.id_delivery = o.delivery AND dl.id_lang = ? LIMIT 1),
		                 (SELECT dl2.title FROM \`${P}orders_delivery_lang\` dl2 WHERE dl2.id_delivery = o.delivery LIMIT 1)) AS delivery,
		        (SELECT s.tracking_number FROM \`${P}orders_shipments\` s WHERE s.id_order = o.id AND s.tracking_number IS NOT NULL ORDER BY s.id DESC LIMIT 1) AS ttn,
		        (SELECT COALESCE(SUM(i.quantity), 0) FROM \`${P}orders_items\` i WHERE i.id_order = o.id AND (i.type IS NULL OR i.type NOT IN (?))) AS qty
		   FROM \`${P}orders\` o WHERE o.id IN (?) AND o.deleted_at IS NULL ORDER BY FIELD(o.id, ?)`,
		[idLang, NON_PRODUCT, list, list]
	);
	const [addr] = await pool.query(`SELECT * FROM \`${P}orders_addresses\` WHERE id_order IN (?) ORDER BY type = 'shipping' DESC, id`, [list]);
	return orders.map((o) => {
		const a = addr.find((x) => Number(x.id_order) === Number(o.id)) || {};
		let c = {};
		try {
			c = typeof o.client === "string" ? JSON.parse(o.client) : o.client || {};
		} catch {}
		const name = [a.lastname, a.firstname, a.middlename].filter(Boolean).join(" ") || [c.lastname, c.firstname].filter(Boolean).join(" ");
		return {
			id: o.id,
			reference: o.reference || String(o.id),
			name,
			company: a.company || "",
			phone: a.phone || c.phone || "",
			address: [a.postcode, a.country, a.region, a.city, a.warehouse || [a.address_1, a.address_2].filter(Boolean).join(", ")].filter(Boolean).join(", "),
			delivery: o.delivery || "",
			ttn: o.ttn || "",
			qty: Number(o.qty) || 0,
			note: String(o.note || "").slice(0, 200),
		};
	});
}

/** HTML-сторінка друку. format: "label" (100×150 мм, одна на сторінку) | "a4" (4 на аркуш) */
async function page(ids, idLang, format, t, nonce) {
	const rows = await data(ids, idLang);
	const a4 = format === "a4";
	const cards = rows
		.map(
			(r) => `<div class="lb">
  <div class="ref">${esc(r.reference)}</div>
  ${code128(r.reference, 48)}
  <div class="to">${esc(r.name)}${r.company ? "<br>" + esc(r.company) : ""}</div>
  <div class="ph">${esc(r.phone)}</div>
  <div class="ad">${esc(r.address)}</div>
  <div class="mt">${esc(r.delivery)}${r.ttn ? " · " + esc(t("ttn")) + " " + esc(r.ttn) : ""}</div>
  <div class="mt">${esc(t("items"))}: ${r.qty}</div>
  ${r.note ? `<div class="nt">${esc(r.note)}</div>` : ""}
</div>`
		)
		.join("");
	const css = a4
		? `@page{size:A4;margin:8mm}.wrap{display:grid;grid-template-columns:1fr 1fr;gap:6mm}.lb{height:132mm;break-inside:avoid}`
		: `@page{size:100mm 150mm;margin:4mm}.lb{height:138mm;page-break-after:always}`;
	return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(t("title"))}</title>
<style>body{font:13px Arial,sans-serif;margin:0}${css}.lb{border:1px dashed #999;padding:4mm;box-sizing:border-box;overflow:hidden}.ref{font-size:22px;font-weight:bold}.to{font-size:16px;font-weight:bold;margin-top:3mm}.ph{font-size:15px}.ad{margin-top:2mm}.mt{margin-top:2mm;color:#333}.nt{margin-top:2mm;font-style:italic}#bar{padding:8px;font:14px Arial}@media print{#bar{display:none}.lb{border:0}}</style></head><body>
<div id="bar"><button type="button" id="lb-print">${esc(t("print"))}</button> ${rows.length} · <a href="?${a4 ? "format=label" : "format=a4"}&ids=${ids.join(",")}">${esc(t(a4 ? "as_label" : "as_a4"))}</a></div>
<div class="wrap">${cards || esc(t("none"))}</div>
<script nonce="${esc(nonce || "")}">document.getElementById("lb-print").addEventListener("click", function () { window.print(); });</script>
</body></html>`;
}

module.exports = { page, data };
