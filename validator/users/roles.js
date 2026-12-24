"use strict";

/** Схеми routes/users/roles.js */
const { F, R, params } = require("../core");

module.exports = {
	empty: { body: F("") },
	create: { body: F("code:str64", ["code"]) },
	apply: { params: params("id"), body: F("code:str64", ["code"]) },
	scopes: R("id", "accounts:ids warehouses:ids"),
};
