"use strict";

const pool = require("../../../config/database/connection_pool");
const P = require("../../../config/config").get("configDatabase").prefix;

/** Таблиці модуля: <prefix>modules_liqpay_* */
const T = {
	accounts: `${P}modules_liqpay_accounts`,
	payments: `${P}modules_liqpay_payments`,
	events: `${P}modules_liqpay_events`,
	refunds: `${P}modules_liqpay_refunds`,
};

/** Помилка з HTTP-статусом. message — ключ перекладу (modules.liqpay.e.*) */
function httpErr(status, message, vars) {
	const e = new Error(message);
	e.status = status;
	if (vars) e.vars = vars;
	return e;
}

const str = (v, n) => (v === null || v === undefined ? null : String(v).trim().slice(0, n) || null);
const json = (v, d) => {
	if (v && typeof v === "object" && !Buffer.isBuffer(v)) return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch (e) {
		return d;
	}
};

/** Суми — у копійках (ціле), без похибки плаваючої коми */
const toMinor = (v) => Math.round((Number(v) || 0) * 100);
const fromMinor = (v) => Math.round(Number(v) || 0) / 100;

/** Валюти, які приймає LiqPay */
const CURRENCIES = ["UAH", "USD", "EUR"];

/**
 * Стани платежу в системі (статуси LiqPay зводяться до них — див. api.state()):
 * created — посилання створено; processing — оплата в процесі; hold — кошти заблоковано; success — сплачено;
 * failure — помилка оплати; reversed — кошти повернено повністю; expired — посилання не оплачене й прострочене.
 */
const STATES = ["created", "processing", "hold", "success", "failure", "reversed", "expired"];
const OPEN_STATES = ["created", "processing", "hold"];

let ready = false;

/** Таблиці створюються самі при увімкненні модуля */
async function ensureSchema() {
	if (ready) return;
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.accounts} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  name VARCHAR(128) NOT NULL,
	  public_key VARCHAR(64) NOT NULL,
	  private_cipher VARBINARY(512) NULL,
	  private_iv VARBINARY(16) NULL,
	  private_tag VARBINARY(16) NULL,
	  private_last4 CHAR(4) NULL,
	  sandbox TINYINT(1) NOT NULL DEFAULT 0,
	  status TINYINT(1) NOT NULL DEFAULT 1,
	  is_default TINYINT(1) NOT NULL DEFAULT 0,
	  settings JSON NULL COMMENT 'тип оплати, термін дії, статуси замовлення, призначення платежу',
	  integrations JSON NULL COMMENT 'id інтеграцій (магазинів), для яких акаунт за замовчуванням',
	  date_add DATETIME NOT NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.payments} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_order INT UNSIGNED NOT NULL,
	  id_account INT UNSIGNED NOT NULL,
	  order_id VARCHAR(64) NOT NULL COMMENT 'order_id у LiqPay (унікальний на посилання)',
	  payment_id VARCHAR(64) NULL COMMENT 'payment_id LiqPay після оплати',
	  page_url VARCHAR(4096) NOT NULL,
	  amount INT UNSIGNED NOT NULL COMMENT 'копійки',
	  final_amount INT UNSIGNED NULL COMMENT 'копійки, фактично списано',
	  currency CHAR(3) NOT NULL,
	  action ENUM('pay','hold') NOT NULL DEFAULT 'pay',
	  status VARCHAR(16) NOT NULL DEFAULT 'created',
	  liqpay_status VARCHAR(32) NULL COMMENT 'сирий статус LiqPay',
	  sandbox TINYINT(1) NOT NULL DEFAULT 0,
	  failure_reason VARCHAR(512) NULL,
	  payment_info JSON NULL COMMENT 'картка, банк, спосіб оплати',
	  fee INT UNSIGNED NULL COMMENT 'комісія еквайрингу, копійки',
	  expires_at DATETIME NULL,
	  paid_at DATETIME NULL,
	  id_user INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_order_id (order_id),
	  KEY idx_order (id_order),
	  KEY idx_open (status, date_add)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.events} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_payment INT UNSIGNED NULL,
	  id_order INT UNSIGNED NULL,
	  type VARCHAR(32) NOT NULL COMMENT 'created, copied, callback, reconcile, completed, refund, error',
	  status VARCHAR(16) NULL,
	  payload JSON NULL,
	  id_user INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  KEY idx_payment (id_payment, id),
	  KEY idx_order (id_order, id)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.refunds} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_payment INT UNSIGNED NOT NULL,
	  id_order INT UNSIGNED NOT NULL,
	  id_refund INT UNSIGNED NULL COMMENT 'orders_refunds.id; NULL — скасування холду',
	  number VARCHAR(64) NOT NULL,
	  amount INT UNSIGNED NOT NULL COMMENT 'копійки',
	  status VARCHAR(16) NOT NULL DEFAULT 'success' COMMENT 'processing, success, failure',
	  id_user INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  KEY idx_payment (id_payment),
	  KEY idx_order (id_order)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	ready = true;
}

module.exports = { pool, P, T, httpErr, str, json, toMinor, fromMinor, CURRENCIES, STATES, OPEN_STATES, ensureSchema };
