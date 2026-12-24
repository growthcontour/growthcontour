<div align="center">
<a href="https://u24.gov.ua/" target="_blank">
  <img src="https://skyneuron.com/united24.svg" alt="UNITED24"/>
</a>
<hr>
<img src="assets/images/logo/logo.png" alt="Growth Contour logo"/>

**An open-source, modular, real-time sales & customer engagement platform — a complete pipeline core plus much, much more.**

Built with Node.js · Express 5 · MySQL · Redis · Socket.IO

[![Node.js](https://img.shields.io/badge/Node.js-≥20.12-339933?style=flat-square&logo=node.js&logoColor=white)](#-requirements)
[![Express 5](https://img.shields.io/badge/Express-5.2-000000?style=flat-square&logo=express&logoColor=white)](#-tech-stack)
[![MySQL 8](https://img.shields.io/badge/MySQL-8.x-4479A1?style=flat-square&logo=mysql&logoColor=white)](#-requirements)
[![Redis + BullMQ](https://img.shields.io/badge/Redis%20%2B%20BullMQ-queues-DC382D?style=flat-square&logo=redis&logoColor=white)](#-background-jobs--cron-tasks)
[![Socket.IO](https://img.shields.io/badge/Socket.IO-realtime-010101?style=flat-square&logo=socketdotio&logoColor=white)](#-real-time-engine-socketio)
[![Languages](https://img.shields.io/badge/UI%20locales-12-blueviolet?style=flat-square)](#-internationalization)
[![Dependencies](https://img.shields.io/badge/dependencies-45-informational?style=flat-square)](package.json)
[![code style: commonjs](https://img.shields.io/badge/code_style-CommonJS-lightgrey?style=flat-square)](#-development-guide)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](LICENSE)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square)](#-contributing)

</div>

---

## 📖 Table of Contents

- [At a Glance](#-at-a-glance)
- [Overview](#-overview)
- [Why Growth Contour?](#-why-growth-contour)
- [Key Features](#-key-features)
- [Tech Stack](#-tech-stack)
- [Architecture](#-architecture)
- [Core Internals](#-core-internals)
- [Project Structure](#-project-structure)
- [Modules](#-modules-plugin-system)
- [Requirements](#-requirements)
- [Installation & Quick Start](#-installation--quick-start)
- [Configuration (.env reference)](#-configuration-env-reference)
- [Database](#-database)
- [API Surface Overview](#-api-surface-overview)
- [Shop Integrations](#-shop-integrations)
- [Real-Time Engine (Socket.IO)](#-real-time-engine-socketio)
- [Background Jobs & Cron Tasks](#-background-jobs--cron-tasks)
- [Security Model](#-security-model)
- [Internationalization](#-internationalization)
- [Deployment](#-deployment)
- [Upgrading](#-upgrading)
- [Development Guide](#-development-guide)
- [Troubleshooting](#-troubleshooting)
- [FAQ](#-faq)
- [Roadmap](#-roadmap)
- [Contributing](#-contributing)
- [Code of Conduct](#-code-of-conduct)
- [Acknowledgments](#-acknowledgments)
- [License](#-license)

---

## 📊 At a Glance

| | |
|---|---|
| 💾 **Runtime** | Node.js ≥ 20.12 (22 LTS recommended) · Express 5 · CommonJS |
| 🗄 **Data layer** | MySQL 8 (`mysql2` connection pool, configurable table prefix) |
| ⚙️ **Queues & cache** | Redis + BullMQ (inbox / outbox / cart / attachment / report workers) |
| 🔌 **Live updates** | Socket.IO (agent workspace, chat widget, notifications) |
| 🧩 **Extensibility** | Drop-in module system with lifecycle hooks & hot-reload (12 modules shipped, see [Modules](#-modules-plugin-system)) |
| 🌍 **Locales** | 12 languages, English as the base locale, Ukrainian maintained first-hand |
| 🔐 **Auth** | JWT + refresh tokens, TOTP 2FA, RBAC permission matrix |
| 🛡 **Hardening** | helmet CSP, layered rate limiting, encrypted secrets, webhook signatures |
| 📮 **Channels** | Telegram · Instagram Direct · Facebook Messenger · Viber · Web Chat · Email |
| 📣 **Social** | Scheduled publishing to Instagram, Facebook, Telegram & Viber channels; comment moderation; post analytics |
| 📦 **Commerce** | Orders, abandoned carts, promo codes, product catalog, multi-warehouse stock, suppliers, returns, OpenCart & PrestaShop modules, Telegram storefront |
| 💰 **Finance** | Several organizations, money accounts, bank statements and bank APIs, payment orders, settlements, contracts, supplier bills, payment calendar, budgets, P&L, fiscal receipts, electronic documents |
| 📚 **Accounting** | Charts of accounts, double-entry journal, posting rules, inventory cost, fixed assets, period close, financial statements, taxes; an international core plus country packs (Ukraine is shipped) |
| 🧑‍💼 **HR & payroll** | Employees, HR orders, timesheet, leave, staffing table, payroll and payouts |
| ✅ **Projects** | List, board, Gantt, calendar, sprints, time tracking, project finance, wiki, GitHub / GitLab |
| ⏰ **Automation** | node-cron schedulers (Europe/Kyiv) + BullMQ repeatable jobs |
| 📈 **Observability** | pino logs (app / error / http), grouped error store, request & SQL metrics, built-in System page |
| 🚀 **Installation** | Zero-touch: fill five values in `.env`, start — schema, dictionaries and the first administrator are created automatically |
| 📄 **License** | MIT — free for commercial and non-commercial use |

---

## 🌟 Overview

**Growth Contour** is a full-featured, self-hosted business platform that goes well beyond the classic pipeline-tool category. It ships a complete sales suite (leads, deals, clients, orders) and an e-commerce back office (catalog, stock, suppliers, returns), **finance, accounting and payroll** for several organizations, **project management**, and layers on top of it an omni-channel **Contact Center** (Telegram, Instagram, Facebook Messenger, Viber, embedded Web Chat), **social media publishing and comment moderation**, **email campaigns**, **abandoned-cart recovery automation**, real-time collaboration, and a pluggable **module system** that lets you extend the platform without touching the core.

The entire backend is a single Node.js application (Express 5) rendering server-side EJS views, backed by MySQL, with Redis + BullMQ powering queues and Socket.IO delivering live updates to agents and visitors alike.

### What makes it different

- 🔌 **Extensible by design** — drop-in modules with hooks, routes, controllers, and hot-reload support.
- 💬 **True omni-channel inbox** — one conversation view for Telegram, Instagram Direct, Facebook Messenger, Viber, and your website's chat widget; messages sent straight from Instagram/Facebook show up in the same thread.
- 📣 **Social publishing built in** — plan, approve and publish posts, Reels and stories to Instagram, Facebook, Telegram and Viber channels from one editor, with per-network text, first comments, a calendar and post analytics.
- 🛒 **Cart-recovery pipeline** — token-authenticated ingestion API for external shops (CMS/marketplaces) plus scheduled Viber/SMS campaigns via SMSclub.
- 📚 **Accounting inside, not beside** — orders, payments and stock documents become ledger entries by rules; the core knows no country, national charts, taxes and reports come from a country pack.
- 🔐 **Security-first defaults** — JWT auth, TOTP 2FA with encrypted secrets and backup codes, RBAC permissions, rate limiting, CSP/HSTS headers, encrypted-at-rest integration tokens.
- 🌍 **12 locales**, one JSON dictionary per page, English as the base locale.

---

## 🎯 Why Growth Contour?

Most open-source platforms stop at "leads and pipelines". Growth Contour was built for teams whose revenue leaks happen **outside** the sales board — in unanswered Instagram DMs, Telegram chats, and carts abandoned on the shop at 2 a.m. It ships those recovery loops as first-class features, not paid plugins:

| Challenge | How Growth Contour answers it |
|---|---|
| Messages scattered across messengers | One unified inbox: Telegram, Instagram Direct, Facebook Messenger, Viber + your website's chat widget |
| Social media handled in five different apps | Posts, approvals, a content calendar, comment replies and post analytics in one place |
| Abandoned carts silently lost | Token-authenticated ingestion API + scheduled Viber/SMS recovery campaigns (SMSclub adapter) |
| SaaS products get expensive per seat | Self-hosted, unlimited seats, MIT-licensed |
| Sales in one program, accounting in another | One system: an order, its payment and its shipment are posted to the ledger without re-entering |
| Custom workflows don't fit anyone | Pluggable module system with hooks, routes and hot-reload — extend without forking |
| Data sovereignty matters | Your MySQL, your Redis, your server. No third-party analytics, no phone-home |
| Teams work across languages | 12 locales, one dictionary per page, English base with automatic fallback |

**Who it's for:** e-commerce operators, agencies and service businesses that want an omni-channel sales hub they fully own — and developers who want a readable, extension-friendly Node.js codebase instead of a black box.

---

## ✨ Key Features

### Sales Pipeline (Core Module)
| Area | Capabilities |
|---|---|
| **Leads** | Lead board & list views, activity history, file attachments, per-user UI settings, public lead-capture form endpoint (`POST /api/leads/add/:token/`) |
| **Deals** | Deal cards with line items, documents, tasks and activities; **pipeline board** (drag and drop between stages, required fields per stage, weighted amounts, idle and overdue deals); **forecast** by month and by manager; **recurring deals** with MRR / ARR; **loss analytics**; proposals with online acceptance; distribution by load, schedule and language |
| **Tasks** | Tasks menu: calendar events as a list (Overdue / Today / Tomorrow / This week / Later / Done), "Mine", "Assigned by me", "Team", links to a client / lead / order, calendar view with drag-and-drop rescheduling |
| **Clients** | One directory of clients and counterparties with roles, contacts, bank accounts and tax status; matching for inbound orders; automatic merge of duplicates — see [Clients](#clients) |
| **Users & Access** | User groups, 17 role templates, permission matrix (`checkPermission(resource, action)`), rights to actions (approve, post, reverse, sign, export…), limits by organization, cash desk and warehouse, 2FA required per group, online presence list |
| **Profile** | Personal account settings and 2FA configuration |

### Orders & Integrations
- Order board with configurable statuses (CRUD on statuses, filters, list endpoints); status names per language, delivered to shops in the shop's own language.
- **Promo codes** — percentage or fixed discounts, usage limits per code and per customer, validity windows, minimum order amount, code templates and bulk issue of unique child codes from a parent code. Applied on storefronts and in manually created orders (checked against the order source, currency, products/categories and the selected customer; usage is recorded in the order transaction).
- **Shop modules** for OpenCart 2.3 / 3.0 and PrestaShop 1.7 / 8 — see [Shop Integrations](#-shop-integrations).
- **Integration registry** — manage connections to external systems (`/orders/integrations/`).
- **API tokens** — generate/revoke scoped tokens (SHA-256 hashed at rest) used by external CMS/marketplaces to push orders and carts into the platform; usage and error counters tracked per token, with domain/IP binding.
- **Saved filters** in the order, lead and client lists — personal or shared with colleagues, the active filter can be updated; filters added by modules (payment state, receipts…) are saved too.
- **Bulk actions** — run through a background queue with a progress panel (see [Platform](#platform)): status, responsible manager, merge, printing of documents for up to 100 orders in one file (each from a new page), a **pick list** (products of the selected orders together: storage bin, SKU, quantity, order numbers); modules add their own (shipping labels, payment links).
- **Packing station** (Orders → Picking and packing) — scan an order number or tracking number, then every product (EAN / UPC / JAN / ISBN / MPN / SKU) with sound feedback for wrong or extra items; "Packed" writes an event to the order history and optionally sets a status.
- **Order profit** in the order card (right `products.cost`): revenue − cost of goods − carrier shipping cost − payment fees, margin; items without a cost price are flagged, the current product cost is used as an estimate.
- **Paying with bonuses** in manually created orders and in the Telegram shop (limit — % of the goods amount and the balance; returned on cancellation or full refund).
- **UTM attribution** — an order may carry `utm` (`source`, `medium`, `campaign`, `term`, `content`); the OpenCart module 2.3.0+ sends the last tagged visit (UTM, `gclid`, `fbclid`) automatically. A `click` block (`fbp`, `fbc`, `fbclid`, `gclid`, `ga_client_id`, `ip`, `user_agent`) is stored in `custom_fields._click` for [ad conversions](#reports--audit).

### Projects (`/projects/`)
- Projects for people and departments: tasks, subtasks, checklists, links, watchers, comments; list, board with WIP limits, Gantt chart, calendar and team workload.
- Sprints, backlog, burndown, velocity, releases, epics and roadmap; project templates and recurring tasks.
- Time tracking: timer, timesheet, approval; rates, budget, cost and margin of a project; portfolio and accuracy reports, weekly report to managers.
- GitHub and GitLab: commits and pull requests are shown in the task by its number; project wiki with versions; encrypted access vault.
- Tasks are created from deals, orders, clients, leads, tickets and chats and keep a link to the source.

### Finance (`/finance/`)
| Area | Capabilities |
|---|---|
| **Accountant's desk** | What needs attention, tax deadlines, progress of the month close, money in accounts |
| **Money** | Cash desks, bank accounts, payment systems; receipts, payments, transfers with exchange; order payments become operations by themselves; cash limit |
| **Bank** | Statements from files and through bank APIs, matching rules; payment orders with approval and a file for the bank |
| **Imprest** | Money issued to employees, expense reports with approval |
| **Settlements** | Debts of customers and suppliers with ageing, reconciliation statement, set-off, write-off, credit limit |
| **Contracts** | Terms of payment, schedule, addenda, penalties and claims, reminders and renewal |
| **Purchases** | Requisitions, requests for quotation, supplier bills checked against the order and the receipt, supplier rating |
| **Planning** | Payment calendar with a warning about a cash gap, six kinds of budgets with versions and plan-fact, management P&L |
| **Fiscal receipts** | Shifts, Z reports, matching with payments (through a cash register module) |
| **Electronic documents** | Sending, incoming documents, signing (through a service module) |

Every record belongs to an organization, users see only theirs. Exchange rates are stored by date and by rate type; amounts are calculated in exact decimals.

### Accounting (`/finance/`)
- **Ledgers**: several ledgers per organization, charts of accounts with dimensions, periods and lock dates, gapless numbering, append-only journal with a hash chain; corrections only by reversal.
- **Posting rules**: a document is posted by rules with formulas; a change of the document reposts it; preview before saving, reposting for a period, control of backdated changes.
- **Inventory cost**: FIFO or weighted average, landed costs, customs declarations, goods in transit, commission trade, write-down.
- **Fixed assets**: cards, depreciation methods, revaluation, repairs, low-value items in use.
- **Period close**: a wizard with 16 steps from checks of documents to the lock of the month; currency revaluation, cost allocation, provision for doubtful debts.
- **Reports**: trial balance, account card and analysis, general ledger, balance sheet, profit and loss, cash flows, equity; forms are editable; XLSX and PDF.
- **Taxes**: tax engine with rates by date, tax calendar with reminders, regulatory parameters and regulatory changes.
- **Integrity control**: every night the ledger is compared with documents, stock, money and settlements.
- **Start of accounting**: a guided start, opening balances, data import from other programs.

### Ukraine pack (module `accountingUA`)
- Chart 291 with posting rules, rates and limits by date, classifiers, checks of EDRPOU, RNOKPP and VAT numbers.
- VAT: tax invoices and adjustments from the first event, XML, receipts, suspended registration, limit of the VAT account, reconciliation of the register, invoices, ledger and return.
- Sole proprietors: single tax and general system, income and expense books, limits.
- Returns with XML by the schemas of the tax service: VAT, single tax, corporate income tax with differences, income of individuals and social contribution, sole proprietor's annual return, financial statements. Some annexes and the returns for local, environmental and other taxes are filed in the taxpayer's Cabinet.
- Primary documents, payments to individuals and nonresidents, other taxes, reconciliation with the taxpayer's Cabinet, risk checks.
- The system prepares and checks files; signing and filing are done by the taxpayer.

A pack for another country is a module — see [`docs/accounting-pack-sdk.md`](docs/accounting-pack-sdk.md).

### Human resources and payroll
- Employees with or without a user account, employments, HR orders (hiring, transfer, leave, business trip, dismissal), timesheet, leave balances, staffing table, schedules.
- Payroll from the timesheet and orders: accruals, deductions, contributions, vacation provision; advance, salary and unclaimed wages; payslips, registers and postings.
- Personal data has its own right; tax numbers and IBAN are encrypted. Country rules (taxes, forms, holidays) come from the country pack.

### Approvals
- Routes for payment orders, contracts, bills, stock and other documents: steps, people, departments, limits by amount, deadlines, notifications.

### Documents (PDF)
- Order documents: invoice, delivery note, act, packing list; deal documents: quote, invoice, act, contract.
- Templates are edited in Settings → Documents in a safe template language (`{{ value | filter }}`, sections and inverted sections — no code execution), with validation, numbering patterns per type and company details.
- Several templates per document type, own forms, versions of templates, choice by organization and language; formats A4, A5, 80 and 58 mm receipt roll and labels; barcodes and QR codes.
- PDF rendering with `puppeteer-core` and the server's Chromium (`PDF_CHROME_PATH`, `PDF_CONCURRENCY`), issued documents are immutable snapshots stored in `DOCUMENTS_DIR`; void keeps the number used.
- Sending to the client by email with the PDF attached, a registry of all issued documents with filters, totals and CSV, a documents tab in deals; automation action "issue a document (and email it)". Right `settings.documents`.
- **Online signing**: a signing link from the document row or in the email ("Ask to sign online"); the client signs with mouse or finger, accepts or declines with a reason; signature, name, time, IP, browser and SHA-256 of the document are stored; the signed copy opens at the same link; badges "Signed" / "Awaiting signature"; event in the history and a notification to the manager. Table `documents_signatures`, public page `/sign/:token`.

### Custom fields (Settings → Custom fields)
- Extra fields for orders, leads, products, clients, deals, contracts and projects: 21 types (text, number, money, date, lists, link to a record, address, file, image, formula, table…), per-language names and options.
- Conditions when a field is shown, required or editable, user groups that see or change it, limits, masks, default values.
- Shown in cards, as list columns and list filters, usable in automation conditions (`cf_<code>`), readable and writable through the public API and included in webhooks (`object.fields`). Right `settings.fields`.

### Automations (Settings → Automations)

- One visual editor for all sections ("when → if → do"): a trigger, conditions with **yes / no** branches, **pauses** (for N minutes / hours / days or until a time of day) and actions, connected with arrows.
- Conditions compare any field of the record (number, text, list, yes/no, rank) with operators (equal, greater, contains, empty…); texts use variables like `{{reference}}`, `{{client_name}}`.
- Common actions: in-app notification to the responsible person, a user or a group; a calendar task; a signed webhook (`X-GC-Signature`, private addresses are refused). Section actions: for orders — change status, assign a manager, message to the client by template, note; for leads — task, responsible (a user or by routing rules), stage, status, priority, temperature, qualification, source, add / remove a tag, comment.
- Lead triggers: new lead, entered a stage, status changed, **no changes for N days** (checked every 10 minutes, one run per version of the lead). Every section also has the conditions "day of the week" and "time of day" (a range, night ranges like 22:00-06:00 work), "one of" lists and "starts with" for phone codes.
- Sections: **orders**, **leads**, **conversations** (new dialog, incoming message, assigned, status changed, no reply for N minutes; actions: assign, status, priority, reply to the client through the channel), **abandoned carts** (no activity for N hours, recovered) **clients** (new client, no activity for N days; actions: responsible, lifecycle stage, status), **deals**, **tasks** and the **Accounting** group (money, settlements, stock, tax calendar, journal, approvals, payment orders, purchases, contracts; country packs add their own). Orders also have "no changes for N days" (optionally in a chosen status).
- Time triggers of all sections are checked every 5 minutes by the leader process, one run per version of the record.
- The tables `automations`, `automations_runs` and the permission page `settings.automations` (names in every language, full rights for the Administrator group) are created by the engine itself on the first start, like `modules_state`; a regenerated `database.sql` then contains them.
- Rules from the former pages (order rules, lead automations) are moved here once, automatically, with their history; the old pages redirect here.
- Every run is logged with each step; paused runs continue in the background (leader process), re-read the record first and stop if it was deleted or the automation was disabled; waiting runs can be stopped by hand. Chains (an action that fires a new event) are limited to 3 levels.
- **Repeat sales**: the order trigger "N days without a new purchase" — leave SKUs empty for "has not bought for a long time", or list SKUs for "the product is running out" (fires when the client has not bought those products again); one run per order.
- **Test run**: the "Test" button runs the scenario from the editor (saved or not) on a real record — conditions are evaluated, actions and pauses are only shown, nothing is changed or logged.
- **Versions**: every save keeps the previous state of the scenario (up to 50); a version opens in the editor and is restored by saving.
- **Ready-made scenarios**: 14 templates (orders, leads, conversations, carts, clients — new order alert, unpaid reminder, risky order, low NPS score, lead without a manager, conversation without reply, abandoned cart, sleeping client…). A click creates the scenario disabled and opens it in the editor (`controllers/automation/templates.js`). Order trigger "Low NPS score (0–6)" (`nps_detractor`).
- New sections plug in through `controllers/automation/engine.js → register(provider)` (`controllers/automation/orders.js` is the reference). Right: `settings.automations` (view / edit / delete).

### Abandoned Cart Recovery
- Ingestion endpoints: `receive`, `recover`, `reconcile`, `close` (token-authenticated, per-endpoint rate limits).
- Event-based campaign engine (create/edit/list recovery events, run manually or on schedule).
- Dispatch center with per-cart detail views and reporting.
- Recovery links for end customers.
- Viber bulk sending through the built-in **SMSclub provider adapter** (retry-aware error mapping, lifetime clamping for single vs. bulk messages).
- Inbox/outbox/cart processors with **crash recovery on startup** — unfinished queue work is re-enqueued automatically.

### Telegram Shop (module `telegramshop`)
- A Telegram bot plus a **Mini App storefront** built directly on the platform catalog — prices, stock, variants and images come from the catalog, nothing is exported anywhere.
- Checkout inside Telegram: contact details, delivery (Nova Poshta city/warehouse lookup when the delivery module is installed), payment methods including Telegram Payments with a currency check.
- Delivery prices per method: fixed, by cart weight, carrier tariffs (paid on receipt), or **Nova Poshta calculation** (`getDocumentPrice` with the sender city of the Nova Poshta account, the buyer's city, cart weight and declared value; either shown as an estimate paid on receipt or added to the order total with the shop as payer); free-from threshold for any mode. Products without weight are counted with the account's default weight, and the shop settings warn about storefront products without weight.
- Cash on delivery: optional shop fee (fixed + % of goods) as a separate order line; the Nova Poshta money-transfer commission is shown to the buyer as an estimate.
- Orders land in the regular order board; "Write to the client" opens the conversation in the contact center in the same bot.
- Carts in the Mini App are mirrored into abandoned-cart recovery; back-in-stock subscriptions; one-tap reorder; product sharing links.
- **Broadcasts** to bot subscribers with audience filters, scheduling and delivery statistics.

### Contact Center
- Unified conversation model across channels.
- Channel management UI: create, edit, refresh, enable/disable, test-notify.
- **Telegram** bot channel (webhook-based, secret-protected URL).
- **Instagram** (Meta Graph API v21): webhook signature verification against raw body, long-lived token auto-refresh cron.
- **Viber** bot (webhook mounted at `/viber/webhook/`).
- **Web Chat widget** embeddable on any site: iframe frame (`/chat/frame.html`), config endpoint, file upload/download with signed URLs, its own service worker, and optional browser push for visitors.
- Media/attachment processing queue (BullMQ) with image handling via `sharp`.

### Social Publishing (Contact Center → Posts)
- **Accounts:** Instagram, Facebook Page, Telegram channel (bot) and Viber channel. Tokens are reused from contact-center channels or stored separately (encrypted) — e.g. a dedicated Telegram bot per channel. A permissions panel shows which Meta scopes each feature needs and which the token actually has.
- **Editor:** one shared text in a rich editor plus a **fully independent text per network** in that network's native format (Telegram HTML, plain text for Instagram/Facebook/Viber), with an exact per-network preview, character and hashtag limits (Instagram ≤ 30), templates and saved hashtag groups.
- **Formats:** posts, carousels (up to 10), Reels and stories where the network supports them; media library with JPEG normalisation (`sharp`), signed public URLs for Meta/Telegram/Viber to fetch.
- **First comment** right after publishing — Instagram, Facebook, and Telegram (reply in the channel's discussion group).
- **Approval flow:** "Send for review" → a different manager approves or returns it with a note; every action lands in an append-only post history.
- **Queue:** per-minute publisher with `SELECT … FOR UPDATE SKIP LOCKED` claiming (safe across several pm2 processes), Instagram container polling for video processing, retry with back-off for transient errors.
- **Calendar** (month / week / list) with drag-and-drop rescheduling, **post analytics** (likes, comments, shares, saves, reach, views, ER) and a **best-time heat map** per account.

### Install as an app (PWA)

- The system installs as an app on phones and computers: "Install app" in the user menu (Chrome, Edge, Android) or "Add to Home Screen" (iOS Safari). It opens full-screen with its own icon; shortcuts to dialogs, orders, leads and dashboards.
- Manifest `/manifest.webmanifest` (name and shortcuts in the user's language, accent #0057B8); one service worker `/sw-push.js` for web push and offline work.
- Offline: pages are never cached (they hold user data) — without a network an offline page is shown and reloads by itself when the connection returns; static files and libraries are served from the cache and refreshed in the background (up to 300 files). API, uploads and sockets always go to the network. Signing out clears the static cache.

### Public API and webhooks (Settings → API and webhooks)

- REST API `/api/v1/` with keys `Authorization: Bearer gc_live_…` (shown once, stored as SHA-256). A key acts as a chosen user: permissions = key scopes (`orders:read`, `orders:write`, `leads:read`, `leads:write`, `clients:read`, `products:read`, `conversations:read`, `conversations:write`) ∩ the user's rights; without a "see all" right only the user's own records. Optional IP allow-list, expiry date, per-key rate limit (default 120 requests per minute), request log.
- Endpoints: me; orders (list, one with items, change status, statuses); leads (list, one, create — the same checks, routing and automations as the form); clients (list, one with contacts); products (list, one); conversations (list, one, messages, send a message). Lists page with `page` / `limit` and filter by `updated_since`. Specification: `/api/v1/openapi.json`, interactive documentation on the settings page.
- Outbound webhooks for every event of every section (the same events as automations: `orders.status`, `leads.created`, `conversations.message_in`, `carts.recovered`, `clients.created`, … or `orders.*`, `*`): signed (`X-GC-Signature: sha256=HMAC(secret, timestamp + "." + body)`), retries after 1, 5, 15, 60, 180 minutes, disabled after 20 failures in a row, delivery log with manual retry, test event, private addresses refused.
- Tables (`api_keys`, `api_requests_log`, `api_webhooks`, `api_webhooks_deliveries`) and the right `settings.api` are created on the first start; logs are kept for 30 days.

### Dashboards (Analytics → Dashboards)

- Own and shared dashboards built from widgets: a number (KPI) with comparison to the previous period, line, bars, horizontal bars, ring and table (ECharts).
- Data: orders, leads, conversations, contact-center SLA, client ratings, abandoned carts, clients — each with its measures (revenue in the base currency, average check, conversion, first-reply time, share in SLA, average rating…), breakdowns (status, manager, site, channel, stage, source, day / week / month, weekday, hour) and filters by any breakdown value.
- Periods: today, yesterday, 7 / 30 / 90 / 365 days, this / last month, this quarter, this year. Widgets are reordered by drag and drop, width 3–12 columns.
- Access follows section rights: without the "see all" right a user sees only records where they are responsible. Only the author edits a dashboard; a shared dashboard is visible to everyone with `analytics.dashboards`.
- Email digest daily or weekly at a chosen hour with KPI values and a link (leader process, author's rights). The first dashboard can start from a ready set of widgets.
- The table `analytics_dashboards` and the right `analytics.dashboards` are created on the first start.

### Service desk (Contact Center → Settings)

- **Distribution** of new dialogs to operators of chosen groups (per channel or common): round robin or least busy, online operators only, a limit of open dialogs per operator, reassignment when the first message is not answered in N minutes.
- **SLA**: separate targets for the first and the next replies, a warning at a share of the target and a breach notification (responsible person, group or both), optional working hours. A timer is shown in the dialog; automatic messages do not count as a reply.
- **CSAT**: after a dialog is resolved the client is asked for a 1–5 rating; the reply is stored as the rating and does not open a new dialog (the web chat keeps its own widget rating). Automations get the trigger "client rated the dialog" and the conditions "rating" and "SLA breached".
- **Quick replies**: shared and personal, with short codes — the ⚡ button or "/" at the start of the reply field, arrows and Enter; variables `{{name}}`, `{{manager}}`.
- **Statistics** for 7 / 30 / 90 days: first and average reply time, share answered in time, CSAT, per operator.
- Tables (`contact_center_settings`, `contact_center_sla`, `contact_center_ratings`, `contact_center_quick_replies`) and the right `contact_center.settings` are created on the first start.

### Comments (Contact Center → Comments)
- Comments under Instagram and Facebook posts arrive via webhooks (`comments`, `feed`) and a 30-minute sync safety net.
- Reply publicly, reply privately in Direct/Messenger (once, within 7 days — enforced), hide/unhide, delete, mark as handled; replies shown as threads with the post preview.

### Catalog, Stock & Suppliers
- Products with variants, options, attributes, bundles, downloadable files, multi-language SEO, image maintenance and a data-quality score.
- Multi-warehouse stock, stock documents and movements, reservations with auto-expiry, reorder points and suppliers, stock reports.
- Two-way sync with connected shops (OpenCart module), site import, product reviews sync, price rules and currency-rate providers, low-stock and price alerts.
- **Purchase orders** (Stock → Purchase orders): draft → sent → confirmed → partially received → received / canceled, email to the supplier, ordered quantities "in transit", receiving creates a receipt document with order prices as cost; created from "Reorder".
- **Barcode scanner** in stock documents (receipt, transfer, write-off, inventory…): scan + Enter adds a line or +1 to it; inventory shows the difference at once.
- **Warehouse work**: inventory count with a phone scanner, picking waves with a route, batches and expiry dates, transfers through goods in transit, kits, returns to suppliers, units of measure.
- **Minimum stock and minimum price**: automatic purchase orders by the reorder point; a sale below the minimum price is controlled.
- **Publishing**: products imported from a site are published automatically; bulk publishing by stock (from N pieces) with an option to withdraw products that are out of stock. Exchange with a site pauses for 30 minutes when the site module has the exchange disabled (HTTP 403) and while an import from the same site is running.

### Clients
- Unified client cards linked to orders, leads, deals and chat contacts; duplicate detection and merge; CSV import; nightly **RFM** segmentation; automatic tasks (lead without reaction, repeat purchase, lost client); revert of a change from the client history.
- **Bonus program** (Clients → Bonus program): a share of the order amount (without shipping) credited after payment or delivery, minimum order amount, expiry in days; bonuses of a canceled or fully refunded order are taken back. The client card shows the balance and history; managers credit or redeem bonuses by hand. Tables `loyalty_ledger`, `loyalty_settings` are created on the first start. Bonuses can pay part of an order.
- **NPS surveys** (Clients → NPS surveys): N days after delivery or payment — email with a 0–10 scale, buttons in the Telegram shop bot, `{nps_link}` in message templates; public page `/nps/:token` in the client's language; report with NPS, promoters / passives / detractors and monthly trend; detractor notifications and the automation trigger.

### Mailing
- Email campaigns with a template editor, contact lists and import, automations, unsubscribe/tracking links (signed), per-campaign reports, IMAP processing and a background sending worker.

### Reports & Audit
- Background report generation (XLSX) with a job queue and retention; analytics cache with pre-aggregated statistics; report "Profit by orders" (revenue, cost, carrier shipping, payment fees, profit, margin, UTM source).
- **End-to-end analytics** (Analytics → End-to-end analytics): orders, revenue, cost, shipping, fees, profit, ad spend, profit after ads, ROMI, cost per order and average check by source, source / campaign or source / medium, with a chart. Ad spend is entered per day (source + campaign); spend without orders is shown too. Source of an order: UTM of the order → UTM of the recovered cart → sales channel → `direct`.
- **Sales plan / KPI** (Analytics → Sales plan): monthly plan for the company and each manager (revenue, orders, average order value, paid, deals won and their amount, new clients), actual values, completion % and end-of-month projection; "My plan for the month" on the home page.
- **Ad conversions** (Analytics → Ad conversions): orders sent as purchases to Meta Conversions API (`Purchase`, `event_id = order-<id>` for deduplication with the pixel) and Google GA4 Measurement Protocol (`purchase`, imported into Google Ads via the GA4 link); on payment or on a new order, only orders after a channel is enabled, email and phone as SHA-256, up to 5 retries, log with manual retry, test event.
- **Full change log** (Settings → Change log): database triggers record every change with the author, source and values before and after; hash chain, revert, history in every card. A trash bin with scheduled purge, shared dictionaries.
- Saved report filters and scheduled mailing of reports, PDF, ABC / XYZ analysis.

### System (Settings → System)
- Live server, database, queue and job status; grouped error list (mark resolved / ignored / delete); log viewer with download; request and SQL performance metrics, slow-query log and per-request trace.
- JavaScript errors in users' browsers are written to the same error list (module `browser`, up to 10 per page and 30 per user per minute); with `SENTRY_DSN` every error of the list (server and browser) is also sent to Sentry — no SDK, deduplicated (5 minutes) and capped at 60 events per minute.
- **Alerts**: a check every minute (new errors, failed and stuck queues, slow or unavailable database, connection pool, event loop lag, 5xx bursts, disk, memory, backups); alert, reminders and "Recovered" to chosen users and groups (in-app, email, push) and a shared Telegram chat; test alert, 30-day history. "Database backups" card with "Create now".

### Notifications
- Multi-channel dispatch: **in-app**, **email (SMTP)**, **Telegram**, **Web Push (VAPID)**.
- Queue-backed delivery workers (BullMQ + Redis).
- Calendar reminders: minute-by-minute tick cron + daily queue cleanup.
- Notification center API (list, mark seen, delete).

### Real-Time & Productivity
- Socket.IO server: room join/leave, heartbeat, online/offline presence.
- **Global search** — `Ctrl+K` (`⌘K`) or the magnifier in the header: orders (number, client phone), clients, products (name, SKU) and leads; arrows and Enter; each section only with its view right.
- Notifications panel with its own **Orders** tab for every order event.
- Dashboard with **calendar/scheduler** (events CRUD, reschedule, respond, hide, pending counts).
- **Analytics module**: summary KPIs, time series, status breakdown, channel breakdown, top products, conversion funnel, abandoned-cart stats, integration health — with pre-aggregated statistics rebuilt hourly (7-day window) and nightly (45-day backfill).

### Platform
- Module/plugin system with lifecycle API and template hooks.
- **Bulk-action queue** (`controllers/common/jobs.js`): bulk actions for orders, clients (up to 10,000) and leads (up to 5,000) run in the background in chunks; a progress panel on any page with Cancel and the result (`gcJobs.run(url, body)` in `views/partials/script.ejs`). Table `common_jobs`, log kept 30 days.
- System dialogs (`gcDialog.confirm / prompt / alert`) instead of the browser's; numbers and dates follow the user's language; amounts use the base currency symbol; background jobs use the business time zone `APP_TZ`.
- i18n with 12 locales, one dictionary per page, English fallback and automatic language negotiation.
- Invite links and password-reset links with configurable TTL.
- Zero-touch installation and start-up checks (`ensure-env.js`): `.env` template with placeholders, generated secrets and table prefix, MySQL checks, automatic schema install and first administrator, quiet console after start.

---

## 🧱 Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js ≥ 20.12 (uses `process.loadEnvFile`); 22 LTS recommended |
| Web framework | Express 5 |
| Views | EJS (+ `html-minifier` for production output) |
| Database | MySQL 8.0+ (`mysql2` promise pool, connection diagnostics); MariaDB is not supported |
| Cache / Queues | Redis (`ioredis`, `node-cache`) + **BullMQ** workers |
| Realtime | Socket.IO 4 |
| Auth | JWT (access + refresh), bcrypt password hashing, TOTP 2FA (`otplib`/`otpauth`, QR via `qrcode`) |
| Security middleware | `helmet` (CSP, HSTS…), `cors` allow-list, `express-rate-limit`, cookie-parser, `express-session` |
| Messaging integrations | `node-telegram-bot-api`, `viber-bot`, Meta Graph API (Instagram Login, Facebook Pages, Messenger), Viber Channels Post API, SMSclub (Viber/SMS), SMTP via `nodemailer`, IMAP via `imapflow` |
| Rich text | `sanitize-html` (server-side whitelist for post HTML), custom contenteditable editor |
| Spreadsheets | `exceljs` (reports, imports) |
| Push notifications | `web-push` (VAPID keys) |
| Validation | `ajv` + `ajv-formats`, `validator`, `jsonschema`, `libphonenumber-js` (phone normalization) |
| Files | `multer` uploads, `file-type` sniffing, `sharp` image processing, `mime` |
| Scheduling | `node-cron` (Europe/Kyiv timezone) |
| Logging | `pino` with daily files per category (`app`, `error`, `http`), console capture, grouped error store, metrics |
| HTTP client | `axios` |
| Config | `config` package with env-driven defaults; `.env` bootstrap and installer in `ensure-env.js` |
| Process manager | pm2 (fork or cluster mode) or systemd |

---

## 🏗 Architecture

```
                       ┌───────────────────────────────────────────┐
   Browser (EJS UI)    │              server.js                    │
   Chat widget         │  ┌─────────────────────────────────────┐  │
   External CMS/API    │  │ Middleware chain                    │  │
        │              │  │ helmet → cors → sessions → i18n →  │  │
        ▼              │  │ module hooks → auth → routers      │  │
 ┌──────────────┐      │  └─────────────────────────────────────┘  │
 │  Nginx /     ├──────┤                                           │
 │  Cloudflare  │      │  Routes ──► Controllers ──► MySQL (pool)  │
 └──────────────┘      │        │                                  │
                       │        ├──► Socket.IO (presence, realtime)│
                       │        ├──► BullMQ queues ◄── Redis       │
                       │        ├──► Cron (analytics, reminders,   │
                       │        │        IG token refresh)         │
                       │        └──► ModuleManager (/modules/*)    │
                       └───────────────────────────────────────────┘
```

Request flow highlights:

1. **`ensure-env.js`** runs before anything else (first line of `server.js`) — creates/patches `.env`, checks MySQL, installs `database.sql` and the first administrator on a fresh database, then loads `.env` via `process.loadEnvFile`.
2. **`config/config.js`** exposes typed config blocks (`configServer`, `configDatabase`, `configJWT`, `configTFA`, `configMail`, …) and hard-fails at boot if any required secret is missing.
3. **ModuleManager** registers a synchronous hooks middleware (so `res.locals.hook()` works in every template), then asynchronously loads and auto-enables all modules from `/modules`.
4. Route groups are mounted per domain (authorization first, then protected app routes), followed by JSON/HTML-aware error and 404 handlers.
5. On listen, the server **recovers persisted order/cart queues** and schedules all cron jobs.

### 🔄 Abandoned-cart lifecycle

The recovery pipeline is the heart of the orders module. External shops push cart events into Growth Contour, which turns them into campaigns and messages:

```
External shop / CMS                    Growth Contour
      │                                       │
      │  POST /api/orders/abandoned-cart/     │
      │      receive ────────────────────────►│ ① token check (SHA-256 hash,
      │  (cart snapshot + customer contact)   │    domain/IP binding) + rate limit
      │                                       │ ② event stored → BullMQ cart-inbox queue
      │                                       │
      │                            campaign   │ ③ scheduled/manual event run matches the
      │                           engine ────►│    cart to recovery rules & templates
      │                                       │
      │        Viber / SMS message            │ ④ dispatch via SMSclub provider adapter
      │  customer ◄──── with recovery link ───│    (retry-aware, lifetime clamping)
      │                                       │
      │  POST …/recover (link clicked) ──────►│ ⑤ status → recovered
      │  POST …/reconcile (order completed) ─►│ ⑥ revenue attributed to the campaign
      │  POST …/close (campaign ended) ──────►│ ⑦ cart closed; reports updated
      ▼                                       ▼
   Analytics: conversion funnel, recovery rate, integration health
```

Every stage is observable: per-token usage/error counters, dispatch center with per-cart detail views, and dedicated abandoned-cart logging (`logging/abandoned-cart-logger.js`).

---

## 🧠 Core Internals

A technical map of the core for developers: what runs in which order, where each concern lives and the rules a new feature must follow. Modules, real-time events, cron jobs, security and translations have their own sections below; this one ties them together.

### Boot sequence (`server.js`, top to bottom)

| # | Step | Where |
|---|---|---|
| 1 | `.env` (create / append), MySQL check, install or upgrade the database, schema check. Exits with `78` / `1` on problems | `ensure-env.js`, `core/schema/` |
| 2 | Logging: `console.*`, `uncaughtException`, `unhandledRejection` → `logs/` | `logging/logging.js` |
| 3 | Express app, `trust proxy`, `helmet` (CSP, HSTS…) | `server.js` |
| 4 | Request context: `X-Request-Id`, AsyncLocalStorage, metrics, slow / failed requests → `logs/http` | `logging/request.js` |
| 5 | HTTP server and Socket.IO on it | `controllers/socket/socket.js` |
| 6 | Configuration blocks from `.env`; a missing secret stops the process | `config/config.js` |
| 7 | Body parsers. Webhooks whose signature is computed over the raw body (Instagram, Facebook, Monobank, Monobank parts, Checkbox) get `express.raw` **before** `express.json` | `server.js` |
| 8 | Compression, static files (`/assets` refuses mailing imports and reports), `sw-push.js` from the root, contact-center attachments | `server.js` |
| 9 | Cookies, CORS, server sessions, EJS | `middlewares/cors/`, `server.js` |
| 10 | Module hooks middleware (synchronous, so `hook()` exists in every template), then modules load in the background | `core/modules/modules-manager.js` |
| 11 | i18n and the languages list | `config/i18n/i18n.js`, `middlewares/languages.js` |
| 12 | Global rate limit | `middlewares/rate-limiters.js` |
| 13 | Public routes (mailing unsubscribe / tracking), access gate, sign-in | `routes/mailing/public.js`, `middlewares/gate.js`, `routes/administrator/authorization/` |
| 14 | Domain routers (`routes/<domain>/`), then the single router of all modules | `server.js`, `moduleManager.router` |
| 15 | Error page and 404 — JSON for API / AJAX, HTML otherwise | `server.js` |
| 16 | `listen`: recover persisted queues (order inbox / outbox, cart inbox, imports), start workers (mailing, order notifications), schedule cron jobs; the last start-up line is printed when HTTP listens and all modules are loaded | `server.js`, `cron/` |

Order matters: anything mounted after step 15 is unreachable, which is why modules register their routes into one router that is mounted at step 14 even though modules finish loading later.

### Configuration

- `.env` is the only source. `config/config.js` turns it into blocks read with `config.get(name)`: `configServer` (port, URL), `configDatabase` (prefix), `configJWT`, `configTFA`, `configInvite`, `configMail`, `telegramTokenKey`. Other code reads `process.env` directly for its own keys.
- Secrets are generated by `ensure-env.js`; `config/config.js` refuses to start without `JWT_SECRET`, `JWT_REFRESH_SECRET`, `TFA_ENC_KEY`, `APP_ENCRYPTION_KEY`, `WEBCHAT_FILE_SECRET`, `SESSION_SECRET`.
- pm2 sets `NODE_APP_INSTANCE`; the config module moves it to `PM2_INSTANCE` so the `config` package does not look for per-instance JSON files.

### Database access

| Pool | File | Use |
|---|---|---|
| Promise pool (50 connections, queue 500) | `config/database/connection_pool.js` | All new code: `const [rows] = await pool.query(sql, params)` |
| Callback pool (10 connections) | `config/database/database.js` | Older code only; do not use in new code |

- Both pools use `dateStrings: true`: dates come back as strings, never `Date` objects.
- Every `query` / `execute` of the promise pool, including connections from `getConnection()` used for transactions, is timed: per-request SQL count and time, query statistics for **Settings → System**, slow queries (`LOG_SLOW_SQL_MS`) → `logs/http` without parameter values.
- Table names are always `${P}name`, with `P = config.get("configDatabase").prefix`. Never hardcode a prefix.
- Values always go through placeholders (`?`); identifiers built from user input are not allowed.
- Transactions: `const conn = await pool.getConnection(); await conn.beginTransaction(); … commit / rollback; finally conn.release()`.
- **Schema ownership.** Core tables live in `database.sql`. A new core table, column or index is added to the reference database and `database.sql` is regenerated; on start an older database receives it automatically (see [What happens on every start](#-what-happens-on-every-start)). Changes that cannot be applied safely (rename, drop, narrowing) need a file in `migrations/`. Module tables are created by the module itself (`install()` or a `CREATE TABLE IF NOT EXISTS` on first use) and are ignored by the schema check; the core creates only `<P>modules_state` and `<P>schema_migrations` on its own.

### Request lifecycle and logging

- Every request gets an id (`X-Request-Id`, taken from the proxy when present). `logging.*` called anywhere during that request adds `req_id`, `user_id` and `url` by itself through AsyncLocalStorage.
- `logging.error / warn / info / debug / fatal` have the same arguments as `console`; `logging.child("orders")` adds `module`. Files: `logs/app` (everything from `LOG_LEVEL`), `logs/error`, `logs/http`, one per day, cleaned by retention settings. The console shows only errors after start (`LOG_STDOUT_LEVEL`).
- Errors are also grouped in the database (`logging/errorStore.js` → `system_errors`) and with request / SQL / pool metrics (`logging/metrics.js`) shown in **Settings → System**.
- Routes do not render error pages themselves: `next(err)` or an error with `status` reaches the common handler, which answers JSON for API / AJAX and an HTML page with the request id otherwise.

### Authentication

1. The **access gate** (`GATE_ENABLED`, HTTP Basic) is checked first for employee pages; public endpoints are never gated.
2. Sign-in issues an `access_token` (JWT, `JWT_SECRET`) and a `refresh_token` cookie (`JWT_REFRESH_SECRET`), with optional 2FA (TOTP, secrets encrypted with `TFA_ENC_KEY`) and a row in `users_sessions`.
3. `authorization.isAuthenticated` (`controllers/authorization/authorization.js`) verifies the JWT **and** in one query that the user is active, `token_version` still matches (changed on password change, 2FA off, sign out everywhere) and the session row is valid. The session's last activity is touched at most once a minute.
4. It sets `req.user` (`userId`, alias `id`, `id_lang` read from the database so a language switch applies at once), `req.user.permissions`, `res.locals.user` and `res.locals.can`.
5. Socket.IO connections are authenticated the same way from the cookie; a socket can join only its own personal rooms.

### Authorization

- **Pages** are rows of `users_permissions_pages` with a `slug` (for example `users.list`); **rights** are `users_groups_permissions` (`can_view`, `can_add`, `can_edit`, `can_delete`) per group; a user's right is the union over all of their groups.
- The matrix is cached per user for 30 s; code that changes groups or rights calls `authorization.invalidatePermissions(userId)` (no argument — everyone).
- In routes: `authorization.checkPermission("users.list", "edit")` as middleware, or `authorization.hasPermission(req, slug, action)` inside a handler. In EJS: `can("users.list", "edit")`.
- **Row-level access** for a whole section is declared once with `createGuard` (`controllers/common/accessGuard.js`): which paths need which right, the "see all records" right, the owner column (without that right a user sees only own records and unassigned ones; others give `404`), and the optional "taken in work" lock (`423`). `guard.scope(req, alias)` adds the same condition to list queries.
- **A new page** gets its row in `users_permissions_pages` (with names in `users_permissions_pages_lang`) in `database.sql`; on start an existing system adds it and gives the Administrator group full rights on it.

### Modules

- Every folder of `modules/` with `module.json` is a module; it is checked (name, `index.js`, relative `require`s) before it is loaded. A failing module is skipped, never the core.
- Enabled / installed state survives restarts in `<P>modules_state`.
- Routes of all modules live in one router mounted before 404, under `/api/module/<name>/…`; a route table per module lets **reload** swap the instance without re-registering Express routes; a disabled module answers `403`.
- Hooks are named insertion points in templates (`hook("displayOrderTop")`), collected from enabled modules in registration order.
- Module translations are loaded from the module folder and merged into the same catalog. Details: [Modules](#-modules-plugin-system).

### Translations

- `config/i18n/i18n.js` loads an **explicit list** of files (`RELATIVE_FILE_PATHS`) for every locale on top of English and deep-merges them. A new locale file of the core must be added to that list; module locale files are found automatically.
- The language of an employee is `users.id_lang`; texts and data follow it on every request. Background jobs use `APP_LOCALE`. Rules for keys and EJS: [Internationalization](#-internationalization).

### Rate limits

| Limiter | Limit | Applies to |
|---|---|---|
| Global | 300 per 15 min per IP for guests, 3000 per 15 min per user when signed in (`RATE_LIMIT_MAX`, `RATE_LIMIT_MAX_AUTH`, `RATE_LIMIT_WINDOW_MS`) | Every request after static files, except webhooks and shop exchange endpoints (`RATE_LIMIT_EXCLUDE` adds path prefixes) |
| Invitation accept | 20 per 15 min | Accepting an invitation |
| Invitation page | 60 per 15 min | Opening an invitation |
| Resend invitation | 10 per hour | Sending invitations again |

### Running more than one process

Several processes (pm2 cluster mode) share the work through MySQL and Redis (`core/cluster.js`):

| Concern | How it is shared |
|---|---|
| Socket.IO events | Redis adapter (`@socket.io/redis-adapter`, `REDIS_*`): an event emitted in any process reaches every browser. Browsers connect with websocket only, so no sticky sessions are needed |
| Who is online (employees and web-chat visitors) | Redis: a sorted set of heartbeats and a set of sockets per user; exactly one process writes "online" / "offline" to the database |
| Cron jobs, queue workers, recovery of queues on start | Only the **leader** — the process holding a MySQL named lock on its own connection. If it stops, MySQL releases the lock and another process takes over within 15 s |
| Installation and upgrade of the database | MySQL named locks |
| Analytics cache | Computed by the leader and stored in the database; other processes reload it every hour |

- `CLUSTER_REDIS=auto` (default) uses Redis when the package is installed and Redis answers; otherwise, or with `off`, everything stays in one process exactly as before.
- Web-chat visitors: who is on the site and the product they are looking at live in Redis too (`gc:<DB_PREFIX>wc:*`); every process confirms its own connections every 30 s and the leader removes connections of a process that died (older than 90 s). A chat released after the operator disconnected checks the operator across all processes.
- Per-IP connection and join limits of the web chat are counted per process, so with N processes the effective limit is N times higher.

### Adding a core feature — checklist

1. Tables / columns / indexes → reference database → regenerate `database.sql`; a rename or drop → `migrations/NNNN-….sql`.
2. A page → its row in `users_permissions_pages` (+ `_lang`) in `database.sql`.
3. Router `routes/<domain>/…` with `isAuthenticated` and `checkPermission` (or a section guard), registered in `server.js` **before** the module router; logic in `controllers/<domain>/`; request schemas in `validator/<domain>/`.
4. Page `views/pages/<domain>/…`, assets `assets/{css,js}/<domain>/`, texts `locales/<lang>/<domain>/<page>.json` registered in `config/i18n/i18n.js`.
5. Background work → a cron entry in `server.js` (idempotent, safe to run again) or a queue worker; errors through `logging`, never swallowed.
6. Run `npm test` and `npm run test:install` and start the system on a copy of a real database: the start-up output must end with "System is up and running" and no schema differences.

---

## 📂 Project Structure

```
.
├── server.js               # App bootstrap: middleware, routes, cron, startup
├── ensure-env.js           # start: .env (secrets, prefix), MySQL check, database install and upgrade, first administrator
├── database.sql            # installation schema + dictionaries; the reference for upgrade and schema check
├── integrity.js            # Generates integrity.json (node integrity.js, --check only compares)
├── integrity.json          # SHA-256 of shipped files for the integrity check (generated with each release)
├── package.json
├── config/
│   ├── config.js           # Central config (env-driven defaults + validation)
│   ├── database/           # MySQL promise pool (TCP or unix socket) + diagnostics
│   ├── redis/              # Redis connector
│   ├── i18n/               # i18n setup, deep-merge locale loader
│   ├── mail/               # Mail templates config
│   └── notifications/      # Notification channel config
├── core/
│   ├── modules/            # ModuleManager: load/enable/disable/hot-reload, hook registry
│   └── schema/             # database.sql parser, schema compare, upgrade on start, install-test.js (npm run test:install)
├── modules/                # Pluggable modules (see Modules section)
│   └── exampleModule/      # Reference implementation
├── routes/                 # Express routers, grouped by feature
│   ├── administrator/      #   login/logout, TFA, admin leads
│   ├── analytics/          #   dashboard analytics APIs
│   ├── catalog/            #   brands
│   ├── clients/            #   clients directory
│   ├── contact-center/     #   channels, webhooks (TG/IG/FB), web-chat, viber,
│   │   └── social/         #   posts, accounts, calendar, templates, stats, media
│   ├── common/             #   audit log, trash, saved filters, dictionaries
│   ├── mailing/            #   campaigns, templates, contacts, public unsubscribe
│   ├── reports/            #   background reports
│   ├── deals/              #   deals, items, documents, tasks
│   ├── accounting/         #   accounting (served under /finance/)
│   ├── finance/            #   money, bank, payments, settlements, contracts, calendar, budgets, P&L, EDO
│   ├── hr/                 #   human resources, payroll
│   ├── projects/           #   projects, tasks, sprints, time
│   ├── purchasing/         #   requisitions, price requests, supplier bills
│   ├── index/              #   dashboard, calendar/scheduler APIs
│   ├── leads/              #   leads, activities, files, UI settings, public capture
│   ├── modules/            #   module lifecycle REST API
│   ├── notifications/      #   notification center
│   ├── orders/             #   orders, statuses, tokens, integrations, receiver,
│   │   └── abandoned-cart/ #   carts, events, services, dispatch, reports, recover links
│   ├── profile/            #   user profile
│   ├── settings/           #   integrations, API tokens, system monitor
│   └── users/              #   users, groups, permission matrix, online list
├── controllers/            # Business logic
│   ├── authorization/      #   auth flows, TFA settings
│   ├── contact-center/     #   conversations, channels (telegram/instagram/facebook/webchat),
│   │   │                   #   comments, uploads, files, realtime, IG token refresh, attachments queue
│   │   └── social/         #   publisher queue, network adapters (instagram/facebook/telegram/viber),
│   │                       #   format (HTML → network), first comment, approvals log, stats, snippets
│   ├── catalog/products/   #   catalog, stock, pricing, sync, imports, reviews, alerts
│   ├── clients/            #   client cards, matching, duplicates, RFM
│   ├── mailing/            #   campaigns, rendering, sending worker, IMAP events
│   ├── automation/         #   automation engine, sections, templates, auto-tasks
│   ├── accounting/         #   ledgers, journal, posting rules, inventory cost, assets, closing, statements, taxes, packs
│   ├── finance/            #   money, bank, payments, settlements, contracts, calendar, budgets, P&L, fiscal
│   ├── organizations/      #   organizations, responsible persons, certificates
│   ├── approvals/          #   approval routes and decisions
│   ├── purchasing/         #   requisitions, price requests, bills, supplier rating
│   ├── hr/                 #   employees, orders, timesheet, payroll
│   ├── projects/           #   projects, tasks, sprints, time, wiki, vault
│   ├── documents/          #   templates, PDF, online signing, electronic documents
│   ├── fields/             #   custom fields
│   ├── common/             #   audit, trash, system monitor
│   ├── mail/               #   SMTP sender
│   ├── notifications/      #   dispatcher, channels (email/inapp/telegram/webpush),
│   │                       #   BullMQ queue + worker, recipients, redis bridge
│   ├── orders/             #   inbox/outbox/cart processors, scheduler, poller,
│   │   └── providers/      #   SMSclub adapter
│   └── socket/             #   Socket.IO setup, presence, rooms
├── middlewares/            # CORS allow-list, language negotiation, rate limiters
├── validator/              # JSON schemas (AJV/jsonschema) per entity
├── helpers/                # crypto (token encryption), TFA helpers, webpush
├── logging/                # pino logger + feature-specific loggers
├── cron/                   # analytics rebuild, media processing, calendar reminders
├── locales/                # 12 locale folders, one JSON file per page
├── views/                  # EJS: pages/, partials/, emails/templates/
├── assets/                 # css/js/images/mp3, sw-push.js (service worker),
│   └── contact-center/     #   chat attachments and the social media library (generated)
└── public/uploads/         # Contact-center attachments (served sandboxed at /uploads)
```

---

## 🔌 Modules (Plugin System)

The platform ships with a lightweight extension framework in `core/modules/`. Any folder inside `/modules` that contains a `module.json` is treated as a module.

**Integrity check on load.** Before a module is required, the manager verifies that `module.json` belongs to this folder (`"name"` equals the folder name), that `index.js` exists and that every relative `require()` in the module's files points to an existing file. A file copied into the wrong module, or a module copied only partly, is reported with the file, the line and the missing path (`Module novaposhta is incomplete or contains files of another module: … index.js:23 requires "./controllers/shops" — not found`) and the module is skipped — the rest of the system starts normally.

### Anatomy of a module

```
modules/exampleModule/
├── module.json             # manifest: name, version, description, author, config
├── index.js                # entry point: class extending BaseModule
└── controllers/…           # module business logic
```

`module.json` example:

```json
{
  "name": "exampleModule",
  "version": "1.0.0",
  "description": "Example module demonstrating the module system",
  "author": "Your Name",
  "hasConfig": true,
  "config": { "setting1": "value1", "setting2": "value2" }
}
```

### Writing a module — 60-second tour

A module is a class that extends `BaseModule` (`core/modules/modules.js`). In the constructor you register **hooks** (content injected into core pages) and **routes** (REST endpoints):

```js
const BaseModule = require('../../core/modules/modules');

class ExampleModule extends BaseModule {
    constructor(config) {
        super(config);
        this._registerHooks();
        this._registerRoutes();
    }

    _registerHooks() {
        // Inject an HTML banner at the top of the orders page
        this.registerHook('displayOrderTop', () => `<h3>📦 ${this.config.version}</h3>`);
        // Inject CSS into <head>, JS before </body>
        this.registerHook('displayHeader', () => `<style>.x { color: green }</style>`);
        this.registerHook('displayFooter', () => `<script>console.log('hi')</script>`);
    }

    _registerRoutes() {
        this.registerRoute({
            method: 'GET',
            path: '/status',                       // → GET /api/module/exampleModule/status
            handler: async (req, res) => res.json({ ok: true }),
        });
    }

    async install()   { /* create tables, seed settings… */ return super.install(); }
    async uninstall() { /* drop tables… */                 return super.uninstall(); }
    async enable()    { return super.enable(); }
    async disable()   { return super.disable(); }
}

module.exports = ExampleModule;
```

Key mechanics:

- **Route namespacing** — every registered route is mounted under `/api/module/<moduleName><path>`, so modules can never collide with core routes or each other.
- **Safe dispatch** — handlers are wrapped in try/catch and automatically return `403` if the module has been disabled at runtime; a throwing module cannot crash the request pipeline.
- **Lifecycle overrides** — `install()` / `uninstall()` are the right place for schema migrations; `enable()` / `disable()` for runtime wiring. The base class tracks status and persists it.

### Module lifecycle API

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/modules/` | List installed modules with status |
| `GET` | `/api/modules/:name` | Module details |
| `POST` | `/api/modules/:name/install` | Install |
| `POST` | `/api/modules/:name/enable` | Enable (registers routes & hooks) |
| `POST` | `/api/modules/:name/disable` | Disable (un-registers its hooks/routes) |
| `POST` | `/api/modules/:name/reload` | **Hot reload without restarting the server** |
| `POST` | `/api/modules/:name/uninstall` | Uninstall |

### Template hooks

`ModuleManager.hooksMiddleware()` injects a `hook(name, params)` helper into `res.locals`, so EJS templates expose named attachment points (`displayHeader`, `displayOrderTop`, `displayFooter`, …) that any enabled module can fill — enabling UI extension without editing core views. Hook callbacks run sequentially per hook name; a failing callback is logged and skipped, never rendered as an error page.

> Modules load asynchronously at startup; a failing module never brings down the core.

### Shipped modules

| Module | What it does |
|---|---|
| `telegramshop` | Telegram bot + Mini App storefront on the platform catalog, checkout, orders into the order board, broadcasts; online payment link in the bot message right after the order; editable abandoned-cart reminder |
| `liqpay` | LiqPay acquiring: several accounts bound to shops, payment links from the order card, hold (capture a smaller amount / release), refunds through order refunds, signed callbacks, scheduled reconciliation, list column and filter, payment method of the Telegram shop |
| `monobank` | Monobank acquiring and "Pay in parts": payment links, hold, refunds, returns of goods for installments, signed webhooks, state polling; bank statements through the API |
| `checkbox` | Fiscal receipts (Checkbox PRRO): automatic receipt on payment through Monobank or LiqPay or on chosen statuses, prepayment and final receipts, return receipts, e-TTN |
| `novaposhta` | Nova Poshta: several API accounts, shipping labels (TTN) from the order card and in bulk, tracking, delivery price |
| `feeds` | Product feeds generated from the catalog: Google Merchant Center, Prom.ua (YML); settings live in the module, not in the catalog menu |
| `accountingUA` | Ukraine country pack for accounting: chart 291, posting rules, rates, VAT, sole proprietors, returns with XML, primary documents, payroll rules |
| `privatbank` | PrivatBank for business: statements and balances, payment orders and tax payments for signing in Privat24 |
| `vchasno` | Vchasno.EDO: sending documents to counterparties, incoming documents, signing with Vchasno.KEP or a ready `.p7s` file |
| `skyneuronMonomarketFeed` | Product feed (XML) and offers feed (JSON) for the Monomarket marketplace |
| `currencyRates` | Exchange-rate providers for the currency dictionary: National Bank of Ukraine, PrivatBank (cash and card), Monobank |
| `exampleModule` | Reference implementation of hooks, routes and lifecycle |

To add a module, copy its folder into `modules/` and restart — a module that is new to the system is installed and enabled automatically; its tables are created by the module itself.

---

## 📋 Requirements

- **Node.js ≥ 20.12** (the app uses `process.loadEnvFile`; earlier versions will not start). Node.js 22 LTS is recommended.
- **MySQL 8.0 or newer** with an **empty database** in `utf8mb4` and a user with full privileges on it. MariaDB is not supported — the installer refuses to run on it.
- **Redis** (default `127.0.0.1:6379`) — required for BullMQ queues, notification workers, caching
- **pm2** (`npm i -g pm2`) or systemd to keep the process running
- A reverse proxy (**Nginx/Cloudflare**) for TLS termination in production
- Outbound HTTPS access for Telegram / Instagram / Viber / SMSclub APIs (as needed)

---

## 🚀 Installation & Quick Start

Installation is **zero-touch**: you never import SQL by hand and never create the first user yourself. You fill five values in `.env`, start the system, and it does the rest.

```bash
# 1. Clone and install dependencies
git clone https://github.com/<your-org>/growth-contour.git
cd growth-contour
npm ci            # or: npm install

# 2. Create an EMPTY MySQL 8 database and a user with full privileges on it
mysql -u root -p <<'SQL'
CREATE DATABASE growth_contour CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'gc'@'localhost' IDENTIFIED BY 'a-strong-password';
GRANT ALL PRIVILEGES ON growth_contour.* TO 'gc'@'localhost';
-- The change log is written by triggers. With binary logging on (MySQL 8 default)
-- a user without SUPER may create triggers only when this is enabled:
SET PERSIST log_bin_trust_function_creators = 1;
SQL

# 3. Start once — the system creates .env and stops
pm2 start server.js --name growthcontour --stop-exit-codes 78
```

Console output of the first start:

```
Growth Contour

✔ .env created · secrets generated, table prefix k4m9x2qa_
! Replace every __REQUIRED__ value in .env, then start the system again:
  APP_URL, DB_USER, DB_PASSWORD, DB_NAME, ADMIN_EMAIL
```

```bash
# 4. Replace every __REQUIRED__ placeholder in .env
nano .env
#   APP_URL=https://crm.example.com
#   DB_USER=gc
#   DB_PASSWORD=a-strong-password
#   DB_NAME=growth_contour
#   ADMIN_EMAIL=admin@example.com

# 5. Start again — the database is installed and the administrator is created
pm2 restart growthcontour
pm2 logs growthcontour --lines 30
```

```
Growth Contour

✔ Configuration · .env                         3 ms
✔ MySQL 8.0.46 · growth_contour                41 ms
✔ Database installed · 523 tables              6.8 s
✔ Administrator · admin@example.com
  Password: 8JSQTefeRZ4WFBHHJ3Ju
  Save this password and change it after the first sign-in — it is not shown again.
✔ Access gate · the browser asks for it before the sign-in page
  Login: g3f9a1c   Password: q7Hk2mPz…   (GATE_USERS in .env)
✔ Modules · 4

System is up and running · https://crm.example.com · port 3000 · production · 9.4 s
```

6. Open `APP_URL` (or `http://localhost:3000/login/`), sign in with `ADMIN_EMAIL` and the printed password, then change the password in **Profile**.
7. Save the process list so pm2 restores it after a reboot: `pm2 save && pm2 startup`.

Every later start prints the same steps without the installation lines, and then the console stays quiet — only errors are printed, everything else goes to `logs/`.

> 💡 Without pm2: `node server.js` or `npm start` behave exactly the same. `--stop-exit-codes 78` only tells pm2 not to restart the process in a loop while the configuration is incomplete.

### 🧭 What happens on every start

`ensure-env.js` is the first line of `server.js`. It runs on **every** start, in this order, and decides on its own whether this is a fresh installation or a normal start:

| # | Check | Result |
|---|---|---|
| 1 | `.env` does not exist | Created atomically (temporary file + hard link, mode `0600`) from the built-in template. Secrets, the VAPID key pair and `DB_PREFIX` are generated; values you must provide are set to `__REQUIRED__`. The list of those keys is printed and the process exits with code **78**. |
| 2 | `.env` exists, new keys were introduced by an upgrade | Only the missing keys are appended (secrets are generated), under a lock file (`.env.lock`) so parallel pm2 processes never append twice. **Existing values are never changed.** |
| 3 | `__REQUIRED__` is still present (except `ADMIN_EMAIL`, see 7) | The missing keys are listed; exit code **78**. |
| 4 | MySQL connection | Access denied, unknown database or unknown host → explanation and exit code **78**. MySQL not reachable yet (connection refused / timeout, e.g. during a server reboot) → exit code **1**, so the process manager retries. |
| 5 | MySQL version | MySQL 8.0+ is required; older versions and MariaDB → exit code **78**. |
| 6 | Tables with `DB_PREFIX` exist and at least one user exists | The system is installed — the database is upgraded and then checked (see below), then normal start. |
| 7 | No tables with `DB_PREFIX` | **Installation:** `ADMIN_EMAIL` must be set and valid; `database.sql` is executed with the table prefix replaced; the first administrator is created in the **Administrator** group (id `1`) with a generated 20-character password (bcrypt, cost 12), printed once. |
| 8 | Tables exist but there are no users | **Schema imported manually:** if every table of `database.sql` and the dictionaries (languages, user groups, permission pages) are present, only the first administrator is created. If tables or dictionaries are missing (an interrupted import), nothing is overwritten or dropped: drop the tables with that prefix and start again; exit code **78**. |

**Database upgrade.** On every start of an installed system, before the check, the database is brought up to the code — under a MySQL named lock, so in pm2 cluster mode one process upgrades and the others wait:

1. New versioned migrations from `migrations/` run in name order (see [Upgrading](#-upgrading)).
2. With `SCHEMA_SYNC=auto` (default) everything `database.sql` has and the database lacks is added **without data loss**: new tables with their dictionary rows, new columns in their place, indexes, foreign keys, wider column types (`int` → `bigint`, `varchar(64)` → `varchar(255)`, `decimal(10,2)` → `decimal(15,4)`, `text` → `mediumtext`, new `enum` values at the end) and `NOT NULL` → `NULL`. Narrower types, `NULL` → `NOT NULL`, renames and drops are never automatic — they need a migration.
3. When `database.sql` changed since the last start, new permission pages are added and the Administrator group gets full rights on them. Existing rows are never changed.
4. Migrations named `*.post.sql` / `*.post.js` run last (for example to fill a column added in step 2).

Applied migrations are recorded in the table `<DB_PREFIX>schema_migrations`; every change is appended to `logs/schema-upgrade.log` and the first ones are printed. A failed migration stops the start (exit code **78**) and is not recorded; the next start continues with it. A change that cannot be applied (for example a foreign key over orphaned rows) is printed and left to the schema check. On a fresh installation all shipped migrations are recorded as applied, because `database.sql` already contains them.

```
✔ Database upgraded · 1 migration, 3 schema changes            412 ms
  migration 0007-orders-split-address.sql
  table gc_orders_notes created
  column gc_orders.source_url added
  index gc_orders.idx_source added
```

**Schema check.** On every start of an installed system (and after a manual import) the database is compared with `database.sql`: every table, every column (type, `NULL` / `NOT NULL`, default), every index and every foreign key. Extra objects in the database — tables of modules, your own columns — are not errors.

| Difference | `SCHEMA_CHECK=strict` (default) | `warn` | `off` |
|---|---|---|---|
| Missing table, column, index or foreign key; wrong column type; wrong `NULL` / `NOT NULL` | stop, exit code **78** | reported, start | not checked |
| Different default, index columns or uniqueness, foreign-key target | reported, start | reported, start | not checked |

The console shows the first differences; the full list is written to `logs/schema-check.log`. The check reads `information_schema` with three queries and takes well under a second on a full schema.

```
✖ Schema · 3 differences from database.sql
  column gc_users.phone is missing
  column gc_orders.total: type decimal(10,2), expected decimal(15,4)
  index gc_orders.idx_status is missing
  Full report: /opt/growth-contour/logs/schema-check.log
  Add a migration to migrations/ (see README → Upgrading) or fix the listed objects
  SCHEMA_CHECK=warn in .env starts the system anyway
```

Then the regular boot continues: configuration, Redis, modules, routes, schedulers, HTTP server. The last line, `System is up and running`, is printed once the HTTP server listens and all modules are loaded.

**Safety guarantees**

- Upgrades only add or widen; nothing is dropped, renamed or narrowed without a migration written for it. Large tables are altered in place by MySQL, so the first start of a release that widens a big table can take longer.
- The database part runs in a short-lived child process (`node ensure-env.js --db`), so `server.js` stays strictly sequential: nothing touches the database before it is ready.
- Installation runs under a MySQL named lock (`GET_LOCK`), so in pm2 cluster mode exactly one process installs and the others wait and then see an installed database.
- The table prefix is replaced **only in identifiers inside backticks** (`` `prefix_ ``), never in data.
- The prefix in `database.sql` is read from its header line `table prefix: …` (`prefix_` if absent).
- The administrator password is never written to `.env` or to the log files.
- In pm2 cluster mode the start-up steps are printed by instance `0` only; errors are printed by every instance.

### 🚦 Exit codes

| Code | Meaning | What to do |
|---|---|---|
| `0` | Normal shutdown (`SIGINT` / `SIGTERM`) | — |
| `1` | Runtime error or a temporary problem (MySQL not reachable yet, uncaught exception) | The process manager restarts the process; check `pm2 logs` / `logs/error` |
| `78` | Configuration error (`EX_CONFIG`): `.env` incomplete, MySQL access denied, unknown database, unsupported MySQL, interrupted installation | Fix the cause shown in the console, then `pm2 restart growthcontour`. pm2 with `--stop-exit-codes 78` and systemd with `RestartPreventExitStatus=78` wait instead of restarting in a loop |

### 🔐 Access gate

A second login/password that the browser asks for **before** the sign-in page — like an `.htpasswd` in front of the system. Bots and password guessing never reach the sign-in form.

- Generated on installation: `GATE_ENABLED=true` and one access in `GATE_USERS` (`login:password`), printed once next to the administrator password and kept in `.env`.
- More accesses: `GATE_USERS=login1:password1,login2:password2`, then restart. Removing an access or changing a password signs that browser out of the gate.
- What it covers: the sign-in page, 2FA, sign-out, invitations, email confirmation and every page or API that needs an employee session.
- What it never covers: shop APIs (`/api/orders/receive/` …), webhooks (Telegram, Meta, Viber, payments), the website chat widget, the Telegram storefront, mailing links, abandoned-cart recovery links and token downloads — they work without it.
- After the browser passes the gate once, a signed `HttpOnly` cookie (`gc_gate`, 30 days) keeps AJAX, file downloads and Socket.IO working without repeating the prompt.
- Existing installations: when the keys are appended on upgrade, the gate is added **switched off** (`GATE_ENABLED=false`) so a running system is not locked unexpectedly; switch it on in `.env` and restart.

### 📄 The `.env` file

- **Never commit `.env`.** It holds the secrets that sign sessions and encrypt 2FA secrets and integration tokens; anyone with it can forge sessions or decrypt tokens. `.env` must be listed in `.gitignore`.
- The repository ships **`.env.example`** — the same template the installer writes, with placeholders and defaults but without secrets. You may copy it to `.env` and fill it in before the first start; missing secrets and the prefix are then generated and appended automatically.
- Values you provide: `APP_URL`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `ADMIN_EMAIL` (and `DB_HOST` / `DB_PORT` if MySQL is not on `127.0.0.1:3306`). Everything else has working defaults.
- `DB_PASSWORD` may be intentionally empty (for example unix-socket authentication): remove the placeholder and leave the value empty.
- `ADMIN_EMAIL` is used **only for installation**; on an installed system it is not checked, so it does not block existing instances after an upgrade.
- Values are read with `process.loadEnvFile`; variables already set in the process environment take precedence.
- Back up `.env` together with the database: losing the generated secrets logs everyone out, breaks 2FA and makes encrypted tokens unreadable.

### 🐳 Alternative: bring up the data tier with Docker

If you don't have MySQL/Redis installed locally yet, this one-liner starts both (the app itself still runs with `npm start`):

```bash
docker run -d --name gc-mysql -p 3306:3306 \
  -e MYSQL_ROOT_PASSWORD=root -e MYSQL_DATABASE=growth_contour mysql:8

docker run -d --name gc-redis -p 6379:6379 redis:7 --save 60 1

# then point .env at them:
#   DB_HOST=127.0.0.1  DB_PORT=3306  DB_USER=root  DB_PASSWORD=root  DB_NAME=growth_contour
```

Then start the system as described above — the empty `growth_contour` database is installed automatically on the first start.

For development, `nodemon` is available as a dependency:

```bash
npx nodemon server.js
```

### ✅ Verify your installation

```bash
curl -I http://localhost:3000/login/        # → HTTP 200
node -e "process.loadEnvFile(); console.log('env OK')"   # .env parses cleanly
redis-cli ping                              # → PONG (queue backend alive)
mysql -u"$DB_USER" -p -e "SHOW TABLES LIKE '<DB_PREFIX>%';"  # schema installed
```

For a full check of installation and upgrade run `npm run test:install`: it installs `database.sql` into a temporary database with the real start-up code, damages the schema the way an old version would, upgrades it, runs test migrations and drops the database again (needs a MySQL user with `CREATE` / `DROP DATABASE`, or `TEST_DB_NAME` of an existing database; `--static` checks only the files). Exit code `0` means everything passed.

If all four checks pass, log in at `http://localhost:3000/login/` and you're ready to go.

---

## ⚙️ Configuration (.env reference)

All runtime configuration lives in `.env` (auto-created by `ensure-env.js`; template: `.env.example`). Existing values are **never overwritten** — missing fields are appended on next run. Keys marked **required** are created as `__REQUIRED__` and must be filled before the system starts.

### 🔑 System secrets (auto-generated — do not touch)

| Variable | Purpose |
|---|---|
| `JWT_SECRET` | Access-JWT signing key. Changing it logs everyone out. |
| `JWT_REFRESH_SECRET` | Refresh-JWT signing key (separate from access). |
| `TFA_ENC_KEY` | AES encryption of 2FA secrets stored in DB (32 bytes hex). |
| `APP_ENCRYPTION_KEY` | Encryption of integration/channel tokens at rest. |
| `WEBCHAT_FILE_SECRET` | Signing of web-chat attachment download links. |
| `SESSION_SECRET` | `express-session` server session signing. |
| `TELEGRAM_TOKEN_KEY` | Key for encrypting Telegram bot tokens entered in the admin panel. |

> ⚠️ Losing these keys means: all sessions invalidated, 2FA broken, and encrypted tokens unreadable. Back up `.env` securely.

### 🖥 Server

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `production` | `production` enables secure cookies; `development` shows error details |
| `PORT` | `3000` | HTTP listen port |
| `APP_URL` | **required** | Public HTTPS URL of the system (links in notifications, webhooks, media for social networks) |
| `CORS_ORIGINS` | — | Comma-separated allow-list of CORS origins |
| `APP_LOCALE` | `uk` | System language: first administrator, texts and number formats of background jobs and bots |
| `APP_TZ` | server time zone | Business time zone (IANA, e.g. `Europe/Warsaw`) for cron schedules, quiet hours, report day boundaries and logs. Set it on servers running in UTC |

### 🔑 JWT & 2FA tuning (optional)

| Variable | Default | Description |
|---|---|---|
| `JWT_EXPIRES` | `7d` | Config-level access-token lifetime (the login flow issues a 24 h access token) |
| `JWT_EXPIRES_REMEMBER` | `30d` | Access-token lifetime when "remember me" is checked |
| `JWT_COOKIE_EXPIRING` | `90` | Cookie expiry window in days |
| `TFA_ISSUER` | `Growth contour` | Issuer name shown in authenticator apps / QR provisioning URI |
| `TFA_STEP` | `30` | TOTP time step in seconds (RFC 6238) |
| `TFA_WINDOW` | `1` | Allowed verification window (± steps) |
| `TFA_BACKUP_COUNT` | `10` | Number of one-time backup codes generated per enrollment |

### 🗄 Database

| Variable | Default | Description |
|---|---|---|
| `DB_HOST` | `127.0.0.1` | MySQL host — a path starting with `/` is treated as a **unix socket** |
| `DB_PORT` | `3306` | MySQL port (ignored for socket connections) |
| `DB_USER` / `DB_PASSWORD` / `DB_NAME` | **required** | Credentials of an empty MySQL 8 database (`DB_PASSWORD` may be left empty for socket authentication) |
| `DB_PREFIX` | generated (`k4m9x2qa_`) | Table name prefix used across all queries. Do not change after installation |
| `SCHEMA_SYNC` | `auto` | Database upgrade on start: `auto` runs new migrations and adds what `database.sql` has and the database lacks (tables, columns, indexes, foreign keys, wider types) without data loss; `off` runs migrations only |
| `SCHEMA_CHECK` | `strict` | Schema check against `database.sql` on every start: `strict` stops on missing objects or wrong column types, `warn` only reports, `off` skips |

### 🔐 Access gate

| Variable | Default | Description |
|---|---|---|
| `GATE_ENABLED` | `true` (new install), `false` (added on upgrade) | Ask for an extra login/password before the sign-in page |
| `GATE_USERS` | generated | Accesses `login:password`, comma-separated |

### 👤 Administrator

| Variable | Default | Description |
|---|---|---|
| `ADMIN_EMAIL` | — (required for installation) | First administrator, created on installation in the Administrator group with the language `id = 1` (like every new user); the generated password is printed once |

### 🔗 Access / invitations

| Variable | Default | Description |
|---|---|---|
| `INVITE_TTL_HOURS` | `72` | Invitation link lifetime |
| `RESET_TTL_MINUTES` | `30` | Password-reset link lifetime |

### 🧠 Redis & notification engine

| Variable | Default | Description |
|---|---|---|
| `NOTIFY_DRIVER` | `sync` | `sync` = MySQL-backed inline delivery (works anywhere, no Redis needed); `bull` = BullMQ workers over Redis (recommended at scale) |
| `REDIS_HOST` / `REDIS_PORT` | `127.0.0.1` / `6379` | Redis endpoint used by the BullMQ notification driver |
| `REDIS_PASSWORD` | — | Auth password (omit if none) |
| `REDIS_DB` | `0` | Redis logical database index |
| `CLUSTER_REDIS` | `auto` | Socket.IO adapter and shared presence through Redis for several processes: `auto` when `@socket.io/redis-adapter` is installed and Redis answers, `off` — one process |
| `NOTIFY_FANOUT_THRESHOLD` | `5000` | Recipient count above which fan-out is deferred/batched |
| `NOTIFY_OUTBOX_POLL_MS` | `15000` | Outbox fallback poller interval (events that missed the queue) |
| `MAIL_RATE_MAX` | `10` | Max e-mails per second through the SMTP sender |
| `WEBPUSH_RATE_MAX` | `100` | Max web-push messages per second |

> Notification retries: 5 attempts with exponential backoff starting at 3 s. Per-channel API limits are built in (Telegram is capped slightly below its official ~30 msg/s).

### 🛒 Abandoned cart & order pipeline

| Variable | Default | Description |
|---|---|---|
| `ABANDONED_CART_TZ` | `Europe/Kyiv` | Business timezone for send windows & schedules |
| `ABANDONED_CART_REQUIRE_CONSENT` | `1` | Only message carts whose customer consented (`0` disables — testing only) |
| `CART_RL_MAX` | `20` | Cart ingestion requests per window, per token |
| `CART_RL_WINDOW_MS` | — | Rate-limit window for ingestion endpoints |
| `CART_RL_MAX_RECONCILE` | `60` | Separate (higher) limit for `/reconcile` callbacks |
| `RECOVER_RL_MAX` | `30` | Recovery-link click rate limit |
| `RECOVER_RL_WINDOW_MS` | — | Recovery-link rate-limit window |
| `CART_RETENTION_DAYS` | `30` | Age after which open carts expire |
| `CART_PURGE_DAYS` | `90` | Age after which closed carts are purged from DB |
| `CART_MAINT_INTERVAL_MIN` | `60` | Maintenance sweep interval (expire + purge) |
| `SERVICE_CONFIG_KEY` | — | Encryption key for per-service provider settings stored in DB |
| `RECOVERY_SITE_FALLBACK` | — | Fallback shop base URL for recovery links (per-integration `base_url` wins) |
| `ABANDONED_CART_LOG_DIR` | — | Dedicated log directory for the abandoned-cart logger |
| `ABANDONED_CART_LOG_RETENTION_DAYS` | — | Log file retention for that logger |

### 📸 Instagram (Meta App level, shared across accounts)

| Variable | Description |
|---|---|
| `IG_APP_ID`, `IG_APP_SECRET` | Meta App credentials |
| `IG_REDIRECT_URI` | OAuth redirect URI |
| `IG_VERIFY_TOKEN` | Webhook verify token |
| `IG_GRAPH_VERSION` | Graph API version (default `v21.0`) |
| `IG_PUBLIC_BASE` | Public base URL for proxied IG media |

### ✉️ Mail (SMTP)

| Variable | Default | Description |
|---|---|---|
| `MAIL_HOST` | — | e.g. `smtp.gmail.com` |
| `MAIL_PORT` | `587` | `587` (STARTTLS) or `465` (SSL) |
| `MAIL_USER`, `MAIL_PASS`, `MAIL_FROM` | — | Credentials and From address |

### 📘 Facebook Messenger & social publishing

No `.env` variables: Page tokens, App ID / App Secret and webhook verify tokens are stored **per channel / per account** (encrypted with `APP_ENCRYPTION_KEY`) and entered in the UI. `APP_URL` **must** be a public HTTPS URL — Meta, Telegram and Viber download post media from signed links under it, and Telegram notification links need an absolute address.

| Variable | Default | Description |
|---|---|---|
| `DOWNLOAD_LINK_SECRET` | auto | Signing of customer download links for digital products |

### 🧾 Logging & monitoring

| Variable | Default | Description |
|---|---|---|
| `LOG_DIR` | `./logs` | Root of `logs/app`, `logs/error`, `logs/http` (one file per day) |
| `LOG_LEVEL` | `info` | Minimal level written to `logs/app` |
| `LOG_STDOUT_LEVEL` | `error` | Minimal level printed to the console (`pm2 logs`) after start; `info` for diagnostics |
| `LOG_RETENTION_DAYS` / `LOG_ERROR_RETENTION_DAYS` / `LOG_HTTP_RETENTION_DAYS` | `30` / `90` / `14` | Retention per category |
| `LOG_SLOW_REQUEST_MS` / `LOG_SLOW_SQL_MS` | `1500` / `1000` | Thresholds for the slow-request and slow-SQL logs |
| `HISTORY_DIR` | `./logs` | Change history (NDJSON) for products, categories, brands |
| `SENTRY_DSN` | — | Optional. `https://<key>@<host>/<project>`: errors of the error list (server and browser) are also sent to Sentry |
| `SENTRY_ENVIRONMENT` / `SENTRY_RELEASE` | `production` / `growthcontour@<version>` | Environment and release shown in Sentry |
| `CSP_MODE` | `report` | `report` — the old policy is enforced and the strict nonce policy only reports violations to the log (module `csp`); `strict` — the strict policy is enforced; `off` — old policy, no reports |
| `MONITOR_TELEGRAM_BOT_TOKEN` / `MONITOR_TELEGRAM_CHAT_ID` | — | Shared Telegram chat for monitoring alerts |
| `MONITOR_DISK_PCT` / `MONITOR_MEMORY_PCT` | `90` / `90` | Disk and memory usage alert thresholds, % |
| `MONITOR_LOOP_MS` / `MONITOR_DB_MS` | `200` / `1000` | Event loop lag and database response alert thresholds |
| `MONITOR_QUEUE_STUCK_MIN` / `MONITOR_REPEAT_MIN` | `15` / `360` | Stuck queue job and reminder interval for an ongoing problem (0 — no reminders) |
| `MONITOR_LOGIN_FAILS_15MIN` / `MONITOR_LOGIN_FAILS_IP_15MIN` | `30` / `10` | Failed sign-ins in 15 minutes (all / one IP) that raise a security alert |
| `INPUT_MAX_DEPTH` / `INPUT_MAX_NODES` | `20` / `50000` | Maximum nesting and number of values in one request body (`middlewares/input-guard.js`) |
| `ARCHIVE_MAX_FILES` / `ARCHIVE_MAX_UNPACKED_MB` / `ARCHIVE_MAX_RATIO` | `10000` / `500` / `100` | Limits for uploaded archives (`helpers/archive.js`) |
| `SUPPORT_SLA_HOURS` | `urgent:4,high:8,normal:24,low:72` | Support tickets: hours to the due time for each priority |
| `AUDIT_RETENTION_DAYS` | `0` — forever | How many days the full change log keeps records (`controllers/common/trail.js`) |
| `QUOTA_USERS` / `QUOTA_PRODUCTS` / `QUOTA_CLIENTS` / `QUOTA_ORDERS_MONTH` / `QUOTA_INTEGRATIONS` / `QUOTA_API_KEYS` / `QUOTA_WEBHOOKS` / `QUOTA_STORAGE_MB` | empty — no limit | Install-level limits (`controllers/common/quotas.js`); per-integration and per-API-key daily limits are set in the interface |
| `PDF_CHROME_PATH` / `PDF_CONCURRENCY` / `DOCUMENTS_DIR` | auto / `2` / `./storage/documents` | Chromium for PDF documents, PDFs rendered at once, folder of issued PDFs (not public) |

### 📊 Analytics & reports

| Variable | Default | Description |
|---|---|---|
| `ANALYTICS_CACHE_TTL_MIN` | `60` | Cache lifetime for non-standard analytics filters |
| `ANALYTICS_CONCURRENCY` | `2` | Parallel analytics computations |
| `REPORTS_DIR` | `./storage/reports` | Generated report files (not public) |
| `REPORTS_CONCURRENCY` / `REPORTS_RETENTION_DAYS` | `1` / `30` | Report workers and file retention |

### 📧 Mailing (campaigns)

| Variable | Default | Description |
|---|---|---|
| `MAILING_TOKEN_SECRET` | auto | Signing of unsubscribe / tracking links |
| `MAILING_PUBLIC_URL` | `APP_URL` | Public base URL for those links |
| `MAILING_WORKER` | `1` | `1` — this process sends; `0` — a separate worker does |
| `MAILING_BATCH_SIZE` | `50` | Messages taken from the queue per tick |

### 👥 Clients

| Variable | Default | Description |
|---|---|---|
| `CLIENTS_DEFAULT_COUNTRY` | `US` | ISO-2 country for phone numbers entered without an international code |

### 🔔 Web Push (VAPID)

| Variable | Description |
|---|---|
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | One EC P-256 keypair — regenerate both together or neither |
| `VAPID_SUBJECT` | Contact URI for the push service (`mailto:` or `https:`) |

---

## 🗄 Database

- Access goes through a single **`mysql2` promise pool** (`config/database/connection_pool.js`) with `connectionLimit: 50`, queue limit 500, keep-alive enabled, and `dateStrings: true`.
- Pool diagnostics (acquire/release/enqueue/connection events) are emitted to the structured logger — useful for spotting saturation.
- All table names are built from `DB_PREFIX`, allowing multiple instances to share one schema.
- Both TCP and unix-socket transports are supported (auto-detected from `DB_HOST`).

### 🧩 Domain model at a glance

| Area | Core entities & relationships |
|---|---|
| Pipeline | **Leads** → activity history, files, notes; convertible context for **Deals** |
| Deals | Deal ⇄ **line items**, **documents**, **tasks**, activities, renewals |
| Projects | Project ⇄ members, columns, sprints, releases ⇄ **tasks** ⇄ time entries, checklists, comments |
| People | **Clients** (persons, organizations, groups; contacts, addresses, bank accounts, tax status) ⇄ orders ⇄ carts ⇄ chats |
| Access | **Users** ⇄ user groups ⇄ permission matrix (resource × action); online presence |
| Orders | Orders ⇄ configurable statuses ⇄ integrations ⇄ **API tokens** (SHA-256 hash, domain/IP binding, usage/error counters) |
| Carts | Cart events ⇄ recovery **campaigns/events** ⇄ dispatch records ⇄ reports; consent flags & retention windows |
| Conversations | Contact-center conversations ⇄ channels (Telegram / Instagram / Facebook / Viber / Web Chat) ⇄ messages ⇄ attachments; post comments (Instagram / Facebook) |
| Social | Accounts ⇄ posts ⇄ per-network variants ⇄ targets (account × format, queue state, result) ⇄ media library; post history log, templates, stats |
| Notifications | Notification outbox ⇄ per-user subscriptions ⇄ delivery attempts (in-app / email / Telegram / web push) |
| Scheduling | Calendar events ⇄ responses, reminders, per-user visibility |
| Catalog | Products, variants, options, attributes, categories, brands ⇄ warehouses, stock documents & movements, reservations ⇄ suppliers |
| Finance | **Organizations** ⇄ money accounts ⇄ operations ⇄ bank statement lines, payment orders; contracts ⇄ settlements ⇄ bills; budgets |
| Accounting | **Ledger** ⇄ chart of accounts ⇄ **journal** ⇄ entries with dimensions; posting rules, valuation of stock movements, fixed assets, periods, tax register |
| HR | Employees ⇄ employments ⇄ orders ⇄ timesheets ⇄ payrolls ⇄ payouts |

### 📦 Installation file `database.sql`

- Contains the **complete structure** (all tables, indexes and foreign keys, `CREATE TABLE IF NOT EXISTS`) and the **dictionaries** (languages, currencies, order statuses, payment and delivery methods, lead and deal stages, client and company dictionaries, user groups, the permission pages and full rights for the Administrator group).
- Contains **no users, no customers, no orders and no personal data**. The first administrator is created by the installer.
- Table names use a placeholder prefix, declared in the header line `table prefix: prefix_`; the installer replaces it with `DB_PREFIX` from `.env`.
- Dates in dictionaries are set to the moment of installation (`NOW()`); references to users are `NULL`.
- The file is generated by the maintainers from the reference database. It is also the reference for the automatic upgrade on start: what it has and an older database lacks is added there (see [Upgrading](#-upgrading)).
- **Do not import it manually** — the installer does it, under a lock, with the right prefix.

### 🧩 Table prefix

- Generated on the first start: a letter followed by seven random letters or digits and `_` (for example `k4m9x2qa_`), like OpenCart does, using `crypto.randomInt`.
- Several instances can share one MySQL database with different prefixes.
- **Do not change `DB_PREFIX` after installation** — the system would see an empty database and install a new one next to the old tables.

---

## 🧭 API Surface Overview

All authenticated UI/API routes require a valid JWT cookie/session unless noted. Representative endpoints:

### Authentication & 2FA
```
GET  /login/                                  Login page
POST /login/                                  Login (rate-limited by IP and by account)
POST /login/tfa/                              Second-factor verification
GET|POST /logout/                             Sign out
GET  /api/tfa/status                          2FA status
POST /api/tfa/init | confirm | disable        2FA enrollment flow
POST /api/tfa/backup-codes/regenerate         New backup codes
```

### Leads / Deals / Users
```
GET  /leads, /leads/:id                       Lead views
POST /api/leads/list|add/:token|history|activities|files|ui-settings/*
GET  /deals, /deals/:id
POST /api/deals/deals-list, /api/deals/:id/{items,activities,tasks}
GET  /users/, /users/groups, /users/access
POST /api/users/{list-users,online-list,delete,access/save,…}
```

### Orders & integrations
```
GET  /orders/, /orders/status, /orders/settings, /orders/:id/, /orders/clients/:id/
POST /api/orders/{statuses/list,get,add,update,delete,orders-list,list-filters,:id_order/products-list}
GET  /orders/tokens/ , /orders/integrations/  Token & integration management UIs
POST /api/orders/{tokens,integrations}/{list,get,add,update,delete,generate,revoke}
External ingestion uses scoped API tokens (hashed with SHA-256, domain/IP-bound).
```

### Abandoned cart
```
GET  /orders/abandoned-cart/{,event,event/create,event/:id,services,dispatch}
POST /api/orders/abandoned-cart/{abandoned-cart-list,events-save,events-list,services-all,send-viber,events-run,dispatch-list,dispatch-detail}
POST /api/orders/abandoned-cart/{receive,recover,reconcile,close}   ← token-authenticated, rate-limited
```

### Contact center
```
GET  /contact-center/channels/, /contact-center/channels/:id/
POST /api/contact-center/channels/{list,create,:id/update,:id/refresh,:id/status,:id/delete,:id/notify/test-telegram}
POST /api/contact-center/push/{vapid-key,subscribe,unsubscribe}     Manager browser push
POST /api/contact-center/webhook/telegram/:secret/                  Telegram webhook
GET|POST /api/contact-center/webhook/instagram                      IG webhook: messages, echoes, comments (raw-body signature check)
GET|POST /api/contact-center/webhook/facebook                       Messenger + Page feed webhook (raw-body signature check)
GET  /contact-center/comments/ ; POST /api/contact-center/comments/{list,count,sync,:id/{reply,private,hide,unhide,status,delete}}
ANY  /viber/webhook/*                                               Viber bot webhook
GET  /chat/frame.html, /chat/config, /chat/widget.js, /chat/chat-sw.js, /chat/file/*
POST /chat/upload, /chat/push/{subscribe,unsubscribe}               Visitor widget endpoints
```

### Social publishing
```
GET  /contact-center/social/{,new/,:id/,calendar/,accounts/,snippets/,stats/}
POST /api/contact-center/social/posts/{list,calendar,save,:id/{get,approve,reject,reschedule,cancel,retry,delete,history}}
POST /api/contact-center/social/{accounts,snippets,media,stats}/*
GET  /contact-center/social/public/:id/:exp/:sig/[variant/]file.ext     Signed media for Meta / Telegram / Viber (no login)
```

#### Embedding the Web Chat widget on your site

The contact center ships a drop-in visitor chat widget. Paste this snippet into any website:

```html
<!-- Growth Contour web chat -->
<script>
  window.GC_CHAT = { url: "https://your-instance.example.com", primaryColor: "#2563eb" };
</script>
<script async src="https://your-instance.example.com/chat/widget.js"></script>
```

What you get out of the box:

| Capability | How |
|---|---|
| **1-line embed** | Single `<script>` tag — the widget creates its own iframe (`/chat/frame.html`) and never collides with host-page CSS/JS |
| **File sharing** | Visitors upload attachments (`POST /chat/upload`); downloads go through signed URLs (`WEBCHAT_FILE_SECRET`), media is processed in the BullMQ attachment queue (`sharp`) |
| **Offline visitor push** | Browser notifications for visitors even when the tab is closed — via `/chat/push/subscribe` + the widget's own service worker (`/chat/chat-sw.js`) |
| **Agent hand-off** | Conversations land in the unified inbox with presence-aware routing (Socket.IO rooms per conversation) |
| **Theming** | Colors and greeting configured per channel in the admin UI; served to the widget by `/chat/config` |

### Finance, accounting, HR, projects
```
GET  /finance/                                Accountant's desk; all finance and accounting pages are under /finance/
GET  /finance/{accounts,money,bank,payments,imprest,settlements,bills,contracts,edo,fiscal,payroll}/
GET  /finance/{calendar,budgets,pl}/
GET  /finance/{journal,inventory,assets,costs,closing,integrity,reports,statements,taxes,tax-calendar}/
GET  /finance/{charts,rules,item-groups,policy,periods,params,regulatory,packs}/
GET  /finance/{start,import,opening}/
POST /api/finance/…                           Actions of these pages
GET  /hr/, /projects/, /projects/{my,workload,timesheet,approvals,reports}/
GET  /modules/accountingUA/{taxes,reports,forms,persons,other-taxes}/
```

### Analytics, notifications, misc
```
GET  /analytics/ ; POST /api/analytics/{summary,timeseries,statuses,channels,top-products,funnel,abandoned-carts,integration-health,integrations}
POST /api/notifications/{list,seen,delete,delete/contact-center}
POST /api/calendar/events{,/list,/add,/:eventId,/:eventId/edit,/:eventId/reschedule,/:eventId/delete,/:eventId/respond,/:eventId/hide}
GET  /clients/, /catalog/…, /mailing/…, /reports/, /audit/, /trash/, /settings/{integrations,tokens,system}/
*    /api/modules/*                                                  Module lifecycle (see above)
```

---

## 🛍 Shop Integrations

Shops are connected in **Settings → Integrations**. Each connection has a platform, a site URL, the site's callback URL and token, and a system token that the site uses to call the platform.

### Supported platforms

| Platform | Versions | Orders | Statuses | Abandoned carts | Catalog sync | Reviews |
|---|---|---|---|---|---|---|
| OpenCart | 2.3, 3.0 (incl. ocStore) | ✅ | ✅ | ✅ | ✅ | ✅ |
| PrestaShop | 1.7 (1.7.0 – 1.7.8), 8 (8.0 – 8.2) | ✅ | ✅ | planned | planned | planned |
| Telegram | `telegramshop` module | ✅ | — | ✅ | reads the catalog directly | — |
| WooCommerce, Shopify, Rozetka, Prom, Amazon | — | ✅ via API | ✅ | — | — | — |
| Custom | any | ✅ via API | — | — | — | — |

Capabilities per platform are declared in `controllers/settings/integrations/platforms.js`; the platform only sends a site what its module reports as supported (`ping` → `features`), and marks sites whose module is older than `module_min`.

### Exchange protocol

All shop modules speak the same protocol, so the platform core has no per-platform code paths:

| Direction | Endpoint | Purpose |
|---|---|---|
| Site → platform | `POST {APP_URL}/api/orders/receive/` | New order or order change: a normalized envelope (client, addresses, items, totals, payments, delivery, discounts, notes, raw data). Bearer = system token. |
| Site → platform | `POST {APP_URL}/api/orders/statuses/pull/` | Status list for the status mapping, in the language passed as `lang` (ISO code) or `id_lang`; falls back to the default language. |
| Site → platform | `POST {APP_URL}/api/orders/abandoned-cart/receive/` · `recover` · `reconcile` · `close` | Abandoned-cart events (OpenCart, Telegram). |
| Platform → site | Site callback URL (`action` in JSON body) | `ping`, status changes, order updates, catalog and review sync jobs. Bearer = the site's token; optional HMAC signature `X-GC-Signature` + `X-GC-Timestamp` (5-minute window). |

Outgoing requests are queued (outbox) with retries and crash recovery, so a site that is temporarily down never loses an update.

### OpenCart module

- Repository: `growthcontour/opencart-3.x` (OpenCart 3.0 / ocStore) and the 2.3 build.
- Orders and status history, status mapping both ways, abandoned carts (tracker, cron, reconcile, restore links), two-way catalog sync (categories, products, options, attributes, manufacturers, reviews, customers) with partial and automatic exchange.
- Callback URL: `{site}/index.php?route=extension/module/growthcontour/receive`.

### PrestaShop modules

- Two builds of the same module `growthcontour`: **1.7** (PHP 5.6+) and **8** (PHP 7.2.5+). They are not interchangeable — each declares its own `ps_versions_compliancy`.
- Install: **Modules → Module Manager → Upload a module**, then **Configure**.
- Settings: platform URL, system token, integration id → **Check connection**; copy the shown callback URL and site token into the integration in the platform.
- Orders are sent on creation and on every status change (hook `actionOrderStatusPostUpdate`) and on edits in the back office (`actionOrderEdited`); numbers are `PS-<id>`, customers `PS-CUST-<id>`; real payments from the order are passed; a failure never breaks the checkout and is written to the module log.
- Status changes from the platform are applied without e-mailing the customer; the comment is stored as a private order message.
- Back-office tools: diagnostics, "send one order", "send all orders" with progress, exchange log (last 1,000 entries), token rotation with a grace period for the old token.
- Callback URL: `{site}/index.php?fc=module&module=growthcontour&controller=api`.
- **Abandoned carts** (module 2.2.0+, tab *Abandoned carts*): a cart without an order that has not changed for the threshold (default 60 min, not older than 168 h, optional minimum amount, contact and newsletter-consent filters) is sent to the platform; emptied or expired carts are closed; an order placed from the cart (hook `actionValidateOrder`) closes it as recovered and links order `PS-<id>`. The platform calls the module action `carts.run` every 10 minutes for active PrestaShop integrations that have a callback URL and an active token with *Abandoned carts* permission; an hourly reconciliation closes carts the site no longer has. If the platform cannot reach the site, call the module's cron URL (shown in the tab) every 10 minutes. The recovery link restores the products, including combinations, into the customer's cart (`controller=restore`).
- **Catalog from the platform** (module 2.3.0+, tab *Catalog*; the platform is the master): categories → `Category`, product characteristics → features (`Feature`, product-specific values), products → `Product`, variants → real combinations (`AttributeGroup`/attribute values/`Combination`) with their own reference, EAN, price impact, weight impact and stock (`StockAvailable`), images (downloaded only from the platform host), brand → `Manufacturer`. Changed products reach the site within a minute (partial exchange); a full exchange with reconciliation runs nightly; the module tab can start a full exchange, stop it, or force an overwrite. Per section: create / update, matching existing records (categories and features by name, products by reference, or only linked ones), the *missing in the platform* policy (keep / out of stock / disable / delete, limited per full exchange by the platform), the fields updated in existing products, and whether platform prices include tax. Products imported from the site are already linked. Product options (choices without their own stock) have no PrestaShop equivalent and are not sent. Orders placed on the site go to the platform, which updates stock and sends it back to the site and other channels (Telegram shop).
- **Delivery** (module 2.4.0+, tab *Delivery*): every order carries the parsed delivery — service, type (branch / parcel locker / address), city and branch with Nova Poshta references — in the shipping address (`city_ref`, `warehouse_ref`, `meta.delivery`), so the Nova Poshta module prepares the waybill draft. The module does not depend on the delivery module used on the site: it snapshots the delivery address, the carrier (name, module) and rows of delivery-module tables for the cart/order (`id_cart` / `id_order`), plus delivery-related cookie and POST fields at checkout. JSON rules (matched by carrier name/module/reference) define the service and where each value comes from; references are detected automatically from key names, unknown UUIDs are sent as `candidates` and checked by the platform against the Nova Poshta directory; the city and branch are otherwise found by name and `№` number. The tab can test rules on any order before saving.

---

## ⚡ Real-Time Engine (Socket.IO)

Socket.IO rides on the same HTTP server and powers live collaboration:

| Event | Direction | Purpose |
|---|---|---|
| `user:online` | client → server | Mark a user online; broadcasts presence to the team list |
| `heartbeat` | client → server | Keep-alive so idle tabs don't get falsely marked offline |
| `joinRoom` / `room` | client → server | Subscribe to a conversation/deal room for live message fan-out |
| `getRooms` → `roomsList` | request/response | Introspect a socket's current subscriptions |
| `disconnect` | server-side async | Flip presence to offline, clean up stale rooms |

Rooms are used by the Contact Center (new-message fan-out per conversation), the notification center, and the online colleagues in the company chat (`users:online`, `chat:status`). Browser push for agents and chat visitors is delivered separately via **Web Push (VAPID)** — see `assets/js/sw-push.js`.

---

## ⏰ Background Jobs & Cron Tasks

| Schedule (`APP_TZ`) | Job | Source |
|---|---|---|
| +10 s after startup, then `5 * * * *` | Rebuild analytics aggregates, 7-day window | `cron/analytics/rebuildStats.js` |
| `20 3 * * *` | Deep analytics rebuild, 45-day backfill | same |
| `* * * * *` | Calendar reminder tick | `cron/notifications/calendar-reminder-cron.js` |
| `10 4 * * *` | Calendar reminder queue cleanup | same |
| `* * * * *` | Social publishing queue + first comments | `controllers/contact-center/social/publisher.js` |
| `*/15 * * * *` | Post statistics (Instagram, Facebook) | `controllers/contact-center/social/stats.js` |
| `3-59/10 * * * *` | Abandoned-cart exchange on PrestaShop sites (`carts.run`) | `controllers/orders/cartsPull.js` |
| `7,37 * * * *` | Comment sync (Instagram, Facebook) | `controllers/contact-center/comments.js` |
| `30 4 * * *` | Refresh long-lived Instagram tokens | `controllers/contact-center/instagram-refresh.js` |
| `*/5 * * * *` | Auto-tasks (lead without reaction, repeat purchase, lost client) | `controllers/automation/autotasks.js` |
| `40 3 * * *` | Client RFM segmentation | `controllers/clients/rfm.js` |
| `20 4 * * *` | Trash purge | `controllers/common/trash.js` |
| `35 4 * * *` | API-token log pruning | `controllers/orders/tokenAuth.js` |
| `* * * * *`, `*/5`, `40 3` | Shop sync: auto, retry, nightly | `routes/settings/integrations/sync-trigger.js` |
| `*/5 * * * *` | Push product changes to shops | `controllers/catalog/products/sync.js` |
| `* * * * *` | Scheduled product publishing, site import, price rules, reservation expiry | `controllers/catalog/products/*` |
| `7 * * * *` | Currency-rate providers | `controllers/catalog/products/pricing.js` |
| `3-59/10 * * * *` | Stock and price alerts | `controllers/catalog/products/alerts.js` |
| `*/10 * * * *` | Product reviews sync | `controllers/catalog/products/reviews.js` |
| `*/15 * * * *` | Order stock retry | `controllers/catalog/products/order-stock.js` |
| `50 2 * * *` / `40 3 * * *` | Data-quality recalculation / image cleanup | `controllers/catalog/products/{quality,images-maintenance}.js` |
| `* * * * *` | Monitoring checks and alerts | `controllers/common/monitoring.js` |
| `17 4 * * *` | File integrity check against `integrity.json` | `controllers/common/integrity.js` |
| `23 4 * * *` | Pruning of daily quota counters | `controllers/common/quotas.js` |
| `*/10 * * * *` | NPS surveys due for sending | `controllers/clients/nps.js` |
| `*/5 * * * *` | Ad conversions to Meta / Google | `controllers/analytics/conversions.js` |
| `35 3 * * *` | Bulk-action job log pruning (30 days) | `controllers/common/jobs.js` |
| `* * * * *` | Inventory valuation queue, posting queue | `controllers/accounting/{inventory,posting}.js` |
| `* * * * *` | Bank statements through APIs, electronic documents: states and incoming | `controllers/finance/bank-api.js`, `controllers/documents/edo.js` |
| `* * * * *` | Hash chain of the change log | `controllers/common/trail.js` |
| `*/10 * * * *` | Order payments → money operations, settlements | `controllers/finance/{money,settlements}.js` |
| `*/30 * * * *` | Closing of paid and received purchase requisitions | `controllers/purchasing/bills.js` |
| `23 * * * *` | Exchange rates by date | `controllers/finance/rates.js` |
| `37 3 * * *` | Integrity control of all ledgers | `controllers/accounting/integrity.js` |
| `41 3 * * *` | Change log retention (`AUDIT_RETENTION_DAYS`) | `controllers/common/trail.js` |
| `53 3 * * *` / `*/15 * * * *` | Search for duplicate clients / automatic merge | `controllers/common/dedupe.js` |
| `43 8 * * *` | Contracts: renewal and reminders; tax calendar | `controllers/finance/contracts.js`, `controllers/accounting/tax-calendar.js` |
| `23 8 * * *` – `37 10 * * *` | Daily reminders: payment calendar, regulatory changes, approvals, cash limit, organizations, asset repairs, overdue debts, expense reports | `controllers/finance/*`, `controllers/accounting/*`, `controllers/approvals/*` |
| `7 6 * * *` | Renewal of recurring deals | `controllers/deals/recurring.js` |
| `11 * * * *` | Idle deals | `controllers/deals/rotting.js` |
| `27 7 * * *` | Automatic purchase orders by minimum stock | `controllers/catalog/products/auto-reorder.js` |
| `13 8 * * 1` | Weekly project report | `controllers/projects/reports.js` |
| `*/5 * * * *` | Scheduled mailing of dashboards and saved reports | `controllers/analytics/dashboards.js`, `controllers/reports/presets.js` |

All schedulers guard against overlapping runs with in-flight flags; the social publisher additionally claims work with row locks, so several pm2 processes never publish the same post twice.

**Queue processors (BullMQ + Redis):**
- Orders **inbox** and **outbox** processors — incoming/outgoing order sync.
- **Cart inbox** processor — abandoned-cart event ingestion pipeline.
- **Notification queue + worker** — async multi-channel delivery (email, Telegram, web push, in-app).
- **Attachments queue** — contact-center media processing (downloads, image transforms via `sharp`).

**Crash resilience:** on every boot the server calls `recoverOnStartup()`, `recoverOutboxOnStartup()`, and `recoverCartInboxOnStartup()` to re-enqueue interrupted work. Overlapping cron runs are guarded by in-flight flags.

### 🪣 Notification delivery pipeline

The same event that lights up an agent's badge can also send an e-mail, a Telegram message and a browser push — with retries and rate budgets per channel:

```
business code ──► notify(event)                       controllers/notifications/notify.js
                      │
                      ▼
              outbox row (MySQL)  ◄──────────────────── source of truth, survives crashes
                      │
        ┌─────────────┴──────────────┐
        │ driver = "sync"            │ driver = "bull" (NOTIFY_DRIVER)
        ▼                            ▼
  inline fan-out               BullMQ queue (Redis) ──► worker
        │                            │
        ▼                            ▼
   channels/*.js  ◄── in-app · email (SMTP) · telegram · web-push (VAPID)
        │
        ├─ per-channel token-bucket limits (MAIL_RATE_MAX, WEBPUSH_RATE_MAX, Telegram <30/s)
        ├─ 5 retry attempts, exponential backoff from 3 s
        ├─ bulk fan-out batched above NOTIFY_FANOUT_THRESHOLD recipients
        └─ fallback poller rescues missed events every NOTIFY_OUTBOX_POLL_MS
```

Routing is config-driven (`config/notifications/config.js`): each event type maps to an offcanvas tab in the UI (`chat` / `profile` / `personal` / `system`), so notifications land exactly where users expect them.

---

## 🩺 Reliability and data protection

| What | How |
|---|---|
| Health checks | `GET /healthz` — the process is alive (always 200, no database). `GET /readyz` — MySQL and Redis answer (200 / 503), leader shown as a warning. No secrets or internal details in the answers |
| Metrics | `GET /metrics` in Prometheus format: uptime, memory, event-loop delay, MySQL pool, requests / 5xx / p95 per route, background queues, readiness checks, leader, file integrity (`gc_integrity_*`). Only from localhost or with `Authorization: Bearer METRICS_TOKEN` (generated in `.env`), otherwise 404 |
| Backups | Not done by the application since 0.0.0.8: back up the database, `.env` and `storage/` at the hosting level (see [Backups & restore](#-backups--restore)). Old `BACKUP_*`, `MYSQLDUMP_PATH` and `MONITOR_BACKUP_HOURS` keys are removed from `.env` automatically on start |
| File integrity | `integrity.json` in the repository root holds SHA-256 hashes of the shipped files (line endings normalized). A daily check and **Settings → System → Integrity** show changed, missing and extra files; an alert goes to monitoring. `integrity.json` is regenerated with every release: `node integrity.js` (`--check` only compares) |
| Quotas | Install-level `QUOTA_*` limits are checked before creating users, products, clients, orders, integrations, API keys and webhooks; daily limits per integration and per API key are set on their pages. Usage is shown in **Settings → System** |
| Security log | Sign-ins, failed sign-ins, 2FA, permission and group changes, API keys, CSRF blocks and other sensitive events are written to `<DB_PREFIX>users_security_events` and shown in **Settings → System → Security** (filters, export); bursts of failed sign-ins raise an alert |
| Personal data (GDPR) | Client card → 🛡: export of everything stored about the client (card, contacts, addresses, identifiers, custom fields, orders with items, leads, conversations with messages, ratings, carts, history) as JSON; anonymization ("right to be forgotten") in one transaction — personal data and message texts are erased, orders and amounts stay for accounting. Needs `clients.all` plus `clients.export` (export) or `clients.list` delete (anonymize); confirmed by typing the client number; both are written to the audit log |
| Sign-in from a new device | The first sign-in from a browser the user has not used before (and not the very first sign-in) sends an in-app notification and an email with the browser, IP and time |
| CI | `.github/workflows/ci.yml`: `npm ci` (falls back to `npm install` with a warning when the lock file is out of date), syntax check of every `.js`, `npm audit` (report only), unit tests `npm test` (among them `core/schema/unit-test.js`: document templates, automation conditions, `database.sql` parsing, LiqPay signatures — no database), `npm run test:install` on a clean MySQL 8.4 |
| Configuration | `.gitignore` keeps `.env`, logs, storage and uploads out of git; `.env.example` is generated by `node ensure-env.js --example` (no secrets) |

**Content-Security-Policy:** every page script gets a nonce per request (`middlewares/csp.js`; module hooks receive it too). With `CSP_MODE=report` (default) the strict nonce policy only reports violations to `/csp-report/` and the log; switch to `CSP_MODE=strict` once the reports are clean.

## 🔐 Security Model

Implemented layers (see `server.js` and `middlewares/`):

- **Transport & headers** — `helmet` with a strict Content-Security-Policy (allow-listed CDNs for Bootstrap/jQuery/Tabulator/Socket.IO), HSTS, `X-Frame-Options`, etc. `trust proxy` limited to a single hop.
- **Authentication** — JWT access + refresh tokens with separate secrets and configurable expiry (`JWT_EXPIRES=7d`, remember-me `30d`); root route verifies the cookie and redirects unauthenticated users to `/login/`.
- **Two-factor authentication** — TOTP (RFC 6238, configurable step/window), issuer branding, **AES-encrypted secrets at rest** (`TFA_ENC_KEY`), one-time backup codes; can be required for a user group.
- **Authorization (RBAC)** — `isAuthenticated` + `checkPermission(resource, action)` guards on routes; per-group permission matrix editable in the UI; template-level `res.locals.can` checks. Actions such as approve, post, reverse, sign or export need a separate right (`controllers/authorization/actions.js`); records are limited by organization, cash desk and warehouse (`access-scope.js`).
- **Sessions** — server-side `express-session`, `HttpOnly`, `SameSite=Strict`, `Secure` in production, 10-minute idle window.
- **Rate limiting (layered)** — see the table below. A **global API limiter** (`middlewares/rate-limiters.js`) covers every route that touches the database: 1,000 requests / 15 min, keyed by authenticated user id (IP fallback for anonymous traffic), with standard `RateLimit` headers. Static assets, Socket.IO polling and inbound channel webhooks are intentionally exempt. Dedicated stricter limiters (`middlewares/rate-limiters.js`) protect login (per IP **and** per account), TFA operations, public invite endpoints (page 60 req/15 min, acceptance 20 req/15 min against token brute-forcing, re-send 10 emails/IP/hour), and each cart-ingestion endpoint.

#### 🚦 Rate-limiting strategy at a glance

| Layer | Scope | Limit | Key | Rationale |
|---|---|---|---|---|
| Global API limiter | All DB-backed routes | 1 000 / 15 min | user id → IP fallback | Stops runaway clients & DB resource exhaustion (satisfies CodeQL `js/missing-rate-limiting`) |
| Login limiter | `POST /login`, token refresh | strict, per IP **and** per account | IP / username | Credential stuffing protection |
| TFA limiter | Enroll / verify / backup codes | strict | session + IP | Brute-force protection on OTP window |
| Invite limiter | Public invite pages & re-send | 60 · 20 / 15 min; 10 e-mails/h | IP | Token guessing protection |
| Cart ingestion | Shop-facing REST API | per integration token | token hash | Fair-use between connected shops |
| Exempt | Static assets, Socket.IO polling, inbound webhooks | — | — | High-frequency, non-DB or third-party traffic |

All limiters return standards-track `RateLimit-*` headers so clients can self-throttle.
- **Upload safety** — attachments served from `/uploads` with `nosniff`, sandboxed CSP, forced-download headers; content type verified with `file-type` (magic bytes, not extension); web-chat file links are signed (`WEBCHAT_FILE_SECRET`).
- **Token hygiene** — external API tokens stored only as SHA-256 hashes; channel/integration tokens encrypted with `APP_ENCRYPTION_KEY`; usage/error counters and domain/IP binding per token.
- **Webhook integrity** — Instagram and Facebook webhooks validated against the **raw request body** signature (Meta HMAC, per-channel App Secret); Telegram webhooks protected by a per-channel secret in the URL path.
- **Signed media links** — social media files are fetched by Meta/Telegram/Viber through short-lived HMAC-signed URLs; the media library itself is never listed publicly.
- **Rich-text whitelist** — post HTML is sanitised server-side (`sanitize-html`) to a fixed tag set before storage and converted per network on publish.
- **Input validation** — schema-based validation (`ajv`, `jsonschema`, `validator`) for all mutating endpoints; phone numbers normalized with `libphonenumber-js`.
- **Payload limits** — JSON bodies capped at 300 kB; response compression enabled.
- **Error handling** — generic error responses in production; stack traces only when `NODE_ENV=development`.

### 🔒 Secrets & key rotation cheat-sheet

| If you rotate… | Consequence |
|---|---|
| `JWT_SECRET` / `SESSION_SECRET` | All users logged out immediately (sessions + access cookies invalid) |
| `JWT_REFRESH_SECRET` | All refresh tokens invalid — everyone must re-login |
| `TFA_ENC_KEY` | ⚠️ Stored 2FA secrets become unreadable — **all users lose TOTP** unless re-enrolled |
| `APP_ENCRYPTION_KEY` | ⚠️ Encrypted integration/channel tokens (Instagram, Facebook, Telegram, Viber, SMSclub) can no longer be decrypted, and signed social media links change |
| `WEBCHAT_FILE_SECRET` | Existing signed chat attachment links break (new uploads unaffected) |
| `TELEGRAM_TOKEN_KEY` | Saved Telegram bot tokens must be re-entered in the admin panel |

**Best practice:** keep a versioned, encrypted backup of `.env`; regenerate VAPID keys as a *pair* (`VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY` + matching `VAPID_SUBJECT`).

---

## 🌍 Internationalization

- Engine: `i18n` package with a custom loader (`config/i18n/i18n.js`) that loads an explicit list of JSON files and deep-merges them.
- **English is the base locale:** for every other language the loader first loads English, then overrides it with that language's files, so a missing key falls back to English instead of showing a raw key.
- **Supported locales (12):** `de`, `en`, `es`, `fr`, `it`, `ja`, `ko`, `nl`, `pl`, `pt`, `uk`, `zh`.
- **One language per user.** The single source is `users.id_lang` → the `languages` table (new users get `id = 1`, English). For signed-in employees the page texts (the `lang` cookie / i18n locale) always follow it, and data in the database (status names, dictionaries) is read in the same language; switching the language applies to both immediately, without signing in again. Before sign-in the locale comes from the `lang` cookie or `?lang=`.
- **One dictionary per page.** Each page has its own file (`locales/<locale>/<module>/<page>.json`) with a block `module.page` that starts with `title` and `breadcrumb` (`home`, parent links, `current`), followed by the page's texts. Shared texts live in `common.json` of the module.
- **Rules for code:**
  - EJS prints text inline: `<%= i18n.__('module.page.key') %>`. A page script that needs many texts may receive one namespace as an object: `const CC = <%- JSON.stringify(i18n.__('cc_ui')).replace(/</g, '\\u003c') %>;` and use `CC.key` (with `.replace("%s", …)` for parameters).
  - Server code throws error **keys** (`httpErr(400, "module.errors.key", params)`); routes translate them with `req.__(key, params)`. Code outside a request (channels, validators, background jobs) uses `helpers/t.js` — `T("ns.key", vars)` in the system locale (`APP_LOCALE`, default `uk`). Emails follow the interface language of the user who triggered them.
  - Parameters use mustache: `{{name}}`.
- **Dictionaries in the database** (statuses, stages, types, units…) have a row per language in their `*_lang` tables; system rows for all 12 languages are shipped in `database.sql` and added to existing installs by a migration.
- **Adding a language:** copy `locales/en/` to `locales/<code>/`, translate values only (never keys or placeholders), and add nothing to code. A checker script and translation rules for contributors are kept in `TRANSLATION_GUIDE.md`.

---

## 🚢 Deployment

Recommended production topology: **Nginx (TLS) → Node.js (this app, pm2) → MySQL 8 + Redis**.

### Checklist

1. `NODE_ENV=production`, a public HTTPS `APP_URL`, `CORS_ORIGINS` if other origins call the API.
2. The reverse proxy passes `X-Forwarded-For` / `X-Forwarded-Proto` (the app trusts exactly **one** proxy hop) and supports WebSockets (Socket.IO).
3. Redis with persistence (AOF or RDB) — queues and notification reliability depend on it.
4. Webhooks (Telegram, Instagram, Facebook, Viber) point at the public HTTPS URL.
5. Backups of the database, `.env` and uploaded files are scheduled (see below).
6. The process manager does not restart on exit code `78`.

### pm2

```bash
npm i -g pm2

# one process (fork mode)
pm2 start server.js --name growthcontour --stop-exit-codes 78

# or several processes: needs Redis and `npm i` (installs @socket.io/redis-adapter)
pm2 start server.js --name growthcontour -i 2 --stop-exit-codes 78

pm2 save                 # remember the process list
pm2 startup              # start pm2 on boot (prints a command to run as root)

pm2 install pm2-logrotate   # rotate pm2's own stdout/stderr files
pm2 logs growthcontour      # start-up steps and errors
pm2 restart growthcontour   # after .env changes or an upgrade
```

In cluster mode Socket.IO goes through Redis and only one leader process runs cron jobs and workers (see [Running more than one process](#running-more-than-one-process)).

### systemd

```ini
# /etc/systemd/system/growthcontour.service
[Unit]
Description=Growth Contour
After=network.target mysql.service redis-server.service

[Service]
Type=simple
User=gc
WorkingDirectory=/opt/growth-contour
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=5
# configuration errors (exit code 78) wait for a fix instead of restarting in a loop
RestartPreventExitStatus=78
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload && systemctl enable --now growthcontour
journalctl -u growthcontour -f
```

`.env` is read by the app itself, so `EnvironmentFile=` is not needed.

### Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name crm.example.com;

    ssl_certificate     /etc/letsencrypt/live/crm.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/crm.example.com/privkey.pem;

    client_max_body_size 50m;          # attachments, imports, media library

    location / {
        proxy_pass         http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        # Socket.IO
        proxy_set_header   Upgrade           $http_upgrade;
        proxy_set_header   Connection        "upgrade";
        proxy_read_timeout 120s;
        # webhook signatures are computed over the raw body
        proxy_request_buffering off;
    }
}

server {
    listen 80;
    server_name crm.example.com;
    return 301 https://$host$request_uri;
}
```

### 💾 Backups & restore

| What | Why | How |
|---|---|---|
| MySQL database | All business data | `mysqldump --single-transaction --routines --triggers -u gc -p growth_contour \| gzip > gc-$(date +%F).sql.gz` |
| `.env` | Secrets: sessions, 2FA, encrypted tokens, signed links | Copy to an encrypted, versioned location |
| `public/uploads/`, `assets/contact-center/` | Chat attachments, social media library | `rsync` / snapshot |
| `storage/reports/` | Generated reports (optional, can be regenerated) | `rsync` |
| `logs/` | Optional | Usually not backed up |

**Restore:** restore `.env` first, then the database dump into an empty database with the same name and the same `DB_PREFIX`, then the files, then `pm2 restart growthcontour`. Because the tables and users exist, the installer is skipped automatically.

### 🧹 Reinstall from scratch

1. `pm2 stop growthcontour`
2. Drop the tables with your prefix (or drop and recreate the database).
3. Keep `.env` (or delete it to also regenerate secrets and the prefix — all sessions and encrypted tokens are lost then).
4. `pm2 restart growthcontour` — the installer runs again and prints a new administrator password.

---

## ⬆️ Upgrading

```bash
# 1. back up the database and .env (see Backups)
git pull                    # or unpack the new release over the old one
npm ci
pm2 restart growthcontour   # the database is upgraded on start
```

- **Configuration:** keys introduced by the new release are appended to `.env` automatically on start (with generated secrets where applicable); your values are never changed.
- **Database:** upgraded automatically on start — new migrations from `migrations/`, then everything `database.sql` adds without data loss, then the new permission pages (see [What happens on every start](#-what-happens-on-every-start)). Nothing to import by hand. The result is printed and appended to `logs/schema-upgrade.log`.
- **Modules:** copy updated module folders into `modules/`; modules are loaded and enabled on start.
- **File integrity:** after the upgrade **Settings → System → Integrity** must show no changed or extra files.
- **Shop modules:** update the OpenCart / PrestaShop module on each site when a release raises the minimum module version — **Settings → Integrations** shows sites whose module is out of date.

### Writing a migration

A migration is needed only for what the automatic upgrade does not do: rename, drop, narrow a type, `NULL` → `NOT NULL`, move or convert data. Change the reference database, regenerate `database.sql`, and add a file to `migrations/`:

| File | Runs | Content |
|---|---|---|
| `0007-orders-rename-ref.sql` | before the automatic schema upgrade | SQL; table names as `` `prefix_orders` `` — replaced with `DB_PREFIX` |
| `0008-orders-fill-ref.post.js` | after it | `module.exports = async ({ query, table, hasColumn, hasIndex, hasTable, hasForeignKey, P, conn }) => { … }` |

- Number the files in order; a migration runs once and is recorded in `<DB_PREFIX>schema_migrations` only after it succeeded.
- MySQL commits DDL immediately, so a migration that failed halfway runs again after you fix it: in `.js` check `hasColumn` / `hasIndex` before changing.
- Never edit a migration that was released — add a new one (a changed applied file is reported and not run again).
- Run `npm run test:install` before a release: it checks `database.sql`, the names and loading of migrations, installation from scratch and the upgrade.

## 🛠 Development Guide

### Code style & conventions

The codebase follows a strict, predictable layering — new features should too:

```
routes/<domain>/   → thin Express routers: path definitions + auth/permission guards only
controllers/<domain>/ → business logic: validation results, SQL via the shared pool, responses
validator/<domain>/   → AJV / jsonschema request schemas (one file per mutating endpoint group)
locales/<lang>/<domain>/ → translations for that domain
views/pages/<domain>/    → EJS pages; assets live in assets/{css,js}/<domain>
```

Other conventions: `"use strict";` at file top, CommonJS `require`, MySQL table names always built from `DB_PREFIX`, all timestamps handled as strings (`dateStrings: true`) with `Europe/Kyiv` cron scheduling.

### Adding a translation key

1. Add the key to `locales/en/<domain>/…json` (source of truth).
2. Add it to the other locales you maintain — missing keys fall back gracefully.
3. No restart tricks needed: dictionaries are deep-merged at boot (`config/i18n/i18n.js`).

### Adding an API token integration (shop side)

1. In Growth Contour: **Orders → Integrations** — register the external system; **Orders → Tokens** — generate a scoped API token (shown once; only its SHA-256 hash is stored). Optionally bind the token to source domains/IPs.
2. In your shop/CMS: call `POST /api/orders/abandoned-cart/receive` with the token header on cart events, then `recover` / `reconcile` / `close` as the customer moves through the funnel.
3. Watch per-token usage/error counters in the tokens UI to debug payloads.

### Where to look for…

| You want to… | Start here |
|---|---|
| Understand boot order & middleware | `server.js` (top → bottom), `ensure-env.js` |
| Change password/JWT/TFA behavior | `controllers/authorization/`, `helpers/crypto_tfa.js`, `helpers/tfa.js` |
| Tune queue/cron reliability | `controllers/orders/` processors, `cron/*` |
| Extend the UI without touching core views | Module hooks — see [Modules](#-modules-plugin-system) |
| Add a messaging channel | `controllers/contact-center/channels/types/` (copy the Facebook or Telegram type: `load`, `validate`, `save`, `send`, `normalize`) |
| Add a social network for publishing | `controllers/contact-center/social/` — an adapter with `publish(cred, job)` returning `{ done }` or `{ wait }`, plus an entry in `NETWORKS` / `FORMATS` |
| Add a notification channel | `controllers/notifications/channels/` |
| Add a country to accounting | `docs/accounting-pack-sdk.md`, `modules/accountingUA/` as the reference |
| Add a bank or an electronic document service | `modules/privatbank/`, `modules/vchasno/` as the reference |
| Debug slow DB | Pool diagnostics emitted by `config/database/connection_pool.js` |

### Local stack tips

- Run Redis locally with persistence enabled (`redis-server --save 60 1`) so BullMQ jobs survive restarts during development.
- Point webhooks at a tunnel (ngrok/cloudflared) when testing Instagram, Facebook or Telegram callbacks, and set `APP_URL` to the tunnel URL so signed media links are reachable.
- Meta apps in development mode deliver webhooks only for people with a role in the app — test from an admin/tester account.
- `NODE_ENV=development` surfaces stack traces in error pages — never expose this mode publicly.

---

## 🩺 Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| `! Replace every __REQUIRED__ value in .env …` and the process stops | Expected on the first start — fill the listed keys and restart |
| `✖ MySQL · Access denied for user …` | Wrong `DB_USER` / `DB_PASSWORD`, or the user has no privileges on `DB_NAME` |
| `✖ MySQL · Database "…" does not exist` | Create the empty database first (`utf8mb4`) or fix `DB_NAME` |
| `✖ MySQL · Cannot connect to MySQL …` | MySQL is down or `DB_HOST` / `DB_PORT` is wrong; the process manager keeps retrying (exit code 1) |
| `✖ MySQL · Server version … MariaDB` | MariaDB is not supported — use MySQL 8.0+ |
| `✖ Schema · N differences from database.sql` | What is left is not changed automatically (narrower type, `NULL` → `NOT NULL`, a change that failed): add a migration or fix the objects listed in `logs/schema-check.log`; `SCHEMA_CHECK=warn` starts anyway |
| `✖ Database upgrade · Migration NNNN-….sql: …` | The migration failed and was not recorded: fix the file or the database and start again — applied migrations are not repeated |
| `! Database upgrade · N changes could not be applied` | Usually a unique index over duplicates or a foreign key over orphaned rows — clean the data (`logs/schema-upgrade.log` has the reason) and restart |
| `✖ Database · … the schema is incomplete: …` | The tables with this prefix were imported only partly — drop them and start again; the system installs `database.sql` itself |
| pm2 restarts the process every second | Start pm2 with `--stop-exit-codes 78`, or check `pm2 logs` for the configuration error |
| Lost the administrator password printed on installation | Use **Forgot password** on the sign-in page (SMTP must be configured), or reinstall an empty system |
| `[config] missing auto-generated secret: …` at boot | `.env` is missing secrets — run `node ensure-env.js` |
| Server fails with `process.loadEnvFile is not a function` | Upgrade to **Node.js 20.12+** (22 LTS recommended) |
| Jobs don't run / notifications stuck | Redis not running at `127.0.0.1:6379` or firewalled — check `logs/error` |
| Orders/carts disappear after restart crash | Check startup logs for `recover…` messages; verify Redis persistence |
| Instagram webhook rejects (hub.challenge fails) | `IG_VERIFY_TOKEN` mismatch, or a proxy buffering the raw body (signature is computed over raw bytes) |
| Everyone logged out / 2FA errors after deploy | Secrets in `.env` were regenerated — restore the previous `.env` from backup |
| Static chat attachments blocked | Files must be under `public/uploads/`; CSP sandbox headers intentionally prevent inline execution |
| Locale not switching | Verify the files listed in `config/i18n/i18n.js` exist for that locale and are valid JSON; missing files are skipped silently |
| Page shows raw keys like `contact_center.x.title` | The page's JSON file is missing or not registered in `config/i18n/i18n.js` |
| Facebook / Instagram webhook: nothing in logs | Webhook field not subscribed in the Meta app (Page: `messages`, `feed`…; Instagram: `messages`, `comments`), or the channel is inactive. Check `pm2 logs --raw \| grep fb-` |
| Messages from customers don't arrive, but your own do | The Meta app is in Standard Access — only app roles are delivered until App Review grants Advanced Access |
| Social post fails: media cannot be fetched | `APP_URL` is not public HTTPS, or a proxy blocks `/contact-center/social/public/…` |
| Telegram first comment never appears | The channel has no linked discussion group, or the bot is not an admin of that group |
| Console shows only errors | default `LOG_STDOUT_LEVEL=error`; set `info` for everything |

### 🩺 Self-check endpoints & log lines to watch

| Signal | Where | Meaning |
|---|---|---|
| `System is up and running · … · port …` | stdout | HTTP server is listening, modules loaded (`✔ Modules · N`) |
| `recover…` messages right after boot | `logs/app` | Queue crash-recovery re-enqueued pending order/cart work |
| `[analytics]` entries | `logs/app` | Aggregate rebuild cadence & duration |
| `{ pool: "promise", evt: "acquire", active: N }` | structured log (pino) | MySQL pool saturation — rising `active` near 50 means scale up or slow queries down |
| `HTTP 429` + `RateLimit-*` headers | any API response | Client exceeded its limiter budget (expected for abuse, tune env vars if legitimate traffic hits it) |

---

## ❓ FAQ

**Do I need to import `database.sql` myself?**
No. The installer does it on the first start against an empty database, with your table prefix. If you did import it manually (with the prefix from `.env`), the system checks that the schema is complete and creates the first administrator.

**Can I choose the table prefix?**
Yes — set `DB_PREFIX` in `.env` before the first start. If you leave the generated one, it is a random 8-character prefix. Never change it after installation.

**Should `.env` be committed to git?**
No. Commit `.env.example` (template without secrets) and keep `.env` out of the repository and in your backups.

**Where are the logs?**
`logs/app` (everything), `logs/error` (errors only), `logs/http` (slow and failed requests, slow SQL) — one file per day, retention configurable. The console (`pm2 logs`) shows the start-up steps and errors only; set `LOG_STDOUT_LEVEL=info` to see everything. The **System** page shows grouped errors, logs and performance metrics in the UI.

**How do I run several instances on one server?**
Separate folders, separate `.env` files with different `PORT` (and either different databases or different `DB_PREFIX` in one database), separate pm2 names.

**Can it run without Redis?**
The notification engine can (`NOTIFY_DRIVER=sync`); BullMQ-based queues need Redis, so production setups should run Redis.

**Is the console output colored under pm2?**
Yes — colors are used in a terminal and under pm2; set `NO_COLOR=1` to disable them or `FORCE_COLOR=1` to force them.

**How do I disable a module?**
In **Settings → Modules**, or remove its folder from `modules/` and restart.

---

## 🗺 Roadmap

Ideas under consideration:

- [ ] Migrations applied automatically on start (versioned, with rollback)
- [ ] Integration tests for order and publishing pipelines (unit tests run in CI already)
- [ ] Email in the contact center (SMTP/IMAP, Gmail & Outlook OAuth) and a unified client timeline
- [ ] Payment links (WayForPay) from chats and orders
- [ ] PrestaShop modules: abandoned carts, catalog sync, delivery; PrestaShop 9 build
- [ ] Automatic Nova Poshta status notifications to customers
- [ ] Quick replies, conversation routing and SLA in the contact center
- [ ] Company feed (internal news, announcements, @mentions)
- [ ] WhatsApp Business channel
- [ ] Docker Compose quick-start stack (app + MySQL + Redis + Nginx)

Done recently ✅

- **0.0.0.9:** Finance section (organizations, money accounts, bank statements and bank APIs, payment orders, settlements, contracts, supplier bills, payment calendar, budgets, P&L, fiscal receipts, electronic documents); accounting core with country packs and the Ukraine pack (chart 291, VAT, sole proprietors, tax returns, financial statements, primary documents); human resources and payroll; projects with sprints and time tracking; full change log with revert; recurring deals, loss analytics; minimum stock, picking waves, batches, transfers in transit; new custom fields and print forms. Details: [0.0.0.9.md](0.0.0.9.md).
- **0.0.0.8:** security hardening, request validation (ajv) on all routes, input guard, security log, file integrity check, install and per-integration quotas, backups moved to hosting level; unified logging, system dialogs everywhere, all interface, server and email texts in 12 languages, translated system dictionaries, amount in words by document language, translation checker; web-chat delegation; long jobs and bulk actions on the system status page; legacy "customers" section removed; permissions and visibility for deals and contact-center dialogs, deals linked to clients; stock kept in line with status settings and the trash; new Support section (client tickets with SLA, from chats, orders and client cards).
- **0.0.0.7:** deals pipeline board and forecast, sales plan / KPI, Tasks section, online document signing, NPS surveys, paying with bonuses, purchase orders, ready-made automation scenarios, Meta / Google ad conversions, monitoring alerts and backups card, shared rate limits (Redis), bulk-action queue with progress, business time zone `APP_TZ`, locale-aware formatting, system dialogs instead of `confirm()`, uniform tables and card headers.
- **0.0.0.6:** documents (PDF), custom fields, end-to-end analytics and order profit, bonus program, repeat-sales trigger, automation test run and versions, packing station, pick list, barcode scanner, saved filters for orders and leads, bulk document printing, global search, LiqPay module, Checkbox receipts for LiqPay, Telegram shop payment links, browser error capture and Sentry, CSP nonces, unit tests in CI.

- Zero-touch installation: `.env` template, generated table prefix, automatic schema install and first administrator, quiet colored start-up output.
- PrestaShop 1.7 and 8 modules (orders, statuses, exchange log).
- Telegram Shop module with broadcasts; promo codes.

- Facebook Messenger channel; messages sent directly from Instagram/Facebook appear in the conversation.
- Comment moderation for Instagram and Facebook posts.
- Social publishing: per-network texts, first comment, approvals with history, calendar, templates & hashtag groups, post analytics and best time.
- System page: grouped errors, logs, performance metrics; console logging level configurable.
- Per-page locale files with English fallback.
- MIT licensing; layered rate limiting.

---

## 🤝 Contributing

Contributions are welcome — this project lives by them!

1. **Fork & branch** — create a feature branch (`git checkout -b feature/amazing-feature`) from the latest default branch.
2. **Match the structure** — routes → controllers → pool queries; request schemas in `validator/`; translations in `locales/` (at minimum add English keys). New UI extension should prefer **module hooks** over editing core views.
3. **Test locally** — run with MySQL + Redis up; verify login/2FA, module loading, and queue recovery on restart still behave.
4. **One concern per PR** — describe the problem, the approach, and any config/schema impact. Reference related issues (`Fixes #123`).
5. **Keep history tidy** — rebase/squash noisy commits before requesting review.

Bug reports and feature requests go through [GitHub Issues](../../issues). For larger design changes, open an issue first so we can agree on scope before you invest time.

### 🧭 Good first issues

Looking for a way in? The best starter tasks are: translation improvements (any of the 12 locales), documentation fixes, validator schema coverage, and small UX polish in `views/pages/`.

---

## 📜 Code of Conduct

We aim for a welcoming, respectful community. Be kind, assume good intent, critique code (not people), and keep discussions on-topic. Report unacceptable behavior by opening an issue tagged `moderation`.

---

## 🙏 Acknowledgments

Built on the shoulders of excellent open-source projects:

[Node.js](https://nodejs.org) · [Express](https://expressjs.com) · [MySQL](https://www.mysql.com) · [Redis](https://redis.io) · [BullMQ](https://bullmq.io) · [Socket.IO](https://socket.io) · [EJS](https://ejs.co) · [Bootstrap](https://getbootstrap.com) · [Tabulator](https://tabulator.info) · [sharp](https://sharp.pixelplumbing.com) · [helmet](https://helmetjs.github.io) · [node-cron](https://github.com/kelektiv/node-cron) · [Meta Graph API](https://developers.facebook.com/docs/graph-api), [Telegram Bot API](https://core.telegram.org/bots/api), [Viber Business API](https://developers.viber.com) and [SMSclub](https://smsclub.pro) for messaging integrations — and every contributor who files an issue, translates a string, or ships a patch. 💚

---

## 📄 License

This project is licensed under the **MIT License** — see the [LICENSE](LICENSE) file for the full text.

© 2025–2026 Growth Contour contributors

In short (and this is a human-readable summary, not a replacement for the license text):

| ✅ You may | ⚠️ Conditions | ❌ Not liable for |
|---|---|---|
| Use commercially & privately | Keep the copyright + license notice in copies/substantial portions | Warranty of any kind — software ships **"as is"** |
| Modify, merge, refactor | Same as above | Damages arising from use |
| Distribute, sublicense, sell | Same as above | — |
| Use in SaaS / closed products | Attribution preserved in redistributed source | — |

Because it's MIT, you can freely embed Growth Contour in proprietary products without open-sourcing your changes — attribution in source copies is the only requirement.

---

<div align="center">

**Growth Contour** — built for teams that grow. 📈

If this project helps you, consider giving it a ⭐ on GitHub!

</div>