"use strict";
/**
 * Схеми маршрутів угод (routes/deals/deals.js) для validator/core.js.
 * Довідники (стадії, типи, користувачі) і права перевіряють обробники; тут — форма запиту.
 */
const { F, R, params } = require("../core");

const ITEM = "item_type:str20 id_product:id? id_variant:id? id_warehouse:id? id_ref:id? ref_type:txt40 sku:txt128 name:str500 description:txt5000 qty:num price:num price_currency:txt3 discount:num? discount_type:uint? cost_price:num? id_tax:id? tax_rate:num? tax_included:bool id_unit:id? billing_period:txt20 billing_cycles:uint? date_from:date date_to:date sort_order:int?";
const ACTIVITY = "id_activity_type:id? id_contact:id? id_company:id? id_outcome:id? subject:str255 description:txt10000 date_plan:dt duration_minutes:uint? location:txt255 location_url:txt1000 status:txt20 priority:txt20 is_private:bool reminder:bool reminder_minutes:uint? result:txt5000 next_step:txt2000";
const TASK = "title:str255 description:txt10000 id_user:id? date_start:dt date_due:dt priority:txt20 status:txt20 is_private:bool estimated_minutes:uint? actual_minutes:uint? progress:uint?";
const FIELD = "field_key:str64 field_type:str20 label:str255 hint:txt500 placeholder:txt255 icon:txt64 default_value:any options:any id_pipeline:id? is_required:bool is_unique:bool show_in_kanban:bool show_in_list:bool sort_order:int?";
const EVENT = "title:str255 description:txt10000 date_start:dt date_end:dt all_day:bool id_event_type:id? priority:txt20 status:txt20 visibility_type:txt20 reminder:bool reminder_minutes:uint? custom_user_ids:ids";

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	boardPage: { query: F("tab:str20") },
	board: { body: F("id_pipeline:id?") },
	forecast: { body: F("id_pipeline:id? months:uint") },
	client: R("id", "id_client:id?"),
	clientSearch: { body: F("q:txt100") },
	stage: R("id", "id_stage:id id_lost_reason:id? competitor_name:txt255 date_close_fact:date note:txt5000", ["id_stage"]),
	itemAdd: R("id", ITEM),
	itemEdit: R("id itemId", ITEM),
	item: { params: params("id itemId") },
	activityAdd: R("id", ACTIVITY),
	activityEdit: R("id actId", ACTIVITY),
	activity: { params: params("id actId") },
	taskAdd: R("id", TASK),
	taskEdit: R("id taskId", TASK),
	taskToggle: R("id taskId", "done:bool"),
	task: { params: params("id taskId") },
	file: { params: params("id fileId") },
	probability: R("id", "probability:uint", ["probability"]),
	fieldSave: R("id fieldId", "field_type:str20 value:any"),
	fieldOf: { params: params("id fieldId") },
	fieldAdd: { body: F(FIELD) },
	fieldEdit: R("fieldId", FIELD),
	fieldDelete: { params: params("fieldId") },
	events: R("id", "start:dt end:dt"),
	eventAdd: R("id", EVENT),
	eventEdit: R("id eventId", EVENT),
	event: { params: params("id eventId") },
	reschedule: R("id eventId", "date_start:dt date_end:dt", ["date_start"]),
};
