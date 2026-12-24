"use strict";
/**
 * Схеми маршрутів "Облік → Закриття періоду" (routes/accounting/closing.js); зміст перевіряє controllers/accounting/closing.js.
 */
const { F } = require("../core");

module.exports = {
	ledger: { body: F("id_ledger:id", ["id_ledger"]) },
	period: { body: F("id_ledger:id period:str7", ["id_ledger", "period"]) },
	step: { body: F("id_ledger:id period:str7 code:txt16", ["id_ledger", "period"]) },
	details: { body: F("id_ledger:id period:str7 code:txt16", ["id_ledger", "period", "code"]) },
	id: { body: F("id:id", ["id"]) },
	settings: { body: F("id_organization:id account_fx_gain:str16 account_fx_loss:str16 account_result:str16 account_retained:str16 account_reserve:str16 account_reserve_expense:str16 account_stock_diff:str16", ["id_organization"]) },
	org: { body: F("id_organization:id", ["id_organization"]) },
};
