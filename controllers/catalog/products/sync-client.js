"use strict";

const crypto = require("crypto");
const { safeFetch } = require("../../../helpers/security");

const TIMEOUT_MS = 30000;
const MAX_RESPONSE = 20 * 1024 * 1024;
const MAX_REDIRECTS = 3;

function httpErr(status, message, code) {
	return Object.assign(new Error(message), { status, code });
}

// undici повертає загальне "fetch failed", справжня причина лежить у e.cause
function describeFetchError(e) {
	if (e && (e.name === "TimeoutError" || e.name === "AbortError")) return "timeout";
	const c = e && e.cause;
	if (c) {
		const code = c.code || (c.cause && c.cause.code) || "";
		const msg = c.message || String(c);
		const hints = {
			ENOTFOUND: "domain not found (DNS)",
			EAI_AGAIN: "DNS lookup failed",
			ECONNREFUSED: "connection refused",
			ECONNRESET: "connection reset",
			ETIMEDOUT: "connect timeout",
			EHOSTUNREACH: "host unreachable",
			CERT_HAS_EXPIRED: "SSL certificate expired",
			DEPTH_ZERO_SELF_SIGNED_CERT: "self-signed SSL certificate",
			SELF_SIGNED_CERT_IN_CHAIN: "self-signed SSL certificate in chain",
			UNABLE_TO_VERIFY_LEAF_SIGNATURE: "incomplete SSL certificate chain",
			ERR_TLS_CERT_ALTNAME_INVALID: "SSL certificate does not match domain",
		};
		return `${hints[code] ? hints[code] + " — " : ""}${code ? code + ": " : ""}${msg}`;
	}
	return (e && e.message) || "unknown error";
}

/**
 * Виклик модуля магазину.
 * POST base_url, JSON { action, data }
 * Заголовки: Authorization: Bearer <token>, X-GC-Timestamp, X-GC-Signature: sha256=HMAC(token, ts + "." + body)
 * Відповідь: JSON { ok: true, ... } або { ok: false, error }
 * Редиректи (http → https, www → без www) проходимо вручну, зберігаючи POST і тіло, лише в межах того самого домену.
 */
async function call(integration, action, data) {
	let url = String(integration.callback_url || "").trim();
	if (!/^https?:\/\/[^\s]+$/i.test(url)) throw httpErr(400, "Integration has no API endpoint (callback_url)", "no_url");
	const token = String(integration.outbound_token || "");
	if (token.length < 16) throw httpErr(400, "Integration has no outbound token (min 16 chars)", "no_token");

	const body = JSON.stringify({ action, data: data || {} });
	const baseHost = new URL(url).hostname.replace(/^www\./i, "").toLowerCase();

	let res;
	for (let hop = 0; ; hop++) {
		const ts = String(Math.floor(Date.now() / 1000));
		const signature = crypto.createHmac("sha256", token).update(ts + "." + body).digest("hex");
		try {
			res = await safeFetch(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json",
					Authorization: `Bearer ${token}`,
					"X-GC-Token": token,
					"X-GC-Timestamp": ts,
					"X-GC-Signature": `sha256=${signature}`,
					"User-Agent": "GrowthContour-Sync/1.0",
				},
				body,
				redirect: "manual",
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
		} catch (e) {
			throw httpErr(502, `Connection failed (${url}): ${describeFetchError(e)}`, "connect");
		}

		if (res.status >= 300 && res.status < 400) {
			const loc = res.headers.get("location");
			if (!loc) throw httpErr(502, `Shop redirect (HTTP ${res.status}) without Location`, "bad_response");
			const next = new URL(loc, url);
			const nextHost = next.hostname.replace(/^www\./i, "").toLowerCase();
			if (nextHost !== baseHost) throw httpErr(502, `Shop redirects to another domain: ${next.href}`, "redirect");
			if (hop >= MAX_REDIRECTS) throw httpErr(502, `Too many redirects, last: ${next.href}. Set this address as the API endpoint`, "redirect");
			url = next.href;
			continue;
		}
		break;
	}

	const length = Number(res.headers.get("content-length") || 0);
	if (length > MAX_RESPONSE) throw httpErr(502, "Response too large", "bad_response");
	const text = await res.text();
	if (text.length > MAX_RESPONSE) throw httpErr(502, "Response too large", "bad_response");

	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw httpErr(502, `Invalid JSON from shop (HTTP ${res.status}): ${text.slice(0, 200)}`, "bad_response");
	}
	if (!res.ok || !json || json.ok !== true) {
		// shop_status — справжній код відповіді сайту: 403 = обмін вимкнено в модулі (автообмін робить паузу)
		throw Object.assign(httpErr(502, `Shop error (HTTP ${res.status}): ${String((json && json.error) || "unknown").slice(0, 300)}`, "shop_error"), { shop_status: res.status });
	}
	return json;
}

module.exports = { call };