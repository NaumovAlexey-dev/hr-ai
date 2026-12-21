/**
 * Мост между демостендом и рабочим бэкендом.
 *
 * Принцип: разметка, стили и вся логика скоринга/отображения из прототипа
 * остаются без изменений. Меняется только ИСТОЧНИК ДАННЫХ: вместо массивов
 * `VACANCIES`/`DB`, объявленных внутри страницы, значения приходят из API,
 * а действия (загрузка резюме, анализ, решение, экспорт) уходят на сервер.
 *
 * Почему так: серверная часть уже содержит парсер PDF, движок сопоставления
 * требований, журнал решений и bias-аудит. Интерфейс прототипа — проверенный UX,
 * его задача — стать тонким клиентом, а не переписываться.
 *
 * Соответствие данных (форма прототипа сохраняется один-в-один):
 *   VACANCIES[code] = { id, title, dept, reqs: [{id, t, crit, m}] }
 *   DB[i] = { id, serverId, name, age, source, resume, skills, pHard, pSoft,
 *             pEdu, experience, education, matchIdx{code: [индексы]}, ai,
 *             pros, cons, altVacancies, recruiterNote,
 *             lastDecision, lastDecisionByVacancy }
 *
 * `matchIdx` — индексы требований, подтверждённых в тексте резюме. Их считает
 * сервер, клиент только переводит текст требований в индексы.
 */
(function () {
  'use strict';

  /**
   * Выбранная вакансия и открытый кандидат запоминаются между перезагрузками
   * данных. Без этого после любой синхронизации (создание вакансии, загрузка
   * резюме) список вакансий перезаписывался серверным, а код текущей вакансии
   * оставался от прежнего состояния — интерфейс молча показывал первую вакансию
   * из списка.
   */
  var selection = { vacancyCode: null, vacancyId: null, candidateServerId: null };

  var SERVER = {
    /** Состояние аутентификации: пользователь, роль и доступные действия. */
    auth: { enabled: false, authenticated: false, user: null },
    vacancies: [],
    vacancyIdByCode: {},
    codeByVacancyId: {},
    candidateIdByUiId: {},
    serverIdByUiId: {},
    decisionId: {},
    meta: null,
    loadedAt: null,
    /** Сколько решений реально загружено, если история усечена лимитом API. */
    decisionsTruncated: null,
  };

  /** Запрос к API. Доменные ошибки приходят как { error: { code, message } }. */
  async function request(path, options) {
    var init = options || {};
    if (init.body !== undefined && typeof FormData !== 'undefined' && !(init.body instanceof FormData)) {
      init.headers = Object.assign({ 'content-type': 'application/json' }, init.headers || {});
      init.body = JSON.stringify(init.body);
    }
    var response = await fetch(path, init);
    var text = await response.text();
    var payload = text ? safeJson(text) : null;
    if (!response.ok) {
      var message = (payload && payload.error && payload.error.message) || 'Ошибка запроса (' + response.status + ')';
      var error = new Error(message);
      error.code = payload && payload.error && payload.error.code;
      error.status = response.status;
      // 401 — сессия истекла или её нет: интерфейс обязан показать форму входа,
      // а не «молча ничего не сделать».
      if (response.status === 401) {
        try {
          window.dispatchEvent(new CustomEvent('hr-ai:unauthorized', { detail: { message: message } }));
        } catch (e) {
          /* среда без CustomEvent — не критично */
        }
      }
      throw error;
    }
    return payload;
  }

  function safeJson(text) {
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  /** Код вакансии для прототипа: устойчивый ключ объекта VACANCIES. */
  function makeCode(index, title) {
    var slug = String(title)
      .toLowerCase()
      .replace(/[^a-zа-яё0-9]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 20);
    return 'v' + index + (slug ? '-' + slug : '');
  }

  function textCheckToAi(textCheck) {
    if (!textCheck) return { percent: 0, verdict: 'human', frags: [] };
    return {
      percent: textCheck.percent,
      verdict: textCheck.verdict === 'ai_generated' ? 'ai-generated' : textCheck.verdict === 'mixed' ? 'mixed' : 'human',
      frags: (textCheck.fragments || []).map(function (fragment) {
        return { text: fragment.text, reason: fragment.reason };
      }),
    };
  }

  function verdictRuFromApi(verdict) {
    if (verdict === 'approved') return 'РЕКОМЕНДОВАН';
    if (verdict === 'hold') return 'НА ПАУЗЕ';
    return 'ОТКАЗ';
  }

  function matchPctFromMissing(reqs, missingTexts) {
    openPercentCache = openPercentCache || {};
    var missing = {};
    (missingTexts || []).forEach(function (text) {
      missing[text] = true;
    });
    var critical = reqs.filter(function (requirement) {
      return requirement.crit;
    });
    var nice = reqs.filter(function (requirement) {
      return !requirement.crit;
    });
    function coverage(list) {
      if (!list.length) return null;
      var covered = list.filter(function (requirement) {
        return !missing[requirement.t];
      }).length;
      return covered / list.length;
    }
    var critCoverage = coverage(critical);
    var niceCoverage = coverage(nice);
    var score;
    if (critCoverage !== null && niceCoverage !== null) score = critCoverage * 0.7 + niceCoverage * 0.3;
    else if (critCoverage !== null) score = critCoverage;
    else if (niceCoverage !== null) score = niceCoverage;
    else score = 0;
    return Math.round(score * 100);
  }

  var openPercentCache = {};

  /** Ожидаемая оценка собеседования: сохраняем «характер» данных прототипа. */
  /**
   * Подстановка оценки HR убрана намеренно.
   *
   * Раньше здесь вычислялось «предложение» оценки по машинному баллу, и оно
   * сразу попадало в ползунок. Человек мог зафиксировать решение, не тронув
   * его, — в неизменяемый протокол уходила оценка, которой он не давал. Теперь
   * оценку HR вводит только человек.
   */

  /** Загружает состояние аутентификации (кто вошёл и что ему можно). */
  async function loadAuth() {
    var response = await request('/api/auth/me');
    SERVER.auth = {
      enabled: Boolean(response.authEnabled),
      authenticated: Boolean(response.authenticated),
      assessmentIndex: Boolean(response.assessmentIndex),
      user: response.user || null,
    };
    return SERVER.auth;
  }

  /** Можно ли текущему пользователю действие (см. матрицу прав на сервере). */
  function can(action) {
    if (!SERVER.auth.enabled) return true; // открытый режим = полные права
    var actions = (SERVER.auth.user && SERVER.auth.user.actions) || [];
    return actions.indexOf(action) !== -1;
  }

  /**
   * Полная синхронизация: вакансии, кандидаты, соответствия, проверки текста,
   * история решений. Возвращает структуры в форме прототипа.
   */
  async function loadAll() {
    var vacancyList = (await request('/api/vacancies?includeArchived=false')).items || [];
    // Загружаем всю базу: по умолчанию API отдаёт 50 записей, и при большем
    // числе кандидатов рейтинг молча терял людей — они не открывались и
    // помечались как «нет данных». Предел 200 совпадает с максимумом API.
    var candidateList = (await request('/api/candidates?limit=200')).items || [];
    SERVER.vacancies = vacancyList;

    var vacancies = {};
    SERVER.vacancyIdByCode = {};
    SERVER.codeByVacancyId = {};

    vacancyList.forEach(function (vacancy, index) {
      var code = makeCode(index, vacancy.title);
      SERVER.vacancyIdByCode[code] = vacancy.id;
      SERVER.codeByVacancyId[vacancy.id] = code;
      vacancies[code] = {
        id: vacancy.id,
        code: code,
        title: vacancy.title,
        dept: vacancy.department || '',
        reqs: (vacancy.requirements || []).map(function (requirement) {
          return {
            id: requirement.id,
            t: requirement.text,
            crit: requirement.critical,
            m: requirement.verificationMethod,
          };
        }),
      };
    });

    // Соответствия по всем парам кандидат×вакансия: их считает сервер, клиент
    // только переводит result в индексы требований (формат прототипа).
    var matchesByCandidate = {};
    await Promise.all(
      candidateList.map(async function (candidate) {
        try {
          var response = await request('/api/candidates/' + candidate.id + '/matches');
          matchesByCandidate[candidate.id] = response.items || [];
        } catch (e) {
          matchesByCandidate[candidate.id] = [];
        }
      }),
    );

    // Последние решения по всем вакансиям — заменяют «сид прошлого цикла» прототипа.
    var decisionsByKey = {};
    try {
      // История решений — максимум, который отдаёт API (200). Меньший лимит
      // приводил к тому, что у части кандидатов статус показывался как
      // «не оценён», а повторное решение отображалось предыдущим.
      var decisionsResponse = await request('/api/decisions?limit=200');
      var decisions = decisionsResponse.items || [];
      // Если история усечена, честно сообщаем: молча показывать неполные
      // статусы опаснее, чем признать ограничение.
      if (typeof decisionsResponse.total === 'number' && decisionsResponse.total > decisions.length) {
        SERVER.decisionsTruncated = { shown: decisions.length, total: decisionsResponse.total };
      } else {
        SERVER.decisionsTruncated = null;
      }
      decisions.forEach(function (decision) {
        // Записи идут от новых к старым, поэтому первая встреченная для пары —
        // самая свежая. Перезаписывать её старой нельзя: статус показывал бы
        // предыдущее решение.
        var key = decision.candidateId + '|' + decision.vacancyId;
        if (!decisionsByKey[key]) decisionsByKey[key] = decision;
      });
    } catch (e) {
      /* история решений не критична для первого рендера */
    }

    var db = [];
    var custom = [];
    var usedIds = {};
    var nextId = 101;

    candidateList.forEach(function (candidate) {
      while (usedIds[nextId]) nextId += 1;
      var uiId = nextId;
      usedIds[uiId] = true;
      nextId += 1;

      SERVER.candidateIdByUiId[uiId] = candidate.id;
      SERVER.serverIdByUiId[uiId] = candidate.id;

      var skills = (candidate.skills || []).map(function (skill) {
        return skill.name;
      });
      var matchIdx = {};
      var serverScores = {};
      var bestPercent = 0;
      var lastDecision = null;
      var lastDecisionByVacancy = {};

      (matchesByCandidate[candidate.id] || []).forEach(function (match) {
        var code = SERVER.codeByVacancyId[match.vacancyId];
        if (!code) return;
        var vacancy = vacancies[code];
        var missing = {};
        (match.missingCritical || []).forEach(function (text) {
          missing[text] = true;
        });
        matchIdx[code] = [];
        vacancy.reqs.forEach(function (requirement, index) {
          if (!missing[requirement.t]) matchIdx[code].push(index);
        });
        var percent = typeof match.score === 'number' ? Math.round(match.score) : matchPctFromMissing(vacancy.reqs, match.missingCritical);
        if (percent > bestPercent) bestPercent = percent;
        // Серверный балл сохраняем отдельно: рейтинг обязан показывать то же
        // число, что и карточка кандидата. Клиентский расчёт по missingCritical
        // учитывал только критичные требования и завышал процент.
        serverScores[code] = typeof match.score === 'number' ? Math.round(match.score * 100) / 100 : null;

        var decision = decisionsByKey[candidate.id + '|' + match.vacancyId];
        if (decision) {
          lastDecisionByVacancy[code] = {
            vac: code,
            verdict: verdictRuFromApi(decision.verdict),
            verdictCode: decision.verdict,
            total: decision.finalScore,
            id: decision.id,
          };
          SERVER.decisionId[candidate.id + '|' + code] = decision.id;
          if (!lastDecision) lastDecision = lastDecisionByVacancy[code];
        }
      });

      db.push({
        id: uiId,
        serverId: candidate.id,
        name: candidate.fullName,
        // Флаг нужен интерфейсу, чтобы пометить имя, не подтверждённое разбором.
        nameVerified: candidate.nameVerified !== false,
        age: candidate.age || null,
        // Контакты нужны в карточке: без них рекрутер открывает PDF, чтобы
        // просто позвонить кандидату.
        contacts: candidate.contacts || { emails: [], phones: [] },
        source: candidate.sourceChannel,
        resume: '',
        skills: skills,
        pHard: (candidate.skills || [])
          .filter(function (skill) {
            return skill.kind !== 'soft';
          })
          .map(function (skill) {
            return skill.name;
          }),
        pSoft: (candidate.skills || [])
          .filter(function (skill) {
            return skill.kind === 'soft';
          })
          .map(function (skill) {
            return skill.name;
          }),
        pEdu: candidate.educationLevel ? [candidate.educationLevel] : candidate.education ? [candidate.education] : [],
        experienceYears: candidate.experienceYears,
        experience: candidate.experienceText || 'не указано',
        education: candidate.education || 'не указано',
        matchIdx: matchIdx,
        // Баллы по вакансиям от сервера: рейтинг и карточка должны совпадать.
        serverScores: serverScores,
        ai: { percent: 0, verdict: 'human', frags: [] },
        pros: [],
        cons: [],
        altVacancies: [],
        recruiterNote: candidate.recruiterNote || '',
        lastDecision: lastDecision,
        lastDecisionByVacancy: lastDecisionByVacancy,
      });
    });

    SERVER.loadedAt = new Date().toISOString();
    return { vacancies: vacancies, db: db, custom: custom, server: SERVER };
  }

  /**
   * Установка серверных данных в глобальные структуры прототипа.
   *
   * Прототип объявляет `var VACANCIES = {...}` и `var DB = [...]` на верхнем
   * уровне, поэтому присваивание window.VACANCIES ссылается на ту же переменную:
   * код отображения продолжает работать без единой правки.
   */
  /** Запомнить текущий выбор интерфейса (вызывается из обработчиков прототипа). */
  function rememberSelection(patch) {
    Object.assign(selection, patch || {});
    // Выбор сделан пользователем явно (новая вакансия, смена в списке): адресная
    // строка устарела и не должна его перебивать при восстановлении маршрута.
    selection.explicitAt = Date.now();
    if (patch && patch.vacancyCode && SERVER.vacancyIdByCode[patch.vacancyCode]) {
      selection.vacancyId = SERVER.vacancyIdByCode[patch.vacancyCode];
    }
    return selection;
  }

  /**
   * Актуально ли сохранённое выделение.
   *
   * Свежий явный выбор (сделанный только что в интерфейсе) приоритетнее хеша:
   * иначе после создания вакансии ссылка из адресной строки вернула бы прежнюю.
   */
  function selectionIsFresh() {
    return Boolean(selection.explicitAt && Date.now() - selection.explicitAt < 60_000);
  }

  /** Серверный id вакансии по коду интерфейса. */
  function vacancyIdOf(code) {
    if (!code) return selection.vacancyId;
    return SERVER.vacancyIdByCode[code] || selection.vacancyId || null;
  }

  function install(data) {
    SERVER.rankingDetail = null;
    if (window.resetQueue) window.resetQueue();
    window.VACANCIES = data.vacancies;
    window.DB = data.db;
    window.CUSTOM_CANDIDATES = data.custom;

    // Сохраняем выбранную вакансию: сначала по коду, затем по серверному id
    // (код формируется из позиции в списке и может измениться), иначе — первая.
    var codes = Object.keys(data.vacancies);
    var next = null;
    if (selection.vacancyCode && data.vacancies[selection.vacancyCode]) next = selection.vacancyCode;
    if (!next && selection.vacancyId) {
      next = codes.filter(function (code) {
        return data.vacancies[code].id === selection.vacancyId;
      })[0] || null;
    }
    if (!next) next = codes[0] || null;
    window.CURR_VAC = next || window.CURR_VAC;
    if (next) {
      selection.vacancyCode = next;
      selection.vacancyId = data.vacancies[next].id;
    }
    refreshVacancySelect();
    return { vacationCode: next, selection: selection };
  }

  /**
   * Обновляет список вакансий в «Конструкторе».
   *
   * В исходной разметке прототипа он был захардкожен статическими <option>, и
   * после появления серверных вакансий выбрать новую было невозможно.
   */
  function refreshVacancySelect() {
    var select = typeof document !== 'undefined' ? document.getElementById('vacancy-select') : null;
    if (!select) return;
    var codes = Object.keys(window.VACANCIES || {});
    select.innerHTML = codes
      .map(function (code) {
        var vacancy = window.VACANCIES[code];
        return '<option value="' + escapeAttr(code) + '">' + escapeAttr(vacancy.title + (vacancy.dept ? ' · ' + vacancy.dept : '')) + '</option>';
      })
      .join('');
    if (window.CURR_VAC && window.VACANCIES[window.CURR_VAC]) select.value = window.CURR_VAC;
  }

  function escapeAttr(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // One request per opened profile, shared by preview and details.
  const resumeLoads = new WeakMap();
  function loadResume(entry) {
    if (!entry.serverId || entry.custom) return Promise.resolve(entry);
    if (!resumeLoads.has(entry)) {
      const job = request('/api/candidates/' + encodeURIComponent(entry.serverId) + '/resume')
        .then(result => {
          entry.resume = result.text || '';
          entry.resumeId = result.resumeId || null;
          return entry;
        })
        .catch(error => {
          resumeLoads.delete(entry);
          throw error;
        });
      resumeLoads.set(entry, job);
    }
    return resumeLoads.get(entry);
  }

  window.HR_SERVER = {
    SERVER: SERVER,
    loadAuth: loadAuth,
    can: can,
    selection: selection,
    rememberSelection: rememberSelection,
    selectionIsFresh: selectionIsFresh,
    vacancyIdOf: vacancyIdOf,
    refreshVacancySelect: refreshVacancySelect,
    request: request,
    loadAll: loadAll,
    loadResume: loadResume,
    install: install,
    makeCode: makeCode,
    textCheckToAi: textCheckToAi,
    verdictRuFromApi: verdictRuFromApi,
  };
})();
