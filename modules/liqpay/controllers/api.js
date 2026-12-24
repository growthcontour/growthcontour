"use strict";

/**
 * Клієнт LiqPay API 3: https://www.liqpay.ua/doc
 *  - data = base64(JSON), signature = base64(sha1(private_key + data + private_key))
 *  - Сторінка оплати: https://www.liqpay.ua/api/3/checkout?data=…&signature=…
 *  - Серверні запити (status, refund, hold_completion): POST https://www.liqpay.ua/api/request (form: data, signature)
 *  - Callback (server_url): POST form data, signature — перевіряється тим самим підписом
 */
const crypto = require("crypto");
const { httpErr } = require("./common");

const CHECKOUT = "https://www.liqpay.ua/api/3/checkout";
const REQUEST = "https://www.liqpay.ua/api/request";
let TIMEOUT = 20000;
const setTimeoutMs = (ms) => (TIMEOUT = Math.max(5000, Number(ms) || 20000));

const encode = (params) => Buffer.from(JSON.stringify(params), "utf8").toString("base64");
const sign = (privateKey, data) => crypto.createHash("sha1").update(privateKey + data + privateKey).digest("base64");

/** Підпис callback: порівняння за сталий час */
function verify(privateKey, data, signature) {
	if (!data || !signature) return false;
	const a = Buffer.from(sign(privateKey, String(data)));
	const b = Buffer.from(String(signature));
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function decode(data) {
	try {
		return JSON.parse(Buffer.from(String(data), "base64").toString("utf8"));
	} catch (e) {
		return null;
	}
}

/** Посилання на сторінку оплати LiqPay (GET; працює, поки не оплачено або не минув expired_date) */
function checkoutUrl(acc, params) {
	const data = encode({ version: 3, public_key: acc.public_key, ...params });
	return `${CHECKOUT}?data=${encodeURIComponent(data)}&signature=${encodeURIComponent(sign(acc.private_key, data))}`;
}

/** Серверний запит до LiqPay */
async function request(acc, params) {
	const data = encode({ version: 3, public_key: acc.public_key, ...params });
	let res;
	try {
		res = await fetch(REQUEST, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
			body: new URLSearchParams({ data, signature: sign(acc.private_key, data) }).toString(),
			signal: AbortSignal.timeout(TIMEOUT),
		});
	} catch (e) {
		throw httpErr(502, "modules.liqpay.e.network", { msg: e.message });
	}
	const text = await res.text();
	let j;
	try {
		j = JSON.parse(text);
	} catch (e) {
		throw httpErr(502, "modules.liqpay.e.bad_response", { code: res.status });
	}
	return j;
}

/** Ключі неправильні — LiqPay відповідає саме цими кодами */
const KEY_ERRORS = new Set(["public_key_not_found", "invalid_signature", "err_signature", "payment_err_sender_wrong_key"]);
const isKeyError = (r) => r && r.result === "error" && (KEY_ERRORS.has(r.err_code) || /signature|public_key/i.test(String(r.err_code || "")));

/** Перевірка ключів: стан неіснуючого платежу — "не знайдено" означає, що підпис прийнято */
async function check(acc) {
	const r = await request(acc, { action: "status", order_id: `gc-check-${Date.now()}` });
	if (isKeyError(r)) throw httpErr(400, "modules.liqpay.e.keys", { msg: r.err_description || r.err_code });
	return true;
}

/** Стан платежу. Не знайдено (не оплачували) — { notFound: true } */
async function status(acc, orderId) {
	const r = await request(acc, { action: "status", order_id: orderId });
	if (isKeyError(r)) throw httpErr(400, "modules.liqpay.e.keys", { msg: r.err_description || r.err_code });
	if (r.result === "error" && /not_found/i.test(String(r.err_code || ""))) return { notFound: true };
	if (r.result === "error" && !r.status) throw httpErr(400, "modules.liqpay.e.api", { msg: r.err_description || r.err_code || "error" });
	return r;
}

/** Повернення коштів (повне або часткове) */
async function refund(acc, orderId, amount) {
	const r = await request(acc, { action: "refund", order_id: orderId, amount });
	if (r.result === "error" || r.status === "error" || r.status === "failure") throw httpErr(400, "modules.liqpay.e.api", { msg: r.err_description || r.err_code || r.status });
	return r;
}

/** Списання заблокованих коштів (холд): amount — менша сума або вся */
async function holdCompletion(acc, orderId, amount) {
	const r = await request(acc, { action: "hold_completion", order_id: orderId, ...(amount ? { amount } : {}) });
	if (r.result === "error" || r.status === "error" || r.status === "failure") throw httpErr(400, "modules.liqpay.e.api", { msg: r.err_description || r.err_code || r.status });
	return r;
}

/** Статус LiqPay → стан системи */
function state(s) {
	s = String(s || "");
	if (s === "success" || s === "sandbox") return "success";
	if (s === "hold_wait") return "hold";
	if (s === "reversed") return "reversed";
	if (s === "failure" || s === "error") return "failure";
	if (!s) return null;
	// wait_*, processing, 3ds_verify, otp_verify, cvv_verify, prepared, invoice_wait, wait_secure …
	return "processing";
}

module.exports = { setTimeoutMs, checkoutUrl, request, verify, decode, check, status, refund, holdCompletion, state };
