/* LiqPay — оплата в картці замовлення (модуль liqpay). Підключається хуком displayOrderPayment. */
(function () {
	"use strict";
	const root = document.getElementById("liqpay-panel");
	if (!root || root.dataset.ready) return;
	root.dataset.ready = "1";

	const OID = Number(root.dataset.order);
	const EDIT = root.dataset.edit === "1";
	const SETTINGS = root.dataset.settings === "1";
	let L = {};
	try {
		L = JSON.parse(root.dataset.l || "{}");
	} catch (e) {}
	const B = "/api/module/liqpay/order/" + OID;
	const esc = (s) => String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
	const t = (k) => (L[k] !== undefined ? L[k] : k);
	const money = (v, cur) => Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " " + esc(cur || "");
	const date = (v) => (v ? new Date(v).toLocaleString() : "");
	const BADGE = { created: "warning", processing: "info", hold: "primary", success: "success", failure: "danger", reversed: "secondary", expired: "secondary" };

	async function api(path, body) {
		const res = await fetch(B + path, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body || {}) });
		let j = {};
		try {
			j = await res.json();
		} catch (e) {}
		if (!res.ok || !j.ok) throw new Error(j.error || t("error"));
		return j;
	}
	function toast(msg, ok) {
		if (window.Notyf) {
			if (!window.__liqNotyf) window.__liqNotyf = new Notyf({ duration: 4000, position: { x: "right", y: "top" } });
			return ok ? window.__liqNotyf.success(msg) : window.__liqNotyf.error(msg);
		}
		console.error("[liqpay]", msg);
	}
	const confirmQ = (text) => (window.gcDialog ? window.gcDialog.confirm(text) : Promise.resolve(false));
	const promptQ = (text, value) => (window.gcDialog && window.gcDialog.prompt ? window.gcDialog.prompt(text, value) : Promise.resolve(null));

	let state = null;

	async function load() {
		root.innerHTML = '<div class="p-3 text-secondary small"><span class="spinner-border spinner-border-sm"></span></div>';
		try {
			state = await api("/");
			render();
		} catch (e) {
			root.innerHTML = '<div class="p-3 small text-danger">' + esc(e.message) + "</div>";
		}
	}

	function paymentHtml(p) {
		const info = p.info || {};
		let h = '<div class="border p-2 mb-2" data-pid="' + p.id + '">';
		h += '<div class="d-flex flex-wrap align-items-center gap-2">';
		h += '<span class="badge rounded-0 text-bg-' + (BADGE[p.status] || "secondary") + '">' + esc(t("s_" + p.status)) + "</span>";
		if (p.sandbox) h += '<span class="badge rounded-0 text-bg-warning">' + esc(t("sandbox")) + "</span>";
		h += "<b>" + money(p.final_amount !== null ? p.final_amount : p.amount, p.currency) + "</b>";
		if (p.action === "hold") h += '<span class="small text-muted">' + esc(t("hold")) + "</span>";
		h += '<span class="small text-muted ms-auto">' + esc(date(p.date_add)) + (p.user ? " · " + esc(p.user) : "") + "</span>";
		h += "</div>";
		h += '<div class="small text-muted mt-1">' + esc(p.order_id) + (p.account ? " · " + esc(p.account) : "") + "</div>";
		if (info.card) h += '<div class="small mt-1">' + esc(info.card) + (info.card_type ? " · " + esc(info.card_type) : "") + (info.bank ? " · " + esc(info.bank) : "") + "</div>";
		if (p.fee !== null) h += '<div class="small text-muted">' + esc(t("fee")) + ": " + money(p.fee, p.currency) + "</div>";
		if (p.failure_reason) h += '<div class="small text-danger mt-1">' + esc(p.failure_reason) + "</div>";
		if (p.status === "created" && p.expires_at) h += '<div class="small text-muted">' + esc(t("expires")) + ": " + esc(date(p.expires_at)) + "</div>";
		p.refunds.forEach((r) => {
			h += '<div class="small text-danger">−' + money(r.amount, p.currency) + " · " + esc(r.hold ? t("released") : r.number) + " · " + esc(date(r.date_add)) + (r.user ? " · " + esc(r.user) : "") + "</div>";
		});
		h += '<div class="d-flex flex-wrap gap-1 mt-2">';
		if (p.page_url) {
			h += '<button type="button" class="btn btn-sm btn-outline-primary rounded-0" data-act="copy"><i class="fa-regular fa-copy"></i> ' + esc(t("copy")) + "</button>";
			h += '<a class="btn btn-sm btn-outline-secondary rounded-0" href="' + esc(p.page_url) + '" target="_blank" rel="noopener"><i class="fa-solid fa-up-right-from-square"></i></a>';
		}
		h += '<button type="button" class="btn btn-sm btn-outline-secondary rounded-0" data-act="refresh" title="' + esc(t("refresh")) + '"><i class="fa-solid fa-rotate"></i></button>';
		if (EDIT && p.status === "hold") {
			h += '<button type="button" class="btn btn-sm btn-success rounded-0" data-act="complete">' + esc(t("complete")) + "</button>";
			h += '<button type="button" class="btn btn-sm btn-outline-danger rounded-0" data-act="release">' + esc(t("release")) + "</button>";
		}
		if (EDIT && p.status === "success" && p.refundable > 0) h += '<button type="button" class="btn btn-sm btn-outline-danger rounded-0" data-act="refund">' + esc(t("refund")) + "</button>";
		h += '<button type="button" class="btn btn-sm btn-link rounded-0 ms-auto" data-act="events">' + esc(t("events")) + "</button>";
		h += '</div><div class="small mt-2 d-none" data-events></div></div>';
		return h;
	}

	function render() {
		const s = state;
		let h = '<div class="p-3"><div class="d-flex align-items-center mb-2"><b class="me-auto"><i class="fa-solid fa-credit-card me-1"></i>LiqPay</b>';
		h += '<span class="small">' + esc(t("paid")) + ": " + money(s.paid, s.currency) + " · " + esc(t("due")) + ": <b>" + money(s.due, s.currency) + "</b></span></div>";
		if (!s.has_accounts) {
			h += '<div class="small text-muted">' + esc(t("no_accounts")) + (SETTINGS ? ' <a href="/modules/liqpay/">' + esc(t("settings")) + "</a>" : "") + "</div>";
		} else if (!s.supported) {
			h += '<div class="small text-muted">' + esc(t("currency").replace("%s", s.currency)) + "</div>";
		} else if (EDIT) {
			h += '<div class="input-group input-group-sm mb-2"><input type="number" min="0.01" step="0.01" class="form-control rounded-0" data-amount placeholder="' + esc(money(s.due, s.currency)) + '">';
			h += '<button type="button" class="btn btn-primary rounded-0" data-act="create"><i class="fa-solid fa-link"></i> ' + esc(t("create")) + "</button></div>";
			h += '<div class="form-text mt-0 mb-2">' + esc(t("create_help")) + "</div>";
		}
		h += s.payments.length ? s.payments.map(paymentHtml).join("") : '<div class="small text-muted">' + esc(t("none")) + "</div>";
		h += "</div>";
		root.innerHTML = h;
	}

	async function copy(p) {
		try {
			await navigator.clipboard.writeText(p.page_url);
			toast(t("copied"), true);
		} catch (e) {
			await promptQ(t("copy_manual"), p.page_url);
		}
		api("/" + p.id + "/copied/").catch(() => {});
	}

	root.addEventListener("click", async (e) => {
		const b = e.target.closest("[data-act]");
		if (!b || !state) return;
		const act = b.dataset.act;
		const box = b.closest("[data-pid]");
		const p = box ? state.payments.find((x) => x.id === Number(box.dataset.pid)) : null;
		if (act === "copy" && p) return copy(p);
		if (act === "events" && p) {
			const out = box.querySelector("[data-events]");
			if (!out.classList.contains("d-none")) return out.classList.add("d-none");
			try {
				const r = await api("/" + p.id + "/events/");
				out.innerHTML = r.rows.map((x) => esc(date(x.date_add)) + " · " + esc(t("ev_" + x.type)) + (x.status ? " · " + esc(t("s_" + x.status)) : "") + (x.user ? " · " + esc(x.user) : "")).join("<br>") || esc(t("none"));
				out.classList.remove("d-none");
			} catch (err) {
				toast(err.message);
			}
			return;
		}
		b.disabled = true;
		try {
			if (act === "create") {
				const amount = (root.querySelector("[data-amount]") || {}).value || null;
				const r = await api("/create/", { amount });
				toast(t("created"), true);
				await load();
				const np = state.payments.find((x) => x.id === r.payment.id);
				if (np && np.page_url) copy(np);
				return;
			}
			if (act === "refresh") {
				state = await api("/" + p.id + "/refresh/");
				render();
				return;
			}
			if (act === "complete") {
				const v = await promptQ(t("complete_q").replace("%s", money(p.amount, p.currency)), String(p.amount));
				if (v === null || v === undefined) return;
				state = await api("/" + p.id + "/complete/", { amount: String(v).replace(",", ".").trim() || null });
				render();
				toast(t("done"), true);
				return;
			}
			if (act === "release") {
				if (!(await confirmQ(t("release_q")))) return;
				state = await api("/" + p.id + "/release/");
				render();
				toast(t("done"), true);
				return;
			}
			if (act === "refund") {
				const v = await promptQ(t("refund_q").replace("%s", money(p.refundable, p.currency)), String(p.refundable));
				if (v === null || v === undefined || String(v).trim() === "") return;
				const amount = Number(String(v).replace(",", "."));
				if (!(amount > 0)) return toast(t("bad_amount"));
				if (!(await confirmQ(t("refund_confirm").replace("%s", money(amount, p.currency))))) return;
				state = await api("/" + p.id + "/refund/", { amount, reason: "LiqPay" });
				render();
				toast(t("refunded"), true);
			}
		} catch (err) {
			toast(err.message);
		} finally {
			b.disabled = false;
		}
	});

	load();
})();
