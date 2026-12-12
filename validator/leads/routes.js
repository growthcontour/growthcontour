"use strict";
/**
 * Схеми маршрутів роботи з лідами (routes/leads/work.js): активності, файли, конвертація, канбан, дублі, створення, імпорт.
 */
const { F, R, params } = require("../core");

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	idAid: { params: params("id aid") },
	idFid: { params: params("id fid") },
	iid: { params: params("iid") },
	filePage: { params: params("id fid"), query: F("download:str1") },
	activityAdd: R("id", "type:str20 direction:txt20 status:txt20 subject:txt255 body:txt20000 duration_min:uint? scheduled_at:dt"),
	activityStatus: R("id aid", "status:str20", ["status"]),
	upload: { params: params("id") },
	convert: {
		params: { type: "object", properties: { id: { type: "integer", minimum: 1 }, target: { type: "string", enum: ["client", "deal", "order"] } }, required: ["id", "target"] },
		body: F("id_integration:id? note:txt5000", [], { items: { type: "array", maxItems: 200, items: { type: "object", maxProperties: 30 } } }),
	},
	kanbanPage: { query: F("pipeline:uint?") },
	kanban: { body: F("pipeline:uint?") },
	column: { body: F("pipeline:uint? stage:uint? offset:uint") },
	bulk: { body: F("action:str64 ids:ids", ["action"]) },
	mergePreview: R("id", "other:id", ["other"]),
	merge: R("id", "other:id date_edit:txt40 pick:obj?", ["other"]),
	newPage: { query: F("pipeline:uint?") },
	create: {
		body: F(
			"title:txt255 value:any website:txt500 note:txt20000 expected_close_date:date id_manager:id? id_pipeline:id? id_priority:id? id_qualification:id? id_source:id? id_stage:id? id_status:id? id_temperature:id? tags:arr contact:obj? custom_fields:obj? utm:obj?"
		),
	},
	similar: { body: F("email:txt254 phone:txt64") },
	importStart: { params: params("iid"), body: F("mapping:obj? options:obj?") },
};
