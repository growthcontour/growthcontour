"use strict";

/**
 * XML ПДВ за схемами ДПС і розбір файлів від ДПС / контрагентів.
 *  - Вивантаження: ПН — J1201016 / F1201016, РК — J1201216 / F1201216 (J — юрособа, F — ФОП; DECLARHEAD + DECLARBODY). Назва файлу — за правилами ДПС:
 *    C_REG C_RAJ TIN(10) C_DOC C_DOC_SUB C_DOC_VER C_DOC_STAN C_DOC_TYPE(2) C_DOC_CNT(7) PERIOD_TYPE PERIOD_MONTH(2) PERIOD_YEAR C_STI_ORIG(4).xml
 *    Код ДПІ (C_STI_ORIG = C_REG + C_RAJ) організації вводиться при вивантаженні.
 *    Перед першим поданням файл варто перевірити імпортом у програму звітності (M.E.Doc, Кабінет платника): версії схем ДПС змінює.
 *  - Імпорт вхідних ПН / РК (XML J1201016 / J1201216 від постачальника або з Кабінету) → реєстр вхідних (зареєстровані).
 *  - Імпорт квитанцій: у тексті квитанції шукаються назва поданого файлу (номер документа, період), статус і реєстраційний номер.
 */
const crypto = require("crypto");
const money = require("../../../helpers/money");
const { pool, T, httpErr, isDate, pad, today, ensure } = require("./db");
const vat = require("./vat");

const D = (v) => money.D(v || 0);
const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const ddmmyyyy = (s) => `${s.slice(8, 10)}${s.slice(5, 7)}${s.slice(0, 4)}`;
/** Суми — рівно два десяткові знаки (вимога схем ДПС) */
const fmt = (v) => D(v).toFixed(2);
const nil = (tag) => `<${tag} xsi:nil="true"/>`;
const el = (tag, v, attrs = "") => (v === null || v === undefined || v === "" ? nil(tag) : `<${tag}${attrs}>${esc(v)}</${tag}>`);
// Код ставки рядка: 20 / 7 / 14; 901 — 0% (експорт), 902 — 0% (внутрішні), 903 — звільнено
const RATE_CODE = { STD: "20", R14: "14", R7: "7", ZERO: "901", EXEMPT: "903" };

/** Кодування Windows-1251 (кирилиця України й типові знаки); решта — "?" */
const CP1251 = { 0x401: 0xa8, 0x451: 0xb8, 0x404: 0xaa, 0x454: 0xba, 0x406: 0xb2, 0x456: 0xb3, 0x407: 0xaf, 0x457: 0xbf, 0x490: 0xa5, 0x491: 0xb4, 0x2116: 0xb9, 0xab: 0xab, 0xbb: 0xbb, 0x2014: 0x97, 0x2013: 0x96, 0x2019: 0x92, 0x2018: 0x91, 0x201c: 0x93, 0x201d: 0x94, 0xa0: 0xa0 };
function cp1251(str) {
	const out = Buffer.alloc(str.length);
	let n = 0;
	for (const ch of str) {
		const c = ch.codePointAt(0);
		out[n++] = c < 0x80 ? c : c >= 0x410 && c <= 0x44f ? c - 0x350 : CP1251[c] || 0x3f;
	}
	return out.slice(0, n);
}

/** Прізвище, ім'я, по батькові без позначки ФОП */
const personName = (s) => String(s || "").replace(/^\s*(ФОП|фізична\s+особа\s*[-–—]?\s*підприємець)\s+/i, "").trim();

/** Підписант документа: з параметрів вивантаження або відповідальна особа організації на дату (підписант, керівник) з податковим номером */
async function signerOf(org, date, opts = {}) {
	const people = await require("../../../controllers/organizations/organizations").responsiblesOn(org.id, date);
	const p = people.signer || people.director || {};
	const name = String(opts.signer || p.name || "").trim();
	const code = String(opts.signer_code || p.tax_id || "").replace(/\s/g, "");
	if (!name || !/^(\d{9,10}|[А-ЯІЇЄҐ]{2}\d{6})$/.test(code)) throw httpErr(400, "modules.accountingUA.e.signer");
	return { name, code };
}

/** Вивантажити ПН / РК: [{ id, file, b64 }] — XML у Windows-1251, як вимагають схеми ДПС */
async function exportXml(org, ids, opts = {}) {
	await ensure();
	const sti = String(opts.sti || "").replace(/\D/g, "");
	if (!/^\d{4}$/.test(sti)) throw httpErr(400, "modules.accountingUA.e.sti");
	const tin = org.vat_ipn || org.edrpou || org.rnokpp;
	if (!tin) throw httpErr(400, "modules.accountingUA.e.org_ipn");
	const out = [];
	for (const id of (Array.isArray(ids) ? ids : []).slice(0, 200)) {
		const x = await vat.get(org.id, id);
		if (x.direction !== "out") continue;
		const p = vat.problemsOf(x);
		if (p.length) throw httpErr(400, "modules.accountingUA.e.not_ready", { problems: `${x.number}: ${p.join(", ")}` });
		let parent = null;
		if (x.kind === "rk" && x.id_parent) parent = await vat.get(org.id, x.id_parent);
		const doc = { code: !org.edrpou && org.rnokpp ? "F12" : "J12", sub: x.kind === "rk" ? "012" : "010", ver: "16" };
		const cnt = String(parseInt(String(x.number).split("/")[0], 10) || 1);
		const month = x.date.slice(5, 7);
		const year = x.date.slice(0, 4);
		const head = [
			el("TIN", org.edrpou || org.rnokpp || tin),
			el("C_DOC", doc.code),
			el("C_DOC_SUB", doc.sub),
			el("C_DOC_VER", doc.ver),
			el("C_DOC_TYPE", "0"),
			el("C_DOC_CNT", cnt),
			el("C_REG", sti.slice(0, 2)),
			el("C_RAJ", sti.slice(2, 4)),
			el("PERIOD_MONTH", String(Number(month))),
			el("PERIOD_TYPE", "1"),
			el("PERIOD_YEAR", year),
			el("C_STI_ORIG", sti),
			el("C_DOC_STAN", "1"),
			nil("LINKED_DOCS"),
			el("D_FILL", ddmmyyyy(x.date)),
			el("SOFTWARE", "Growth contour"),
		].join("");
		const sellerName = org.name_full || org.name;
		const signer = await signerOf(org, x.date, opts);
		const isFop = !org.edrpou && !!org.rnokpp;
		// Стовпці таблиці — за схемою: усі рядки графи підряд, порожні значення не передаються
		const comp = (l) => l.kind === "comp";
		const column = (name, get) => x.lines.map((l, i) => [i + 1, get(l, i)]).filter(([, v]) => v !== null && v !== undefined && v !== "").map(([n, v]) => el(name, v, ` ROWNUM="${n}"`)).join("");
		const rateCode = (l) => (l.rate === "ZERO" && x.party_ipn !== "300000000000" ? "902" : RATE_CODE[l.rate] || "20");
		const has = (v) => (D(v).isZero() ? null : fmt(v));
		const opt = (t, v) => (v === null || v === undefined || v === "" ? "" : el(t, v));
		const buyerName = x.party_ipn === vat.NON_PAYER_IPN ? "Неплатник" : x.party_name || sellerName;
		const exemptOnly = !D(x.base_exempt).isZero() && D(x.vat).isZero() && D(x.base_0).isZero();
		const marks = opt("R01G1", x.summary_code) + opt("R03G10S", exemptOnly ? "Без ПДВ" : "") + (x.not_issued ? el("HORIG1", "1") + opt("HTYPR", x.reason_type) : "");
		const own = org.edrpou || org.rnokpp;
		const parties =
			el("HNAMESEL", sellerName) + el("HNAMEBUY", buyerName) + el("HKSEL", org.vat_ipn || tin) + (own ? el("HTINSEL", own) + el("HKS", isFop ? "2" : "1") : "") + el("HKBUY", x.party_ipn) +
			(x.party_code && !vat.SPECIAL_IPNS.includes(x.party_ipn) ? el("HTINBUY", x.party_code) + el("HKB", x.party_code.length === 8 ? "1" : "2") : "");
		const sign = el("HBOS", signer.name) + el("HKBOS", signer.code);
		const zeroExport = x.party_ipn === "300000000000";
		let body;
		if (x.kind === "pn")
			body =
				marks + el("HFILL", ddmmyyyy(x.date)) + el("HNUM", cnt) + parties +
				el("R04G11", fmt(x.total)) + el("R03G11", fmt(x.vat)) + opt("R03G7", has(x.vat_20)) + opt("R03G109", has(x.vat_7)) + opt("R03G14", has(x.vat_14)) +
				opt("R01G7", has(x.base_20)) + opt("R01G109", has(x.base_7)) + opt("R01G14", has(x.base_14)) + opt("R01G9", zeroExport ? has(x.base_0) : null) + opt("R01G8", zeroExport ? null : has(x.base_0)) + opt("R01G10", has(x.base_exempt)) +
				column("RXXXXG3S", (l) => l.name) + column("RXXXXG4", (l) => l.uktzed) + column("RXXXXG33", (l) => l.dkpp) + column("RXXXXG4S", (l) => (comp(l) ? "грн" : l.unit)) + column("RXXXXG105_2S", (l) => (comp(l) ? "" : l.unit_code)) +
				column("RXXXXG5", (l) => (comp(l) ? "" : D(l.qty).toString())) + column("RXXXXG6", (l) => (comp(l) ? "" : D(l.price).toString())) + column("RXXXXG008", (l) => (comp(l) ? "" : rateCode(l))) +
				column("RXXXXG010", (l) => fmt(l.base)) + column("RXXXXG11_10", (l) => fmt(l.vat)) + sign;
		else {
			// Рядок ПН, що коригується: рядок з тією самою назвою або перший з тією самою ставкою
			const lineNo = (l) => {
				const pl = parent ? parent.lines : [];
				const n = pl.findIndex((p) => p.name === l.name && p.rate === l.rate);
				return (n >= 0 ? n : Math.max(0, pl.findIndex((p) => p.rate === l.rate))) + 1;
			};
			body =
				(x.buyer_registers ? el("HERPN0", "1") : el("HERPN", "1")) + marks + el("HFILL", ddmmyyyy(x.date)) + el("HNUM", cnt) +
				(parent ? el("HPODFILL", ddmmyyyy(parent.date)) + el("HPODNUM", String(parseInt(parent.number, 10) || "")) : "") + parties +
				el("R001G03", fmt(x.vat)) + opt("R02G9", has(x.vat_20)) + opt("R02G111", has(x.vat_7)) + opt("R03G14", has(x.vat_14)) + opt("R01G9", has(x.base_20)) + opt("R01G111", has(x.base_7)) + opt("R01G14", has(x.base_14)) + opt("R006G03", has(x.base_0)) + opt("R01G11", has(x.base_exempt)) +
				column("RXXXXG001", (l) => String(lineNo(l))) + column("RXXXXG21", (l) => (l.kind === "adjustment" ? "103" : "")) + column("RXXXXG22", (l) => (l.kind === "adjustment" ? "1" : "")) + column("RXXXXG3S", (l) => l.name) + column("RXXXXG4", (l) => l.uktzed) + column("RXXXXG33", (l) => l.dkpp) +
				column("RXXXXG4S", (l) => (comp(l) ? "грн" : l.unit)) + column("RXXXXG105_2S", (l) => (comp(l) ? "" : l.unit_code)) + column("RXXXXG5", (l) => (comp(l) ? "" : D(l.qty).toString())) + column("RXXXXG6", (l) => (comp(l) ? "" : D(l.price).toString())) +
				column("RXXXXG008", (l) => (comp(l) ? "" : rateCode(l))) + column("RXXXXG010", (l) => fmt(l.base)) + column("RXXXXG11_10", (l) => fmt(l.vat)) + sign;
		}
		const xml =
			'<?xml version="1.0" encoding="windows-1251"?>\n' +
			`<DECLAR xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="${doc.code}${doc.sub}${doc.ver}.xsd">` +
			`<DECLARHEAD>${head}</DECLARHEAD><DECLARBODY>${body}</DECLARBODY></DECLAR>`;
		// Код у назві файлу — як TIN у шапці: ЄДРПОУ (8 цифр) або РНОКПП, доповнений нулями до 10
		const file = `${sti}${String(org.edrpou || org.rnokpp || tin).padStart(10, "0").slice(-10)}${doc.code}${doc.sub}${doc.ver}100${cnt.padStart(7, "0")}1${month}${year}${sti}.xml`;
		out.push({ id: x.id, file, b64: cp1251(xml).toString("base64") });
	}
	return { files: out };
}

/* ═══ Розбір XML ═══ */
const tag = (xml, name) => {
	const m = new RegExp(`<${name}(?:\\s[^>]*)?>([^<]*)</${name}>`, "i").exec(xml);
	return m ? m[1].trim().replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&") : "";
};
const dateOf = (s) => (/^\d{8}$/.test(s) ? `${s.slice(4, 8)}-${s.slice(2, 4)}-${s.slice(0, 2)}` : "");

/** Суми РК (J1201216): R02G9 / R02G111 / R03G14 — ПДВ за ставками 20 / 7 / 14, R01G9 / R01G111 / R01G14 — обсяги, R006G03, R007G03 — 0%, R01G11 — звільнені */
function rkSums(n) {
	const s = { base_20: n("R01G9"), vat_20: n("R02G9"), base_14: n("R01G14"), vat_14: n("R03G14"), base_7: n("R01G111"), vat_7: n("R02G111"), base_0: D(n("R006G03")).plus(n("R007G03")).toString(), base_exempt: n("R01G11") };
	const vatSum = D(s.vat_20).plus(s.vat_14).plus(s.vat_7);
	return { ...s, vat: vatSum.toString(), total: vatSum.plus(s.base_20).plus(s.base_14).plus(s.base_7).plus(s.base_0).plus(s.base_exempt).toString() };
}

/** Рядки таблиці ПН / РК: стовпці з номером рядка ROWNUM → рядки документа */
function xmlLines(xml) {
	const rows = new Map();
	const put = (name, key) => {
		for (const m of xml.matchAll(new RegExp(`<${name}\\s[^>]*ROWNUM="(\\d+)"[^>]*>([^<]*)</${name}>`, "g"))) {
			const n = Number(m[1]);
			if (!rows.has(n)) rows.set(n, {});
			rows.get(n)[key] = tag(m[0], name);
		}
	};
	for (const [name, key] of [["RXXXXG3S", "name"], ["RXXXXG4", "uktzed"], ["RXXXXG33", "dkpp"], ["RXXXXG4S", "unit"], ["RXXXXG105_2S", "unit_code"], ["RXXXXG5", "qty"], ["RXXXXG6", "price"], ["RXXXXG008", "code"], ["RXXXXG010", "base"], ["RXXXXG11_10", "vat"]]) put(name, key);
	const rateOf = { ...Object.fromEntries(Object.entries(RATE_CODE).map(([k, v]) => [v, k])), 902: "ZERO" };
	const dec = (v) => D(/^-?\d+(\.\d+)?$/.test(v || "") ? v : "0").toString();
	return [...rows].sort((a, b) => a[0] - b[0]).slice(0, 5000).map(([, r]) => ({ name: r.name || "", kind: "goods", uktzed: r.uktzed || "", dkpp: r.dkpp || "", unit: r.unit || "", unit_code: r.unit_code || "", qty: dec(r.qty || "1"), price: dec(r.price || r.base), rate: rateOf[r.code] || "STD", base: dec(r.base), vat: dec(r.vat) }));
}

/**
 * Імпорт ПН / РК з XML (кожен файл — окремий запис реєстру). Продавець — інша особа: отримана накладна.
 * Продавець — сама організація: видана накладна, перенесена з іншої програми (M.E.Doc, BAS). Стан "надіслано", доки її квитанцію
 * не завантажено; накладна з тим самим номером і датою, складена в системі, не змінюється.
 */
async function importIncoming(org, files) {
	await ensure();
	const res = { imported: 0, updated: 0, issued: 0, errors: [], source_ids: [] };
	for (const f of (Array.isArray(files) ? files : []).slice(0, 100)) {
		const xml = String(f.content || "");
		const name = String(f.name || "").slice(0, 200);
		const sub = tag(xml, "C_DOC_SUB");
		const kind = sub === "012" ? "rk" : sub === "010" ? "pn" : "";
		const date = dateOf(tag(xml, "HFILL"));
		const number = tag(xml, "HNUM");
		const seller = tag(xml, "HKSEL");
		const buyerIpn = tag(xml, "HKBUY");
		if (!kind || !isDate(date) || !number || !seller) {
			res.errors.push({ file: name, code: "bad_file" });
			continue;
		}
		const issued = !!org.vat_ipn && seller === org.vat_ipn && !!buyerIpn;
		if (!issued && org.vat_ipn && buyerIpn && buyerIpn !== org.vat_ipn) {
			res.errors.push({ file: name, code: "other_buyer" });
			continue;
		}
		const n = (t) => D(tag(xml, t) || "0").toString();
		const sums =
			kind === "pn"
				? { base_20: n("R01G7"), vat_20: n("R03G7"), base_14: n("R01G14"), vat_14: n("R03G14"), base_7: n("R01G109"), vat_7: n("R03G109"), base_0: D(n("R01G9")).plus(n("R01G8")).toString(), base_exempt: n("R01G10"), vat: n("R03G11"), total: n("R04G11") }
				: rkSums(n);
		if (issued) {
			const r = await importIssued(org, { xml, name, kind, date, number, buyerIpn, sums });
			if (r === "exists") res.errors.push({ file: name, code: "exists" });
			else (res[r]++, res.issued++);
			continue;
		}
		// РК: коригована ПН того самого постачальника (для додатка Д1, таблиця 2.2)
		let idParent = null;
		const podDate = kind === "rk" ? dateOf(tag(xml, "HPODFILL")) : "";
		if (podDate) {
			const [[par]] = await pool.query(`SELECT id FROM ${T.vi} WHERE id_organization = ? AND direction = 'in' AND kind = 'pn' AND party_ipn = ? AND date = ? AND CAST(number AS UNSIGNED) = ? LIMIT 1`, [org.id, seller.slice(0, 12), podDate, parseInt(tag(xml, "HPODNUM"), 10) || 0]);
			idParent = par ? par.id : null;
		}
		const srcId = parseInt(crypto.createHash("sha1").update(`${kind}|${seller}|${number}|${date}`).digest("hex").slice(0, 12), 16);
		const row = {
			id_organization: org.id,
			kind,
			direction: "in",
			number: number.slice(0, 32),
			date,
			party_name: tag(xml, "HNAMESEL").slice(0, 255),
			party_ipn: seller.slice(0, 12),
			source_type: "import",
			source_id: srcId,
			source_part: "",
			id_parent: idParent,
			deadline: vat.deadline(date),
			...sums,
			status: "registered",
			reg_number: tag(xml, "HREGNUM").slice(0, 32) || null,
			note: name || null,
		};
		const [r] = await pool.query(`INSERT INTO ${T.vi} SET ?, date_add = NOW(), date_edit = NOW() ON DUPLICATE KEY UPDATE ${Object.keys(sums).map((k) => `${k} = VALUES(${k})`).join(", ")}, party_name = VALUES(party_name), id_parent = COALESCE(VALUES(id_parent), id_parent), deadline = VALUES(deadline), date_edit = NOW()`, [row]);
		r.affectedRows === 1 ? res.imported++ : res.updated++;
		res.source_ids.push(srcId);
	}
	return res;
}

async function importIssued(org, { xml, name, kind, date, number, buyerIpn, sums }) {
	const num = parseInt(number, 10) || 0;
	const [[own]] = await pool.query(`SELECT id, source_type FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND kind = ? AND date = ? AND CAST(number AS UNSIGNED) = ? ORDER BY source_type = 'import' LIMIT 1`, [org.id, kind, date, num]);
	if (own && own.source_type !== "import") return "exists";
	let idParent = null;
	const podDate = kind === "rk" ? dateOf(tag(xml, "HPODFILL")) : "";
	if (podDate) {
		const [[par]] = await pool.query(`SELECT id FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND kind = 'pn' AND date = ? AND CAST(number AS UNSIGNED) = ? LIMIT 1`, [org.id, podDate, parseInt(tag(xml, "HPODNUM"), 10) || 0]);
		idParent = par ? par.id : null;
	}
	const common = vat.SPECIAL_IPNS.includes(buyerIpn);
	const [party] = common ? [[]] : await pool.query(`SELECT DISTINCT i.id_client FROM ${T.cid} i JOIN ${T.idt} k ON k.id = i.id_identifier_type WHERE k.code = 'vat_ua' AND i.value_normalized = ? LIMIT 2`, [buyerIpn]);
	const reg = tag(xml, "HREGNUM").slice(0, 32) || null;
	const row = {
		party_name: tag(xml, "HNAMEBUY").slice(0, 255), party_ipn: buyerIpn.slice(0, 12), party_code: tag(xml, "HTINBUY").slice(0, 10), id_client: party.length === 1 ? party[0].id_client : null, id_parent: idParent,
		reason_type: tag(xml, "HTYPR").slice(0, 2), summary_code: Number(tag(xml, "R01G1")) || null, not_issued: tag(xml, "HORIG1") === "1" ? 1 : 0, buyer_registers: kind === "rk" && tag(xml, "HERPN0") === "1" ? 1 : 0,
		...sums, lines: JSON.stringify(xmlLines(xml)), deadline: vat.deadline(date), note: name || null,
	};
	let id = own ? Number(own.id) : 0;
	if (id) await pool.query(`UPDATE ${T.vi} SET ?, date_edit = NOW() WHERE id = ?`, [row, id]);
	else {
		const srcId = parseInt(crypto.createHash("sha1").update(`out|${kind}|${num}|${date}`).digest("hex").slice(0, 12), 16);
		const [r] = await pool.query(`INSERT INTO ${T.vi} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...row, id_organization: org.id, kind, direction: "out", number: number.slice(0, 32), date, source_type: "import", source_id: srcId, source_part: "", status: reg ? "registered" : "sent", reg_number: reg, sent_date: date }]);
		id = r.insertId;
	}
	await vat.touched({ id, direction: "out", source_type: "import" });
	return own ? "updated" : "imported";
}

/**
 * Імпорт квитанцій ДПС (текст / XML квитанції). Документ знаходиться за назвою поданого файлу в квитанції
 * (номер C_DOC_CNT, період) або за номером і датою ПН у тексті. Статус: зареєстровано → registered,
 * зупинено → blocked, відмова / не прийнято → rejected.
 */
async function importReceipts(req, org, files) {
	await ensure();
	const subs = require("./submissions");
	const res = { matched: 0, repeated: 0, unmatched: [] };
	for (const f of (Array.isArray(files) ? files : []).slice(0, 200)) {
		const text = String(f.content || "").slice(0, 200000);
		const r = subs.parseReceipt(text);
		// "Прийнято" без слова "зареєстровано" ще не означає реєстрації накладної
		const status = r.result === "accepted" ? (/зареєстрован/i.test(text) ? "registered" : "") : r.result;
		const m = /[JF]1201(0|2)1\d{2}\d(\d{2})(\d{7})1(\d{2})(\d{4})/i.exec(text);
		let row = null;
		if (m) {
			const [rows] = await pool.query(`SELECT id, number, source_type FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND kind = ? AND YEAR(date) = ? AND MONTH(date) = ? AND CAST(number AS UNSIGNED) = ?`, [org.id, m[1] === "2" ? "rk" : "pn", Number(m[5]), Number(m[4]), Number(m[3])]);
			if (rows.length === 1) row = rows[0];
		}
		if (!row || !status) {
			res.unmatched.push({ file: String(f.name || "").slice(0, 200), status: status || "unknown" });
			continue;
		}
		if (!(await subs.store(req, { id_organization: org.id, id_invoice: row.id }, r, f))) {
			res.repeated++;
			continue;
		}
		res.matched++;
		// Квитанція № 1: документ доставлено, результат реєстрації ще невідомий
		if (status === "delivered") {
			await pool.query(`UPDATE ${T.vi} SET status = 'sent', sent_date = COALESCE(sent_date, ?), date_edit = NOW() WHERE id = ? AND status = 'ready'`, [r.date ? r.date.slice(0, 10) : today(), row.id]);
			continue;
		}
		// Дата реєстрації — з тексту квитанції; від неї залежить період податкового кредиту і зменшення зобов'язань
		const rd = /реєстрац[^\d]{0,60}(\d{2})[./-](\d{2})[./-](20\d{2})/i.exec(text);
		const regDate = rd && isDate(`${rd[3]}-${rd[2]}-${rd[1]}`) ? `${rd[3]}-${rd[2]}-${rd[1]}` : r.date ? r.date.slice(0, 10) : null;
		await pool.query(`UPDATE ${T.vi} SET status = ?, reg_number = COALESCE(?, reg_number), reg_date = IF(? = 'registered', COALESCE(?, CURDATE()), reg_date), date_edit = NOW() WHERE id = ?`, [status, r.reg, status, regDate, row.id]);
		await vat.touched({ id: row.id, direction: "out", source_type: row.source_type });
		if (status === "blocked") await require("./vatblock").open(org.id, row.id, null, text);
	}
	return res;
}

module.exports = { signerOf, personName, exportXml, importIncoming, importReceipts, RATE_CODE, cp1251, xmlLines };
