"use strict";

/**
 * HTML документа → PDF через Chromium (puppeteer-core).
 *
 * Chromium ставиться на сервер окремо (apt install chromium або google-chrome-stable), шлях — PDF_CHROME_PATH у .env;
 * якщо порожньо, шукається в типових місцях. Без Chromium PDF недоступний (available() === false), а друк і
 * "Зберегти як PDF" у браузері працюють як завжди.
 *
 * Безпека: JavaScript у сторінці вимкнено, мережеві запити заборонені (дозволені лише data: — логотип, печатка).
 * Один браузер на процес, не більше PDF_CONCURRENCY сторінок одночасно; браузер закривається після простою.
 */
const fs = require("fs");
const logging = require("../../logging/logging");
const formats = require("./formats");

const CANDIDATES = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/snap/bin/chromium"];
const TIMEOUT_MS = 30000;
const IDLE_MS = 5 * 60 * 1000;
const CONCURRENCY = Math.max(1, Math.min(4, parseInt(process.env.PDF_CONCURRENCY, 10) || 2));

let puppeteer;
let executable;
let browserPromise = null;
let idleTimer = null;
let active = 0;
const queue = [];

function resolve() {
	if (executable !== undefined) return executable;
	try {
		puppeteer = require("puppeteer-core");
	} catch {
		logging.warn({ module: "documents" }, "puppeteer-core is not installed — PDF documents are off (npm install)");
		return (executable = null);
	}
	const env = String(process.env.PDF_CHROME_PATH || "").trim();
	const list = env ? [env] : CANDIDATES;
	executable = list.find((p) => {
		try {
			fs.accessSync(p, fs.constants.X_OK);
			return true;
		} catch {
			return false;
		}
	}) || null;
	if (!executable) logging.warn({ module: "documents" }, "Chromium not found (PDF_CHROME_PATH) — PDF documents are off");
	return executable;
}

/** PDF можна створювати */
function available() {
	return !!resolve();
}

function browser() {
	if (!browserPromise) {
		browserPromise = puppeteer
			.launch({
				executablePath: executable,
				headless: true,
				args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--no-first-run", "--no-zygote"],
			})
			.then((b) => {
				b.on("disconnected", () => {
					browserPromise = null;
				});
				return b;
			})
			.catch((e) => {
				browserPromise = null;
				throw e;
			});
	}
	return browserPromise;
}

function touchIdle() {
	clearTimeout(idleTimer);
	idleTimer = setTimeout(async () => {
		if (active || !browserPromise) return;
		const b = await browserPromise.catch(() => null);
		browserPromise = null;
		if (b) b.close().catch(() => {});
	}, IDLE_MS);
	if (idleTimer.unref) idleTimer.unref();
}

async function slot() {
	if (active < CONCURRENCY) {
		active++;
		return;
	}
	await new Promise((r) => queue.push(r));
	active++;
}
function release() {
	active--;
	const next = queue.shift();
	if (next) next();
	touchIdle();
}

/** html — повна сторінка документа. Повертає Buffer з PDF (розмір і поля — з @page шаблону) */
async function fromHtml(html) {
	if (!available()) throw Object.assign(new Error("documents.e.pdf_off"), { status: 409 });
	await slot();
	let page;
	try {
		const b = await browser();
		page = await b.newPage();
		await page.setJavaScriptEnabled(false);
		await page.setRequestInterception(true);
		page.on("request", (r) => (r.url().startsWith("data:") || r.url() === "about:blank" ? r.continue() : r.abort()));
		await page.setContent(html, { waitUntil: "load", timeout: TIMEOUT_MS });
		// Рулон чекового принтера: довжина сторінки — за вмістом
		const roll = /^<!doctype html><html[^>]* data-roll="(\w+)"/.exec(html);
		if (roll) {
			const f = formats.of(roll[1]);
			const mm = 96 / 25.4;
			await page.emulateMediaType("print");
			await page.setViewport({ width: Math.floor((f.w - 2 * f.margin) * mm), height: 200 });
			const px = await page.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
			const m = `${f.margin}mm`;
			await page.addStyleTag({ content: `@page { size: ${f.w}mm ${Math.ceil(px / mm) + 2 * f.margin + 2}mm; margin: ${m}; }` });
		}
		const pdf = await page.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true, timeout: TIMEOUT_MS });
		return Buffer.from(pdf);
	} finally {
		if (page) await page.close().catch(() => {});
		release();
	}
}

async function shutdown() {
	clearTimeout(idleTimer);
	const b = browserPromise && (await browserPromise.catch(() => null));
	browserPromise = null;
	if (b) await b.close().catch(() => {});
}

module.exports = { available, fromHtml, shutdown };
