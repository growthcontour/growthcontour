"use strict";

/**
 * Реєстри виданих і отриманих податкових накладних та розрахунків коригування — фонові звіти (controllers/reports/definitions.js).
 * Дати — за датою складання; підсумок за ставками у другому аркуші.
 */
const { pool, P, T, ymd, ensure } = require("./db");
const M = "#,##0.00";
const K = "modules.accountingUA.rep";
const NUMS = ["base_20", "vat_20", "base_14", "vat_14", "base_7", "vat_7", "base_0", "base_exempt", "vat", "total"];
const PERIOD = { name: "period", type: "period", required: true };
const ORG = { name: "id_organization", type: "organization", required: true };

function columns(direction) {
	return [
		["date", 12], ["kind", 8, null, `@${K}.kind`], ["number", 12], ["party", 40], ["ipn", 14, null, `@${K}.ipn`],
		...NUMS.map((k) => [k, 14, M, `@${K}.${k}`]),
		["state", 16], ["reg_date", 12, null, `@${K}.reg_date`], ["deadline", 12, null, `@${K}.deadline`],
		...(direction === "in" ? [["document", 18, null, `@${K}.receipt`]] : []),
	];
}
async function run(direction, p, ctx) {
	await ensure();
	const allowed = ctx.req.user.organizations;
	if (Array.isArray(allowed) && !allowed.map(Number).includes(Number(p.id_organization))) throw Object.assign(new Error("reports.e.forbidden"), { status: 403 });
	const [rows] = await pool.query(
		`SELECT v.*, d.number AS doc_number FROM ${T.vi} v LEFT JOIN \`${P}products_stock_documents\` d ON d.id = v.id_stock_doc
		  WHERE v.id_organization = ? AND v.direction = ? AND v.date BETWEEN ? AND ? AND v.status <> 'cancelled' ORDER BY v.date, v.id LIMIT 200000`,
		[p.id_organization, direction, p.date_from, p.date_to]
	);
	const list = rows.map((r) => ({ date: ymd(r.date), kind: ctx.t(`${K}.${r.kind}`), number: r.number, party: r.party_name, ipn: r.party_ipn, ...Object.fromEntries(NUMS.map((k) => [k, Number(r[k])])), state: ctx.t(`modules.accountingUA.vst.${r.status}`, r.status), reg_date: ymd(r.reg_date) || "", deadline: ymd(r.deadline) || "", document: r.doc_number || "", _url: r.id_stock_doc ? `/catalog/stock/documents/${r.id_stock_doc}/` : null, _status: r.status, _kind: r.kind }));
	const by = new Map();
	for (const r of list) {
		const k = `${r._kind}:${r._status}`;
		if (!by.has(k)) by.set(k, { kind: r.kind, state: r.state, count: 0, ...Object.fromEntries(NUMS.map((x) => [x, 0])) });
		const g = by.get(k);
		g.count++;
		for (const x of NUMS) g[x] = Math.round((g[x] + r[x]) * 100) / 100;
	}
	return {
		sheets: [
			{ key: "registry", columns: columns(direction), rows: list, totals: NUMS },
			{ key: "summary", columns: [["kind", 10, null, `@${K}.kind`], ["state", 18], ["count", 10], ...NUMS.map((k) => [k, 14, M, `@${K}.${k}`])], rows: [...by.values()], totals: ["count", ...NUMS] },
		],
	};
}
function register() {
	const reports = require("../../../controllers/reports/definitions");
	for (const d of ["out", "in"]) reports.register({ key: `ua_vat_${d}`, group: "tax", perm: ["accounting.taxes", "view"], scope: "org", title: `${K}.${d}_title`, desc: `${K}.${d}_desc`, params: [PERIOD, ORG], run: (p, ctx) => run(d, p, ctx) });
}

module.exports = { register, _test: { run } };
