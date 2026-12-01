/**
 * Ashby -> Google Sheet: нарахування реферальних коїнів за ТРИ етапи (полінг, без вебхука).
 *
 * Етапи (накопичуються, кожен — окремий рядок у таблиці):
 *   Referral submitted — 5/10  реферала ПОДАНО на вакансію за правилом з APPLIED_BONUS.RULES (див. нижче)
 *   Phone Screen  — 20   кандидат пройшов далі стадії "Phone Screen"
 *   HM Interview  — 30   кандидат пройшов далі стадії "HM Interview"
 *   Hired         — 50   статус заявки Hired (також автоматично зараховує два попередні етапи)
 *   2+ referrals  — 25   разовий бонус, якщо за тиждень зареферив 2+ людей (див. MULTI_BONUS)
 *
 * Умови для стадійних етапів (Phone Screen, HM Interview) — дві гілки:
 *   Гілка 1: статус Active/Hired і в історії є стадія ПІСЛЯ цієї (просунувся далі).
 *   Гілка 2: статус Archived, reasonType = RejectedByOrg ("We rejected them"), і стадію досягав.
 *   "They rejected us" — нічого нового не нараховується (як і раніше — вручну).
 *
 * Спільні фільтри: джерело у SOURCES_ALLOWED і заповнене "Credited To".
 *
 * Як працює poll() (тригери кілька разів на день, див. CONFIG.RUN_AT_HOURS):
 *   1) Сканує заявки, створені за останні LOOKBACK_DAYS днів.
 *   2) Кожного реферала запамʼятовує (маркер tracked) і дописує НОВІ зароблені етапи.
 *      Дедуп по парі applicationId + етап — повторно один етап не зараховується.
 *   3) Реферали, що випали з вікна (створені давно), але ще не закриті (не Hired/Archived),
 *      перевіряються окремо через application.info — щоб Hired не пропустити.
 *
 * Рядок у звіті: [Ім'я Прізвище реферера] [дата] [коїни] [опис етапу (кандидат)] [—] [старт реферала]
 *   Колонка E — ручний статус Done, скрипт її не заповнює.
 *   Колонка F — дата, коли реферал СТАРТУВАВ (найраніше з: створення заявки, вхід у першу стадію).
 *   На нарахування коїнів вона не впливає. Її читає лідерборд Referral Race: у гонці рахуються
 *   лише реферали, що стартували не раніше LB_CONFIG.START_DATE (leaderboard_api.gs).
 * Вкладка "Рейтинг": формула-сума коїнів по кожному рефереру (оновлюється сама, підтягує і ручні рядки).
 *
 * ВСТАНОВЛЕННЯ / ОНОВЛЕННЯ:
 *   1) Замінити код, додати властивість скрипту ASHBY_API_KEY (дозвіл: candidatesRead).
 *   2) testConnection -> listStages (звірити назви стадій) -> testDryRun.
 *   3) Запустити setup() ОДИН раз -> перестворить тригери (4 рази на день) і створить вкладку "Рейтинг".
 *   Старі записи у схованій вкладці стану читаються як етап Phone Screen — міграція не потрібна.
 */

// ====== CONFIG — заповни тут ======
var CONFIG = {
  // Ключ Ashby (дозвіл: candidatesRead) НЕ зберігається в коді: Apps Script → ⚙️ Налаштування
  // проєкту → Властивості скрипту → ASHBY_API_KEY. Так ключ не потрапляє в git і переходить
  // новому власнику разом із таблицею. Замінити ключ = змінити значення властивості.
  get ASHBY_API_KEY() {
    var key = PropertiesService.getScriptProperties().getProperty('ASHBY_API_KEY');
    if (!key) {
      throw new Error('Немає ключа Ashby: додай властивість скрипту ASHBY_API_KEY ' +
                      '(⚙️ Налаштування проєкту → Властивості скрипту).');
    }
    return String(key).trim();
  },
  REPORT_TAB: 'Employer Brand', // вкладка для запису. Задано ЯВНО: з порожнім значенням
                            // скрипт писав у першу вкладку, і перестановка вкладок тихо
                            // спрямувала б нарахування в «Рейтинг».
  REPORT_HEADER_ROWS: 2,    // скільки рядків шапки у звітній вкладці (дані починаються з наступного рядка)
  TOTALS_TAB: 'Рейтинг',    // вкладка із сумою коїнів по рефереру (створюється у setup())
  SOURCES_ALLOWED: ['Referral', 'Referral Link'], // ТОЧНІ назви джерел; "External Referral" ігнорується
  LOOKBACK_DAYS: 120,       // скільки днів назад сканувати щоразу (за датою СТВОРЕННЯ заявки)
  RUN_AT_HOURS: [7, 11, 15, 19], // години запусків щодня (0–23, за таймзоною проєкту); один тригер на кожну
  RUN_AT_MINUTE: 0          // хвилина (0–59); запуск БЛИЗЬКО цього часу (±кілька хв — обмеження Apps Script)
};

// ====== Бонус за поданий реферал ======
// +COINS рефереру, щойно на вакансію ПОДАНО реферала: джерело з SOURCES_ALLOWED,
// заповнений Credited To (ключ співробітника — creditedToUser.email), статус не Lead.
// Окремий рядок у звіті, дедуп — як в усіх етапів (applicationId + 'applied' у
// __processed_app_ids), тож двічі не нарахується.
//
// Правил кілька, кожне — свої вакансії, бали й вікно дат. Заявка отримує бонус за ПЕРШИМ
// правилом, під яке підпадає, і не більше одного разу (ключ 'applied' спільний).
// JOB_IDS: 'ALL' — будь-яка вакансія.
//
// Вікно рахується за датою СТВОРЕННЯ заявки, а не за датою нарахування: реферал, поданий
// останнього дня вікна, отримає бонус, навіть якщо poll() побачить його наступного дня.
//
// Реферал під правило БЕЗ Credited To не нараховується, а записується у вкладку
// REVIEW_TAB. Коли в Ashby заповнять Credited To — бонус нарахується сам при наступному poll().
var APPLIED_BONUS = {
  RULES: [
    {
      name: 'Жовтневі вакансії',
      COINS: 5,
      JOB_IDS: [
        'd4558c4c-955d-4e13-93e8-017841f2449a', // Automation QA Engineer (Integrations)
        '9f868885-9e4f-4b86-9c2d-74bd098660a6', // Backend Engineer - Banking Fiat
        '9d9286f2-f841-4b0e-a886-580b5f8e46ef', // Middle\Senior Regulatory Compliance Officer
        '982c6b25-8f3d-436b-b6f9-d4bd91b865ba', // Admin Manager
        '8f95a095-ef79-4bd2-8269-ff461d202e37', // Junior Business Analyst (AM)
        '07374e28-2489-4d73-bb0d-aed0ad4fa079', // Sales Engineer (IM)
        'dbf934e4-39a1-4a3b-af2d-84073f653812', // Enterprise Sales Executive (Junior/Middle)
      ],
      FROM: '2026-10-19', // включно, за таймзоною проєкту
      TO:   '2026-10-25', // включно
    },
    {
      name: 'Усі вакансії',
      COINS: 10,
      JOB_IDS: 'ALL',
      FROM: '2026-11-04', // включно
      TO:   '2026-11-11', // включно
    },
  ],

  REVIEW_TAB: 'Потребує перевірки',
};

// ====== Бонус за кілька рефералів за період ======
// Разово +COINS рефереру, який за період FROM–TO зареферив MIN_PEOPLE і більше РІЗНИХ
// людей (кандидатів; той самий кандидат на дві вакансії — одна людина).
// Рахуються ті самі заявки, що й деінде: джерело з SOURCES_ALLOWED, заповнений Credited To,
// статус не Lead, не у вкладці «Без балів». Подальша доля заявки (відмова, архів) не важлива.
// Період — за датою СТВОРЕННЯ заявки; ключ реферера — creditedToUser.email.
//
// Нараховується окремим рядком (без імен кандидатів) при першому poll() після того, як поріг
// досягнуто. Дедуп — запис 'bonus:<id>:<email>' + 'multi_bonus' у __processed_app_ids,
// тож за одне правило більше одного разу не нарахується. id правила не змінювати після старту.
var MULTI_BONUS = {
  RULES: [
    {
      id: '2026-11-18',
      COINS: 25,
      MIN_PEOPLE: 2,
      FROM: '2026-11-18', // включно, за таймзоною проєкту
      TO:   '2026-11-24', // включно (7 днів)
      label: 'Bonus: 2+ referrals (18.11–24.11)',
    },
  ],
};
var BONUS_KEY       = 'multi_bonus';
var BONUS_ID_PREFIX = 'bonus:'; // псевдо-applicationId для рядків стану бонусу

// ====== Етапи нарахування ======
// stageNames — можливі назви стадії в Ashby (без урахування регістру). Для 'hired' назви не потрібні —
// етап визначається статусом заявки. Порядок у масиві = порядок рядків у таблиці.
// onReach: true  — коїни за те, що кандидат ДІЙШОВ до цієї стадії.
// onReach: false — коїни за те, що кандидат ПРОЙШОВ її далі (в історії є пізніша стадія).
var MILESTONES = [
  // stageNames порожні: це не стадія, а сам факт поданої заявки. coins null — бали дає
  // правило з APPLIED_BONUS.RULES, під яке підпала заявка (див. _decide).
  { key: 'applied',      stageNames: [],               coins: null, onReach: true, label: 'Referral submitted' },
  { key: 'phone_screen', stageNames: ['Phone Screen'], coins: 20, onReach: false, label: 'Phone screen passed' },
  { key: 'hm_interview', stageNames: ['HM Interview'], coins: 30, onReach: true,  label: 'HM interview reached' },
  { key: 'hired',        stageNames: [],               coins: 50, onReach: false, label: 'Offer accepted' }
];

// ====== Константи логіки ======
var REJECT_REASON_TYPES = ['RejectedByOrg']; // тип причини "We rejected them" (НЕ "They rejected us")
var PROCESSED_TAB       = '__processed_app_ids'; // стан/дедуп (схована): [appId, ключ етапу або маркер, дата]
// Реферали, за які балів НЕ нараховувати, хоча Credited To в Ashby лишається (реферал справжній,
// але бали не належать з іншої причини). Видима вкладка: [Реферер | Кандидат | Причина].
// Заповнюється вручну, читається при кожному poll(). Імена кандидатів тримаємо тут, у приватній
// таблиці, а не в коді — щоб вони не потрапили в git.
var EXCLUDE_TAB         = 'Без балів';
var MARK_TRACKED        = 'tracked'; // реферал побачено — стежимо за ним і поза вікном LOOKBACK_DAYS
var MARK_CLOSED         = 'closed';  // заявка Hired/Archived — нових етапів не буде, більше не перевіряємо
var LEGACY_KEY          = 'phone_screen'; // старі рядки стану [appId, дата] = зараховано Phone Screen
var ASHBY_BASE          = 'https://api.ashbyhq.com/';

/** Запусти ОДИН раз вручну — поставить тригери на poll() (по одному на кожну годину з RUN_AT_HOURS)
 *  і створить вкладку "Рейтинг". Повторний запуск перестворює тригери. */
function setup() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'poll') ScriptApp.deleteTrigger(t);
  });
  CONFIG.RUN_AT_HOURS.forEach(function (h) {
    ScriptApp.newTrigger('poll').timeBased().everyDays(1)
      .atHour(h).nearMinute(CONFIG.RUN_AT_MINUTE).create();
  });
  setupTotals();
  var mm = ('0' + CONFIG.RUN_AT_MINUTE).slice(-2);
  Logger.log('Готово: poll() виконуватиметься ' + CONFIG.RUN_AT_HOURS.length + ' рази на день, близько ' +
             CONFIG.RUN_AT_HOURS.map(function (h) { return h + ':' + mm; }).join(', ') + '.');
}

/** Створює/оновлює вкладку "Рейтинг" з формулою суми коїнів по рефереру. Можна запускати повторно. */
function setupTotals() {
  var ss = SpreadsheetApp.getActive();
  var reportName = _reportSheet(ss).getName().replace(/'/g, "''");
  var sh = ss.getSheetByName(CONFIG.TOTALS_TAB) || ss.insertSheet(CONFIG.TOTALS_TAB);
  var sep = _formulaSeparators(sh); // роздільники залежать від локалі таблиці (, або ;)
  var q = "select Col1, sum(Col2) where Col1 is not null and Col2 is not null " +
          "group by Col1 order by sum(Col2) desc label Col1 'Реферер', sum(Col2) 'Всього коїнів'";
  var formula = "=QUERY({'" + reportName + "'!A:A" + sep.col + " '" + reportName + "'!C:C}" +
                sep.arg + " \"" + q + "\"" + sep.arg + " " + CONFIG.REPORT_HEADER_ROWS + ")";
  var cell = sh.getRange('A1');
  cell.setFormula(formula);
  SpreadsheetApp.flush();
  sh.setColumnWidth(1, 260);
  var shown = cell.getDisplayValue();
  if (/^#/.test(shown)) {
    Logger.log('УВАГА: формула у "' + CONFIG.TOTALS_TAB + '" дає ' + shown + '. Формула: ' + formula +
               '. Перевір локаль таблиці (File -> Settings -> Locale) і назву вкладки звіту.');
  } else {
    Logger.log('Вкладка "' + CONFIG.TOTALS_TAB + '" готова, перший рядок: "' + shown + '". Формула: ' + formula);
  }
}

/** Визначає роздільники формул для локалі таблиці пробною формулою в тимчасовій комірці. */
function _formulaSeparators(sh) {
  var probe = sh.getRange('Z1');
  probe.setFormula('=SUM(1,2)');
  SpreadsheetApp.flush();
  var commaOk = probe.getValue() === 3;
  probe.clearContent();
  return commaOk ? { arg: ',', col: ',' } : { arg: ';', col: '\\' };
}

/** Основний цикл: скан вікна + перевірка відстежуваних заявок поза вікном + дедуп по етапах. */
function poll() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) { Logger.log('poll: інший запуск ще триває, пропускаю'); return; }
  try {
    var apiKey = CONFIG.ASHBY_API_KEY;
    var state  = _loadState();
    var seen   = {};
    var stats  = { scanned: 0, rechecked: 0, credited: 0 };

    Logger.log('poll старт: скан заявок за останні ' + CONFIG.LOOKBACK_DAYS + ' днів');

    var multi  = {};

    _scanWindow(apiKey, function (app) {
      stats.scanned++;
      seen[String(app.id)] = true;
      // До перевірки closed: заявка, яку вже відхилили, теж рахується як зареферена людина.
      try { _multiCollect(apiKey, app, state, multi); }
      catch (e) { Logger.log('app ' + app.id + ' (бонус 2+): ' + e); }
      if (state.closed[String(app.id)]) return;
      try { stats.credited += _process(apiKey, app, state, false); }
      catch (e) { Logger.log('app ' + app.id + ': ' + e); }
    });

    _recheckTracked(apiKey, state, seen, function (app) {
      stats.rechecked++;
      try { stats.credited += _process(apiKey, app, state, false); }
      catch (e) { Logger.log('app ' + app.id + ': ' + e); }
    });

    stats.credited += _multiCredit(state, multi, false);

    Logger.log('poll кінець: переглянуто заявок=' + stats.scanned + ', перевірено поза вікном=' +
               stats.rechecked + ', нових нарахувань=' + stats.credited);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Обробляє одну заявку: ставить маркери, дописує нові зароблені етапи.
 * dryRun=true — тільки лог, нічого не пише. Повертає кількість (нових) нарахувань.
 */
function _process(apiKey, app, state, dryRun) {
  var d = _decide(apiKey, app);
  if (!d.referral) {
    if (d.needsReview) {
      if (dryRun) {
        Logger.log('ПОТРЕБУЄ ПЕРЕВІРКИ (буде у «' + APPLIED_BONUS.REVIEW_TAB + '»): ' + d.candidateName + ' | ' + d.info);
      } else if (_appendReview(d)) {
        Logger.log('ПОТРЕБУЄ ПЕРЕВІРКИ — додано у «' + APPLIED_BONUS.REVIEW_TAB + '»: ' + d.candidateName + ' | ' + d.info);
      }
    }
    return 0;
  }
  if (_isExcluded(state.exclusions, d.referrerName, d.candidateName)) {
    if (dryRun) Logger.log('ВИКЛЮЧЕНО («' + EXCLUDE_TAB + '»): ' + d.referrerName + ' -> ' + d.candidateName);
    return 0;
  }
  var id = String(d.appId), n = 0;

  if (!state.tracked[id] && !dryRun) { _appendState(id, MARK_TRACKED, null); state.tracked[id] = true; }

  var dateStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'dd.MM.yyyy');
  var parts = [];
  MILESTONES.forEach(function (m) {
    if (!d.earned[m.key]) return;
    var k = id + '|' + m.key;
    if (state.credited[k]) { parts.push(m.key + ' (вже є)'); return; }
    var coins = m.key === 'applied' ? d.appliedCoins : m.coins;
    var row = [d.referrerName, dateStr, coins, m.label + ' (' + d.candidateName + ')', '', d.startedStr];
    if (dryRun) { parts.push(m.key + ' +' + coins + ' НОВЕ'); n++; return; }
    if (_appendState(id, m.key, row, d.referrerEmail)) { state.credited[k] = true; parts.push(m.key + ' +' + coins + ' ЗАРАХОВАНО'); n++; }
  });

  if (d.closed && !state.closed[id] && !dryRun) { _appendState(id, MARK_CLOSED, null); state.closed[id] = true; }

  if (n > 0 || dryRun) {
    Logger.log((n > 0 ? 'НАРАХУВАННЯ: ' : 'без змін: ') + d.referrerName +
               (d.referrerEmail ? ' <' + d.referrerEmail + '>' : '') + ' -> ' + d.candidateName +
               ' | ' + (parts.length ? parts.join(', ') : 'жодного етапу') + ' | ' + d.info);
  }
  return n;
}

/**
 * Чисте рішення по одній заявці (НІЧОГО не пише).
 * Повертає { appId, referral, referrerName, referrerEmail, candidateName, startedStr, jobTitle,
 *            createdStr, source, bonusJob, bonusRule, appliedCoins, needsReview, earned:{key:bool}, closed, info }.
 */
function _decide(apiKey, app) {
  var out = { appId: app && app.id, referral: false, referrerName: '', referrerEmail: '', candidateName: '',
              startedStr: '', jobTitle: '', createdStr: '', source: '', bonusJob: false, bonusRule: '',
              appliedCoins: 0, needsReview: false,
              earned: {}, closed: false, info: '' };
  if (!app || !app.id) { out.info = 'немає заявки/id'; return out; }

  // 1) Тільки дозволені джерела — перевіряємо ОДРАЗУ з обʼєкта списку (без зайвих запитів).
  var srcType  = (app.source && app.source.sourceType && app.source.sourceType.title) || '';
  var srcTitle = (app.source && app.source.title) || '';
  var allowed  = CONFIG.SOURCES_ALLOWED.map(_norm);
  if (allowed.indexOf(_norm(srcTitle)) === -1) {
    out.info = 'джерело не у списку (source: "' + (srcTitle || srcType) + '")'; return out;
  }

  // Це реферал. Якщо в обʼєкті зі списку немає Credited To — доберемо повну заявку (лише для рефералів).
  if (!app.creditedToUser) {
    var full = _ashby(apiKey, 'application.info', { applicationId: app.id });
    if (full) app = full;
  }

  // Вакансія і дата подання — для бонусу за поданий реферал.
  var jobId = String((app.job && app.job.id) || app.jobId || '').toLowerCase();
  out.jobTitle      = (app.job && app.job.title) || jobId;
  out.createdStr    = app.createdAt
    ? Utilities.formatDate(new Date(app.createdAt), Session.getScriptTimeZone(), 'yyyy-MM-dd') : '';
  out.source        = srcTitle || srcType;
  var rule          = _appliedRule(jobId, out.createdStr);
  out.bonusJob      = !!rule;
  out.bonusRule     = rule ? rule.name : '';
  out.appliedCoins  = rule ? rule.COINS : 0;
  out.candidateName = (app.candidate && app.candidate.name) || '';

  // 2) Реферер з поля "Credited To"
  var u = app.creditedToUser;
  if (!u || (!u.firstName && !u.lastName)) {
    // На бонусну вакансію — у звіт для ручної перевірки, щоб реферал не загубився мовчки.
    out.needsReview = out.bonusJob;
    out.info = 'реферал без Credited To, вакансія="' + out.jobTitle + '", подано ' + out.createdStr;
    return out;
  }
  out.referral      = true;
  out.referrerName  = _toLatin([u.firstName, u.lastName].filter(String).join(' ').trim());
  out.referrerEmail = u.email || '';

  // 3) Історія стадій і статус
  var history    = _ashbyHistory(apiKey, app.id);
  var current    = history.reduce(function (a, b) { return (a && a.stageNumber >= b.stageNumber) ? a : b; }, null);
  var status     = app.status; // Active | Archived | Hired | Lead
  var reasonText = (app.archiveReason && (app.archiveReason.text || app.archiveReason.title)) || '';
  var reasonType = (app.archiveReason && app.archiveReason.reasonType) || '';
  var hired      = status === 'Hired';

  // Коли реферал стартував — для лідерборду гонки (колонка F). Беремо найранішу відому
  // точку: створення заявки або вхід у будь-яку стадію. 'unknown', якщо Ashby не дав жодної:
  // лідерборд такий рядок не зарахує — краще пропустити, ніж зарахувати реферал,
  // що почався до старту кампанії.
  var starts = [app.createdAt].concat(history.map(function (h) { return h.enteredStageAt; }))
    .map(function (v) { return v ? new Date(v).getTime() : NaN; })
    .filter(function (t) { return !isNaN(t); });
  out.startedStr = starts.length
    ? Utilities.formatDate(new Date(Math.min.apply(null, starts)), Session.getScriptTimeZone(), 'dd.MM.yyyy')
    : 'unknown';

  // 4) Етапи
  MILESTONES.forEach(function (m) {
    // Поданий реферал: заявка підпала під правило бонусу і це справжня заявка, а не Lead.
    if (m.key === 'applied') { out.earned.applied = out.bonusJob && status !== 'Lead'; return; }
    out.earned[m.key] = m.key === 'hired'
      ? hired
      : hired || _stageEarned(m.stageNames, history, status, reasonType, m.onReach); // найм = усі етапи пройдено
  });
  out.closed = status === 'Hired' || status === 'Archived';

  out.info = 'source="' + (srcTitle || srcType) + '", вакансія="' + out.jobTitle + '", подано ' + out.createdStr +
             ', старт=' + out.startedStr + ', статус=' + status +
             ', стадія="' + (current && current.title) + '"' +
             (reasonText ? ', причина="' + reasonText + '" [reasonType=' + reasonType + ']' : '');
  return out;
}

/**
 * Чи зароблено стадійний етап:
 *   гілка 1 — Active/Hired і в історії є стадія з більшим stageNumber (просунувся далі; повернення назад не "стирає");
 *   гілка 2 — Archived з причиною RejectedByOrg і стадію досягав.
 */
function _stageEarned(stageNames, history, status, reasonType, onReach) {
  var names  = stageNames.map(_norm);
  var isThis = function (h) { return names.indexOf(_norm(h.title)) !== -1; };
  var events = history.filter(isThis);
  if (!events.length) return false; // стадії взагалі не було — етап не зароблено

  // onReach: достатньо того, що стадія є в історії. Інакше — потрібна пізніша стадія.
  var reached;
  if (onReach) {
    reached = true;
  } else {
    var num = Math.min.apply(null, events.map(function (h) { return h.stageNumber; }));
    reached = history.some(function (h) { return !isThis(h) && h.stageNumber > num; });
  }
  if (!reached) return false;

  // Умова "кандидат сам відмовився — не нараховуємо" лишається і для onReach:
  // Archived зараховується лише з причиною типу RejectedByOrg ("We rejected them").
  var branch1 = status === 'Active' || status === 'Hired';
  var branch2 = status === 'Archived' && REJECT_REASON_TYPES.indexOf(reasonType) !== -1;
  return branch1 || branch2;
}

function _norm(s) { return String(s || '').toLowerCase().trim(); }

// ====== Транслітерація імен ======
// Нові рядки пишемо латиницею. Старі рядки НЕ чіпаємо — вони лишаються як є.
// Увага: та сама людина, записана раніше кирилицею, а тепер латиницею, для
// лідерборда буде ДВОМА різними людьми. Для кампанії це нормально, бо таблицю
// чистять перед стартом; якщо не чистити — старі рядки треба перейменувати.
var _TRANSLIT = {
  'а':'a','б':'b','в':'v','г':'h','ґ':'g','д':'d','е':'e','ж':'zh','з':'z','и':'y',
  'і':'i','к':'k','л':'l','м':'m','н':'n','о':'o','п':'p','р':'r','с':'s','т':'t',
  'у':'u','ф':'f','х':'kh','ц':'ts','ч':'ch','ш':'sh','щ':'shch','ь':'','ъ':'',
  'ё':'e','ы':'y','э':'e'
};
// Ці залежать від позиції: на початку слова — одне, всередині — інше (правила КМУ).
var _TRANSLIT_POSITIONAL = {
  'є': ['ye', 'ie'],
  'ї': ['yi', 'i'],
  'й': ['y',  'i'],
  'ю': ['yu', 'iu'],
  'я': ['ya', 'ia']
};

/** Кирилиця -> латиниця. Уже латинські імена повертає без змін. */
function _toLatin(name) {
  var src = String(name || '');
  if (!/[\u0400-\u04FF]/.test(src)) return src.trim(); // вже латиниця

  var out = '';
  var atWordStart = true;
  for (var i = 0; i < src.length; i++) {
    var ch = src.charAt(i);
    var lower = ch.toLowerCase();
    var isUpper = ch !== lower;

    var mapped;
    if (Object.prototype.hasOwnProperty.call(_TRANSLIT_POSITIONAL, lower)) {
      mapped = _TRANSLIT_POSITIONAL[lower][atWordStart ? 0 : 1];
    } else if (Object.prototype.hasOwnProperty.call(_TRANSLIT, lower)) {
      mapped = _TRANSLIT[lower];
    } else {
      mapped = ch; // пробіли, дефіси, латинські літери
    }

    if (mapped && isUpper) mapped = mapped.charAt(0).toUpperCase() + mapped.slice(1);
    out += mapped;
    atWordStart = !/[\u0400-\u04FFa-zA-Z\u0027]/.test(ch);
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** Ручна перевірка транслітерації — запусти й звір лог. */
function testTranslit() {
  ['Михайло Кратюк', 'Владислав Павленко', 'Юрій Її', 'Євген Ящук',
   'Ігор Старик', 'John Smith', 'Анна-Марія Ковальчук'].forEach(function (n) {
    Logger.log(n + '  ->  ' + _toLatin(n));
  });
}

/** Проганяє fn(app) по всіх заявках, створених за останні LOOKBACK_DAYS днів. */
function _scanWindow(apiKey, fn) {
  var since = Date.now() - CONFIG.LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  var cursor = null, guard = 0;
  do {
    var body = { limit: 100, createdAfter: since };
    if (cursor) body.cursor = cursor;
    var resp = _ashbyRaw(apiKey, 'application.list', body);
    if (!resp || !resp.success) { Logger.log('ПОМИЛКА application.list: ' + JSON.stringify(resp)); break; }
    (resp.results || []).forEach(function (app) { if (app && app.id) fn(app); });
    cursor = resp.moreDataAvailable ? resp.nextCursor : null;
  } while (cursor && ++guard < 300);
}

/** Для відстежуваних рефералів, що не потрапили у скан і не закриті, тягне application.info і викликає fn(app). */
function _recheckTracked(apiKey, state, seen, fn) {
  Object.keys(state.tracked).forEach(function (id) {
    if (seen[id] || state.closed[id]) return;
    var app = _ashby(apiKey, 'application.info', { applicationId: id });
    if (app) fn(app);
  });
}

/** Уся історія стадій з пагінацією. */
function _ashbyHistory(apiKey, appId) {
  return _ashbyAll(apiKey, 'application.listHistory', { applicationId: appId }, 20);
}

/** Усі results ендпоінта з пагінацією по cursor. */
function _ashbyAll(apiKey, endpoint, payload, maxPages) {
  var out = [], cursor = null, guard = 0;
  do {
    var body = JSON.parse(JSON.stringify(payload || {}));
    if (cursor) body.cursor = cursor;
    var json = _ashbyRaw(apiKey, endpoint, body);
    if (!json || !json.success) { Logger.log(endpoint + ': ' + JSON.stringify(json)); break; }
    out = out.concat(json.results || []);
    cursor = json.moreDataAvailable ? json.nextCursor : null;
  } while (cursor && ++guard < (maxPages || 50));
  return out;
}

/** Виклик Ashby API (Basic auth: apiKey як логін, порожній пароль). Повертає весь JSON. */
function _ashbyRaw(apiKey, endpoint, payload) {
  var res = UrlFetchApp.fetch(ASHBY_BASE + endpoint, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Basic ' + Utilities.base64Encode(apiKey + ':') },
    payload: JSON.stringify(payload || {}),
    muteHttpExceptions: true
  });
  return JSON.parse(res.getContentText() || '{}');
}

/** Те саме, але повертає лише results (або null при помилці). */
function _ashby(apiKey, endpoint, payload) {
  var j = _ashbyRaw(apiKey, endpoint, payload);
  if (!j.success) { Logger.log(endpoint + ': ' + JSON.stringify(j)); return null; }
  return j.results;
}

// ====== Стан (схована вкладка) ======

function _reportSheet(ss) {
  if (!CONFIG.REPORT_TAB) return ss.getSheets()[0];
  var sh = ss.getSheetByName(CONFIG.REPORT_TAB);
  // Раніше тут був тихий фолбек на першу вкладку. Це небезпечно: перейменуй
  // «Employer Brand» — і нарахування молча посипались би в «Рейтинг», затерши
  // формулу. Краще впасти з помилкою.
  if (!sh) {
    throw new Error('Не знайдено вкладку "' + CONFIG.REPORT_TAB +
                    '". Перевір назву в CONFIG.REPORT_TAB або перейменуй вкладку назад.');
  }
  return sh;
}

function _stateSheet(ss) {
  var sh = ss.getSheetByName(PROCESSED_TAB);
  if (!sh) { sh = ss.insertSheet(PROCESSED_TAB); sh.hideSheet(); }
  return sh;
}

/** Ключ рядка стану. Старі рядки [appId, дата] (без ключа етапу) = Phone Screen зараховано. */
function _rowKey(r) {
  var k = String(r[1] === undefined || r[1] === null ? '' : r[1]);
  var known = MILESTONES.map(function (m) { return m.key; }).concat([MARK_TRACKED, MARK_CLOSED, BONUS_KEY]);
  return known.indexOf(k) !== -1 ? k : LEGACY_KEY;
}

function _stateRows(sh) {
  if (!sh || sh.getLastRow() === 0) return [];
  return sh.getRange(1, 1, sh.getLastRow(), 2).getValues().filter(function (r) { return String(r[0]); });
}

/**
 * Завантажує стан: credited {"appId|key": true}, tracked {appId: true}, closed {appId: true}.
 * Будь-який appId, що є у стані, вважається відстежуваним (у т.ч. старі записи).
 */
function _loadState() {
  var state = { credited: {}, tracked: {}, closed: {}, exclusions: _loadExclusions() };
  _stateRows(SpreadsheetApp.getActive().getSheetByName(PROCESSED_TAB)).forEach(function (r) {
    var id = String(r[0]), k = _rowKey(r);
    // Бонус за кілька рефералів — не заявка: не стежимо за ним через application.info.
    if (id.indexOf(BONUS_ID_PREFIX) === 0) { state.credited[id + '|' + k] = true; return; }
    state.tracked[id] = true;
    if (k === MARK_CLOSED) state.closed[id] = true;
    else if (k !== MARK_TRACKED) state.credited[id + '|' + k] = true;
  });
  return state;
}

/** Ім'я для порівняння: без зайвих пробілів і регістру. */
function _normName(s) { return String(s === null || s === undefined ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase(); }

/**
 * Читає вкладку виключень (створює її з шапкою, якщо немає).
 * Повертає [{ referrer, candidate }] у нормалізованому вигляді. Порожній реферер = будь-який.
 */
function _loadExclusions() {
  var ss = SpreadsheetApp.getActive();
  var sh = ss.getSheetByName(EXCLUDE_TAB);
  if (!sh) {
    sh = ss.insertSheet(EXCLUDE_TAB);
    sh.appendRow(['Реферер (як у колонці A «' + CONFIG.REPORT_TAB + '»)',
                  'Кандидат (як у дужках у колонці D)', 'Причина (необовʼязково)']);
    sh.setFrozenRows(1);
    return [];
  }
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, 2).getValues()
    .map(function (r) { return { referrer: _normName(r[0]), candidate: _normName(r[1]) }; })
    .filter(function (x) { return x.candidate; });
}

function _isExcluded(list, referrerName, candidateName) {
  var ref = _normName(referrerName), cand = _normName(candidateName);
  return (list || []).some(function (x) {
    return x.candidate === cand && (!x.referrer || x.referrer === ref);
  });
}

/**
 * Перше правило з APPLIED_BONUS.RULES, під яке підпадає заявка: вакансія у JOB_IDS (або
 * JOB_IDS = 'ALL') і дата подання (createdDay, 'yyyy-MM-dd' за таймзоною проєкту) у вікні
 * FROM–TO. null — бонусу немає.
 */
function _appliedRule(jobId, createdDay) {
  var id = String(jobId || '').toLowerCase();
  if (!createdDay) return null;
  for (var i = 0; i < APPLIED_BONUS.RULES.length; i++) {
    var r = APPLIED_BONUS.RULES[i];
    if (createdDay < r.FROM || createdDay > r.TO) continue;
    if (_ruleHasJob(r, id)) return r;
  }
  return null;
}

function _ruleHasJob(rule, jobId) {
  if (rule.JOB_IDS === 'ALL') return true;
  return !!jobId && rule.JOB_IDS.some(function (x) { return String(x).toLowerCase() === jobId; });
}

/**
 * Збирає для MULTI_BONUS: хто кого зареферив у періоді правила. acc[ruleId][ключ реферера] =
 * { name, email, people: { candidateId: 'yyyy-MM-dd' } }. Нічого не пише.
 */
function _multiCollect(apiKey, app, state, acc) {
  var tz = Session.getScriptTimeZone();
  var created = app.createdAt ? Utilities.formatDate(new Date(app.createdAt), tz, 'yyyy-MM-dd') : '';
  var rules = MULTI_BONUS.RULES.filter(function (r) { return created && created >= r.FROM && created <= r.TO; });
  if (!rules.length || app.status === 'Lead') return;

  var srcTitle = (app.source && app.source.title) || '';
  if (CONFIG.SOURCES_ALLOWED.map(_norm).indexOf(_norm(srcTitle)) === -1) return;

  if (!app.creditedToUser) {
    var full = _ashby(apiKey, 'application.info', { applicationId: app.id });
    if (full) app = full;
  }
  var u = app.creditedToUser;
  if (!u || (!u.firstName && !u.lastName)) return;

  var name = _toLatin([u.firstName, u.lastName].filter(String).join(' ').trim());
  var cand = app.candidate || {};
  if (_isExcluded(state.exclusions, name, cand.name || '')) return;

  var key = String(u.email || name).toLowerCase();
  var personId = String(cand.id || app.id);
  rules.forEach(function (r) {
    var bucket = acc[r.id] || (acc[r.id] = {});
    var p = bucket[key] || (bucket[key] = { name: name, email: u.email || '', people: {} });
    if (!p.people[personId] || created < p.people[personId]) p.people[personId] = created;
  });
}

/**
 * Нараховує MULTI_BONUS тим, хто досяг порогу, і ще не отримав бонус за це правило.
 * Колонка F — день, коли зареферено людину, що закрила поріг (для фільтра гонки).
 * Повертає кількість (нових) нарахувань.
 */
function _multiCredit(state, acc, dryRun) {
  var n = 0;
  var dateStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'dd.MM.yyyy');
  MULTI_BONUS.RULES.forEach(function (r) {
    var bucket = acc[r.id] || {};
    Object.keys(bucket).forEach(function (key) {
      var p = bucket[key];
      var days = Object.keys(p.people).map(function (c) { return p.people[c]; }).sort();
      if (days.length < r.MIN_PEOPLE) return;
      var id = BONUS_ID_PREFIX + r.id + ':' + key;
      if (state.credited[id + '|' + BONUS_KEY]) return;
      var reached = days[r.MIN_PEOPLE - 1].split('-').reverse().join('.');
      var row = [p.name, dateStr, r.COINS, r.label, '', reached];
      if (dryRun) {
        Logger.log('БОНУС 2+ (було б): ' + p.name + ' <' + p.email + '> людей=' + days.length + ' +' + r.COINS);
        n++; return;
      }
      if (_appendState(id, BONUS_KEY, row, p.email)) {
        state.credited[id + '|' + BONUS_KEY] = true; n++;
        Logger.log('БОНУС 2+ ЗАРАХОВАНО: ' + p.name + ' <' + p.email + '> людей=' + days.length + ' +' + r.COINS);
      }
    });
  });
  return n;
}

/**
 * Сухий прогін САМЕ бонусу за кілька рефералів (нічого не пише): скільки різних людей
 * зареферив кожен у періоді правила і кому буде бонус.
 */
function testMultiBonus() {
  var apiKey = CONFIG.ASHBY_API_KEY;
  var state  = _loadState();
  var acc    = {};
  _scanWindow(apiKey, function (app) { _multiCollect(apiKey, app, state, acc); });
  MULTI_BONUS.RULES.forEach(function (r) {
    Logger.log('Правило ' + r.id + ': +' + r.COINS + ' за ' + r.MIN_PEOPLE + '+ людей, ' + r.FROM + ' — ' + r.TO);
    var bucket = acc[r.id] || {};
    Object.keys(bucket).sort().forEach(function (key) {
      var p = bucket[key];
      var count = Object.keys(p.people).length;
      var done = state.credited[BONUS_ID_PREFIX + r.id + ':' + key + '|' + BONUS_KEY];
      Logger.log('  ' + p.name + ' <' + p.email + '>: людей=' + count +
                 (done ? ' — бонус уже нараховано' : count >= r.MIN_PEOPLE ? ' — +' + r.COINS + ' НОВЕ' : ''));
    });
  });
  Logger.log('(нічого не записано)');
}

/**
 * Дописує реферал без Credited To у вкладку ручної перевірки (видиму — для рекрутерів).
 * Один рядок на заявку. Повертає true, якщо реально дописали.
 */
function _appendReview(d) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var ss = SpreadsheetApp.getActive();
    var sh = ss.getSheetByName(APPLIED_BONUS.REVIEW_TAB);
    if (!sh) {
      sh = ss.insertSheet(APPLIED_BONUS.REVIEW_TAB);
      sh.appendRow(['Виявлено', 'applicationId', 'Вакансія', 'Подано', 'Джерело', 'Кандидат', 'Що зробити']);
      sh.setFrozenRows(1);
    }
    var last = sh.getLastRow();
    if (last > 1) {
      var ids = sh.getRange(2, 2, last - 1, 1).getValues();
      for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(d.appId)) return false;
    }
    sh.appendRow([
      Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'dd.MM.yyyy HH:mm'),
      String(d.appId), d.jobTitle, d.createdStr, d.source, d.candidateName,
      'Заповнити Credited To в Ashby — бонус нарахується сам при наступному poll()',
    ]);
    return true;
  } finally {
    lock.releaseLock();
  }
}

/**
 * Дописує запис стану [appId, key, дата] і, якщо row не null, рядок у звіт.
 * Для нарахувань четвертою колонкою пише email реферера (creditedToUser.email).
 * Не дублює пару appId+key. Повертає true, якщо реально дописали.
 */
function _appendState(appId, key, row, email) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var ss = SpreadsheetApp.getActive();
    var state = _stateSheet(ss);
    var exists = _stateRows(state).some(function (r) { return String(r[0]) === String(appId) && _rowKey(r) === key; });
    if (exists) return false;
    if (row) _reportSheet(ss).appendRow(row);
    state.appendRow(email ? [String(appId), key, new Date(), email] : [String(appId), key, new Date()]);
    return true;
  } finally {
    lock.releaseLock();
  }
}


// ============================================================
// ====== ТЕСТУВАННЯ (запускай вручну через кнопку Run) ======
// Результати: View -> Logs (Ctrl/Cmd+Enter) або в Executions.
// ============================================================

/** ТЕСТ 1. Перевірка ключа й доступу до Ashby. */
function testConnection() {
  var r = _ashbyRaw(CONFIG.ASHBY_API_KEY, 'application.list', { limit: 1 });
  if (r && r.success) {
    Logger.log('OK: звʼязок з Ashby працює (отримано: ' + (r.results || []).length + ').');
  } else {
    Logger.log('ПОМИЛКА доступу. Перевір ASHBY_API_KEY і дозвіл candidatesRead.\n' + JSON.stringify(r));
  }
}

/** ТЕСТ 2. Сухий прогін — для кожного реферала показує зароблені етапи і які з них НОВІ. НІЧОГО не пише. */
function testDryRun() {
  var apiKey = CONFIG.ASHBY_API_KEY;
  var state  = _loadState();
  var seen   = {};
  var stats  = { scanned: 0, rechecked: 0, newCredits: 0 };
  var multi  = {};

  _scanWindow(apiKey, function (app) {
    stats.scanned++;
    seen[String(app.id)] = true;
    _multiCollect(apiKey, app, state, multi);
    if (state.closed[String(app.id)]) return;
    stats.newCredits += _process(apiKey, app, state, true);
  });
  _recheckTracked(apiKey, state, seen, function (app) {
    stats.rechecked++;
    stats.newCredits += _process(apiKey, app, state, true);
  });
  stats.newCredits += _multiCredit(state, multi, true);

  Logger.log('--- Сухий прогін: переглянуто ' + stats.scanned + ', поза вікном ' + stats.rechecked +
             ', нових нарахувань було б ' + stats.newCredits + '. (нічого не записано) ---');
}

/**
 * Сухий прогін САМЕ бонусу за поданий реферал (нічого не пише).
 * Іде тим самим шляхом, що й poll(): сканує заявки за LOOKBACK_DAYS і лишає ті, що на
 * вакансіях з правил APPLIED_BONUS.RULES. Для кожної каже, чи будуть бали, скільки і кому.
 */
function testAppliedBonus() {
  var apiKey = CONFIG.ASHBY_API_KEY;
  var state  = _loadState();
  var stats  = { scanned: 0, withJob: 0, onBonusJobs: 0, wouldCredit: 0, already: 0, review: 0 };

  // Звірка білого списку з Ashby: друкарська помилка в UUID інакше мовчки дала б «0 заявок».
  APPLIED_BONUS.RULES.forEach(function (rule) {
    Logger.log('Правило «' + rule.name + '»: +' + rule.COINS + ' | вікно ' + rule.FROM + ' — ' + rule.TO +
               (rule.JOB_IDS === 'ALL' ? ' | усі вакансії' : ''));
    if (rule.JOB_IDS === 'ALL') return;
    rule.JOB_IDS.forEach(function (jid) {
      var r = _ashbyRaw(apiKey, 'job.info', { id: jid });
      Logger.log('  вакансія ' + jid + ': ' +
                 (r && r.success && r.results ? '"' + r.results.title + '" (' + r.results.status + ')'
                                              : 'НЕ ЗНАЙДЕНО — перевір UUID'));
    });
  });

  _scanWindow(apiKey, function (app) {
    stats.scanned++;
    var jobId = String((app.job && app.job.id) || app.jobId || '').toLowerCase();
    if (jobId) stats.withJob++;
    if (!APPLIED_BONUS.RULES.some(function (r) { return _ruleHasJob(r, jobId); })) return;
    stats.onBonusJobs++;

    var d = _decide(apiKey, app);
    var line;
    if (d.needsReview) {
      stats.review++;
      line = 'ПОТРЕБУЄ ПЕРЕВІРКИ (немає Credited To)';
    } else if (!d.referral) {
      line = 'не рахується: ' + d.info;
    } else if (_isExcluded(state.exclusions, d.referrerName, d.candidateName)) {
      line = 'ВИКЛЮЧЕНО (вкладка «' + EXCLUDE_TAB + '»)';
    } else if (!d.earned.applied) {
      line = 'не рахується: подано ' + d.createdStr + ' (поза вікном) або статус Lead';
    } else if (state.credited[String(d.appId) + '|applied']) {
      stats.already++;
      line = 'вже нараховано раніше';
    } else {
      stats.wouldCredit++;
      line = '+' + d.appliedCoins + ' НОВЕ («' + d.bonusRule + '») → ' + d.referrerName + ' <' + d.referrerEmail + '>';
    }
    Logger.log('  ' + d.createdStr + ' | ' + (d.candidateName || app.id) + ' | ' + line);
  });

  Logger.log('--- Переглянуто заявок ' + stats.scanned + ' (з вакансією в даних: ' + stats.withJob + '), ' +
             'на бонусних вакансіях ' + stats.onBonusJobs + ': нових нарахувань було б ' + stats.wouldCredit +
             ', вже є ' + stats.already + ', на ручну перевірку ' + stats.review + '. (нічого не записано) ---');
  if (stats.scanned && !stats.withJob) {
    Logger.log('УВАГА: у жодної заявки зі списку немає job.id — бонус не спрацює. Скинь цей лог.');
  }
}

/** ТЕСТ 3. Детальна діагностика ОДНІЄЇ заявки (нічого не пише). Встав applicationId. */
function diagnoseApplication() {
  var applicationId = '';  // <-- ВСТАВ СЮДИ applicationId
  if (!applicationId) { Logger.log('Встав applicationId у diagnoseApplication().'); return; }
  var app = _ashby(CONFIG.ASHBY_API_KEY, 'application.info', { applicationId: applicationId });
  if (!app) { Logger.log('Заявку не знайдено.'); return; }

  var state = _loadState();
  var d = _decide(CONFIG.ASHBY_API_KEY, app);
  Logger.log('Кандидат: ' + ((app.candidate && app.candidate.name) || '—') + ' | реферер: ' + (d.referrerName || '—'));
  Logger.log('archiveReason (сире): ' + JSON.stringify(app.archiveReason));
  Logger.log('Історія стадій: ' + _ashbyHistory(CONFIG.ASHBY_API_KEY, app.id)
    .map(function (h) { return h.stageNumber + ':"' + h.title + '"'; }).join(' -> '));
  Logger.log('Деталі: ' + d.info);
  if (!d.referral) { Logger.log('Рішення: не реферал / не зараховується'); return; }
  if (_isExcluded(state.exclusions, d.referrerName, d.candidateName)) {
    Logger.log('Рішення: ВИКЛЮЧЕНО — є у вкладці «' + EXCLUDE_TAB + '», бали не нараховуються'); return;
  }
  MILESTONES.forEach(function (m) {
    var was = state.credited[String(d.appId) + '|' + m.key];
    Logger.log('  ' + m.key + ' (' + m.coins + '): ' + (d.earned[m.key] ? (was ? 'зароблено, вже є в таблиці' : 'зароблено, НОВЕ') : 'ні'));
  });
  Logger.log('Закрита (більше не перевіряти): ' + d.closed);
}

/** ТЕСТ 4. Реальний запис усіх нових етапів ОДНОГО кандидата (перевірка формату). Встав applicationId. */
function testWriteOne() {
  var applicationId = '';  // <-- ВСТАВ СЮДИ applicationId
  if (!applicationId) { Logger.log('Встав applicationId у testWriteOne().'); return; }
  var app = _ashby(CONFIG.ASHBY_API_KEY, 'application.info', { applicationId: applicationId });
  if (!app) { Logger.log('Заявку не знайдено.'); return; }
  var n = _process(CONFIG.ASHBY_API_KEY, app, _loadState(), false);
  Logger.log(n > 0 ? 'Записано нових етапів: ' + n : 'Нічого нового не записано (не реферал / етапи вже є / умови не виконано).');
}

/** ТЕСТ 5. Друкує точні назви всіх джерел з Ashby (звір зі SOURCES_ALLOWED). */
function listSources() {
  var sources = _ashbyAll(CONFIG.ASHBY_API_KEY, 'source.list', {}, 20);
  sources.forEach(function (s) {
    var type = (s.sourceType && s.sourceType.title) || '';
    Logger.log('• "' + s.title + '"   (тип: ' + type + (s.isArchived ? ', архівне' : '') + ')');
  });
  Logger.log('--- Усього джерел: ' + sources.length + ' ---');
}

/** ТЕСТ 6. Друкує назви стадій усіх interview plan (звір зі stageNames у MILESTONES).
 *  Якщо помилка доступу — ключу може знадобитися додатковий дозвіл (interviewsRead / jobsRead). */
function listStages() {
  var apiKey = CONFIG.ASHBY_API_KEY;
  var plans = _ashbyAll(apiKey, 'interviewPlan.list', {}, 20);
  if (!plans.length) { Logger.log('Interview plan не отримано — див. помилку вище.'); return; }
  var titles = {};
  plans.forEach(function (p) {
    var stages = _ashbyAll(apiKey, 'interviewStage.list', { interviewPlanId: p.id }, 20)
      .sort(function (a, b) { return (a.orderInInterviewPlan || 0) - (b.orderInInterviewPlan || 0); });
    Logger.log('Plan "' + p.title + '"' + (p.isArchived ? ' (архівний)' : '') + ':');
    stages.forEach(function (s) {
      titles[s.title] = (titles[s.title] || 0) + 1;
      Logger.log('    ' + s.orderInInterviewPlan + '. "' + s.title + '" (' + s.type + ')');
    });
  });
  Logger.log('--- Унікальні назви стадій (кількість планів): ' +
             Object.keys(titles).sort().map(function (t) { return '"' + t + '"×' + titles[t]; }).join(', ') + ' ---');
}

/** ТЕСТ 7. Одноразовий запуск poll() через 2 хв (перевірка автоспрацювання тригера). */
function testScheduleSoon() {
  var when = new Date(Date.now() + 2 * 60 * 1000);
  ScriptApp.newTrigger('poll').timeBased().at(when).create();
  Logger.log('poll заплановано приблизно на ' +
             Utilities.formatDate(when, Session.getScriptTimeZone(), 'HH:mm:ss') + '. Дивись Executions.');
}

// ============================================================
// ====== РУЧНЕ ВИПРАВЛЕННЯ ======
// ============================================================

/**
 * Видаляє ОДИН помилковий рядок зі звітної вкладки — скриптом, від імені того,
 * хто запускає.
 *
 * Заповни три значення нижче й натисни Run. Рядок видаляється, лише якщо в ньому
 * справді те ім'я й ті коїни, що вказано, — щоб зсув таблиці не призвів до
 * видалення чужого рядка.
 *
 * Після видалення функція чекає 15 секунд і перераховує: якщо такий рядок
 * знову з'явився, лог скаже це прямо — тоді його відновлює щось поза цим
 * скриптом (інша інтеграція чи чужий тригер).
 *
 * Стан дедупу (__processed_app_ids) НЕ чіпає — саме він не дає poll() додати
 * той самий етап повторно. Щоб не з'являлися НОВІ етапи цього кандидата, прибери
 * "Credited To" у заявці в Ashby.
 *
 * Значення тут можна вписати прямо в редакторі: це разова дія, а наступний
 * npm run deploy поверне функцію до порожніх значень.
 */
function fixDeleteRow() {
  var ROW = 0;              // <-- номер рядка (цифра зліва в таблиці)
  var EXPECT_REFERRER = ''; // <-- ім'я в колонці A цього рядка, як у таблиці
  var EXPECT_COINS = 0;     // <-- коїни в колонці C цього рядка

  if (!ROW || !EXPECT_REFERRER || !EXPECT_COINS) {
    Logger.log('Заповни ROW, EXPECT_REFERRER і EXPECT_COINS на початку fixDeleteRow().');
    return;
  }
  if (ROW <= CONFIG.REPORT_HEADER_ROWS) {
    Logger.log('Рядок ' + ROW + ' — це шапка. Нічого не видалено.');
    return;
  }

  var sh = _reportSheet(SpreadsheetApp.getActive());
  if (ROW > sh.getLastRow()) {
    Logger.log('У вкладці лише ' + sh.getLastRow() + ' рядків. Нічого не видалено.');
    return;
  }

  // Колонки A:C — колонку D (кандидат) не читаємо і не друкуємо.
  var v = sh.getRange(ROW, 1, 1, 3).getValues()[0];
  var name = String(v[0] || '').replace(/\s+/g, ' ').trim();
  var want = String(EXPECT_REFERRER).replace(/\s+/g, ' ').trim();
  if (name.toLowerCase() !== want.toLowerCase() || Number(v[2]) !== Number(EXPECT_COINS)) {
    Logger.log('НЕ ЗБІГАЄТЬСЯ — нічого не видалено. У рядку ' + ROW + ': "' + name + '", коїнів ' + v[2] +
               '. Очікувалось: "' + want + '", коїнів ' + EXPECT_COINS + '.');
    return;
  }

  var sameBefore = _fixCountSame(sh, v);
  Logger.log('Видаляю рядок ' + ROW + ': ' + name + ' | ' + v[1] + ' | ' + v[2] +
             '  (рядків з таким самим ім\'ям, датою й коїнами до видалення: ' + sameBefore + ')');

  sh.deleteRow(ROW);
  SpreadsheetApp.flush();

  var sameAfter = _fixCountSame(sh, v);
  Logger.log('Одразу після видалення: ' + sameAfter);

  Utilities.sleep(15000);
  SpreadsheetApp.flush();
  var sameLater = _fixCountSame(sh, v);
  Logger.log('Через 15 секунд:        ' + sameLater);

  if (sameLater < sameBefore) {
    Logger.log('ГОТОВО: рядок видалено і він не повернувся. Тепер запусти pubPublish() у publish_public.gs.');
  } else {
    Logger.log('РЯДОК ПОВЕРНУВСЯ. Цей скрипт його не відновлює — це робить щось ззовні ' +
               '(інша інтеграція, add-on або тригер іншого акаунта). Скинь цей лог.');
  }
}

/** Скільки рядків мають те саме ім'я, дату й коїни (A:C). */
function _fixCountSame(sh, v) {
  var first = CONFIG.REPORT_HEADER_ROWS + 1;
  var last = sh.getLastRow();
  if (last < first) return 0;
  var day = function (x) {
    return Object.prototype.toString.call(x) === '[object Date]'
      ? Utilities.formatDate(x, Session.getScriptTimeZone(), 'yyyy-MM-dd') : String(x).trim();
  };
  var key = String(v[0]).replace(/\s+/g, ' ').trim().toLowerCase() + '|' + day(v[1]) + '|' + Number(v[2]);
  return sh.getRange(first, 1, last - first + 1, 3).getValues().filter(function (r) {
    return String(r[0]).replace(/\s+/g, ' ').trim().toLowerCase() + '|' + day(r[1]) + '|' + Number(r[2]) === key;
  }).length;
}

/**
 * ТІЛЬКИ ЧИТАЄ. Показує, що видалить fixTestBonusRemove(): нарахування бонусу за поданий реферал
 * за ТЕСТОВОЮ вакансією, їхні записи в __processed_app_ids і рядки у «Потребує перевірки».
 */
function fixTestBonusPreview() {
  _fixTestBonus(false);
}

/** Видаляє те, що показав fixTestBonusPreview(). Після — запусти pubPublish(). */
function fixTestBonusRemove() {
  _fixTestBonus(true);
}

/**
 * Тестові нарахування визначаються ТОЧНО, а не за датою чи міткою: беремо записи
 * 'applied' із __processed_app_ids, для кожного питаємо Ashby, на яку вакансію заявка,
 * і чіпаємо лише заявки на TEST_JOB_ID. Тож справжні бонуси за робочими вакансіями
 * не зачепляться, навіть якщо poll() встиг їх нарахувати.
 * Рядок у звіті знаходимо за описом 'Referral submitted (Кандидат)' і балами одного з правил.
 */
function _fixTestBonus(apply) {
  var TEST_JOB_ID = '6110f4ca-c54d-4e80-b535-ff8c53abf864';
  var apiKey = CONFIG.ASHBY_API_KEY;
  var ss = SpreadsheetApp.getActive();
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var jobOf = {}; // appId -> { job, label } (кешуємо запити до Ashby)
    var lookup = function (appId) {
      if (!jobOf[appId]) {
        var app = _ashby(apiKey, 'application.info', { applicationId: appId });
        jobOf[appId] = {
          job: String((app && ((app.job && app.job.id) || app.jobId)) || '').toLowerCase(),
          label: 'Referral submitted (' + ((app && app.candidate && app.candidate.name) || '') + ')',
        };
      }
      return jobOf[appId];
    };

    // 1) Лог нарахувань: записи 'applied' на тестову вакансію.
    var st = _stateSheet(ss);
    var stLast = st.getLastRow();
    var stVals = stLast ? st.getRange(1, 1, stLast, 2).getValues() : [];
    var stateRows = [];
    var need = {}; // опис рядка -> скільки таких рядків видалити
    for (var i = 0; i < stVals.length; i++) {
      if (!String(stVals[i][0]) || _rowKey(stVals[i]) !== 'applied') continue;
      var info = lookup(String(stVals[i][0]));
      if (info.job !== TEST_JOB_ID) continue;
      stateRows.push(i + 1);
      need[info.label] = (need[info.label] || 0) + 1;
    }

    // 2) Звіт: рядки з цим описом і 5 коїнами (з кінця — нові нарахування внизу).
    var rep = _reportSheet(ss);
    var first = CONFIG.REPORT_HEADER_ROWS + 1;
    var repLast = rep.getLastRow();
    var repVals = repLast >= first ? rep.getRange(first, 1, repLast - first + 1, 4).getValues() : [];
    var reportRows = [];
    for (var j = repVals.length - 1; j >= 0; j--) {
      var label = String(repVals[j][3] || '').trim();
      var isBonus = APPLIED_BONUS.RULES.some(function (r) { return Number(repVals[j][2]) === r.COINS; });
      if (need[label] > 0 && isBonus) {
        need[label]--;
        reportRows.push({ row: first + j, name: repVals[j][0], date: repVals[j][1] });
      }
    }
    var missing = Object.keys(need).reduce(function (a, k) { return a + need[k]; }, 0);

    // 3) «Потребує перевірки»: рядки заявок на тестову вакансію.
    var rv = ss.getSheetByName(APPLIED_BONUS.REVIEW_TAB);
    var reviewRows = [];
    if (rv && rv.getLastRow() > 1) {
      var ids = rv.getRange(2, 2, rv.getLastRow() - 1, 1).getValues();
      for (var r = 0; r < ids.length; r++) {
        if (String(ids[r][0]) && lookup(String(ids[r][0])).job === TEST_JOB_ID) reviewRows.push(r + 2);
      }
    }

    Logger.log('Тестова вакансія ' + TEST_JOB_ID);
    Logger.log('  нарахувань бонусу у звіті:        ' + reportRows.length);
    reportRows.forEach(function (x) {
      Logger.log('    рядок ' + x.row + ': ' + x.name + ' | ' +
                 (x.date instanceof Date ? Utilities.formatDate(x.date, Session.getScriptTimeZone(), 'dd.MM.yyyy') : x.date));
    });
    Logger.log('  записів у __processed_app_ids:    ' + stateRows.length);
    Logger.log('  рядків у «' + APPLIED_BONUS.REVIEW_TAB + '»: ' + reviewRows.length);
    if (missing) {
      Logger.log('  (ще ' + missing + ' нарахувань із логу не знайдено у звіті — певно, їх уже видалили вручну)');
    }

    if (!apply) {
      Logger.log('Нічого не видалено. Якщо список правильний — запусти fixTestBonusRemove().');
      return;
    }

    // Видаляємо знизу вгору, щоб номери рядків вище не зсувались.
    var desc = function (a, b) { return b - a; };
    reportRows.map(function (x) { return x.row; }).sort(desc).forEach(function (n) { rep.deleteRow(n); });
    stateRows.sort(desc).forEach(function (n) { st.deleteRow(n); });
    if (rv) reviewRows.sort(desc).forEach(function (n) { rv.deleteRow(n); });
    SpreadsheetApp.flush();
    Logger.log('ВИДАЛЕНО. Тепер запусти pubPublish() у publish_public.gs — синхронізує публічну таблицю й рейтинг.');
  } finally {
    lock.releaseLock();
  }
}

/**
 * ТІЛЬКИ ЧИТАЄ. Показує, які вже нараховані рядки належать рефералам із вкладки
 * «Без балів» — їх видалить fixExcludedRemove().
 */
function fixExcludedPreview() {
  _fixExcluded(false);
}

/** Видаляє те, що показав fixExcludedPreview(), і одразу синхронізує рейтинг (pubPublish). */
function fixExcludedRemove() {
  if (!_fixExcluded(true)) return;
  // Поза локом _fixExcluded: публікація лише читає приватну таблицю.
  try {
    pubPublish();
    Logger.log('Рейтинг і публічну таблицю синхронізовано (pubPublish).');
  } catch (err) {
    Logger.log('pubPublish не вдався: ' + err + ' — запусти його вручну в publish_public.gs.');
  }
}

/**
 * Рядки звіту, які записав цей скрипт (опис «<етап> (<кандидат>)»), де реферер і
 * кандидат є у вкладці виключень. Ручні рядки (/x_add_coins) не чіпає.
 * __processed_app_ids не чіпає — дедуп лишається, а нові етапи блокує сама вкладка.
 */
function _fixExcluded(apply) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var list = _loadExclusions();
    Logger.log('Пар у вкладці «' + EXCLUDE_TAB + '»: ' + list.length);
    if (!list.length) {
      Logger.log('Вкладка порожня — впиши пари «Реферер | Кандидат» з рядка 2 і запусти ще раз.');
      return false;
    }

    var sh = _reportSheet(SpreadsheetApp.getActive());
    var first = CONFIG.REPORT_HEADER_ROWS + 1;
    var last = sh.getLastRow();
    var vals = last >= first ? sh.getRange(first, 1, last - first + 1, 4).getValues() : [];
    var hits = [];
    var matched = {};

    for (var i = 0; i < vals.length; i++) {
      var desc = String(vals[i][3] || '').trim();
      for (var m = 0; m < MILESTONES.length; m++) {
        var prefix = MILESTONES[m].label + ' (';
        if (desc.indexOf(prefix) !== 0 || desc.slice(-1) !== ')') continue;
        var cand = desc.slice(prefix.length, -1);
        if (_isExcluded(list, vals[i][0], cand)) {
          hits.push({ row: first + i, name: vals[i][0], date: vals[i][1], coins: vals[i][2], desc: desc });
          matched[_normName(cand)] = true;
        }
        break;
      }
    }

    hits.forEach(function (h) {
      var day = h.date instanceof Date ? Utilities.formatDate(h.date, Session.getScriptTimeZone(), 'dd.MM.yyyy') : h.date;
      Logger.log('  рядок ' + h.row + ': ' + h.name + ' | ' + day + ' | ' + h.coins + ' | ' + h.desc);
    });
    Logger.log('Знайдено рядків: ' + hits.length + ', коїнів: ' +
               hits.reduce(function (a, h) { return a + (Number(h.coins) || 0); }, 0));
    list.forEach(function (x) {
      if (!matched[x.candidate]) Logger.log('  (для кандидата "' + x.candidate + '" рядків немає — уже видалені або ім\'я записано інакше)');
    });

    if (!apply) { Logger.log('Нічого не видалено. Якщо список правильний — запусти fixExcludedRemove().'); return false; }
    hits.map(function (h) { return h.row; }).sort(function (a, b) { return b - a; })
      .forEach(function (n) { sh.deleteRow(n); });
    SpreadsheetApp.flush();
    Logger.log('ВИДАЛЕНО рядків: ' + hits.length + '.');
    return hits.length > 0;
  } finally {
    lock.releaseLock();
  }
}
