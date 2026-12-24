"use strict";

/**
 * Права на дії (ACCOUNTING-SPEC 30.2): окремо від прав на сторінки.
 *
 * Дія — сторінка прав "action.<код>" (Користувачі → Права доступу → Дії), дозвіл — can_view.
 * Право на дію додається до права на розділ: щоб провести складський документ, потрібні обидва.
 *
 * Перевірка — в одному місці, під час автентифікації (authorization.isAuthenticated): перелік RULES
 * зіставляє адресу запиту з дією, тому новий маршрут не можна "забути". Модулі додають свої правила: register().
 * Коли дія залежить від даних (відкриття закритого періоду) — контролер перевіряє can(req, "reopen").
 *
 * Під час першого запуску групи отримують дії, які вже могли виконувати, — робота не зупиняється, а обмеження налаштовує адміністратор.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const L = ["en", "uk", "de", "es", "fr", "it", "pl", "nl", "pt", "ja", "ko", "zh"];
const names = (...v) => Object.fromEntries(L.map((l, i) => [l, v[i]]));

// grant — кому дати дію під час створення: умова на права групи (x — users_groups_permissions, p — сторінка)
const ACTIONS = {
	approve: { grant: "x.can_edit = 1", names: names("Approve documents", "Погодження документів", "Belege genehmigen", "Aprobar documentos", "Approuver les documents", "Approvare documenti", "Zatwierdzanie dokumentów", "Documenten goedkeuren", "Aprovar documentos", "書類の承認", "문서 승인", "审批单据") },
	post: { grant: "x.can_edit = 1", names: names("Post documents and entries", "Проведення документів і проводок", "Belege und Buchungen buchen", "Contabilizar documentos y asientos", "Comptabiliser documents et écritures", "Registrare documenti e scritture", "Księgowanie dokumentów i zapisów", "Documenten en boekingen verwerken", "Lançar documentos e lançamentos", "書類・仕訳の転記", "문서 및 분개 전기", "单据和分录过账") },
	reverse: { grant: "(x.can_edit = 1 OR x.can_delete = 1)", names: names("Reverse and cancel posting", "Сторнування і скасування проведення", "Stornieren und Buchung aufheben", "Revertir y anular la contabilización", "Extourner et annuler la comptabilisation", "Stornare e annullare la registrazione", "Stornowanie i cofanie księgowania", "Storneren en boeking ongedaan maken", "Estornar e anular lançamentos", "反対仕訳・転記の取消", "역분개 및 전기 취소", "冲销和取消过账") },
	reopen: { grant: "x.can_delete = 1 AND p.slug = 'accounting.periods'", names: names("Reopen a closed period", "Відкриття закритого періоду", "Geschlossene Periode öffnen", "Reabrir un período cerrado", "Rouvrir une période clôturée", "Riaprire un periodo chiuso", "Otwieranie zamkniętego okresu", "Afgesloten periode heropenen", "Reabrir período fechado", "締め済み期間の再開", "마감된 기간 재개", "重新打开已关闭期间") },
	sign: { grant: "x.can_edit = 1", names: names("Sign documents", "Підписання документів", "Dokumente unterzeichnen", "Firmar documentos", "Signer les documents", "Firmare documenti", "Podpisywanie dokumentów", "Documenten ondertekenen", "Assinar documentos", "書類への署名", "문서 서명", "签署文件") },
	submit: { grant: "x.can_edit = 1 AND p.slug LIKE 'accounting.%'", names: names("Submit reports to authorities", "Відправлення звітів до держорганів", "Berichte an Behörden senden", "Enviar informes a las autoridades", "Transmettre les déclarations aux autorités", "Inviare dichiarazioni alle autorità", "Wysyłanie sprawozdań do urzędów", "Aangiften bij overheid indienen", "Enviar declarações às autoridades", "当局への申告書提出", "관청에 신고서 제출", "向主管机关报送报表") },
	export: { grant: "x.can_view = 1", names: names("Export data to files", "Експорт даних у файли", "Daten in Dateien exportieren", "Exportar datos a archivos", "Exporter les données en fichiers", "Esportare dati in file", "Eksport danych do plików", "Gegevens naar bestanden exporteren", "Exportar dados para ficheiros", "データのファイル出力", "데이터 파일 내보내기", "将数据导出为文件") },
	print: { grant: "x.can_view = 1", names: names("Print forms and PDF", "Друк форм і PDF", "Formulare drucken und PDF", "Imprimir formularios y PDF", "Imprimer les formulaires et PDF", "Stampare moduli e PDF", "Drukowanie formularzy i PDF", "Formulieren afdrukken en PDF", "Imprimir formulários e PDF", "帳票印刷とPDF", "양식 인쇄 및 PDF", "打印表单和 PDF") },
	bulk: { grant: "x.can_edit = 1", names: names("Bulk operations", "Масові операції", "Massenvorgänge", "Operaciones masivas", "Opérations en masse", "Operazioni di massa", "Operacje masowe", "Bulkbewerkingen", "Operações em massa", "一括処理", "일괄 작업", "批量操作") },
};
const CODES = Object.keys(ACTIONS);
const PREFIX = "action.";
const PARENT = { slug: "actions", names: names("Actions", "Дії", "Aktionen", "Acciones", "Actions", "Azioni", "Działania", "Acties", "Ações", "操作", "작업", "操作") };

/**
 * [метод, шлях, дія | (тіло) => дія | null]. У шляху: "*" — один сегмент, "(a|b)" — варіанти.
 * Порівнюється весь шлях без регістру й кінцевої риски — так само, як маршрути Express.
 */
const RULES = [];
const byMethod = { GET: [], POST: [] };
function register(list) {
	for (const [method, path, action] of list) {
		if (!byMethod[method]) throw new Error(`actions: method ${method}`);
		if (typeof action === "string" && !ACTIONS[action]) throw new Error(`actions: unknown action ${action}`);
		if (RULES.some((r) => r.method === method && r.path === path)) continue;
		const re = new RegExp(`^${path.replace(/\/$/, "").replace(/\./g, "\\.").replace(/\*/g, "[^/]+")}$`, "i");
		const rule = { method, path, action, re };
		RULES.push(rule);
		byMethod[method].push(rule);
	}
}

register([
	/* ─── Проведення ─── */
	["POST", "/api/finance/journal/drafts/approve/", "post"],
	["POST", "/api/finance/closing/run/", "post"],
	["POST", "/api/finance/closing/fx/run/", "post"],
	["POST", "/api/finance/assets/(event|service)/", "post"],
	["POST", "/api/finance/assets/run/", (b) => ([true, "true", 1, "1"].includes(b.preview) ? null : "post")],
	["POST", "/api/finance/rules/repost/", "post"],
	["POST", "/api/finance/opening/post/", "post"],
	["POST", "/api/finance/opening/cancel/", "reverse"],
	["POST", "/api/finance/integrity/fix/", (b) => (b.check === "documents" ? "post" : null)],
	["POST", "/api/catalog/products/stock/documents/*/(post|receive)/", "post"],
	["POST", "/api/catalog/products/purchase-orders/*/receive/", (b) => (b.post ? "post" : null)],
	["POST", "/api/hr/orders/post/", "post"],
	["POST", "/api/finance/payroll/(post|payouts/pay)/", "post"],
	["POST", "/api/finance/payments/execute/", "post"],
	/* ─── Сторнування ─── */
	["POST", "/api/finance/journal/reverse/", "reverse"],
	["POST", "/api/finance/closing/(revert|fx/cancel)/", "reverse"],
	["POST", "/api/finance/assets/(event/cancel|run/cancel|use/undo)/", "reverse"],
	["POST", "/api/catalog/products/stock/documents/*/cancel/", "reverse"],
	["POST", "/api/hr/orders/cancel/", "reverse"],
	["POST", "/api/finance/payroll/(unpost|payouts/cancel)/", "reverse"],
	["POST", "/api/finance/operations/void/", "reverse"],
	["POST", "/api/finance/bank/undo/", "reverse"],
	["POST", "/api/finance/imprest/reports/unapprove/", "reverse"],
	["POST", "/api/(orders|deals)/*/documents/*/void/", "reverse"],
	/* ─── Погодження ─── */
	["POST", "/api/finance/budgets/approve/", "approve"],
	["POST", "/api/finance/imprest/reports/approve/", "approve"],
	["POST", "/api/finance/policy/(approve|revoke)/", "approve"],
	["POST", "/api/purchasing/(requisitions|bills)/approve/", "approve"],
	["POST", "/api/purchasing/rfq/award/", "approve"],
	["POST", "/api/finance/regulatory/publish/", "approve"],
	["POST", "/api/hr/timesheet/approve/", "approve"],
	/* ─── Підписання ─── */
	["POST", "/api/(orders|deals)/*/documents/*/(signed|sign-link)/", "sign"],
	["POST", "/api/finance/edo/(attach|sign)/", "sign"],
	/* ─── Експорт ─── */
	["GET", "/orders/documents/export/", "export"],
	["GET", "/finance/statements/export/", "export"],
	["GET", "/api/reports/jobs/*/download/", "export"],
	["POST", "/api/reports/presets/run/", "export"],
	["POST", "/api/reports/presets/save/", (b) => (b.schedule ? "export" : null)],
	["POST", "/api/clients/export/", "export"],
	["GET", "/api/clients/*/privacy/export/", "export"],
	["GET", "/api/catalog/products/export/", "export"],
	["GET", "/api/analytics/export/", "export"],
	["GET", "/catalog/bulk/*/report.xlsx", "export"],
	["POST", "/api/finance/payments/(export|send)/", "export"],
	["GET", "/finance/payments/file/*/", "export"],
	["POST", "/api/finance/payroll/payouts/file/", "export"],
	/* ─── Друк ─── */
	["GET", "/orders/print/*/", "print"],
	["GET", "/(orders|deals)/*/print/*/", "print"],
	["GET", "/(orders|deals)/*/documents/*/", "print"],
	["GET", "/(orders|deals)/*/documents/*/pdf/", "print"],
	["GET", "/orders/(labels|picklist)/", "print"],
	["GET", "/finance/contracts/claims/*/print/", "print"],
	["GET", "/finance/settlements/*/*/act/", "print"],
	["GET", "/finance/payroll/print/", "print"],
	["GET", "/finance/policy/print/", "print"],
	["GET", "/finance/inventory/commission/*/print/", "print"],
	["GET", "/catalog/stock/purchase-orders/*/print/", "print"],
	/* ─── Масові операції ─── */
	["POST", "/api/(orders|leads|clients)/bulk/", "bulk"],
	["POST", "/api/catalog/products/bulk/", "bulk"],
	["POST", "/api/catalog/bulk/jobs/", "bulk"],
	["POST", "/api/catalog/bulk/jobs/*/(resume|revert)/", "bulk"],
]);

/** Дія, якої вимагає запит, або null. path — повний шлях без параметрів запиту */
function actionOf(method, path, body) {
	const list = byMethod[method === "HEAD" ? "GET" : method];
	if (!list) return null;
	const p = String(path || "").split("?")[0].replace(/\/$/, "");
	for (const r of list)
		if (r.re.test(p)) {
			const a = typeof r.action === "function" ? r.action(body && typeof body === "object" ? body : {}) : r.action;
			if (a) return a;
		}
	return null;
}
const can = (req, code) => !!(req && req.user && req.user.permissions && req.user.permissions[PREFIX + code] && req.user.permissions[PREFIX + code].view === true);

let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			const PG = `\`${P}users_permissions_pages\``;
			const G = `\`${P}users_groups_permissions\``;
			const slugs = [PARENT.slug, ...CODES.map((c) => PREFIX + c)];
			const [rows] = await pool.query(`SELECT slug FROM ${PG} WHERE slug IN (?)`, [slugs]);
			const have = new Set(rows.map((r) => r.slug));
			if (slugs.every((s) => have.has(s))) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			// Одна транзакція: інший процес не побачить дію без прав груп і не відмовить користувачу
			const conn = await pool.getConnection();
			try {
				await conn.beginTransaction();
				const add = async (slug, parent, sort, titles) => {
					await conn.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, ?)`, [slug, parent, sort]);
					const [[page]] = await conn.query(`SELECT id FROM ${PG} WHERE slug = ? FOR UPDATE`, [slug]);
					for (const l of langs) await conn.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, titles[l.iso] || titles.en]);
					return page.id;
				};
				const parent = await add(PARENT.slug, null, 1, PARENT.names);
				for (const [i, code] of CODES.entries()) {
					if (have.has(PREFIX + code)) continue;
					const id = await add(PREFIX + code, parent, i + 1, ACTIONS[code].names);
					await conn.query(`INSERT IGNORE INTO ${G} (id_group, id_page, can_view) SELECT DISTINCT x.id_group, ?, 1 FROM ${G} x JOIN ${PG} p ON p.id = x.id_page WHERE p.slug NOT LIKE 'action%' AND ${ACTIONS[code].grant}`, [id]);
					await conn.query(`INSERT IGNORE INTO ${G} (id_group, id_page, can_view) VALUES (1, ?, 1)`, [id]);
				}
				await conn.commit();
			} catch (e) {
				await conn.rollback().catch(() => {});
				throw e;
			} finally {
				conn.release();
			}
			require("./authorization").invalidatePermissions();
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}

module.exports = { ACTIONS, CODES, PREFIX, PARENT, RULES, register, actionOf, can, ready };
