"use strict";

/**
 * Персональні дані клієнта (GDPR / закони про захист даних): експорт усього, що система зберігає про клієнта,
 * і знеособлення на вимогу ("право бути забутим").
 *
 * Експорт — один JSON: картка, контакти, адреси, ідентифікатори, власні поля, замовлення з товарами, ліди,
 * діалоги з повідомленнями, оцінки, покинуті кошики, історія змін.
 * Знеособлення — в одній транзакції: персональні дані стираються, бізнес-записи (замовлення, суми, статуси) лишаються
 * для обліку й звітів, але без імені, телефону, email, адреси, IP і текстів листування; картка — "Видалений клієнт #id" в архіві.
 * Файли вкладень діалогів не видаляються (лише посилання з повідомлень) — їх прибирає очищення сховища.
 * Таблиця чи колонка, якої немає в цій установці, пропускається.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const t = (name) => `\`${P}${name}\``;
const SKIP = new Set(["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"]);

/** Запит, якому дозволено не знайти таблицю / колонку (різні версії установки) */
async function q(conn, sql, params) {
	try {
		return (await conn.query(sql, params))[0];
	} catch (e) {
		if (SKIP.has(e.code)) return [];
		throw e;
	}
}

const httpErr = (status, message) => Object.assign(new Error(message), { status });

async function exportData(id) {
	const [[client]] = await pool.query(`SELECT * FROM ${t("clients")} WHERE id = ?`, [id]);
	if (!client) throw httpErr(404, "clients.privacy.e.not_found");
	const by = (table, col = "id_client") => q(pool, `SELECT * FROM ${t(table)} WHERE ${col} = ?`, [id]);
	const orders = await q(pool, `SELECT * FROM ${t("orders")} WHERE id_client = ? OR id_client_recipient = ? OR id_client_org = ?`, [id, id, id]);
	const items = orders.length ? await q(pool, `SELECT * FROM ${t("orders_items")} WHERE id_order IN (?)`, [orders.map((o) => o.id)]) : [];
	const contacts = await by("contact_center_contacts");
	const conversations = contacts.length ? await q(pool, `SELECT * FROM ${t("contact_center_conversations")} WHERE id_contact IN (?)`, [contacts.map((c) => c.id)]) : [];
	const messages = conversations.length ? await q(pool, `SELECT id, id_conversation, direction, type, subtype, text, status, date_add FROM ${t("contact_center_messages")} WHERE id_conversation IN (?) ORDER BY id`, [conversations.map((c) => c.id)]) : [];
	const ratings = conversations.length ? await q(pool, `SELECT * FROM ${t("contact_center_ratings")} WHERE id_conversation IN (?)`, [conversations.map((c) => c.id)]) : [];
	// IP у двійковому вигляді — текстом
	const clean = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Buffer.isBuffer(v) ? null : v])));
	return {
		exported_at: new Date().toISOString(),
		client: clean([client])[0],
		contact_points: await by("clients_contact_points"),
		addresses: await by("clients_addresses"),
		identifiers: await by("clients_identifiers"),
		external_ids: await by("clients_external_ids"),
		custom_fields: await require("../fields/fields").codesOf("client", id),
		orders: clean(orders).map((o) => ({ ...o, items: items.filter((i) => i.id_order === o.id) })),
		leads: await by("leads"),
		chat_contacts: contacts,
		conversations: conversations.map((c) => ({ ...c, url_token: undefined, messages: messages.filter((m) => m.id_conversation === c.id) })),
		ratings,
		abandoned_carts: clean(await by("orders_abandoned_cart")),
		history: await by("clients_history"),
	};
}

/** Знеособлення клієнта id; idUser — хто виконав (журнал дій) */
async function erase(id, idUser) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[client]] = await conn.query(`SELECT id FROM ${t("clients")} WHERE id = ? FOR UPDATE`, [id]);
		if (!client) throw httpErr(404, "clients.privacy.e.not_found");
		const name = "Deleted client #" + id;

		await q(conn, `UPDATE ${t("clients")} SET display_name = ?, note = NULL, source_ref = NULL, status = 'archived', date_edit = NOW() WHERE id = ?`, [name, id]);
		for (const table of ["clients_contact_points", "clients_addresses", "clients_identifiers", "clients_external_ids", "clients_history"]) {
			await q(conn, `DELETE FROM ${t(table)} WHERE id_client = ?`, [id]);
		}
		await q(conn, `DELETE FROM ${t("clients_duplicate_candidates")} WHERE id_client_a = ? OR id_client_b = ?`, [id, id]);
		// Таблиця особи / організації (ПІБ, дата народження…), якщо є
		for (const table of ["clients_persons", "clients_person", "clients_organizations"]) await q(conn, `DELETE FROM ${t(table)} WHERE id_client = ?`, [id]);

		// Замовлення: суми й статуси лишаються, особисте — ні
		await q(conn, `UPDATE ${t("orders")} SET client = JSON_OBJECT('anonymized', true), ip = NULL, user_agent = NULL, gift_message = NULL WHERE id_client = ? OR id_client_recipient = ?`, [id, id]);
		await q(conn, `UPDATE ${t("orders_addresses")} a JOIN ${t("orders")} o ON o.id = a.id_order SET a.firstname = NULL, a.lastname = NULL, a.phone = NULL, a.email = NULL, a.address1 = NULL, a.address2 = NULL, a.company = NULL WHERE o.id_client = ?`, [id]);

		// Ліди
		await q(conn, `UPDATE ${t("leads")} SET title = ?, contact_info = JSON_OBJECT(), utm = NULL, fingerprint = NULL, website = NULL, note = NULL WHERE id_client = ?`, [name, id]);

		// Контакт-центр: контакти й тексти листування
		const contacts = await q(conn, `SELECT id FROM ${t("contact_center_contacts")} WHERE id_client = ?`, [id]);
		if (contacts.length) {
			const ids = contacts.map((c) => c.id);
			await q(conn, `UPDATE ${t("contact_center_contacts")} SET name = NULL, first_name = NULL, last_name = NULL, username = NULL, avatar = NULL, phone = NULL, email = NULL, attributes = NULL WHERE id IN (?)`, [ids]);
			const convs = await q(conn, `SELECT id FROM ${t("contact_center_conversations")} WHERE id_contact IN (?)`, [ids]);
			if (convs.length) {
				const cids = convs.map((c) => c.id);
				await q(conn, `UPDATE ${t("contact_center_messages")} SET text = NULL, attributes = NULL WHERE id_conversation IN (?)`, [cids]);
				await q(conn, `DELETE FROM ${t("contact_center_attachments")} WHERE id_message IN (SELECT id FROM ${t("contact_center_messages")} WHERE id_conversation IN (?))`, [cids]);
				await q(conn, `UPDATE ${t("contact_center_conversations")} SET last_message_text = NULL WHERE id IN (?)`, [cids]);
			}
		}

		// Покинуті кошики
		await q(conn, `UPDATE ${t("orders_abandoned_cart")} SET email = NULL, ip = NULL, user_agent = NULL, cart = JSON_REMOVE(cart, '$.customer') WHERE id_client = ?`, [id]);

		await conn.commit();
		// Додаткові поля разом з файлами
		await require("../fields/fields").purge("client", id);
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	// Запис у журналі дій — без персональних даних
	const history = require("./history");
	await history.write(pool, history.ctxSystem("system", "privacy", idUser), [{ id_client: id, action: "anonymize", entity: "client", id_entity: id }]).catch(() => {});
}

module.exports = { exportData, erase };