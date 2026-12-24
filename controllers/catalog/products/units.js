"use strict";

/**
 * Одиниці виміру номенклатури (розділ 7.3 специфікації обліку).
 *
 *   <prefix>products_units        — довідник: код, код UN/ECE Rec. 20 (міжнародний), точність кількості, системна, активна
 *   <prefix>products_units_lang   — назва і скорочення мовами контенту (products_languages)
 *   <prefix>products_units_codes  — національні коди одиниці за країнами (UA — КСПОВО): код і назва для документів
 *   <prefix>products_units_alt    — альтернативні одиниці товару: одиниця, коефіцієнт (скільки базових одиниць
 *                                   в одній), штрихкод упаковки, для закупівлі / продажу
 * Базова одиниця товару — products.id_unit (без неї — "штука"). Усі кількості складу, замовлень і документів —
 * у базовій одиниці; альтернативні — для введення (замовлення постачальнику) і сканування штрихкоду упаковки.
 *
 * Пакет країни реєструє довідник національних кодів: registerNationalClassifier(country, { search, byCode }).
 * nationalCode(idUnit, country) / unitsFor(ids, country, idLang) — для документів пакета (напр. ПН: код і назва одиниці).
 *
 * Право products.settings: view — довідник; edit — зміна.
 */
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");

const P = config.get("configDatabase").prefix;
const T = {
	u: `\`${P}products_units\``,
	ul: `\`${P}products_units_lang\``,
	uc: `\`${P}products_units_codes\``,
	alt: `\`${P}products_units_alt\``,
	pl: `\`${P}products_languages\``,
	p: `\`${P}products\``,
};
const httpErr = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const FACTOR_DP = 6;
const MAX_ALT = 20;

/* ═══ Системні одиниці ═══ */
// code, UN/ECE Rec. 20, точність; назви: [назва, скорочення] мовами
const SYSTEM = [
	["pcs", "H87", 0, { en: ["Piece", "pcs"], uk: ["Штука", "шт"], de: ["Stück", "Stk."], es: ["Unidad", "ud."], fr: ["Pièce", "pce"], it: ["Pezzo", "pz"], pl: ["Sztuka", "szt."], nl: ["Stuk", "st."], pt: ["Unidade", "un."], ja: ["個", "個"], ko: ["개", "개"], zh: ["件", "件"] }],
	["kg", "KGM", 3, { en: ["Kilogram", "kg"], uk: ["Кілограм", "кг"], de: ["Kilogramm", "kg"], es: ["Kilogramo", "kg"], fr: ["Kilogramme", "kg"], it: ["Chilogrammo", "kg"], pl: ["Kilogram", "kg"], nl: ["Kilogram", "kg"], pt: ["Quilograma", "kg"], ja: ["キログラム", "kg"], ko: ["킬로그램", "kg"], zh: ["千克", "kg"] }],
	["g", "GRM", 0, { en: ["Gram", "g"], uk: ["Грам", "г"], de: ["Gramm", "g"], es: ["Gramo", "g"], fr: ["Gramme", "g"], it: ["Grammo", "g"], pl: ["Gram", "g"], nl: ["Gram", "g"], pt: ["Grama", "g"], ja: ["グラム", "g"], ko: ["그램", "g"], zh: ["克", "g"] }],
	["t", "TNE", 3, { en: ["Tonne", "t"], uk: ["Тонна", "т"], de: ["Tonne", "t"], es: ["Tonelada", "t"], fr: ["Tonne", "t"], it: ["Tonnellata", "t"], pl: ["Tona", "t"], nl: ["Ton", "t"], pt: ["Tonelada", "t"], ja: ["トン", "t"], ko: ["톤", "t"], zh: ["吨", "t"] }],
	["l", "LTR", 3, { en: ["Litre", "l"], uk: ["Літр", "л"], de: ["Liter", "l"], es: ["Litro", "l"], fr: ["Litre", "l"], it: ["Litro", "l"], pl: ["Litr", "l"], nl: ["Liter", "l"], pt: ["Litro", "l"], ja: ["リットル", "L"], ko: ["리터", "L"], zh: ["升", "L"] }],
	["ml", "MLT", 0, { en: ["Millilitre", "ml"], uk: ["Мілілітр", "мл"], de: ["Milliliter", "ml"], es: ["Mililitro", "ml"], fr: ["Millilitre", "ml"], it: ["Millilitro", "ml"], pl: ["Mililitr", "ml"], nl: ["Milliliter", "ml"], pt: ["Mililitro", "ml"], ja: ["ミリリットル", "mL"], ko: ["밀리리터", "mL"], zh: ["毫升", "mL"] }],
	["m", "MTR", 3, { en: ["Metre", "m"], uk: ["Метр", "м"], de: ["Meter", "m"], es: ["Metro", "m"], fr: ["Mètre", "m"], it: ["Metro", "m"], pl: ["Metr", "m"], nl: ["Meter", "m"], pt: ["Metro", "m"], ja: ["メートル", "m"], ko: ["미터", "m"], zh: ["米", "m"] }],
	["cm", "CMT", 1, { en: ["Centimetre", "cm"], uk: ["Сантиметр", "см"], de: ["Zentimeter", "cm"], es: ["Centímetro", "cm"], fr: ["Centimètre", "cm"], it: ["Centimetro", "cm"], pl: ["Centymetr", "cm"], nl: ["Centimeter", "cm"], pt: ["Centímetro", "cm"], ja: ["センチメートル", "cm"], ko: ["센티미터", "cm"], zh: ["厘米", "cm"] }],
	["mm", "MMT", 0, { en: ["Millimetre", "mm"], uk: ["Міліметр", "мм"], de: ["Millimeter", "mm"], es: ["Milímetro", "mm"], fr: ["Millimètre", "mm"], it: ["Millimetro", "mm"], pl: ["Milimetr", "mm"], nl: ["Millimeter", "mm"], pt: ["Milímetro", "mm"], ja: ["ミリメートル", "mm"], ko: ["밀리미터", "mm"], zh: ["毫米", "mm"] }],
	["m2", "MTK", 3, { en: ["Square metre", "m²"], uk: ["Квадратний метр", "м²"], de: ["Quadratmeter", "m²"], es: ["Metro cuadrado", "m²"], fr: ["Mètre carré", "m²"], it: ["Metro quadrato", "m²"], pl: ["Metr kwadratowy", "m²"], nl: ["Vierkante meter", "m²"], pt: ["Metro quadrado", "m²"], ja: ["平方メートル", "m²"], ko: ["제곱미터", "m²"], zh: ["平方米", "m²"] }],
	["m3", "MTQ", 3, { en: ["Cubic metre", "m³"], uk: ["Кубічний метр", "м³"], de: ["Kubikmeter", "m³"], es: ["Metro cúbico", "m³"], fr: ["Mètre cube", "m³"], it: ["Metro cubo", "m³"], pl: ["Metr sześcienny", "m³"], nl: ["Kubieke meter", "m³"], pt: ["Metro cúbico", "m³"], ja: ["立方メートル", "m³"], ko: ["세제곱미터", "m³"], zh: ["立方米", "m³"] }],
	["pack", "PK", 0, { en: ["Pack", "pack"], uk: ["Упаковка", "уп."], de: ["Packung", "Pck."], es: ["Paquete", "paq."], fr: ["Paquet", "paq."], it: ["Confezione", "conf."], pl: ["Opakowanie", "op."], nl: ["Pak", "pak"], pt: ["Embalagem", "emb."], ja: ["パック", "パック"], ko: ["팩", "팩"], zh: ["包", "包"] }],
	["box", "BX", 0, { en: ["Box", "box"], uk: ["Коробка", "кор."], de: ["Karton", "Krt."], es: ["Caja", "caja"], fr: ["Carton", "ctn"], it: ["Scatola", "scat."], pl: ["Karton", "kart."], nl: ["Doos", "doos"], pt: ["Caixa", "cx."], ja: ["箱", "箱"], ko: ["박스", "박스"], zh: ["箱", "箱"] }],
	["set", "SET", 0, { en: ["Set", "set"], uk: ["Комплект", "компл."], de: ["Satz", "Satz"], es: ["Juego", "jgo."], fr: ["Lot", "lot"], it: ["Set", "set"], pl: ["Komplet", "kpl."], nl: ["Set", "set"], pt: ["Conjunto", "cj."], ja: ["セット", "セット"], ko: ["세트", "세트"], zh: ["套", "套"] }],
	["pair", "PR", 0, { en: ["Pair", "pr"], uk: ["Пара", "пар."], de: ["Paar", "Paar"], es: ["Par", "par"], fr: ["Paire", "paire"], it: ["Paio", "paio"], pl: ["Para", "par."], nl: ["Paar", "paar"], pt: ["Par", "par"], ja: ["組", "組"], ko: ["켤레", "켤레"], zh: ["双", "双"] }],
	["roll", "RO", 0, { en: ["Roll", "roll"], uk: ["Рулон", "рул."], de: ["Rolle", "Rolle"], es: ["Rollo", "rollo"], fr: ["Rouleau", "rlx"], it: ["Rotolo", "rot."], pl: ["Rolka", "rol."], nl: ["Rol", "rol"], pt: ["Rolo", "rolo"], ja: ["ロール", "ロール"], ko: ["롤", "롤"], zh: ["卷", "卷"] }],
	["hour", "HUR", 2, { en: ["Hour", "h"], uk: ["Година", "год"], de: ["Stunde", "Std."], es: ["Hora", "h"], fr: ["Heure", "h"], it: ["Ora", "h"], pl: ["Godzina", "godz."], nl: ["Uur", "u"], pt: ["Hora", "h"], ja: ["時間", "時間"], ko: ["시간", "시간"], zh: ["小时", "小时"] }],
	["day", "DAY", 0, { en: ["Day", "day"], uk: ["День", "дн."], de: ["Tag", "Tag"], es: ["Día", "día"], fr: ["Jour", "j"], it: ["Giorno", "g"], pl: ["Dzień", "dz."], nl: ["Dag", "dag"], pt: ["Dia", "dia"], ja: ["日", "日"], ko: ["일", "일"], zh: ["天", "天"] }],
	["month", "MON", 0, { en: ["Month", "mo"], uk: ["Місяць", "міс."], de: ["Monat", "Mon."], es: ["Mes", "mes"], fr: ["Mois", "mois"], it: ["Mese", "mese"], pl: ["Miesiąc", "mies."], nl: ["Maand", "mnd"], pt: ["Mês", "mês"], ja: ["月", "月"], ko: ["월", "월"], zh: ["月", "月"] }],
	["service", "E48", 0, { en: ["Service", "svc"], uk: ["Послуга", "посл."], de: ["Leistung", "Leist."], es: ["Servicio", "serv."], fr: ["Prestation", "prest."], it: ["Servizio", "serv."], pl: ["Usługa", "usł."], nl: ["Dienst", "dienst"], pt: ["Serviço", "serv."], ja: ["サービス", "サービス"], ko: ["서비스", "서비스"], zh: ["服务", "服务"] }],
	["kwh", "KWH", 3, { en: ["Kilowatt-hour", "kWh"], uk: ["Кіловат-година", "кВт·год"], de: ["Kilowattstunde", "kWh"], es: ["Kilovatio hora", "kWh"], fr: ["Kilowattheure", "kWh"], it: ["Chilowattora", "kWh"], pl: ["Kilowatogodzina", "kWh"], nl: ["Kilowattuur", "kWh"], pt: ["Quilowatt-hora", "kWh"], ja: ["キロワット時", "kWh"], ko: ["킬로와트시", "kWh"], zh: ["千瓦时", "kWh"] }],
];
const DEFAULT_CODE = "pcs";

/* ─── Національні коди (пакети країн) ─── */
const NATIONAL = new Map(); // country → { search(q, limit) → [{ code, name }], byCode(code) → { code, name } | null }
function registerNationalClassifier(country, impl) {
	const c = String(country || "").toUpperCase();
	if (!/^[A-Z]{2}$/.test(c) || !impl || typeof impl.search !== "function" || typeof impl.byCode !== "function") throw new Error("units.registerNationalClassifier: country, { search, byCode }");
	NATIONAL.set(c, impl);
}
const nationalCountries = () => [...NATIONAL.keys()];
async function nationalSearch(country, q) {
	const impl = NATIONAL.get(String(country || "").toUpperCase());
	if (!impl) return { available: false, rows: [] };
	const rows = await impl.search(String(q || "").trim().slice(0, 100), 30);
	return { available: true, rows: (rows || []).map((r) => ({ code: String(r.code), name: String(r.name) })) };
}

/* ═══ Підготовка: системні одиниці ═══ */
let readyP = null;
function ready() {
	if (!readyP)
		readyP = (async () => {
			const [[any]] = await pool.query(`SELECT id FROM ${T.u} LIMIT 1`);
			if (any) return;
			const [langs] = await pool.query(`SELECT id, LOWER(code) AS iso FROM ${T.pl}`);
			let sort = 0;
			for (const [code, un, dp, names] of SYSTEM) {
				sort += 10;
				const [r] = await pool.query(`INSERT IGNORE INTO ${T.u} (code, un_code, decimals, is_system, active, sort, date_add, date_edit) VALUES (?, ?, ?, 1, 1, ?, NOW(), NOW())`, [code, un, dp, sort]);
				if (!r.insertId) continue;
				for (const l of langs) {
					const n = names[String(l.iso).slice(0, 2)] || names.en;
					await pool.query(`INSERT IGNORE INTO ${T.ul} (id_unit, id_lang, name, symbol) VALUES (?, ?, ?, ?)`, [r.insertId, l.id, n[0], n[1]]);
				}
			}
		})().catch((e) => {
			readyP = null;
			throw e;
		});
	return readyP;
}

/* ═══ Довідник ═══ */
let cache = null;
let cacheAt = 0;
const invalidate = () => (cache = null);

/** Усі одиниці з назвами всіма мовами і національними кодами (кеш 60 с) */
async function all() {
	await ready();
	if (cache && Date.now() - cacheAt < 60000) return cache;
	const [units] = await pool.query(`SELECT * FROM ${T.u} ORDER BY sort, id`);
	const [names] = await pool.query(`SELECT id_unit, id_lang, name, symbol FROM ${T.ul}`);
	const [codes] = await pool.query(`SELECT id_unit, country, code, name FROM ${T.uc} ORDER BY country`);
	cache = units.map((u) => ({
		id: Number(u.id),
		code: u.code,
		un_code: u.un_code || "",
		decimals: Number(u.decimals),
		is_system: !!u.is_system,
		active: !!u.active,
		sort: Number(u.sort),
		names: Object.fromEntries(names.filter((n) => Number(n.id_unit) === Number(u.id)).map((n) => [Number(n.id_lang), { name: n.name, symbol: n.symbol }])),
		codes: codes.filter((c) => Number(c.id_unit) === Number(u.id)).map((c) => ({ country: c.country, code: c.code, name: c.name || "" })),
	}));
	cacheAt = Date.now();
	return cache;
}
/** Назва і скорочення мовою (інакше перша наявна, інакше код) */
function label(u, idLang) {
	const n = u.names[Number(idLang)] || Object.values(u.names)[0];
	return { name: n ? n.name : u.code, symbol: n ? n.symbol || n.name : u.code };
}
/** Активні одиниці для вибору: [{ id, code, name, symbol, decimals }] */
async function options(idLang) {
	return (await all()).filter((u) => u.active).map((u) => ({ id: u.id, code: u.code, decimals: u.decimals, ...label(u, idLang) }));
}
async function defaultId() {
	const u = (await all()).find((x) => x.code === DEFAULT_CODE) || (await all())[0];
	return u ? u.id : null;
}

/** Використання одиниці: товари (базова, альтернативні), замовлення постачальникам */
async function usage(id) {
	const [[a]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.p} WHERE id_unit = ?`, [id]);
	const [[b]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.alt} WHERE id_unit = ?`, [id]);
	const [[c]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${P}products_purchase_orders_items\` WHERE id_unit = ?`, [id]).catch(() => [[{ n: 0 }]]);
	return { products: Number(a.n), alternatives: Number(b.n), purchase_orders: Number(c.n) };
}

/**
 * Зберегти одиницю (id = 0 — нова). b: code, un_code, decimals, active, sort, names { id_lang: { name, symbol } },
 * codes [{ country, code, name }] — національні коди (перевіряються довідником пакета країни, якщо він є).
 * Системна одиниця зберігає код; змінювати можна назви, точність, коди країн.
 */
async function save(id, b) {
	await ready();
	const errors = [];
	const code = String(b.code || "").trim().toLowerCase();
	const un = String(b.un_code || "").trim().toUpperCase();
	const dp = Number.isInteger(Number(b.decimals)) ? Number(b.decimals) : 0;
	if (!/^[a-z0-9_]{1,16}$/.test(code)) errors.push({ field: "code", message: "catalog.units.e.code" });
	if (un && !/^[A-Z0-9]{2,3}$/.test(un)) errors.push({ field: "un_code", message: "catalog.units.e.un_code" });
	if (dp < 0 || dp > 6) errors.push({ field: "decimals", message: "catalog.units.e.decimals" });
	const [langs] = await pool.query(`SELECT id FROM ${T.pl} WHERE status = 1`);
	const names = {};
	for (const l of langs) {
		const n = (b.names || {})[l.id] || {};
		const name = String(n.name || "").trim().slice(0, 64);
		const symbol = String(n.symbol || "").trim().slice(0, 16);
		if (name) names[l.id] = { name, symbol: symbol || name.slice(0, 16) };
	}
	if (!Object.keys(names).length) errors.push({ field: "names", message: "catalog.units.e.name" });
	const codes = [];
	for (const c of Array.isArray(b.codes) ? b.codes.slice(0, 50) : []) {
		const country = String(c.country || "").trim().toUpperCase();
		const value = String(c.code || "").trim().slice(0, 16);
		if (!country && !value) continue;
		if (!/^[A-Z]{2}$/.test(country) || !value) {
			errors.push({ field: "codes", message: "catalog.units.e.national" });
			continue;
		}
		if (codes.some((x) => x.country === country)) {
			errors.push({ field: "codes", message: "catalog.units.e.national_dup" });
			continue;
		}
		let name = String(c.name || "").trim().slice(0, 255);
		const impl = NATIONAL.get(country);
		if (impl) {
			const ref = await impl.byCode(value);
			if (ref === null) {
				errors.push({ field: "codes", message: "catalog.units.e.national_code", vars: { code: value, country } });
				continue;
			}
			if (!name && ref && ref.name) name = String(ref.name).slice(0, 255);
		}
		codes.push({ country, code: value, name: name || null });
	}
	if (errors.length) throw httpErr(400, "Validation failed", errors);
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		let cur = null;
		if (id) {
			[[cur]] = await conn.query(`SELECT * FROM ${T.u} WHERE id = ? FOR UPDATE`, [id]);
			if (!cur) throw httpErr(404, "Not found");
		}
		const finalCode = cur && cur.is_system ? cur.code : code;
		const [[dup]] = await conn.query(`SELECT id FROM ${T.u} WHERE code = ? AND id <> ?`, [finalCode, id || 0]);
		if (dup) throw httpErr(409, "catalog.units.e.code_dup", [{ field: "code", message: "catalog.units.e.code_dup" }]);
		const active = b.active === false || b.active === 0 || b.active === "0" ? 0 : 1;
		if (cur && !active && cur.code === DEFAULT_CODE) throw httpErr(409, "catalog.units.e.default_inactive");
		const sort = Number.isInteger(Number(b.sort)) ? Number(b.sort) : 0;
		if (id) await conn.query(`UPDATE ${T.u} SET code = ?, un_code = ?, decimals = ?, active = ?, sort = ?, date_edit = NOW() WHERE id = ?`, [finalCode, un || null, dp, active, sort, id]);
		else {
			const [r] = await conn.query(`INSERT INTO ${T.u} (code, un_code, decimals, is_system, active, sort, date_add, date_edit) VALUES (?, ?, ?, 0, ?, ?, NOW(), NOW())`, [finalCode, un || null, dp, active, sort]);
			id = r.insertId;
		}
		await conn.query(`DELETE FROM ${T.ul} WHERE id_unit = ?`, [id]);
		const nv = Object.entries(names).map(([l, n]) => [id, Number(l), n.name, n.symbol]);
		if (nv.length) await conn.query(`INSERT INTO ${T.ul} (id_unit, id_lang, name, symbol) VALUES ?`, [nv]);
		await conn.query(`DELETE FROM ${T.uc} WHERE id_unit = ?`, [id]);
		if (codes.length) await conn.query(`INSERT INTO ${T.uc} (id_unit, country, code, name) VALUES ?`, [codes.map((c) => [id, c.country, c.code, c.name])]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	invalidate();
	return { id };
}

/** Видалити: лише несистемну і ніде не використану */
async function remove(id) {
	await ready();
	const [[u]] = await pool.query(`SELECT id, is_system FROM ${T.u} WHERE id = ?`, [id]);
	if (!u) throw httpErr(404, "Not found");
	if (u.is_system) throw httpErr(409, "catalog.units.e.system");
	const use = await usage(id);
	if (use.products || use.alternatives || use.purchase_orders) throw httpErr(409, "catalog.units.e.in_use");
	await pool.query(`DELETE FROM ${T.u} WHERE id = ?`, [id]);
	invalidate();
	return { ok: true };
}

/* ═══ Одиниці товару ═══ */
const D = (v) => require("../../../helpers/money").D(v);

/** Перевірити альтернативні одиниці товару: [{ id_unit, factor, barcode, is_purchase, is_sale }] */
async function cleanAlternatives(idUnitBase, list) {
	const units = await all();
	const byId = new Map(units.map((u) => [u.id, u]));
	const out = [];
	const errors = [];
	for (const [i, a] of (Array.isArray(list) ? list.slice(0, MAX_ALT) : []).entries()) {
		const idUnit = Number(a.id_unit) || 0;
		if (!idUnit) continue;
		if (!byId.has(idUnit)) {
			errors.push({ field: `units.${i}.id_unit`, message: "catalog.units.e.not_found" });
			continue;
		}
		if (idUnit === Number(idUnitBase)) {
			errors.push({ field: `units.${i}.id_unit`, message: "catalog.units.e.alt_base" });
			continue;
		}
		if (out.some((x) => x.id_unit === idUnit)) {
			errors.push({ field: `units.${i}.id_unit`, message: "catalog.units.e.alt_dup" });
			continue;
		}
		const f = String(a.factor ?? "").replace(",", ".").trim();
		const money = require("../../../helpers/money");
		if (!money.isNumeric(f) || D(f).sign() <= 0 || Number(f) > 1e9) {
			errors.push({ field: `units.${i}.factor`, message: "catalog.units.e.factor" });
			continue;
		}
		const barcode = String(a.barcode || "").trim().slice(0, 64) || null;
		if (barcode && !/^[A-Za-z0-9._\-/]+$/.test(barcode)) {
			errors.push({ field: `units.${i}.barcode`, message: "catalog.units.e.barcode" });
			continue;
		}
		out.push({ id_unit: idUnit, factor: D(f).round(FACTOR_DP).toString(), barcode, is_purchase: a.is_purchase ? 1 : 0, is_sale: a.is_sale ? 1 : 0 });
	}
	if (out.filter((x) => x.is_purchase).length > 1) errors.push({ field: "units", message: "catalog.units.e.purchase_one" });
	return { items: out, errors };
}

/** Записати альтернативні одиниці товару (повна заміна) у транзакції conn; штрихкод упаковки не має збігатися з іншими кодами */
async function saveAlternatives(conn, idProduct, items) {
	for (const a of items) {
		if (!a.barcode) continue;
		const [[clash]] = await conn.query(
			`SELECT 'alt' AS k FROM ${T.alt} WHERE barcode = ? AND id_product <> ?
			 UNION ALL SELECT 'p' FROM ${T.p} WHERE deleted_at IS NULL AND id <> ? AND (ean = ? OR upc = ? OR jan = ? OR sku = ?)
			 UNION ALL SELECT 'v' FROM \`${P}products_variants\` WHERE id_product <> ? AND (ean = ? OR upc = ? OR jan = ? OR sku = ?) LIMIT 1`,
			[a.barcode, idProduct, idProduct, a.barcode, a.barcode, a.barcode, a.barcode, idProduct, a.barcode, a.barcode, a.barcode, a.barcode]
		);
		if (clash) throw httpErr(409, "Validation failed", [{ field: "units", message: "catalog.units.e.barcode_dup", vars: { code: a.barcode } }]);
	}
	await conn.query(`DELETE FROM ${T.alt} WHERE id_product = ?`, [idProduct]);
	if (items.length) await conn.query(`INSERT INTO ${T.alt} (id_product, id_unit, factor, barcode, is_purchase, is_sale) VALUES ?`, [items.map((a) => [idProduct, a.id_unit, a.factor, a.barcode, a.is_purchase, a.is_sale])]);
}

/** Одиниці товарів: Map id_product → { base: { id, code, name, symbol, decimals }, alt: [{ id_unit, factor, … }] } */
async function forProducts(ids, idLang) {
	const out = new Map();
	const list = [...new Set((ids || []).map(Number).filter(Boolean))];
	if (!list.length) return out;
	const units = await all();
	const byId = new Map(units.map((u) => [u.id, u]));
	const def = await defaultId();
	const [ps] = await pool.query(`SELECT id, id_unit FROM ${T.p} WHERE id IN (?)`, [list]);
	const [alts] = await pool.query(`SELECT id_product, id_unit, factor, barcode, is_purchase, is_sale FROM ${T.alt} WHERE id_product IN (?) ORDER BY factor`, [list]);
	const info = (id) => {
		const u = byId.get(Number(id));
		return u ? { id: u.id, code: u.code, decimals: u.decimals, ...label(u, idLang) } : null;
	};
	for (const p of ps)
		out.set(Number(p.id), {
			base: info(p.id_unit || def),
			alt: alts.filter((a) => Number(a.id_product) === Number(p.id)).map((a) => ({ ...info(a.id_unit), id_unit: Number(a.id_unit), factor: String(a.factor), barcode: a.barcode || "", is_purchase: !!a.is_purchase, is_sale: !!a.is_sale })),
		});
	return out;
}

/** Коефіцієнт одиниці товару: базова (або null) — 1; альтернативна — з товару; інакше помилка */
async function factorOf(idProduct, idUnit, conn = pool) {
	if (!Number(idUnit)) return "1";
	const [[p]] = await conn.query(`SELECT id_unit FROM ${T.p} WHERE id = ?`, [idProduct]);
	const base = p && p.id_unit ? Number(p.id_unit) : await defaultId();
	if (Number(idUnit) === Number(base)) return "1";
	const [[a]] = await conn.query(`SELECT factor FROM ${T.alt} WHERE id_product = ? AND id_unit = ?`, [idProduct, Number(idUnit)]);
	if (!a) throw httpErr(400, "Validation failed", [{ field: "id_unit", message: "catalog.units.e.not_product_unit" }]);
	return String(a.factor);
}

/**
 * Базові одиниці товарів для документів країни: Map id_product → { code, name, symbol, national_code, national_name }.
 * Національний код — з products_units_codes країни; без нього — порожній.
 */
async function nationalFor(ids, country, idLang) {
	const out = new Map();
	const list = [...new Set((ids || []).map(Number).filter(Boolean))];
	if (!list.length) return out;
	const units = await all();
	const byId = new Map(units.map((u) => [u.id, u]));
	const def = await defaultId();
	const [ps] = await pool.query(`SELECT id, id_unit FROM ${T.p} WHERE id IN (?)`, [list]);
	const c = String(country || "").toUpperCase();
	for (const p of ps) {
		const u = byId.get(Number(p.id_unit || def));
		if (!u) continue;
		const nc = u.codes.find((x) => x.country === c);
		out.set(Number(p.id), { id: u.id, code: u.code, ...label(u, idLang), national_code: nc ? nc.code : "", national_name: nc ? nc.name || "" : "" });
	}
	return out;
}
/** Одиниця за кодом довідника з національним кодом країни (для рядків без товару: доставка, аванс) */
async function byCode(code, country, idLang) {
	const u = (await all()).find((x) => x.code === code);
	if (!u) return null;
	const nc = u.codes.find((x) => x.country === String(country || "").toUpperCase());
	return { id: u.id, code: u.code, ...label(u, idLang), national_code: nc ? nc.code : "", national_name: nc ? nc.name || "" : "" };
}

/**
 * Пакет країни задає національні коди системних одиниць, якщо їх ще немає: { unit_code: { code, name } }.
 * Наявні коди користувача не змінюються.
 */
async function ensureNationalCodes(country, map) {
	await ready();
	const c = String(country || "").toUpperCase();
	for (const [unitCode, v] of Object.entries(map || {})) {
		const [[u]] = await pool.query(`SELECT id FROM ${T.u} WHERE code = ?`, [unitCode]);
		if (!u) continue;
		await pool.query(`INSERT IGNORE INTO ${T.uc} (id_unit, country, code, name) VALUES (?, ?, ?, ?)`, [u.id, c, String(v.code), v.name || null]);
	}
	invalidate();
}

module.exports = {
	SYSTEM, DEFAULT_CODE, FACTOR_DP,
	ready, all, options, label, defaultId, usage, save, remove, invalidate,
	registerNationalClassifier, nationalCountries, nationalSearch, ensureNationalCodes,
	cleanAlternatives, saveAlternatives, forProducts, factorOf, nationalFor, byCode,
};
