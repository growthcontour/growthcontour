# Growth contour: як написати пакет країни для обліку

Пакет країни додає в систему все, що залежить від законодавства: план рахунків, правила проведення, нормативні параметри (ставки, ліміти), податки, форми звітності і, де без коду не обійтися, хуки. Ядро нічого не знає про країни. Нова країна або зміна законодавства — це новий пакет або нова версія пакета, без змін ядра.

Версія ядра, з якою працює цей опис: **0.0.0.9**.

## 1. Де лежить пакет

Пакет — звичайний модуль системи (`modules/<назва>/`) з файлом `accounting.json` у корені:

```
modules/accountingUA/
  module.json            — як у будь-якого модуля
  index.js               — клас модуля (може бути порожнім, extends BaseModule)
  accounting.json        — маніфест пакета
  accounting.js          — хуки (необов'язково)
  charts/ua-291.json
  rules/ua-291/*.json
  data/params.json
  data/taxes.json
  forms/*.json
  tests/*.json
  locales/<мова>.json    — переклади модуля
```

Пакет діє, коли модуль увімкнено на сторінці "Модулі". Під час запуску кожен процес читає маніфести увімкнених модулів і реєструє в пам'яті шаблони планів, правил і форм, а потім один раз викликає хуки.

Дані в базу (нормативні параметри, податки, форми звітності) ставляться кнопкою "Встановити" на сторінці **Фінанси → Пакети країн**. План рахунків організації ставиться з шаблону на сторінці "План рахунків", правила проведення — кнопкою "Типові правила" на сторінці "Правила проведення".

## 2. Маніфест `accounting.json`

```json
{
  "code": "ua",
  "country": "UA",
  "version": "2026.12.1",
  "requires_core": ">=0.0.0.9",
  "names": { "en": "Ukraine", "uk": "Україна" },
  "standards": ["UA-NPSBO"],
  "provides": {
    "charts": ["charts/ua-291.json"],
    "posting_rules": { "ua_291": "rules/ua-291/*.json" },
    "regulatory_data": ["data/params.json"],
    "taxes": ["data/taxes.json"],
    "report_forms": ["forms/*.json"],
    "regulatory_changes": ["data/regulatory-changes.json"],
    "doc_types": ["my_doc_type"]
  },
  "hooks": "accounting.js",
  "tests": ["tests/*.json"]
}
```

| Поле | Що це |
|---|---|
| `code` | код пакета: латинські малі літери, цифри, `_` (2–32 символи); ним позначаються всі записи пакета в базі |
| `country` | ISO 3166-1 alpha-2 |
| `version` | версія даних пакета, числа через крапку (`2026.12.1`); більша версія — кнопка "Оновити" |
| `requires_core` | діапазон версій ядра: `>=0.0.0.9`, `>=0.0.0.9 <0.0.2` |
| `provides.*` | шляхи відносно теки модуля; `*` у назві файлу — усі файли теки за маскою |
| `provides.doc_types` | види документів, які дає провайдер проведення самого модуля (`posting.registerProvider` у коді модуля); правила пакета можуть на них посилатися |
| `provides.regulatory_changes` | нормативні зміни пакета: `[{ code, names, source_name, source_url, date_published?, date_effective, areas, params?, forms?, impact }]`; `names` та `impact` — тексти за мовами, `en` обов'язкова; кожен параметр з `params` повинен мати значення з `date_effective`. Після оновлення пакета нові записи публікуються в "Облік → Нормативні зміни", а групи із зачеплених розділів отримують сповіщення |
| `hooks` | файл з кодом пакета |
| `tests` | золоті сценарії |

Шляхи за межі теки модуля (`../`) заборонені.

## 3. План рахунків (`charts`)

Формат такий самий, як у шаблону ядра `controllers/accounting/templates/generic-ifrs.js`:

```json
{
  "code": "ua_291",
  "standard": "UA-NPSBO",
  "names": { "en": "Chart of accounts (Order 291)", "uk": "План рахунків (Наказ 291)" },
  "accounts": [
    { "code": "30", "type": "asset", "names": { "en": "Cash", "uk": "Готівка" } },
    { "code": "301", "parent": "30", "type": "asset", "names": { "en": "Cash in national currency", "uk": "Готівка в національній валюті" }, "dims": ["money_account"] },
    { "code": "302", "parent": "30", "type": "asset", "currency": true, "names": { "en": "Cash in foreign currency", "uk": "Готівка в іноземній валюті" } }
  ],
  "correspondences": [{ "dt": "30*", "ct": "36*" }]
}
```

- `type`: `asset`, `liability`, `equity`, `income`, `expense`, `off_balance`.
- Батьківський рахунок має стояти в списку раніше за дочірній.
- `currency: true` — валютний облік (переоцінка L10), `quantity: true` — кількісний.
- `dims` — до 5 вимірів (коди типів вимірів: `client`, `supplier`, `contract`, `warehouse`, `product`, `money_account`, `department`, `employee`, `document`, `cashflow_item` тощо).
- `correspondences` — дозволені кореспонденції; якщо список порожній, перевірки немає.

## 4. Правила проведення (`posting_rules`)

Ключ — код плану, значення — файли зі списками правил. Формат як у `controllers/accounting/templates/generic-ifrs-rules.js`:

```json
[
  {
    "code": "order_sale_revenue",
    "doc_type": "order_sale",
    "sort_order": 10,
    "condition": "order.net_base > 0",
    "names": { "en": "Sale: revenue", "uk": "Продаж: дохід" },
    "lines": [
      { "dt": "361", "ct": "702", "amount": "order.net_base", "dt_dims": { "client": "order.client" }, "comment": "=order.reference" }
    ]
  }
]
```

- `doc_type` — тип документа, який дає провайдер ядра або модуля (`order_sale`, `order_refund`, `money_receipt`, `money_payment`, `money_transfer`, `money_fee`, `stock_receipt`, `stock_return`, `stock_writeoff`, `stock_transfer`, `stock_inventory`, `stock_adjustment`, `stock_landed_cost`, `fa_in_service`, `fa_improvement`, `fa_revaluation`, `fa_impairment`, `fa_transfer`, `fa_disposal`, `fa_depreciation`).
- `amount`, `condition`, виміри — вирази рушія формул; рахунок може бути виразом, якщо починається з `=` (`"=op.account_kind == 'bank' ? '311' : '301'"`).
- Змінні кожного типу документа описані в коментарі файлу правил ядра і в підказці сторінки "Правила проведення".

## 5. Нормативні параметри (`regulatory_data`)

```json
[
  {
    "code": "UA_VAT_STANDARD",
    "country": "UA",
    "type": "percent",
    "name": "VAT standard rate",
    "names": { "uk": "Ставка ПДВ основна" },
    "source": "https://zakon.rada.gov.ua/laws/show/2755-17#n4900",
    "values": [{ "date_from": "2014-01-01", "value": "20" }]
  }
]
```

- `type`: `number`, `percent`, `money`, `string`, `bool`, `date`, `scale`, `json`.
- `source` (посилання на офіційне джерело) обов'язкове: без нього перевірка пакета не пройде.
- Значення з тими самими датами оновлюються, нові додаються, ручні значення користувача на інші дати лишаються.
- У формулах: `param("UA_VAT_STANDARD")` — значення на дату документа для країни організації.

## 6. Податки (`taxes`)

```json
{
  "taxes": [
    { "code": "VAT", "country": "UA", "kind": "indirect", "base_rule": "net", "event_rule": "first_event", "rounding": "document",
      "names": { "en": "VAT", "uk": "ПДВ" }, "account_output": "641", "account_input": "644",
      "rates": [ { "code": "STD", "kind": "percent", "param_code": "UA_VAT_STANDARD", "names": { "uk": "20%" } },
                 { "code": "ZERO", "kind": "zero", "names": { "uk": "0%" } } ] }
  ],
  "groups": [ { "code": "VAT20", "country": "UA", "names": { "uk": "ПДВ 20%" }, "rates": [ { "rate": "VAT.STD" } ] } ],
  "rules": [ { "key": "sale_default", "direction": "sale", "group": "VAT20", "priority": 100 } ]
}
```

- Ставка групи — `<код податку>.<код ставки>`.
- `key` у правилі обов'язковий: за ним правило оновлюється при новій версії пакета.
- Ставка `formula` — вираз рушія формул.

## 7. Форми фінзвітності (`report_forms`)

Файл містить одну форму або масив форм. Формат як у `controllers/accounting/templates/generic-ifrs-forms.js`:

```json
{
  "code": "ua_balance_small",
  "kind": "balance",
  "chart": "ua_291",
  "names": { "uk": "Баланс (форма № 1-м)" },
  "rows": [
    { "code": "1095", "names": { "uk": "Усього необоротних активів" }, "formula": "cb(\"10\") + cb(\"11\") + cb(\"12\") - cbc(\"13\")", "bold": true }
  ],
  "checks": [ { "code": "balanced", "names": { "uk": "Актив = Пасив" }, "formula": "row(\"1300\") - row(\"1900\")" } ]
}
```

Функції у формулах рядків (маска — коди через кому, збіг за початком коду, `-` перед кодом виключає):

| Функція | Значення |
|---|---|
| `cb("m")`, `ob("m")` | сальдо Дт − Кт на кінець / початок періоду |
| `cbd("m")`, `cbc("m")` | лише дебетові / кредитові сальдо рахунків на кінець (кредитові — додатним числом); `obd`, `obc` — на початок |
| `dt("m")`, `ct("m")`, `net("m")` | обороти Дт, Кт і Дт − Кт за період |
| `corr("Дт", "Кт")` | обороти між рахунками за період (рух коштів прямим методом) |
| `row("код")` | значення іншого рядка тієї самої колонки (порядок рядків не важливий, цикл — помилка) |

Обороти не враховують проводок закриття фінрезультату і року (етап L11), тому звіт про прибутки показує дані і після закриття місяця. Сальдо враховують усі проводки.

`checks` — контрольні співвідношення, мають дорівнювати нулю. Звіт показує їх зеленим або червоним.

## 8. Хуки (`hooks`)

Код пакета пишіть лише там, де даних не вистачає: складне визначення податку, валідатори номерів, генерація XML, свої типи документів.

```js
"use strict";
module.exports = (sdk) => {
  // Податок: правило пакета перед правилами ядра
  sdk.tax.registerDeterminer(async (ctx) => {
    if (ctx.direction === "sale" && ctx.party && ctx.party.country && ctx.party.country !== "UA") return null; // нехай вирішують правила
    return null;
  });
  // Свій тип документа для правил проведення
  sdk.posting.registerProvider("ua_tax_invoice", {
    docTypes: ["ua_tax_invoice"],
    async load(id) { return []; },
    async list(from, to, idOrg) { return []; },
  });
};
```

Що є в `sdk`:

| Поле | Що це |
|---|---|
| `pack`, `core_version` | код пакета і версія ядра |
| `money`, `formula`, `params` | точна десяткова арифметика, рушій формул, нормативні параметри |
| `charts.registerTemplate(t)` | шаблон плану рахунків (якщо його треба зібрати кодом) |
| `posting.registerProvider(source, { docTypes, load, list })` | джерело документів для правил проведення |
| `posting.registerRuleTemplate(chartCode, list)` | типові правила для плану |
| `tax.registerDeterminer(fn)` | визначення податку для рядка документа |
| `taxCalendar.registerProvider(country, { items, taxes, penalty })` | податковий календар: `items({ org, year })` → обов'язки року `[{ code, kind: report / pay / register, tax, period, date, date_original, amount, final, status, url, qty, title (ключ локалі) }]`; `taxes` — `{ податок: { name (ключ локалі), items: [коди статей руху коштів], entities: [види організацій, необов'язково] } }` для зіставлення зі сплатою; `penalty({ amount, due, parts, today, tax, row })` → `{ fine, interest }` |
| `import.register({ columns, currencies })` | імпорт з інших програм: назви колонок країни (`{ вид: { поле: ["назва"] } }`, види й поля — `controllers/accounting/import-kinds.js`) і скорочення валют (`{ "грн": "UAH" }`) |
| `opening.registerAccounts(chart, { money, client, supplier, stock, transit, depreciation, off })` | рахунки, на які майстер початкових залишків розносить каси (`{ вид: [у валюті книги, в іноземній] }`), борги, запаси, знос за видом активу; `off` — допоміжний забалансовий рахунок |
| `start.registerSteps(country, async (org) => steps)` | кроки країни в майстрі початку роботи: `[{ code, status: done / todo / warn, name, hint (ключі локалі модуля), url, page (право), optional }]` |
| `start.registerClosing(chart, accounts)` | типові рахунки закриття місяця: `account_fx_gain`, `account_fx_loss`, `account_result`, `account_retained` і необов'язкові `account_reserve`, `account_reserve_expense`, `account_stock_diff` |
| `desk.registerSignals(country, async (org) => rows)` | робочий стіл бухгалтера: сигнали країни для організації — `[{ level: danger / warning / info, key (ключ локалі модуля), vars, url }]`; завантажуються окремо від решти стола |
| `automations.register(provider)` | сутність автоматизацій (Налаштування → Автоматизації): `{ key, label, events, fields, actions, dicts, load, value, vars, responsible, title, url, matches, watch, polled }`; події, поля і параметри мають `label` / `label_key` — ключі локалі модуля; зразок — `modules/accountingUA/controllers/automation.js` |
| `reports.registerPresets(chart, list)` | набори звіту "Відомість" для плану рахунків: `[{ code, names, group: [коди вимірів, до 2], accounts: "36,63", currency }]` |
| `impact.registerDependency(name, fn)` | дані модуля, залежні від обліку: `fn(id_organization, дата) → [{ name (ключ локалі), status_key, period, url }]`; показуються для змін "заднім числом" |
| `statements.registerForm(form)` | форма звітності |
| `identifiers.registerValidator(code, fn)` | перевірка контрольної суми номера для типу ідентифікатора з кодом `code` (довідник "Типи ідентифікаторів"): `fn(нормалізований номер) → true / false`; діє для клієнтів і організацій разом з `validation_regex` |
| `policies.registerFields(country, section, fields)` | додаткові параметри облікової політики для організацій країни (`country` — ISO): розділ ядра (`general`, `inventory`, `assets`, `fx`, `reserves`, `closing`), поля `{ key, type: choice / percent / number / bool / text, options, default, min, max, names: { en, uk, … }, option_names: { варіант: { en, … } } }`; значення читаються `policies.at(id_organization, date).settings.<розділ>.<поле>` |
| `policies.registerStandard(country, code, names)` | стандарт обліку країни для параметра `general.standard` (назви мовами) |
| `organizations.registerLookup(country, kind, { search(q, limit), byCode(code) })` | довідник картки організації країни: `legal_form` — організаційно-правові форми, `activity` — види діяльності; пошук повертає `[{ code, name }]`, `byCode` — запис або `null` (код не приймається) |
| `logger` | журнал системи |

Хуки викликаються в кожному процесі. Не запускайте в них таймери і не пишіть у базу під час завантаження.

## 8.1. Приклад пакета

Повний робочий пакет — `modules/accountingUA/` (Україна): план 291, правила проведення, нормативні параметри, ПДВ, валідатори ЄДРПОУ / РНОКПП / ІПН, золоті сценарії і власна сторінка модуля з класифікаторами.

## 9. Золоті сценарії (`tests`)

Сценарій — документ на вході і проводки, які мають вийти за правилами пакета:

```json
[
  {
    "name": "Продаж з ПДВ",
    "chart": "ua_291",
    "doc_type": "order_sale",
    "date": "2026-03-15",
    "vars": { "order": { "id": 1, "reference": "R1", "client": 5, "net_base": "1000", "tax_base": "200", "net_services_base": "0", "tax_services_base": "0", "cogs": "600", "fees_base": "0" } },
    "expect": [
      { "dt": "361", "ct": "702", "amount": "1000" },
      { "dt": "361", "ct": "641", "amount": "200" },
      { "dt": "902", "ct": "281", "amount": "600" }
    ]
  }
]
```

Порівнюється набір рядків (Дт, Кт, сума до копійок) без урахування порядку. Функція `param()` у правилах бере значення з бази, тому сценарії з параметрами запускайте після встановлення даних пакета.

## 10. Перевірка пакета

Кнопка "Перевірити" на сторінці "Пакети країн" запускає контрактні перевірки без запису в базу:

- маніфест: код, країна, версія, сумісність з ядром, наявність файлу хуків;
- план: унікальні коди, батьківські рахунки раніше за дочірні, відомі типи, назви англійською;
- правила: відомі типи документів, рахунки є в плані (рядки-літерали з цифрами у виразах теж вважаються кодами рахунків), вирази компілюються;
- параметри: коди, типи, дати, посилання на джерело;
- податки: ставки груп існують, правила посилаються на відомі групи і мають `key`;
- форми: коди рядків, вирази, посилання `row()`, для кожної маски є рахунки в плані;
- золоті сценарії.

Встановити пакет можна лише після перевірки без помилок.

Ті самі перевірки проходять шаблони ядра в `npm test` (`controllers/accounting/packs-test.js`). Цей файл — приклад, як писати тести свого пакета.

## 11. Оновлення пакета

1. Змініть дані і збільште `version`.
2. Оновіть модуль на сервері і перезапустіть систему.
3. На сторінці "Пакети країн" натисніть "Перевірити", потім "Оновити".

Історія не змінюється. Нові ставки додаються з новою датою дії, старі значення лишаються для минулих дат. Змінені правила проведення діють для нових проведень; минулі документи перепроводяться лише за явною командою на сторінці "Правила проведення".

## 12. Чого пакет робити не повинен

- Змінювати файли ядра або таблиці ядра напряму.
- Зашивати ставки, ліміти, строки в код: для цього є нормативні параметри з датами.
- Залежати від іншого пакета країни.
