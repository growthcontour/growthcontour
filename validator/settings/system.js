"use strict";
/**
 * Схеми маршрутів "Стан системи" (routes/settings/system/system.js): моніторинг, черги, помилки, журнали, продуктивність.
 */
const { F, params } = require("../core");

const recipients = { type: "array", maxItems: 100, items: { type: "object", maxProperties: 10 } };

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	recipients: { body: F("", [], { recipients }) },
	queue: { body: F("key:str64 status:txt20 page:uint size:uint") },
	queueRetry: { body: F("key:str64 ids:strs", ["key"]) },
	errors: { body: F("q:str255 level:txt20 module:txt64 status:txt20 sort:txt20 page:uint size:uint") },
	errorsSet: { body: F("ids:ids status:str20", ["ids", "status"]) },
	errorsPurge: { body: F("days:uint", ["days"]) },
	ids: { body: F("ids:ids", ["ids"]) },
	logs: { body: F("file:str128 q:str255 level:txt20 module:txt64 req_id:txt64 from:dt to:dt page:uint size:uint", ["file"]) },
	logFile: { query: F("file:str128", ["file"]) },
	logClear: { body: F("file:str128", ["file"]) },
	route: { body: F("key:str500", ["key"]) },
	sql: { body: F("sql:str20000", ["sql"]) },
	slow: { body: F("day:date kind:txt20 min_ms:uint? q:str255 page:uint size:uint") },
	trace: { body: F("req_id:str64", ["req_id"]) },
	security: { body: F("event:txt64 level:txt10 id_user:uint? ip:txt45 q:txt255 from:date to:date page:uint size:uint") },
};
