"use strict";
/** Схеми маршрутів "Облік → Нормативні зміни" (routes/accounting/regulatory.js); зміст перевіряє controllers/accounting/regulatory.js */
const { F } = require("../core");

module.exports = {
	list: { body: F("country:txt2 status:txt16 area:txt32 q:txt100") },
	byId: { body: F("id:id", ["id"]) },
	save: { body: F("id:id? version:uint? country:txt2 title:str255 source_name:txt255 source_url:txt500 date_published:date date_effective:date areas:strs params:txt10000 forms:txt5000 impact:txt10000 id_responsible:id?", ["title"]) },
	// published сюди не входить: для публікації є publish/
	status: { body: F("id:id comment:txt500", ["id", "status"], { status: { enum: ["new", "analysis", "development", "testing", "ready", "rejected"] } }) },
	publish: { body: F("id:id comment:txt500", ["id"]) },
	reviews: { body: F("country:txt2 q:txt100 state:txt8") },
	review: { body: F("ids:ids note:txt500", ["ids"]) },
	timeline: { body: F("country:txt2") },
};
