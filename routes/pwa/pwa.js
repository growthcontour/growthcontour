"use strict";

/**
 * PWA: маніфест застосунку й офлайн-сторінка (service worker — /sw-push.js, server.js).
 * Обидва публічні (без входу): маніфест читає браузер ще до входу, офлайн-сторінку service worker кешує при встановленні.
 */
const express = require("express");
const router = express.Router();

router.get("/manifest.webmanifest", (req, res) => {
	res.set("Content-Type", "application/manifest+json; charset=utf-8");
	res.set("Cache-Control", "public, max-age=3600");
	const icon = (size) => ({ src: `/assets/images/favicon/android-chrome-${size}x${size}.png`, sizes: `${size}x${size}`, type: "image/png", purpose: "any" });
	const shortcut = (key, url) => ({ name: req.__("pwa.shortcut." + key), url, icons: [icon(192)] });
	res.send(
		JSON.stringify({
			id: "/",
			name: req.__("pwa.name"),
			short_name: req.__("pwa.short_name"),
			description: req.__("pwa.description"),
			lang: req.__("lang_iso"),
			start_url: "/?source=pwa",
			scope: "/",
			display: "standalone",
			display_override: ["window-controls-overlay", "standalone"],
			orientation: "any",
			theme_color: "#0057B8",
			background_color: "#ffffff",
			icons: [icon(192), icon(512)],
			shortcuts: [shortcut("dialogs", "/contact-center/"), shortcut("orders", "/orders/"), shortcut("leads", "/leads/"), shortcut("dashboards", "/analytics/dashboards/")],
		})
	);
});

router.get("/offline/", (req, res) => {
	res.set("Cache-Control", "no-cache");
	res.render("pages/pwa/offline", { i18n: req });
});

module.exports = router;