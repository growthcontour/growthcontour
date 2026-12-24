"use strict";
/**
 * Схеми маршрутів "Облік → Книги і періоди" (routes/accounting/periods.js); зміст перевіряє controllers/accounting/periods.js
 * і controllers/accounting/numbering.js.
 */
const { F } = require("../core");

module.exports = {
	empty: { body: F("") },
	org: { body: F("id_organization:id", ["id_organization"]) },
	byId: { body: F("id:id", ["id"]) },
	year: { body: F("id_organization:id year:uint", ["id_organization", "year"]) },
	status: { body: F("id:id status:str16", ["id", "status"]) },
	lock: { body: F("id_organization:id lock_date_users:date lock_date_all:date", ["id_organization"]) },
	personalLock: { body: F("id_organization:id scope:str16 id_scope:id lock_date:date note:txt500", ["id_organization", "scope", "id_scope"]) },
	ledger: { body: F("id:id? id_organization:id? code:str32 name:str255 id_chart:id? currency:str3 is_primary:bool active:bool note:txt500", ["name", "currency"]) },
	sequence: { body: F("id:id? id_organization:id? code:str48 name:str255 format:str64 reset:str8 active:bool next_value:txt10", ["name", "format"]) },
	check: { body: F("id_organization:id date:date", ["id_organization", "date"]) },
};
