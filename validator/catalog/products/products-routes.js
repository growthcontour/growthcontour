"use strict";
/**
 * Схеми маршрутів товарів (routes/catalog/products/products.js).
 * Картку товару повністю перевіряють validateCore / validateParts / validateDescriptions у контролері,
 * тут — форма запиту і службові поля (версія, блокування редагування).
 */
const { F, R, params } = require("../../core");

const sortItem = { type: "object", properties: { field: { type: "string", maxLength: 64 }, dir: { type: "string", enum: ["asc", "desc"] } }, additionalProperties: false };
const LIST = F("search:str255 status:txt20 type:txt20 id_brand:uint? id_category:uint? channel:txt40 issue:txt40 quality:txt40 publish:txt20 stock:txt20 price_from:num? price_to:num? page:uint size:uint cf:arr");
LIST.properties.sort = { type: "array", maxItems: 5, items: sortItem };

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	list: { body: LIST },
	search: { body: F("search:str255 exclude:uint?") },
	barcode: { body: F("code:str64", ["code"]) },
	save: { body: { type: "object", maxProperties: 300 } },
	publishState: { params: params("id") },
	ids: { body: F("ids:ids", ["ids"]) },
	byStock: { body: F("min:uint? scope:txt20 withdraw:bool") },
	schedule: { body: F("ids:ids publish_at:dt unpublish_at:dt", ["ids"]) },
};
