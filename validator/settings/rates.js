"use strict";
/**
 * Схеми маршрутів "Налаштування → Курси валют" (routes/settings/rates.js).
 * Курс і сума — рядки (точна десяткова арифметика, helpers/money); формат перевіряє controllers/finance/rates.js.
 */
const { F } = require("../core");

const decimal = { type: ["string", "number"], maxLength: 40 };
const item = F("currency:str3 units:uint", ["currency", "rate"], { rate: decimal });

module.exports = {
	empty: { body: F("") },
	byId: { body: F("id:id", ["id"]) },
	type: { body: F("id:id? code:str32 name:str128 provider:str32 base_currency:str3 active:bool sort_order:uint note:txt500", ["code", "name", "provider", "base_currency"]) },
	history: { body: F("id_rate_type:id? currency:txt3 from:date to:date page:uint limit:uint") },
	save: { body: F("id_rate_type:id rate_date:date", ["id_rate_type", "rate_date", "items"], { items: { type: "array", minItems: 1, maxItems: 300, items: item } }) },
	convert: { body: F("id_rate_type:id? from:str3 to:str3 date:date", ["amount", "from", "to"], { amount: decimal }) },
};
