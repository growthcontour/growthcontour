const express = require("express");
const router = express.Router();

const authorizationControllers = require("../../../controllers/authorization/authorization");
const { validate } = require("../../../validator/core");
const vr = require("../../../validator/contact-center/channels");
const channelsControllers = require("../../../controllers/contact-center/channels/channels");

const isAuth = authorizationControllers.isAuthenticated;
const canView = authorizationControllers.checkPermission("contact_center.channels", "view");
const canAdd = authorizationControllers.checkPermission("contact_center.channels", "add");
const canEdit = authorizationControllers.checkPermission("contact_center.channels", "edit");
const canDelete = authorizationControllers.checkPermission("contact_center.channels", "delete");

// Сторінки
router.get("/contact-center/channels/", isAuth, canView, channelsControllers.page);
router.get("/contact-center/channels/:id/", isAuth, validate(vr.centerChannelsIdPage), canView, channelsControllers.edit);

// API
router.post("/api/contact-center/channels/list/", isAuth, validate(vr.centerChannelsList), canView, channelsControllers.list);
router.post("/api/contact-center/channels/create/", isAuth, validate(vr.centerChannelsCreate), canAdd, channelsControllers.create);
router.post("/api/contact-center/channels/:id/update/", isAuth, validate(vr.channelsIdUpdate), canEdit, channelsControllers.update);
router.post("/api/contact-center/channels/:id/refresh/", isAuth, validate(vr.channelsIdRefresh), canEdit, channelsControllers.refresh);
router.post("/api/contact-center/channels/:id/status/", isAuth, validate(vr.channelsIdStatus), canEdit, channelsControllers.status);
router.post("/api/contact-center/channels/:id/delete/", isAuth, validate(vr.channelsIdDelete), canDelete, channelsControllers.remove);
router.post("/api/contact-center/channels/:id/notify/test-telegram/", isAuth, validate(vr.notifyTestTelegram), canEdit, channelsControllers.notifyTestTelegram);

// Web Push (підписка привʼязана до менеджера, не до каналу)
router.post("/api/contact-center/push/vapid-key/", isAuth, validate(vr.pushVapidKey), canView, channelsControllers.pushVapidKey);
router.post("/api/contact-center/push/subscribe/", isAuth, validate(vr.centerPushSubscribe), canView, channelsControllers.pushSubscribe);
router.post("/api/contact-center/push/unsubscribe/", isAuth, validate(vr.centerPushUnsubscribe), canView, channelsControllers.pushUnsubscribe);

module.exports = router;