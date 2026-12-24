"use strict";
/**
 * Схеми маршрутів "Каталог → Одиниці виміру" (routes/catalog/products/units.js); зміст перевіряє controllers/catalog/products/units.js.
 */
const { F } = require("../../core");

const code = F("country:txt2 code:txt16 name:txt255");
module.exports = {
	empty: { body: F("") },
	id: { body: F("id:id", ["id"]) },
	product: { body: F("id_product:id", ["id_product"]) },
	national: { body: F("country:str2 q:txt100", ["country"]) },
	save: { body: F("id:id? code:str16 un_code:txt8 decimals:uint active:bool sort:int names:obj", ["code"], { codes: { type: "array", maxItems: 50, items: code } }) },
};
