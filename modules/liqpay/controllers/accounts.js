"use strict";

/**
 * Акаунти LiqPay: кілька пар ключів (кілька ФОП / магазинів).
 * Приватний ключ зберігається зашифрованим (AES-256-GCM, helpers/crypto) і назовні не віддається.
 */
const { pool, T, httpErr, str, json } = require("./common");
const cryptoHelper = require("../../../helpers/crypto");
const api = require("./api");

const ACTIONS = ["pay", "hold"];
const LANGS = ["uk", "en"];

const DEFAULTS = {
	action: "pay", // pay — одразу списання; hold — блокування коштів, списання після підтвердження
	validity_hours: 24, // скільки діє посилання
	description: "", // призначення платежу; {order} — номер замовлення
	language: "uk", // мова сторінки оплати
	status_paid: null, // статус замовлення після оплати
	status_hold: null, // статус після блокування коштів
	status_refunded: null, // статус після повного повернення коштів
	result_url: "", // куди повернути клієнта після оплати
};

function settingsOf(raw) {
	return { ...DEFAULTS, ...(json(raw, {}) || {}) };
}

function publicRow(r) {
	return {
		id: Number(r.id),
		name: r.name,
		public_key: r.public_key,
		private_key: r.private_last4 ? "••••" + r.private_last4 : "",
		sandbox: Number(r.sandbox),
		status: Number(r.status),
		is_default: Number(r.is_default),
		settings: settingsOf(r.settings),
		integrations: (json(r.integrations, []) || []).map(Number),
	};
}

function privateOf(r) {
	const k = cryptoHelper.decrypt(r.private_cipher, r.private_iv, r.private_tag);
	if (!k) throw httpErr(409, "modules.liqpay.e.key_broken");
	return k;
}

async function list() {
	const [rows] = await pool.query(`SELECT * FROM ${T.accounts} ORDER BY is_default DESC, name`);
	return rows.map(publicRow);
}

/** Акаунт із розшифрованим приватним ключем — лише для серверного коду */
async function withKey(id) {
	const [[r]] = await pool.query(`SELECT * FROM ${T.accounts} WHERE id = ?`, [id]);
	if (!r) throw httpErr(404, "modules.liqpay.e.account_not_found");
	return { ...publicRow(r), private_key: privateOf(r) };
}

/** Акаунт для магазину: прив'язаний до інтеграції → за замовчуванням → перший активний */
async function forIntegration(idIntegration) {
	const [rows] = await pool.query(`SELECT * FROM ${T.accounts} WHERE status = 1 ORDER BY is_default DESC, id`);
	const own = rows.find((r) => (json(r.integrations, []) || []).map(Number).includes(Number(idIntegration)));
	const r = own || rows[0];
	return r ? { ...publicRow(r), private_key: privateOf(r) } : null;
}

const statusId = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

function cleanSettings(s) {
	s = s && typeof s === "object" ? s : {};
	const hours = Math.round(Number(s.validity_hours));
	return {
		action: ACTIONS.includes(s.action) ? s.action : DEFAULTS.action,
		validity_hours: Number.isFinite(hours) ? Math.min(24 * 30, Math.max(1, hours)) : DEFAULTS.validity_hours,
		description: str(s.description, 280),
		language: LANGS.includes(s.language) ? s.language : DEFAULTS.language,
		status_paid: statusId(s.status_paid),
		status_hold: statusId(s.status_hold),
		status_refunded: statusId(s.status_refunded),
		result_url: /^https:\/\/[^\s]+$/i.test(String(s.result_url || "").trim()) ? String(s.result_url).trim().slice(0, 500) : "",
	};
}

async function save(id, b) {
	const name = str(b.name, 128);
	if (!name) throw httpErr(400, "modules.liqpay.e.name_required");
	const publicKey = str(b.public_key, 64);
	if (!publicKey) throw httpErr(400, "modules.liqpay.e.public_required");
	const privateKey = str(b.private_key, 128);
	// Новий акаунт — приватний ключ обов'язковий; наявний — порожнє поле означає "не змінювати"
	if (!id && !privateKey) throw httpErr(400, "modules.liqpay.e.private_required");
	const clean = cleanSettings(b.settings);
	if (!clean.description) throw httpErr(400, "modules.liqpay.e.description_required");
	if (String((b.settings || {}).result_url || "").trim() && !clean.result_url) throw httpErr(400, "modules.liqpay.e.result_url");

	// Ключі перевіряємо запитом до LiqPay: неправильна пара не збережеться
	let key = privateKey;
	if (!key && id) key = (await withKey(id)).private_key;
	await api.check({ public_key: publicKey, private_key: key });

	const settings = JSON.stringify(clean);
	const integrations = JSON.stringify([...new Set((Array.isArray(b.integrations) ? b.integrations : []).map(Number).filter((n) => n > 0))]);
	const status = b.status ? 1 : 0;
	const isDefault = b.is_default ? 1 : 0;
	const sandbox = /^sandbox_/i.test(publicKey) ? 1 : 0;

	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		if (isDefault) await conn.query(`UPDATE ${T.accounts} SET is_default = 0`);
		if (id) {
			const [[cur]] = await conn.query(`SELECT id FROM ${T.accounts} WHERE id = ? FOR UPDATE`, [id]);
			if (!cur) throw httpErr(404, "modules.liqpay.e.account_not_found");
			await conn.query(`UPDATE ${T.accounts} SET name = ?, public_key = ?, sandbox = ?, status = ?, is_default = ?, settings = ?, integrations = ?, date_edit = NOW() WHERE id = ?`, [
				name,
				publicKey,
				sandbox,
				status,
				isDefault,
				settings,
				integrations,
				id,
			]);
			if (privateKey) {
				const enc = cryptoHelper.encrypt(privateKey);
				await conn.query(`UPDATE ${T.accounts} SET private_cipher = ?, private_iv = ?, private_tag = ?, private_last4 = ? WHERE id = ?`, [enc.cipher, enc.iv, enc.tag, cryptoHelper.last4(privateKey), id]);
			}
		} else {
			const enc = cryptoHelper.encrypt(privateKey);
			const [r] = await conn.query(
				`INSERT INTO ${T.accounts} (name, public_key, private_cipher, private_iv, private_tag, private_last4, sandbox, status, is_default, settings, integrations, date_add, date_edit)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
				[name, publicKey, enc.cipher, enc.iv, enc.tag, cryptoHelper.last4(privateKey), sandbox, status, isDefault, settings, integrations]
			);
			id = r.insertId;
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	const [[row]] = await pool.query(`SELECT * FROM ${T.accounts} WHERE id = ?`, [id]);
	return publicRow(row);
}

async function remove(id) {
	const [[used]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.payments} WHERE id_account = ?`, [id]);
	// Є платежі — лише вимикаємо, щоб callback і історія працювали далі
	if (Number(used.n)) {
		await pool.query(`UPDATE ${T.accounts} SET status = 0, is_default = 0, date_edit = NOW() WHERE id = ?`, [id]);
		return { disabled: true };
	}
	await pool.query(`DELETE FROM ${T.accounts} WHERE id = ?`, [id]);
	return { deleted: true };
}

module.exports = { ACTIONS, settingsOf, list, withKey, forIntegration, save, remove };
