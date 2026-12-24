"use strict";
const { own } = require("../../helpers/security");
const codes = require("./codes");

/**
 * Безпечна мова шаблонів документів (шаблони редагують користувачі в налаштуваннях, тож без виконання коду).
 *
 *   {{ seller.name }}               — значення з екрануванням HTML
 *   {{ doc.total | money }}         — фільтр: money, qty, date, upper, lower, nl2br
 *   {{ order.reference | barcode }} — зображення коду: barcode (Code 128), ean13, qr (клас "code code-<вид>")
 *   {{# items }} … {{/ items }}     — масив: повтор для кожного елемента; інше непорожнє значення: показати блок
 *   {{^ doc.discount }} … {{/ doc.discount }} — показати, якщо значення порожнє / 0 / false / []
 *   {{ . }}  — поточний елемент циклу; {{ @n }} — його номер (з 1)
 *
 * Значення шукаються від поточного елемента циклу назовні до кореня даних. Сирого HTML немає:
 * усе екранується, лише nl2br перетворює переноси рядків на <br>, а коди дають готове зображення.
 */
const FILTERS = ["money", "qty", "date", "upper", "lower", "nl2br", ...codes.KINDS];
const TAG = /\{\{\s*([#^/]?)\s*([@\w.]+|\.)\s*(?:\|\s*(\w+)\s*)?\}\}/g;

class TemplateError extends Error {
	constructor(message, pos, code, params) {
		super(message);
		this.pos = pos;
		// Код і параметри — для перекладу повідомлення в редакторі (documents.e.tpl_*)
		this.code = code;
		this.params = params || {};
		this.status = 400;
	}
}

/** Розбір у дерево: [текст | { v, path, filter } | { section, path, inverted, children }] */
function parse(src) {
	const root = [];
	const stack = [{ children: root, path: null }];
	let last = 0;
	let m;
	TAG.lastIndex = 0;
	while ((m = TAG.exec(src))) {
		const top = stack[stack.length - 1];
		if (m.index > last) top.children.push(src.slice(last, m.index));
		last = TAG.lastIndex;
		const [, kind, path, filter] = m;
		if (kind === "#" || kind === "^") {
			const node = { section: true, inverted: kind === "^", path, children: [], pos: m.index };
			top.children.push(node);
			stack.push(node);
		} else if (kind === "/") {
			if (stack.length === 1 || top.path !== path) throw new TemplateError(`Unexpected {{/ ${path} }}`, m.index, "tpl_close", { tag: path, open: top.path || "" });
			stack.pop();
		} else {
			if (filter && !FILTERS.includes(filter)) throw new TemplateError(`Unknown filter "${filter}"`, m.index, "tpl_filter", { filter });
			top.children.push({ path, filter: filter || null, pos: m.index });
		}
	}
	if (stack.length > 1) {
		const open = stack[stack.length - 1];
		throw new TemplateError(`Missing {{/ ${open.path} }}`, open.pos, "tpl_open", { tag: open.path });
	}
	if (last < src.length) root.push(src.slice(last));
	return root;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function lookup(scopes, path) {
	if (path === ".") return scopes[scopes.length - 1].value;
	const keys = path.split(".");
	for (let i = scopes.length - 1; i >= 0; i--) {
		const s = scopes[i];
		if (keys[0] === "@n" && s.index !== undefined) return s.index + 1;
		let v = s.value;
		if (v === null || typeof v !== "object" || !(keys[0] in v)) continue;
		for (const k of keys) {
			if (v === null || v === undefined) return undefined;
			v = Object.prototype.hasOwnProperty.call(Object(v), k) ? v[k] : undefined;
		}
		return v;
	}
	return undefined;
}

const empty = (v) => v === undefined || v === null || v === false || v === "" || v === 0 || (Array.isArray(v) && !v.length);

function render(nodes, scopes, fmt, out) {
	for (const n of nodes) {
		if (typeof n === "string") {
			out.push(n);
			continue;
		}
		const v = lookup(scopes, n.path);
		if (n.section) {
			if (n.inverted) {
				if (empty(v)) render(n.children, scopes, fmt, out);
			} else if (Array.isArray(v)) {
				v.forEach((item, index) => render(n.children, scopes.concat({ value: item, index }), fmt, out));
			} else if (!empty(v)) {
				render(n.children, typeof v === "object" ? scopes.concat({ value: v }) : scopes, fmt, out);
			}
			continue;
		}
		if (v === undefined || v === null) continue;
		const f = n.filter;
		if (f === "nl2br") out.push(esc(v).replace(/\r?\n/g, "<br>"));
		else if (codes.KINDS.includes(f)) {
			const src = typeof v === "object" ? "" : codes.img(f, v);
			if (src) out.push(`<img class="code code-${f}" src="${src}" alt="${esc(v)}">`);
		} else if (f && own(fmt, f) && typeof fmt[f] === "function") out.push(esc(fmt[f](v)));
		else out.push(esc(typeof v === "object" ? "" : v));
	}
	return out;
}

/** Компіляція з кешем за текстом шаблону */
const cache = new Map();
function compile(src) {
	const key = String(src || "");
	let tree = cache.get(key);
	if (!tree) {
		tree = parse(key);
		if (cache.size > 200) cache.clear();
		cache.set(key, tree);
	}
	return tree;
}

/** fmt — фільтри документа (мова й валюта документа): { money, qty, date, upper, lower } */
function renderTemplate(src, data, fmt) {
	return render(compile(src), [{ value: data }], fmt || {}, []).join("");
}

/** Перевірка шаблону без даних: null або { message, line } */
function validate(src) {
	try {
		parse(String(src || ""));
		return null;
	} catch (e) {
		const line = String(src || "").slice(0, e.pos || 0).split("\n").length;
		return { message: e.message, code: e.code, params: e.params, line };
	}
}

module.exports = { renderTemplate, validate, TemplateError, esc, FILTERS };
