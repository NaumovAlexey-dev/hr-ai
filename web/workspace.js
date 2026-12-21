
var STOPWORDS=["и","для","в","на","с","от","до","по","или","а","что","как","это","при","без","из","у","о","не","к","за","под","над","же","бы","то","так","но","его","её","их","типа","либо","опыт","знание","умение","навык","навыки","высшее","среднее"];
var CLICHES=["высокомотивированный","стремлюсь к постоянному развитию","коммуникабельный, ответственный","нацелен на результат","легко обучаюсь","быстро обучаюсь","в совершенстве владею","многозадачность","проактивный подход","гибкий подход к решению задач","всегда готов помочь","командный игрок","аналитический склад ума","высокий уровень самоорганизации","способность работать в условиях многозадачности","ответственный, пунктуальный","стрессоустойчивость","легко нахожу общий язык","готов к обучению и развитию","нацеленность на результат","высокая работоспособность"];
var METHODS=["Резюме","Резюме + интервью","Резюме + техническое интервью","Резюме + тестовое задание","Диплом/документ об образовании","Резюме + подтверждение на интервью"];

/* Данные приходят с сервера: VACANCIES и DB заполняются модулем api-loader.js
   до первой отрисовки. Формат объектов сохранён таким, каким его ожидает вся
   логика ниже, поэтому код отображения не изменялся. */
var VACANCIES={};
var CURR_VAC='tech';
/* Профили кандидатов с сервера. Каждый элемент дополнительно содержит
   serverId (uuid в БД) — он нужен для запросов к API. */
var DB=[];
var CUSTOM_CANDIDATES=[];
var NV_LINES=[];
var CURR_DEMO=null,HR_VERDICT=null,HR_OVERRIDE=false;
/** Ввёл ли человек оценку HR. Защита от фиксации машинного значения. */
var HR_SCORE_SET=false;
/**
 * Этап процесса подбора.
 *
 * `screening` — собеседование ещё не прошло, решение принимается по резюме;
 * оценка HR здесь не требуется, её давать не за что.
 * `final` — собеседование прошло, рекрутер вносит комментарий, система разбирает
 * его и показывает картину; решение принимает человек.
 */
var DECISION_STAGE='screening';
/** Разбор комментария моделью. Балл не меняет: используется как картина для HR. */
var COMMENT_ANALYSIS=null;
/* id последнего решения, зафиксированного сервером: нужен для выгрузок. */
var SERVER_DECISION_ID=null;
/* Файл резюме, выбранный в интерфейсе: отправляется на сервер как есть (PDF),
   поэтому разбор выполняет парсер на бэкенде, а не браузер. */
var PENDING_RESUME_FILE=null;
/* Результат последнего LLM-обогащения — для повторного показа без запроса. */
var LAST_ENRICHMENT=null;
var SB=false;

/**
 * Выбранная вакансия.
 *
 * Коды вакансий формирует сервер (v0-инженер-технолог, v1-…), а в прототипе был
 * захардкожен 'tech'. Если выбранного кода в данных нет (первый вход, смена
 * набора), возвращаем первую вакансию вместо падения на `undefined.reqs` —
 * именно эта ошибка ломала всю инициализацию интерфейса.
 */
function activeVacancy(){
 var v=VACANCIES[CURR_VAC];
 if(v)return v;
 var first=Object.keys(VACANCIES)[0];
 if(first){CURR_VAC=first;return VACANCIES[first];}
 return null;
}

function getReqs(){var v=activeVacancy();return v&&v.reqs?v.reqs:[];}
function getReqTexts(){return getReqs().map(function(r){return r.t;});}
function getVacTitle(){var v=activeVacancy();return v?v.title:'Вакансия не выбрана';}
function getVacDept(){var v=activeVacancy();return v?v.dept:'';}
/**
 * Экранирует значение для вставки в HTML.
 *
 * Приводим к строке явно: серверные поля бывают числами, массивами или null, а
 * прежняя реализация падала на всём, что не строка, — из-за одного такого поля
 * не достраивался целый экран.
 */
function escapeHtml(s){
 if(s===null||s===undefined)return '';
 var text=typeof s==='string'?s:String(s);
 return text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function normalizeText(s){return (s||'').toLowerCase().replace(/[^a-zа-яё0-9\s\-]/gi,' ').replace(/\s+/g,' ').trim();}
function reqKeywords(text){
 var norm=normalizeText(text);
 if(norm.length<=5) return [norm];
 var words=norm.split(' ').filter(function(w){return w.length>=4 && STOPWORDS.indexOf(w)===-1;});
 return words.length?words:[norm];
}
function analyzeResumeText(resumeText,reqTexts){
 var rn=normalizeText(resumeText);
 var matchIdx=[],missing=[];
 reqTexts.forEach(function(r,i){
  var kws=reqKeywords(r);
  var hit=kws.some(function(k){return rn.indexOf(k)!==-1;});
  if(hit)matchIdx.push(i);else missing.push(i);
 });
 return{matchIdx:matchIdx,missing:missing};
}
function detectTextAnomalies(text){
 var rn=(text||'').toLowerCase();
 var frags=[];
 CLICHES.forEach(function(p){if(rn.indexOf(p)!==-1)frags.push({text:p,reason:"Типовой шаблонный оборот"});});
 var count=frags.length;
 var percent=count?Math.min(96,count*16+6):4;
 var verdict=percent>70?"ai-generated":(percent>40?"mixed":"human");
 return{percent:percent,verdict:verdict,frags:frags.slice(0,4)};
}
function isCustom(c){return !!(c&&c.custom);}
function getMatchIdx(c){
 if(isCustom(c))return analyzeResumeText(c.resume,getReqTexts()).matchIdx;
 return (c.matchIdx&&c.matchIdx[CURR_VAC])||[];
}
/* Взвешенный балл соответствия: критичные требования — 70% веса, желательные — 30%.
   Если у вакансии нет критичных требований, вес полностью переходит на желательные (и наоборот). */
function computeWeightedScore(matchIdx,reqs){
 var critIdx=[],niceIdx=[];
 reqs.forEach(function(r,i){(r.crit?critIdx:niceIdx).push(i);});
 var critCov=critIdx.length?critIdx.filter(function(i){return matchIdx.indexOf(i)!==-1;}).length/critIdx.length:null;
 var niceCov=niceIdx.length?niceIdx.filter(function(i){return matchIdx.indexOf(i)!==-1;}).length/niceIdx.length:null;
 var score;
 if(critCov!==null&&niceCov!==null)score=critCov*0.7+niceCov*0.3;
 else if(critCov!==null)score=critCov;
 else if(niceCov!==null)score=niceCov;
 else score=0;
 return Math.round(score*100);
}
function getMissingCritical(matchIdx,reqs){
 return reqs.filter(function(r,i){return r.crit&&matchIdx.indexOf(i)===-1;}).map(function(r){return r.t;});
}
/**
 * Соответствие кандидата текущей вакансии.
 *
 * Источник истины — серверный балл (`serverScores` из ответа API): он учитывает
 * взвешивание, стаж и проверку текста. Клиентский расчёт оставлен только для
 * кандидатов, добавленных вручную в интерфейсе, у которых серверной оценки нет:
 * раньше он применялся ко всем и завышал процент (учитывал лишь критичные
 * требования), из-за чего рейтинг и карточка показывали разные числа.
 */
function getMatchPct(c){
 var server=c&&c.serverScores?c.serverScores[CURR_VAC]:null;
 if(typeof server==='number'&&isFinite(server))return Math.round(server);
 return computeWeightedScore(getMatchIdx(c),getReqs());
}
function getMissingCriticalForCandidate(c){return getMissingCritical(getMatchIdx(c),getReqs());}
function getProsForCurrent(c){
 if(!isCustom(c))return c.pros||[];
 var reqTexts=getReqTexts(),mIdx=getMatchIdx(c);
 return mIdx.map(function(i){return{text:reqTexts[i],reason:"Найдено в тексте резюме"};});
}
function getConsForCurrent(c){
 if(!isCustom(c))return c.cons||[];
 var reqs=getReqs(),reqTexts=getReqTexts(),mIdx=getMatchIdx(c);
 var cons=[];
 reqs.forEach(function(r,i){
  if(mIdx.indexOf(i)===-1)cons.push({text:(r.crit?"❗ ":"")+"Нет: "+reqTexts[i],reason:r.crit?"Критичное требование не подтверждено":"Желательное требование не подтверждено"});
 });
 if(c.ai&&c.ai.percent>60)cons.push({text:"Проверка текста резюме: "+c.ai.percent+"%",reason:"Справочно — не влияет на балл, уточните на интервью"});
 return cons;
}
function getSkillsForCurrent(c){
 if(!isCustom(c))return c.skills||[];
 var reqTexts=getReqTexts(),mIdx=getMatchIdx(c);
 var found=mIdx.map(function(i){return reqTexts[i];});
 return found.length?found:["Совпадений с текущей вакансией не найдено"];
}
function allCandidates(){return DB.concat(CUSTOM_CANDIDATES);}
function getAltVac(c){return c.altVacancies||[];}
function getAltCands(currentId,curMatchPct,minPct){
 return DB.filter(function(c){return c.id!==currentId&&getMatchPct(c)>=minPct;}).sort(function(a,b){return getMatchPct(b)-getMatchPct(a);}).slice(0,2);
}
function autoResize(el){el.style.height='auto';el.style.height=el.scrollHeight+'px';}

function saveFile(filename,content){
 if(typeof window.claude!=='undefined'&&window.claude&&window.claude.use){
  window.claude.use('downloads').then(function(downloads){
   if(!downloads){fallbackSave(filename,content);return;}
   downloads.save({filename:filename,data:content}).then(function(){toast('Файл сохранён','success');})
    .catch(function(){toast('Сохранение отменено','warn');});
  }).catch(function(){fallbackSave(filename,content);});
  return;
 }
 fallbackSave(filename,content);
}
function fallbackSave(filename,content){
 var b=new Blob([content],{type:'text/plain;charset=utf-8'}),u=URL.createObjectURL(b),a=document.createElement('a');a.href=u;a.download=filename;a.click();URL.revokeObjectURL(u);
 toast('Файл сохранён','success');
}

function reqTagHtml(r,covered){
 var cls=covered===undefined?('tg tg--hard tip'):('tg tip '+(covered?'tg--covered':'tg--missing'));
 var tip=(r.crit?'Критично. ':'Желательно. ')+'Проверка: '+r.m;
 var mark=covered===undefined?(r.crit?'❗ ':''):((covered?'✅ ':'❌ ')+(r.crit?'❗ ':''));
 return '<span class="'+cls+'" data-tip="'+escapeHtml(tip)+'">'+mark+escapeHtml(r.t)+'</span>';
}

function updateVacancyUI(){
 var v=activeVacancy();
 // Если вакансий нет, интерфейс обязан показать понятное пустое состояние, а не
 // падать с «сервер недоступен»: это разные ситуации и разные действия.
 var active=activeVacancy();
 if(!active){
  var empty=document.getElementById('vacancy-title-side');
  if(empty)empty.textContent='Вакансии не заведены';
  return;
 }
 showCurrentVacancyBanner();
 document.getElementById('vacancy-title-main').textContent=v.title+' · '+(v.dept||'—');
 document.getElementById('vacancy-title-side').textContent=v.title+' · '+(v.dept||'—');
 document.getElementById('vacancy-req-list').innerHTML=v.reqs.map(function(r){return reqTagHtml(r);}).join('');
 document.getElementById('vacancy-tags').innerHTML=v.reqs.map(function(r){return reqTagHtml(r);}).join('');
 document.getElementById('rank-title').textContent=v.title;
 document.getElementById('rank-sub').textContent=(v.dept?v.dept+' · ':'')+'Новое резюме будет оценено по этой вакансии';
 // Если история решений усечена лимитом API, честно предупреждаем: иначе статус
 // части кандидатов выглядит как «не оценён», хотя решение есть.
 var truncated=HR_SERVER.SERVER.decisionsTruncated;
 var warn=document.getElementById('rank-truncated');
 if(warn){
  if(truncated){
   warn.hidden=false;
   warn.textContent='⚠️ Загружены последние '+truncated.shown+' решений из '+truncated.total
    +': у части кандидатов статус может отображаться как «не оценён». Уточните отбор по карточке кандидата.';
  }else{
   warn.hidden=true;warn.textContent='';
  }
 }
 renderRanking();
 if(CURR_DEMO){showPh();calc();}
}
/* ------------------ Экран «База кандидатов» (поиск) -------------------- */

/**
 * Список кандидатов с поиском и «показать ещё».
 *
 * Данные берутся с сервера порциями: держать в браузере всю базу при тысячах
 * записей нельзя. Поиск выполняет сервер (он же умеет искать по навыкам), а
 * интерфейс только показывает порцию и общее число найденных.
 */
var CANDIDATE_QUERY={search:'',limit:20,offset:0,total:0};

const pickerRoot=document.getElementById('vacancy-pick-shell');
const pickerNodes=Array.from(pickerRoot.childNodes);
let registryRequest=0;
async function renderCandidatesScreen(){
 const ticket=++registryRequest;
 var shell=document.getElementById('vacancy-pick-shell');
 var ranking=document.getElementById('ranking-shell');
 var main=document.getElementById('main-shell');
 shell.hidden=false;ranking.hidden=true;main.hidden=true;

 var response=await HR_SERVER.request('/api/candidates?search='+encodeURIComponent(CANDIDATE_QUERY.search)
  +'&limit='+CANDIDATE_QUERY.limit+'&offset='+CANDIDATE_QUERY.offset);
 if(ticket!==registryRequest)return;
 var items=response.items||[];
 CANDIDATE_QUERY.total=response.total||0;

 var html='<div class="rank-toolbar"><div><h1>👥 База резюме</h1>'
  +'<div class="rank-toolbar__sub">Найдено: '+CANDIDATE_QUERY.total+' · показано: '+(CANDIDATE_QUERY.offset+items.length)+'</div></div>'
  +'<div style="display:flex;gap:.4rem;flex-wrap:wrap;align-items:center">'
  +'<input type="search" id="cand-search" placeholder="Фамилия, навык, телефон…" value="'+escapeHtml(CANDIDATE_QUERY.search)+'" style="width:260px">'
  +'<button class="button button--ghost button--sm" id="cand-search-btn">Найти</button>'
  +'<label class="button button--ghost button--sm" for="batch-input" style="cursor:pointer">📥 Загрузить пачку</label>'
  +'<input type="file" id="batch-input" accept=".pdf,.txt,.md" multiple hidden>'
  +'</div></div>';

 if(CANDIDATE_QUERY.search){
  html+='<div class="input-hint" style="margin-bottom:.5rem">Поиск: «'+escapeHtml(CANDIDATE_QUERY.search)+'» '
   +'<a href="javascript:void(0)" id="cand-clear" style="margin-left:.4rem">сбросить</a></div>';
 }

 html+='<div id="batch-progress" hidden style="margin-bottom:.5rem"></div>';
 html+='<div class="rank-table-wrap"><table class="rank-table"><thead><tr><th>Кандидат</th><th>Опыт</th><th>Навыки</th><th>Соответствие по вакансии</th><th></th></tr></thead><tbody>'
  +(items.length?items.map(function(c){
    var entry=DB.filter(function(x){return x.serverId===c.id;})[0];
    var pct=entry?getMatchPct(entry):null;
    var pctHtml=pct===null?'<span class="rank-sub">нет данных</span>'
     :'<span class="rank-pct" style="color:'+pctColor(pct)+'">'+pct+'%</span><div class="rank-bar"><div class="rank-bar__fill" style="width:'+pct+'%;background:'+pctColor(pct)+'"></div></div>';
    return '<tr'+(entry?' data-clickable data-candidate="'+escapeHtml(entry.id)+'"':'')+'><td><div class="rank-name">'+escapeHtml(c.fullName)+'</div>'
     +'<div class="rank-sub">'+escapeHtml(sourceLabel(c.sourceChannel))+(c.age?' · '+c.age+' лет':'')+'</div></td>'
     +'<td><span class="rank-sub">'+escapeHtml(c.experienceText||'опыт не указан')+'</span></td>'
     +'<td><span class="rank-sub">'+escapeHtml((c.skills||[]).slice(0,4).map(function(sk){return sk.name;}).join(' · ')||'—')+'</span></td>'
     +'<td>'+pctHtml+'</td>'
     +'<td><button class="button button--ghost button--sm" data-open-candidate="'+escapeHtml(c.id)+'">Открыть →</button></td></tr>';
   }).join(''):'<tr><td colspan="5" class="rank-empty">Ничего не найдено</td></tr>')
  +'</tbody></table></div>';

 if(CANDIDATE_QUERY.offset+CANDIDATE_QUERY.limit<CANDIDATE_QUERY.total){
  html+='<div style="margin-top:.75rem;text-align:center"><button class="button button--ghost button--sm" id="cand-more">Показать ещё '
   +Math.min(CANDIDATE_QUERY.limit,CANDIDATE_QUERY.total-CANDIDATE_QUERY.offset-CANDIDATE_QUERY.limit)+' из '
   +CANDIDATE_QUERY.total+'</button></div>';
 }

 shell.innerHTML=html;
 syncHash({view:'candidates'});
 wireCandidatesScreen();
}

function sourceLabel(channel){
 return {hh:'hh.ru',referral:'Рефералы',walkin:'Прямое обращение',other:'Не указан'}[channel]||'Не указан';
}

function wireCandidatesScreen(){
 var searchInput=document.getElementById('cand-search');
 var searchBtn=document.getElementById('cand-search-btn');
 var moreBtn=document.getElementById('cand-more');
 var clearBtn=document.getElementById('cand-clear');
 var batchInput=document.getElementById('batch-input');

 function runSearch(reset){
  CANDIDATE_QUERY.search=searchInput?searchInput.value.trim():'';
  if(reset)CANDIDATE_QUERY.offset=0;
  return renderCandidatesScreen();
 }
 if(searchBtn)searchBtn.addEventListener('click',function(){void runSearch(true);});
 if(searchInput)searchInput.addEventListener('keydown',function(e){if(e.key==='Enter')void runSearch(true);});
 if(clearBtn)clearBtn.addEventListener('click',function(){CANDIDATE_QUERY.search='';CANDIDATE_QUERY.offset=0;void renderCandidatesScreen();});
 if(moreBtn)moreBtn.addEventListener('click',function(){CANDIDATE_QUERY.offset+=CANDIDATE_QUERY.limit;void renderCandidatesScreen();});

 if(batchInput)batchInput.addEventListener('change',function(){
  if(this.files&&this.files.length)void uploadBatch(this.files);
 });

 var root=document.getElementById('vacancy-pick-shell');
 root.querySelectorAll('[data-open-candidate]').forEach(function(btn){
  btn.addEventListener('click',function(){
   var serverId=btn.getAttribute('data-open-candidate');
   var entry=DB.filter(function(c){return c.serverId===serverId;})[0];
   if(!entry){toast('Кандидат не найден в загруженных данных','warn');return;}
   loadCandidateIntoWorkspace(entry);
  });
 });
}

/**
 * Пакетная загрузка: несколько файлов одним запросом.
 *
 * Сервер принимает пачку, ставит по задаче на каждый файл и сразу возвращает
 * списки принятых и отклонённых. Интерфейс показывает прогресс по всем задачам
 * и итоговую сводку: при массовой загрузке ждать каждую по очереди бессмысленно.
 */
async function uploadBatch(files){
 var box=document.getElementById('batch-progress');
 if(!box)return;
 box.hidden=false;
 var form=new FormData();
 for(var i=0;i<files.length;i++)form.append('files',files[i],files[i].name);
 form.append('sourceChannel',(document.getElementById('upload-source')||{}).value||'other');
 form.append('enrich','false');
 box.innerHTML='<div class="input-hint">Загружаем '+files.length+' файл(ов)…</div>';

 var result;
 try{
  result=await HR_SERVER.request('/api/resumes/upload-batch',{method:'POST',body:form});
 }catch(error){
  box.innerHTML='<div class="input-hint" style="color:var(--red-ink)">Не удалось загрузить пачку: '+escapeHtml(error.message)+'</div>';
  return;
 }

 var jobIds=(result.accepted||[]).map(function(item){return item.jobId;});
 box.innerHTML='<div class="input-hint">Принято: <b>'+(result.accepted||[]).length+'</b>'
  +(result.rejected&&result.rejected.length?' · отклонено: <b style="color:var(--red-ink)">'+result.rejected.length+'</b>':'')
  +'</div>'
  +(result.rejected||[]).map(function(item){
    return '<div class="input-hint" style="color:var(--red-ink)">✕ '+escapeHtml(item.fileName)+' — '+escapeHtml(item.reason)+'</div>';
   }).join('')
  +'<div id="batch-jobs" style="margin-top:.4rem"></div>';

 if(jobIds.length===0)return;

 // Опрашиваем задачи, пока все не завершатся (или не упадут).
 var terminal=0;
 var states={};
 async function poll(){
  for(var i=0;i<jobIds.length;i++){
   var id=jobIds[i];
   if(states[id]&&(states[id]==='done'||states[id]==='failed'))continue;
   try{
    var job=await HR_SERVER.request('/api/jobs/'+id);
    states[id]=job.status;
    if(job.status==='done'||job.status==='failed')terminal+=1;
   }catch(e){states[id]='unknown';terminal+=1;}
  }
  var done=Object.keys(states).filter(function(k){return states[k]==='done';}).length;
  var failed=Object.keys(states).filter(function(k){return states[k]==='failed';}).length;
  var el=document.getElementById('batch-jobs');
  if(el)el.innerHTML='<div class="score-row" style="background:var(--steel-025)"><span>Обработано</span><span class="score-row__value">'+terminal+' / '+jobIds.length+'</span></div>'
   +'<div class="score-bar"><div class="score-bar__fill" style="width:'+Math.round(terminal/jobIds.length*100)+'%;background:var(--red)"></div></div>'
   +'<div class="input-hint">готово: '+done+(failed?' · с ошибкой: '+failed:'')+'</div>';
  if(terminal<jobIds.length){setTimeout(poll,800);return;}
  // Все задачи завершены: перечитываем данные и показываем итог.
  await HR_SERVER.loadAll().then(function(data){
   HR_SERVER.install(data);
   fillSelect();
   renderReqs();
  });
  toast('Пакетная загрузка завершена: готово '+done+' из '+jobIds.length,'success');
  box.innerHTML='<div class="input-hint" style="color:var(--ok)">✓ Обработано '+jobIds.length+' файл(ов): успешно '+done+(failed?', с ошибкой '+failed:'')+'</div>';
  await renderCandidatesScreen();
 }
 void poll();
}

/** Открытие bias-аудита (используется шапкой и маршрутом). */
function openBiasAudit(){
 var sel=document.getElementById('audit-vac-filter');
 var opts=['<option value="all">Все вакансии</option>'].concat(Object.keys(VACANCIES).map(function(k){return'<option value="'+k+'">'+escapeHtml(VACANCIES[k].title)+'</option>';}));
 sel.innerHTML=opts.join('');
 sel.value=CURR_VAC&&VACANCIES[CURR_VAC]?CURR_VAC:'all';
 renderBiasAudit();
 document.getElementById('audit-overlay').hidden=false;
 syncHash({view:'audit'});
}

/* --------------------------- Маршрутизация ---------------------------- */

/**
 * Отображение экрана и синхронизация адресной строки.
 *
 * Зачем: ссылку на карточку кандидата нужно переслать коллеге, а кнопка «Назад»
 * обязана возвращать на предыдущий экран. Хеш выбран сознательно: он не требует
 * серверной поддержки — при обновлении страницы тот же HTML отдаётся fallback'ом,
 * а маршрут восстанавливается из `location.hash`.
 */
var CURRENT_ROUTE=null;

function routeToHash(route){
 if(!route)return '#/vacancies';
 if(route.view==='candidate'&&route.candidateId&&route.vacancyId)return '#/candidate/'+route.candidateId+'/'+route.vacancyId;
 if(route.view==='ranking'&&route.vacancyId)return '#/vacancy/'+route.vacancyId;
 if(route.view==='candidates')return '#/candidates';
 if(route.view==='studio')return '#/studio';
 if(route.view==='audit')return '#/audit';
 if(route.view==='admin')return '#/admin';
 if(route.view==='audit-log')return '#/audit-log';
 return '#/vacancies';
}

/** Разбирает `location.hash` в маршрут интерфейса. */
function parseHash(hash){
 var parts=String(hash||'').replace(/^#\/?/,'').split('/').filter(Boolean);
 if(parts.length===0)return {view:'vacancies'};
 if(parts[0]==='vacancy'&&parts[1])return {view:'ranking',vacancyId:parts[1]};
 if(parts[0]==='candidate'&&parts[1])return {view:'candidate',candidateId:parts[1],vacancyId:parts[2]||null};
 if(parts[0]==='candidates')return {view:'candidates'};
 if(parts[0]==='studio')return {view:'studio'};
 if(parts[0]==='audit')return {view:'audit'};
 if(parts[0]==='admin')return {view:'admin'};
 if(parts[0]==='audit-log')return {view:'audit-log'};
 return {view:'vacancies'};
}

/** Пишет маршрут в адресную строку без лишней записи истории. */
function syncHash(route){
 var hash=routeToHash(route);
 if(location.hash!==hash){
  try{history.pushState(null,'',hash);}catch(e){location.hash=hash;}
 }
}

/** Восстанавливает экран из хеша (загрузка страницы, кнопка «Назад»). */
async function restoreRoute(){
 var route=parseHash(location.hash);
 // Если пользователь только что выбрал вакансию в интерфейсе, его выбор важнее
 // устаревшей ссылки в адресной строке.
 if(HR_SERVER.selectionIsFresh&&HR_SERVER.selectionIsFresh()&&route.view!=='candidate'){
  showView(route.view==='ranking'||route.view==='pick'?'ranking':'pick');
  return;
 }
 if(route.view==='candidate'&&route.candidateId){
  var vacancyId=route.vacancyId||currentVacancyServerId();
  if(vacancyId){
   // Кандидат адресуется серверным id: в хеше именно он, а не числовой id UI.
   var entry=DB.filter(function(c){return c.serverId===route.candidateId;})[0];
   if(entry){
    var cv=DB.filter(function(c){return c.serverId===route.candidateId;})[0];
    var ui={'serverId':route.candidateId};
    void ui;
    var code=Object.keys(VACANCIES).filter(function(k){return VACANCIES[k].id===vacancyId;})[0];
    if(code)CURR_VAC=code;
    loadCandidateIntoWorkspace(entry);
    return;
   }
  }
 }
 if(route.view==='ranking'&&route.vacancyId){
  var code2=Object.keys(VACANCIES).filter(function(k){return VACANCIES[k].id===route.vacancyId;})[0];
  if(code2){
   CURR_VAC=code2;
   var sel=document.getElementById('vacancy-select');
   if(sel)sel.value=code2;
   updateVacancyUI();
   await loadRankingData();
   showView('ranking');
   syncHash({view:'ranking',vacancyId:route.vacancyId});
   return;
  }
 }
 if(route.view==='candidates'){await renderCandidatesScreen();return;}
 if(route.view==='audit'){openBiasAudit();return;}
 if(route.view==='audit-log'){openAuditLog();return;}
 if(route.view==='admin'){openAdmin();return;}
 showView('pick');
}

/**
 * Обновление рейтинга текущей вакансии.
 *
 * Баллы и незакрытые критичные требования уже пришли вместе с данными
 * кандидатов (`matchIdx` от сервера), поэтому дополнительный запрос не нужен —
 * достаточно перерисовать таблицу прототипа.
 */
/**
 * Загружает разложение баллов по вакансии для раскрывающихся строк рейтинга.
 *
 * Отдельный запрос, а не поля в общем списке кандидатов: разложение считается
 * тем же движком, что и балл, и в списке кандидатов его нет — там хранятся только
 * итог и неподтверждённые требования. Кешируем по вакансии, чтобы раскрытие
 * строки не ходило на сервер каждый раз.
 */
function loadRankingDetail(vacancyId,force){
 if(!vacancyId)return Promise.resolve(null);
 if(!force&&HR_SERVER.SERVER.rankingDetail&&HR_SERVER.SERVER.rankingDetail.vacancyId===vacancyId){
  return Promise.resolve(HR_SERVER.SERVER.rankingDetail);
 }
 return HR_SERVER.request('/api/vacancies/'+vacancyId+'/ranking')
  .then(function(data){
   var byCandidate={};
   (data.items||[]).forEach(function(row){
    var id=row.candidate&&row.candidate.id;
    if(!id)return;
    byCandidate[id]={
     score:row.score,
     source:row.scoreSource,ruleWeight:row.ruleWeight,modelWeight:row.modelWeight,
     lexical:row.lexicalScore,
     semantic:row.semanticScore,
     review:row.reviewScore,
     model:row.modelScore,
     version:row.modelVersion
    };
   });
   if(vacancyId!==currentVacancyServerId())return null;
   HR_SERVER.SERVER.rankingDetail={vacancyId:vacancyId,byCandidate:byCandidate};
   return HR_SERVER.SERVER.rankingDetail;
  })
  .catch(function(){return null;});
}

function loadRankingData(){
 var vacancyId=currentVacancyServerId();
 return loadRankingDetail(vacancyId).then(function(){renderRanking();});
}

/**
 * Переключение экрана.
 *
 * `options.sync === false` — не трогать адресную строку. Это нужно при
 * инициализации: интерфейс сначала показывает стартовый экран, и если на этом
 * шаге перезаписать хеш, восстановление маршрута из ссылки («#/vacancy/<id>»)
 * потеряет исходный адрес ещё до того, как его прочитают.
 */
function showView(view,options){
 registryRequest++;
 if(view==='pick'&&!document.getElementById('vac-pick-grid'))pickerRoot.replaceChildren(...pickerNodes);
 // view: 'pick' | 'ranking' | 'detail'
 var sync=!(options&&options.sync===false);
 document.getElementById('vacancy-pick-shell').hidden = view!=='pick';
 document.getElementById('ranking-shell').hidden = view!=='ranking';
 document.getElementById('main-shell').hidden = view!=='detail';
 Assessment.enter(view);
 if(view==='pick')renderVacancyPicker();
 if(!sync)return;
 // Маршрут пишем только для осмысленных экранов: 'detail' адресуется кандидатом.
 if(view==='pick')syncHash({view:'vacancies'});
 if(view==='ranking'){
  // Вакансию берём через безопасный доступ: если выбор не задан, он будет
  // проставлен первой вакансией, и маршрут останется корректным.
  activeVacancy();
  syncHash({view:'ranking',vacancyId:currentVacancyServerId()});
 }
 if(view==='detail'&&CURR_DEMO)syncHash({view:'candidate',candidateId:CURR_DEMO.serverId,vacancyId:currentVacancyServerId()});
}
function renderVacancyPicker(){
 var grid=document.getElementById('vac-pick-grid');
 var search=document.getElementById('vac-search');
 search.oninput=renderVacancyPicker;
 var keys=Object.keys(VACANCIES).filter(k=>Queue.matches([VACANCIES[k].title,VACANCIES[k].dept].join(' '),search.value));
 document.getElementById('vac-count').textContent=keys.length;
 document.getElementById('vac-empty').hidden=keys.length>0;
 grid.innerHTML=keys.map(function(k,index){
  var v=VACANCIES[k];
  // Все значения из данных экранируем: название вакансии вводит человек,
  // и без экранирования оно исполняется как разметка (проверенный XSS).
  var required=v.reqs.filter(r=>r.crit).length;
  return '<button class="vac-card" data-vac="'+escapeHtml(k)+'">'
   +'<span class="vac-meta">ВАКАНСИЯ '+String(index+1).padStart(2,'0')+' <span aria-hidden="true">↗</span></span>'
   +'<span class="vac-card__title">'+escapeHtml(v.title)+'</span>'
   +'<span class="vac-card__dept">'+escapeHtml(v.dept||'Подразделение не указано')+'</span>'
   +'<span class="vac-card__reqs">Требования <b>'+v.reqs.length+'</b> · Критичные <b>'+required+'</b></span></button>';
 }).join('')+'<button class="vac-card vac-card--new" id="vac-card-new"><span class="vac-card__icon">＋</span>Новая вакансия</button>';
 Array.prototype.slice.call(grid.querySelectorAll('.vac-card[data-vac]')).forEach(function(el){
  el.addEventListener('click',function(){
   CURR_VAC=el.getAttribute('data-vac');
   HR_SERVER.rememberSelection({vacancyCode:CURR_VAC});
   var sel=document.getElementById('vacancy-select');
   if(sel)sel.value=CURR_VAC;
   updateVacancyUI();showView('ranking');
  });
 });
 document.getElementById('vac-card-new').addEventListener('click',function(){
  var sbEl=document.getElementById('sidebar');sbEl.classList.remove('is-closed');SB=true;
  document.getElementById('vac-tab-new').click();
 });
}
/**
 * Всплывающее уведомление.
 *
 * Текст вставляем через textContent, а не innerHTML: в сообщения попадают
 * данные извне (ФИО кандидата, название вакансии, ответ сервера). Кандидат с
 * именем вида `<img src=x onerror=...>` иначе исполнил бы код в браузере
 * рекрутера — это уже не косметика, а уязвимость.
 */
/** Копирование текста в буфер обмена с понятным сообщением. */
function copyToClipboard(text,successMessage){
 if(navigator.clipboard&&navigator.clipboard.writeText){
  navigator.clipboard.writeText(text)
   .then(function(){toast(successMessage||'Скопировано','success');})
   .catch(function(){toast('Не удалось скопировать','error');});
 }else{
  toast('Копирование недоступно в этом браузере','warn');
 }
}

function toast(msg,type){
 var c=document.getElementById('toast-container'),t=document.createElement('div');
 t.className='toast toast--'+(type||'');
 var icon=document.createElement('span');
 icon.className='toast__icon';
 icon.textContent={success:'✓',error:'✕',warn:'⚠'}[type]||'';
 var text=document.createElement('span');
 text.className='toast__text';
 text.textContent=String(msg==null?'':msg);
 var close=document.createElement('button');
 close.className='toast__close';
 close.type='button';
 close.setAttribute('aria-label','Закрыть уведомление');
 close.textContent='✕';
 close.onclick=function(){t.remove();};
 t.appendChild(icon);t.appendChild(text);t.appendChild(close);
 // Роль и вежливое объявление: скринридер должен узнать об уведомлении.
 t.setAttribute('role',type==='error'?'alert':'status');
 t.setAttribute('aria-live',type==='error'?'assertive':'polite');
 c.appendChild(t);setTimeout(function(){if(t.parentElement)t.remove();},4000);
}
function updateProgress(a){
 for(var i=1;i<=3;i++){
  var d=document.getElementById('pd'+i);d.className='progress__dot';if(i<a)d.classList.add('progress__dot--done');if(i===a)d.classList.add('progress__dot--active');
  var s=document.getElementById('sh'+i);if(s){s.className='steps-header__circle';if(i<a)s.classList.add('steps-header__circle--done');if(i===a)s.classList.add('steps-header__circle--active');}
 }
 document.querySelectorAll('.block').forEach(function(b,i){b.classList.remove('is-active');if(i+1===a)b.classList.add('is-active');});
}
function renderReqs(){updateVacancyUI();}

/**
 * Показывает, по какой вакансии будет оцениваться загружаемое резюме.
 * Смысл — убрать главный источник путаницы: пользователь добавлял кандидата,
 * не понимая, к какой вакансии он привяжется.
 */
function showCurrentVacancyBanner(){
 var v=activeVacancy();
 var name=document.getElementById('upload-vacancy-name');
 if(!name)return;
 name.textContent=v?(v.title+(v.dept?' · '+v.dept:'')):'вакансия не выбрана';
}
/**
 * Список кандидатов на рабочем месте рекрутера.
 *
 * Раньше здесь были только предзагруженные кандидаты, и человек, добавленный
 * через «Загрузить резюме», из списка пропадал — казалось, что он потерялся.
 * Теперь список always строится из всех кандидатов базы (все они серверные).
 */
function fillSelect(){
 var s=document.getElementById('candidate-select');
 if(!s)return;
 var all=allCandidates().slice().sort(function(a,b){return a.name.localeCompare(b.name,'ru');});
 // Пометка в самом списке: неподтверждённое ФИО видно до выбора кандидата.
 s.innerHTML=all.map(function(c){
  var label=c.name+(c.nameVerified===false?' ⚠️':'');
  return'<option value="'+c.id+'">'+escapeHtml(label)+' ('+escapeHtml(c.experience||'опыт не указан')+')</option>';
 }).join('');
 if(CURR_DEMO)s.value=CURR_DEMO.id;
 // Краткая информация должна соответствовать выбранному пункту сразу после
 // перестроения списка, а не только после ручной смены значения.
 updatePreview(CURR_DEMO?CURR_DEMO.id:null);
}
/**
 * Краткая информация о выбранном кандидате под списком.
 *
 * Показываем отсутствие данных явно: пустая строка выглядит как «не обновилось»
 * и не даёт понять, что резюме разобрано, но извлечь из него нечего.
 */
const activeResume=new WeakMap();
function displayResume(entry,id){
 const target=document.getElementById(id);
 activeResume.set(target,entry);
 target.textContent=entry.resume||'Загружаем резюме…';
 HR_SERVER.loadResume(entry).then(profile=>{
  if(activeResume.get(target)!==profile)return;
  target.textContent=profile.resume||'Текст резюме недоступен';
  if(id==='candidate-resume')updateOriginal(profile);
 }).catch(()=>{
  if(activeResume.get(target)===entry)target.textContent='Не удалось загрузить резюме. Откройте карточку повторно.';
 });
}
function updatePreview(id){
 var all=allCandidates();
 // Без явного id показываем открытого кандидата, иначе — первого в списке:
 // пустая карточка «—» выглядит как сбой загрузки данных.
 var c=(id!=null?all.filter(function(x){return x.id===String(id)||x.id===id;})[0]:null)
  ||(CURR_DEMO&&all.filter(function(x){return x.id===CURR_DEMO.id;})[0])
  ||all[0];
 if(!c)return;
 document.getElementById('candidate-select').value=c.id;
 document.getElementById('pv-name').textContent=c.name;
 var meta=[c.age?c.age+' лет':null,c.experience,c.education].filter(Boolean).join(' · ');
 document.getElementById('pv-meta').textContent=meta||'данные не распознаны';
 var skills=c.skills&&c.skills.length?c.skills.join(' · '):'навыки не распознаны';
 document.getElementById('pv-skills').textContent=skills;
 displayResume(c,'pv-resume');
}
function showRes(){document.getElementById('analysis-placeholder').hidden=true;document.getElementById('analysis-results').hidden=false;}
function showPh(){document.getElementById('analysis-placeholder').hidden=false;document.getElementById('analysis-results').hidden=true;}

function pctColor(p){return p<40?'var(--red)':p<70?'var(--amber)':'var(--ok)';}
/**
 * Плашка решения по текущей вакансии.
 *
 * История решений приходит с сервера картой «код вакансии → последнее решение»,
 * поэтому статус берём именно по текущей вакансии, а не по последнему решению
 * вообще (иначе в рейтинге показывался бы вердикт по другой вакансии).
 */
function statusPill(c){
 var byVac=currentDecisionOf(c);
 if(byVac&&(!byVac.vac||byVac.vac===CURR_VAC)){
  var v=byVac.verdictCode;
  if(v==='approved')return'<span class="pill pill--ok">Рекомендован</span>';
  if(v==='hold')return'<span class="pill pill--hold">На паузе</span>';
  return'<span class="pill pill--bad">Отказ</span>';
 }
 return'<span class="pill pill--new">Не оценён</span>';
}
/**
 * Фильтрация и сортировка рейтинга.
 *
 * Раньше список был жёстко отсортирован по убыванию процента и не фильтровался:
 * на вакансию с сотней резюме рекрутер не мог отобрать «сначала неоценённые»
 * или «тех, у кого не подтверждены критичные требования». Фильтр и сортировка
 * применяются на клиенте: данные по вакансии уже загружены целиком.
 */
function rankingRows(update){
 var filter=(document.getElementById('rank-filter')||{}).value||'all';
 var sort=(document.getElementById('rank-sort')||{}).value||'score';

 var rows=allCandidates().map(function(c){
  return{
   c:c,
   pct:getMatchPct(c),
   missing:getMissingCriticalForCandidate(c),
   status:currentDecisionOf(c)?.verdictCode||null
  };
 });

 const total=rows;
 const query=document.getElementById('queue-search').value;
 rows=rows.filter(r=>Queue.matches(r.c.name,query));
 if(filter==='none')rows=rows.filter(function(r){return !r.status;});
 else if(filter==='critical')rows=rows.filter(function(r){return r.missing.length>0;});
 else if(filter!=='all')rows=rows.filter(function(r){return r.status===filter;});

 rows.sort(function(a,b){
  if(sort==='name')return a.c.name.localeCompare(b.c.name,'ru');
  if(sort==='experience'){
   return Queue.months(b.c)-Queue.months(a.c)||b.pct-a.pct;
  }
  if(sort==='status'){
   var rank={approved:0,hold:1,rejected:2};
   var ra=a.status?rank[a.status]:3, rb=b.status?rank[b.status]:3;
   return ra-rb||b.pct-a.pct;
  }
  return b.pct-a.pct;
 });

 if(update)renderSummary(total,rows.length);
 return rows;
}

/** Текущее решение кандидата по выбранной вакансии (или null). */
function currentDecisionOf(c){
 var byVac=(c.lastDecisionByVacancy||{})[CURR_VAC]||null;
 return byVac&&(!byVac.vac||byVac.vac===CURR_VAC)?byVac:null;
}

/** Идентификаторы выбранных кандидатов. */
var RANK_SELECTED={};
var queueContext;
function resetQueue(){
 RANK_SELECTED={};RANK_EXPANDED={};
 document.getElementById('bulk-comment').value='';
}
function resetVisibleQueue(){
 resetQueue();
 renderRanking();
}
function renderSummary(rows, visible){
 const filter=document.getElementById('rank-filter');
 const metrics=document.getElementById('queue-metrics');
 metrics.innerHTML=Queue.summary(rows).map(([key,title,count])=>
  '<button data-queue="'+key+'" aria-pressed="'+(key===filter.value)+'"><b>'+count+'</b>'+title+'</button>').join('');
 metrics.onclick=e=>{
  const button=e.target.closest('button');
  if(!button)return;
  filter.value=button.dataset.queue;
  resetVisibleQueue();
  metrics.querySelector('[aria-pressed=true]').focus();
 };
 document.getElementById('queue-count').textContent='Показано '+visible+' из '+rows.length;
 document.getElementById('queue-search').oninput=resetVisibleQueue;
}
/** Раскрытые строки рейтинга: по ним показываем разложение балла. */
var RANK_EXPANDED={};

/**
 * Строка с разложением балла под кандидатом в рейтинге.
 *
 * Показываем вклад каждой стадии: ядро правила, семантика, решения специалиста,
 * модель. Если стадии совпали, честно пишем это одной строкой — иначе человек
 * будет искать разницу там, где её нет.
 */
function rankingDetailRow(item){
 var uiId=item.c&&item.c.id;
 var serverCandidateId=(HR_SERVER.SERVER.serverIdByUiId&&HR_SERVER.SERVER.serverIdByUiId[uiId])||null;
 var detail=serverCandidateId&&HR_SERVER.SERVER.rankingDetail&&HR_SERVER.SERVER.rankingDetail.vacancyId===currentVacancyServerId()&&HR_SERVER.SERVER.rankingDetail.byCandidate
  ?HR_SERVER.SERVER.rankingDetail.byCandidate[serverCandidateId]
  :null;

 if(!detail){
  return'<tr class="rank-detail"><td></td><td colspan="6"><div class="input-hint">Разложение недоступно: обновите страницу или откройте карточку кандидата.</div></td></tr>';
 }

 /** Строка вклада стадии. */
 function line(label,value,extra){
  var shown=(value===null||typeof value==='undefined')?'—':Math.round(value*100)/100+'%';
  return'<div class="rank-detail__row"><span>'+label+'</span><span>'+shown+(extra?' <span class="rank-sub">'+extra+'</span>':'')+'</span></div>';
 }

 var rows='';
 rows+=line('Ядро правила',detail.lexical);
 if(detail.semantic!==null&&Math.abs(detail.semantic-detail.lexical)>1e-9){
  rows+=line('+ семантическая проверка',detail.semantic,'Δ '+(Math.round((detail.semantic-detail.lexical)*100)/100));
 }
 if(detail.review!==null&&Math.abs(detail.review-detail.semantic)>1e-9){
  rows+=line('+ решения специалиста',detail.review,'Δ '+(Math.round((detail.review-detail.semantic)*100)/100));
 }
 if(detail.model!==null&&typeof detail.model!=='undefined'){
  rows+=line('Модель ранжирования',detail.model,detail.version?('версия '+escapeHtml(detail.version)):'');
 }
 var share=w=>Number((w*100).toFixed(4))+'%';
 var sourceLabel='правило '+share(detail.ruleWeight)+' · модель '+share(detail.modelWeight);
 return'<tr class="rank-detail"><td></td><td colspan="6">'
  +'<div class="rank-detail__box">'
  +rows
  +'<div class="rank-detail__total"><span>Итог</span><span>'+(Math.round(detail.score*100)/100)+'%</span></div>'
  +'<div class="input-hint">Источник: '+sourceLabel+'. Балл считается на сервере; разложение показывает, какая стадия его изменила.</div>'
  +'</div></td></tr>';
}

function renderRanking(){
 var context=currentVacancyServerId();
 if(context!==queueContext){
  queueContext=context;resetQueue();
  document.getElementById('rank-filter').value='all';
  document.getElementById('queue-search').value='';
 }
 var rows=rankingRows(true);
 document.getElementById('ranking-empty').textContent='Кандидатов с такими условиями нет. Измените поиск или фильтр.';
 var body=document.getElementById('ranking-body');
 document.getElementById('ranking-empty').hidden=rows.length>0;
 body.innerHTML=rows.map(function(item,i){
  var c=item.c,pct=item.pct,cl=pctColor(pct);
  var checked=RANK_SELECTED[c.id]?' checked':'';
  var crit=item.missing.length>0?'<div class="rank-sub" style="color:var(--red-ink)">не подтверждено критичных: '+item.missing.length+'</div>':'';
  var expanded=!!RANK_EXPANDED[c.id];
  var detail=expanded?rankingDetailRow(item):'';
  return'<tr data-clickable data-id="'+c.id+'" data-custom="'+(isCustom(c)?1:0)+'">'
   +'<td class="rank-num"><input type="checkbox" data-rank-check="'+c.id+'" aria-label="Выбрать кандидата '+escapeHtml(c.name)+'"'+checked+'></td>'
   +'<td class="rank-num">'+(i+1)+'</td>'
   +'<td><div class="rank-name">'+escapeHtml(c.name)+'</div>'+(isCustom(c)?'<div class="rank-sub">Загружено вручную</div>':'')+'</td>'
   +'<td><div class="rank-sub">'+escapeHtml(c.experience)+'</div><div class="rank-sub">'+escapeHtml(c.education)+'</div>'+crit+'</td>'
   +'<td><span class="rank-pct" style="color:'+cl+'">'+pct+'%</span><div class="rank-bar"><div class="rank-bar__fill" style="width:'+pct+'%;background:'+cl+'"></div></div>'
     +'<button class="rank-expand" data-rank-expand="'+c.id+'" aria-expanded="'+(expanded?'true':'false')+'" title="Показать, из чего сложился балл">'+(expanded?'▾':'▸')+' Почему такой балл?</button></td>'
   +'<td>'+statusPill(c)+'</td>'
   +'<td><button class="button button--ghost button--sm">Открыть →</button></td>'
   +'</tr>'+detail;
 }).join('');

 // Делегированные обработчики: строки перерисовываются, отдельные слушатели
 // на каждую строку давали бы утечку и дублирование.
 body.onclick=function(event){
  var target=event.target;
  if(target&&target.getAttribute&&target.getAttribute('data-rank-check')){
   // Клик по флажку не должен открывать карточку.
   event.stopPropagation();
   var uiId=target.getAttribute('data-rank-check');
   if(target.checked)RANK_SELECTED[uiId]=true;else delete RANK_SELECTED[uiId];
   updateBulkBar();
   return;
  }
  // Раскрытие разложения: не открывает карточку, только показывает детализацию.
  var expandId=target&&target.getAttribute?target.getAttribute('data-rank-expand'):null;
  if(expandId){
   event.stopPropagation();
   if(RANK_EXPANDED[expandId])delete RANK_EXPANDED[expandId];else RANK_EXPANDED[expandId]=true;
   renderRanking();
   // Разложение грузим лениво: до первого раскрытия запрос не нужен, а при
   // раскрытии данные приходят и строка перерисовывается уже с ними.
   if(RANK_EXPANDED[expandId]){
    loadRankingDetail(currentVacancyServerId()).then(function(detail){
     if(detail)renderRanking();
    });
   }
   return;
  }
  var tr=target&&target.closest?target.closest('tr[data-id]'):null;
  if(!tr)return;
  var id=parseInt(tr.getAttribute('data-id'),10),custom=tr.getAttribute('data-custom')==='1';
  var c=custom?CUSTOM_CANDIDATES.filter(function(x){return x.id===id;})[0]:DB.filter(function(x){return x.id===id;})[0];
  if(!c)return;
  loadCandidateIntoWorkspace(c);
 };
 body.onchange=function(event){
  var target=event.target;
  if(target&&target.getAttribute&&target.getAttribute('data-rank-check')){
   var uiId=target.getAttribute('data-rank-check');
   if(target.checked)RANK_SELECTED[uiId]=true;else delete RANK_SELECTED[uiId];
   updateBulkBar();
  }
 };

 updateBulkBar();
 wireRankingControls();
}

/** Обновление панели массовых действий. */
function updateBulkBar(){
 var ids=Object.keys(RANK_SELECTED);
 var bar=document.getElementById('bulk-bar');
 var count=document.getElementById('bulk-count');
 if(!bar)return;
 bar.hidden=ids.length===0;
 if(count)count.textContent='Выбрано: '+ids.length;
 var all=document.getElementById('rank-select-all');
 if(all)all.checked=ids.length>0&&ids.length===rankingRows().length;
}

/** Фильтры, сортировка и выгрузка шортлиста. */
function wireRankingControls(){
 var filter=document.getElementById('rank-filter');
 var sort=document.getElementById('rank-sort');
 if(filter&&!filter.dataset.wired){filter.dataset.wired='1';filter.onchange=resetVisibleQueue;}
 if(sort&&!sort.dataset.wired){sort.dataset.wired='1';sort.onchange=function(){renderRanking();};}

 var all=document.getElementById('rank-select-all');
 if(all&&!all.dataset.wired){
  all.dataset.wired='1';
  all.onchange=function(){
   RANK_SELECTED={};
   if(this.checked)rankingRows().forEach(function(r){RANK_SELECTED[r.c.id]=true;});
   renderRanking();
  };
 }

 var clear=document.getElementById('bulk-clear');
 if(clear&&!clear.dataset.wired){
  clear.dataset.wired='1';
  clear.onclick=function(){RANK_SELECTED={};renderRanking();};
 }

 var bulkButtons=document.querySelectorAll('[data-bulk]');
 Array.prototype.slice.call(bulkButtons).forEach(function(btn){
  if(btn.dataset.wired)return;
  btn.dataset.wired='1';
  btn.onclick=function(){void applyBulkDecision(btn.getAttribute('data-bulk'));};
 });

 var exp=document.getElementById('rank-export');
 if(exp&&!exp.dataset.wired){exp.dataset.wired='1';exp.onclick=exportShortlist;}
}

/**
 * Массовое решение по выбранным кандидатам.
 *
 * Сначала показываем, что именно произойдёт (сколько решений будет создано), и
 * только после подтверждения отправляем: действие необратимое.
 */
async function applyBulkDecision(verdict){
 if(queueContext!==currentVacancyServerId()){resetVisibleQueue();return;}
 var visible=new Set(rankingRows().map(r=>String(r.c.id)));
 var candidateIds=Object.keys(RANK_SELECTED).filter(id=>visible.has(id))
  .map(function(uiId){return DB.filter(function(x){return x.id===parseInt(uiId,10);})[0];})
  .filter(Boolean)
  .map(function(c){return c.serverId;})
  .filter(Boolean);

 if(candidateIds.length===0){toast('Выберите кандидатов в списке','warn');return;}
 var vacancyId=currentVacancyServerId();
 if(!vacancyId){toast('Нет связи с сервером','error');return;}

 var label=verdict==='approved'?'рекомендовать':verdict==='hold'?'отправить на паузу':'отказать';
 var comment=(document.getElementById('bulk-comment')||{}).value||null;

 var confirmed=await askConfirm(
  'Массовое решение',
  'Вакансия «'+activeVacancy().title+'». Будет '+label+' '+candidateIds.length+' кандидат(ов). Оценка HR выводится из вердикта, решения подписываются как групповые. Продолжить?',
  'Подтвердить'
 );
 if(!confirmed||vacancyId!==currentVacancyServerId())return;

 try{
  var result=await HR_SERVER.request('/api/decisions/batch',{
   method:'POST',
   body:{vacancyId:vacancyId,candidateIds:candidateIds,verdict:verdict,comment:comment}
  });
  RANK_SELECTED={};
  var box=document.getElementById('bulk-comment');
  if(box)box.value='';
  toast('Готово: '+result.applied.length+' решений'+(result.failed.length?', не удалось: '+result.failed.length:''),'success');
  if(result.failed.length){
   toast('Не удалось по '+result.failed.length+' кандидатам: '+result.failed[0].reason,'warn');
  }
  await HR_SERVER.loadAll().then(function(data){HR_SERVER.install(data);});
  renderRanking();
 }catch(error){
  toast('Массовое решение не выполнено: '+error.message,'error');
 }
}

/** Выгрузка шортлиста в CSV — для передачи руководителю. */
function exportShortlist(){
 var rows=rankingRows();
 if(rows.length===0){toast('Список пуст','warn');return;}
 var escape=function(value){return '"'+String(value==null?'':value).replace(/"/g,'""')+'"';};
 var header=['Место','Кандидат','Опыт','Образование','Соответствие, %','Не подтверждено критичных','Статус'];
 var lines=[header.map(escape).join(';')];
 rows.forEach(function(item,i){
  var status=currentDecisionOf(item.c);
  lines.push([
   i+1,
   item.c.name,
   item.c.experience,
   item.c.education,
   item.pct,
   item.missing.length,
   status?status.verdict:'не оценён'
  ].map(escape).join(';'));
 });
 var blob=new Blob(['\ufeff'+lines.join('\r\n')],{type:'text/csv;charset=utf-8'});
 var url=URL.createObjectURL(blob);
 var link=document.createElement('a');
 link.href=url;
 link.download='shortlist-'+((document.getElementById('rank-title')||{}).textContent||'vacancy').trim().replace(/[^\wа-яё-]+/gi,'-').slice(0,40)+'.csv';
 document.body.appendChild(link);link.click();document.body.removeChild(link);
 setTimeout(function(){URL.revokeObjectURL(url);},1000);
 toast('Шортлист выгружен: '+rows.length+' строк','success');
}

/**
 * Диалог подтверждения, возвращающий промис.
 *
 * Общий confirmDialog построен на колбэке; для массового действия удобнее
 * дождаться ответа, поэтому оборачиваем его в промис.
 */
function askConfirm(title,message,confirmLabel){
 return new Promise(function(resolve){
  if(typeof confirmDialog!=='function'){resolve(window.confirm(message));return;}
  var settled=false;
  confirmDialog(title,message,confirmLabel,function(){settled=true;resolve(true);});
  // Если пользователь закрыл окно кнопкой «Отмена», колбэк не вызовется:
  // ждём исчезновения окна и трактуем это как отказ.
  var watcher=setInterval(function(){
   if(settled){clearInterval(watcher);return;}
   if(!document.getElementById('admin-confirm')){clearInterval(watcher);resolve(false);}
  },200);
 });
}

function openCandidateTab(which){
 document.getElementById('cand-tab-pool').classList.toggle('is-active',which==='pool');
 document.getElementById('cand-tab-upload').classList.toggle('is-active',which==='upload');
 document.getElementById('cand-panel-pool').hidden=which!=='pool';
 document.getElementById('cand-panel-upload').hidden=which!=='upload';
}

function loadCandidateIntoWorkspace(c){
 try{if(typeof closeAdmin==='function'){}}catch(e){}
 CURR_DEMO=c;
 DECISION_STAGE='screening';
 applyStageUi();
 COMMENT_ANALYSIS=null;
 for(const id of ['interview-questions','comment-analysis']){
   const box=document.getElementById(id);
   box.hidden=true;box.replaceChildren();
 }
 // Показываем кандидата в списке и на вкладке «База кандидатов»: иначе после
 // загрузки резюме пользователь оставался на форме загрузки и не понимал,
 // куда делся добавленный человек.
 var cs=document.getElementById('candidate-select');
 if(cs&&c.id!=null)cs.value=c.id;
 // Краткая информация под списком обязана показывать ТОГО же кандидата, который
 // открыт. Раньше она обновлялась только при ручной смене значения в списке,
 // поэтому после загрузки нового резюме под списком оставался прежний человек.
 updatePreview(c.id);
 openCandidateTab('pool');

 // Сразу показываем серверный разбор: без этого карточка открывалась пустой —
 // балл и подтверждения лежали в скрытом блоке, а пользователь видел заглушку
 // «заполните оценку на рабочем месте» и должен был вручную жать «Анализировать».
 // Данные уже посчитаны на сервере, поэтому запрос дешёвый.
 if(c&&c.serverId){
  runServerAnalysis({candidateId:c.serverId});
  // История решений: кто и когда менял вердикт. Без неё спорную ситуацию
  // разобрать нечем, а решение в системе неизменяемо.
  loadDecisionHistory(c.serverId);
 }
 // Имя, не подтверждённое разбором, помечаем: иначе введённый вручную текст
 // выглядит как достоверное ФИО и путает при выборе кандидата.
 var nameEl=document.getElementById('candidate-name');
 nameEl.textContent=c.name;
 var badge=document.getElementById('candidate-name-warning');
 if(!badge){
  badge=document.createElement('div');
  badge.id='candidate-name-warning';
  badge.className='input-hint';
  badge.style.color='var(--amber)';
  nameEl.parentNode.appendChild(badge);
 }
 if(c.nameVerified===false){
  badge.hidden=false;
  badge.innerHTML='⚠️ ФИО не распознано в резюме — значение введено вручную. '
   +'<a href="javascript:void(0)" id="fix-name-link">Исправить ФИО</a>';
  var fix=document.getElementById('fix-name-link');
  if(fix)fix.onclick=function(){
   var entered=window.prompt('Введите ФИО кандидата (можно взять из резюме):',c.name);
   if(entered===null)return;
   var value=entered.trim();
   if(!value){toast('ФИО не может быть пустым','warn');return;}
   HR_SERVER.request('/api/candidates/'+c.serverId,{method:'PATCH',body:{fullName:value}})
    .then(function(updated){
     // Обновляем и серверные данные, и объект, который сейчас открыт.
     c.name=updated.fullName;
     c.nameVerified=updated.nameVerified!==false;
     nameEl.textContent=c.name;
     badge.hidden=true;badge.textContent='';
     fillSelect();
     toast('ФИО обновлено: '+updated.fullName,'success');
    })
    .catch(function(error){toast('Не удалось сохранить ФИО: '+error.message,'error');});
  };
 }else{
  badge.hidden=true;
  badge.textContent='';
 }
 var parts=c.name.split(' ');
 document.getElementById('candidate-avatar').textContent=(parts[0]?parts[0][0]:'')+(parts[1]?parts[1][0]:'');
 document.getElementById('candidate-meta').textContent=c.experience+' · '+c.education;

 // Контакты: кликабельные, чтобы сразу позвонить или написать.
 var contactsBox=document.getElementById('candidate-contacts');
 if(contactsBox){
  var emails=(c.contacts&&c.contacts.emails)||[];
  var phones=(c.contacts&&c.contacts.phones)||[];
  var links=[];
  phones.forEach(function(phone){
   var clean=String(phone).replace(/[^+0-9]/g,'');
   links.push('<a class="contact-link" href="tel:'+escapeHtml(clean)+'">📞 '+escapeHtml(phone)+'</a>');
  });
  emails.forEach(function(email){
   links.push('<a class="contact-link" href="mailto:'+escapeHtml(email)+'">✉️ '+escapeHtml(email)+'</a>');
  });
  contactsBox.innerHTML=links.length?links.join(' '):'<span class="input-hint">контакты в резюме не найдены</span>';
 }
 // Если вакансий нет, интерфейс обязан показать понятное пустое состояние, а не
 // падать с «сервер недоступен»: это разные ситуации и разные действия.
 var active=activeVacancy();
 if(!active){
  var empty=document.getElementById('vacancy-title-side');
  if(empty)empty.textContent='Вакансии не заведены';
  return;
 }
 showCurrentVacancyBanner();
 displayResume(c,'candidate-resume');
 updateOriginal(c);
 var sc=document.getElementById('candidate-skills');sc.innerHTML='';
 (c.skills||[]).forEach(function(s){var t=document.createElement('span');t.className='skill-tag';t.textContent=s;sc.appendChild(t);});
 document.getElementById('main-parse-card').hidden=true;document.getElementById('main-parse-output').innerHTML='';
 document.getElementById('main-detect-card').hidden=true;document.getElementById('main-detect-output').innerHTML='';
 var llmCard=document.getElementById('main-llm-card');
 if(llmCard){llmCard.hidden=true;document.getElementById('main-llm-output').innerHTML='';}
 document.getElementById('parse-status').hidden=true;document.getElementById('detect-status').hidden=true;
 ['b3','b4','b5'].forEach(function(id){document.getElementById(id).classList.remove('is-done');});

 // сброс шага «Оценка и решение» под нового кандидата — без этого сохранялись данные предыдущего
 // Оценку HR НЕ подставляем из машинного балла: иначе решение зафиксирует
 // значение, которого человек не давал (automation bias). Поле стартует пустым.
 HR_SCORE_SET=false;
 document.getElementById('interview-slider').value=0;
 var scoreConfirm=document.getElementById('hr-score-confirm');
 if(scoreConfirm)scoreConfirm.checked=false;



 // Подпись и расчёт показывают «не заполнено», пока человек не ввёл оценку.
 document.getElementById('interview-val').textContent='не заполнено';
 document.getElementById('interview-val-side').textContent='—';
 document.getElementById('recruiter-comment').value=c.recruiterNote||'';
 document.getElementById('match-slider-side').value=0;
 document.getElementById('match-val-side').textContent='0%';
 document.getElementById('match-bar-side').style.width='0%';
 document.getElementById('match-val-side-pct').textContent='0';
 HR_VERDICT=null;
 document.querySelectorAll('#hr-verdict-group .button').forEach(function(b){b.classList.remove('button--active');});
 document.getElementById('hr-override').checked=false;
 document.getElementById('override-reason').hidden=true;document.getElementById('override-reason').value='';
 document.getElementById('hr-status').textContent='Решение не задано';
 document.getElementById('hr-ai-scale-container').hidden=true;

 showView('detail');showPh();document.getElementById('b2').classList.add('is-done');updateProgress(3);
 calc();
}

function renderHRScale(s){
 var c=document.getElementById('hr-ai-scale-container');
 c.hidden=false;
 var diff=Math.abs(s.intTotal-s.match),hp=s.intTotal,mp=s.match;
 var html='<div class="hr-ai-scale">'
  +'<div class="hr-ai-scale__row"><span class="hr-ai-scale__label" style="color:var(--graphite-900)">HR</span><div class="hr-ai-scale__bar"><div class="hr-ai-scale__fill" style="width:'+hp+'%;background:var(--ok)"></div></div><span class="hr-ai-scale__num">'+hp+'</span></div>'
  +'<div class="hr-ai-scale__row"><span class="hr-ai-scale__label" style="color:var(--steel-500)">Система</span><div class="hr-ai-scale__bar"><div class="hr-ai-scale__fill" style="width:'+mp+'%;background:var(--steel-500)"></div></div><span class="hr-ai-scale__num">'+mp+'</span></div>';
 var cls='ok',txt='Разница '+diff+': оценки согласованы';
 if(diff>40){cls='warn';txt='💡 Расхождение '+diff+': оценка HR '+(hp>mp?'выше':'ниже')+' рекомендации системы. '+(hp>mp?'Кандидат показал себя на собеседовании лучше, чем в резюме — возможно, резюме не отражает реальный уровень. Рекомендуется проверка тестовым заданием.':'Совпадение по навыкам выше, чем оценка на собеседовании — уточните причины.');}
 else if(diff>25){cls='warn';txt='📊 Расхождение '+diff+': небольшой разброс. Рекомендуется обратить внимание.';}
 html+='<div class="hr-ai-scale__diff hr-ai-scale__diff--'+cls+'">'+txt+'</div>';
 if(s.ai.percent>80)html+='<div class="hr-ai-scale__diff hr-ai-scale__diff--bad" style="margin-top:.2rem;">🤖 Проверка текста: '+s.ai.percent+'% — справочно, рекомендуется уточнить у кандидата</div>';
 html+='</div>';
 c.innerHTML=html;
}

function calc(){
 var wi=parseFloat(document.getElementById('wi-slider').value),wr=1-wi;
 var ir=parseInt(document.getElementById('interview-slider').value)||0;
 var it=ir; // комментарий HR сохраняется как обоснование, но пока не меняет балл — см. подсказку у поля
 var m=parseFloat(document.getElementById('match-slider-side').value)||0;
 var ai=CURR_DEMO&&CURR_DEMO.ai?CURR_DEMO.ai:{percent:0,verdict:"human",frags:[]};
 var missingCrit=CURR_DEMO?getMissingCriticalForCandidate(CURR_DEMO):[];

 var critRow=document.getElementById('crit-warn-row'),critVal=document.getElementById('crit-warn-val');
 var critTotal=getReqs().filter(function(r){return r.crit;}).length;
 if(missingCrit.length){critRow.hidden=false;critVal.textContent='не подтверждено '+missingCrit.length+' из '+critTotal;}
 else critRow.hidden=true;
 var aiRow=document.getElementById('ai-warn-row'),aiVal=document.getElementById('ai-warn-val');
 if(ai.percent>60){aiRow.hidden=false;aiVal.textContent=ai.percent+'% — уточнить на интервью';}
 else aiRow.hidden=true;

 var raw=wi*it+wr*m;
 var total=Math.max(0,Math.min(100,Math.round(raw*100)/100));
 var hc=document.getElementById('hr-override');
 var overrideApplied=hc.checked&&HR_VERDICT;
 if(overrideApplied)total={approved:85,hold:55,rejected:25}[HR_VERDICT]||total;
 document.getElementById('b-total').textContent=total;
 var bar=document.getElementById('b-bar'),cl=pctColor(total);
 if(bar){bar.style.width=Math.min(100,total)+'%';bar.style.background=cl;}
 var formulaEl=document.getElementById('formula-explain');
 if(formulaEl){
  var rawTxt=wi.toFixed(2)+' × '+it+' + '+wr.toFixed(2)+' × '+m+' = '+(Math.round(raw*100)/100);
  formulaEl.textContent=overrideApplied?(rawTxt+' → HR вручную установил '+total):rawTxt;
 }

 if(CURR_DEMO){
  var c2cl=pctColor(total);
  document.getElementById('verdict-score').textContent=total;document.getElementById('verdict-score').style.color=c2cl;
  var vt2=total<40?'ОТКАЗ':total<70?'НА ПАУЗЕ':'РЕКОМЕНДОВАН';
  document.getElementById('verdict-text').textContent=vt2;document.getElementById('verdict-text').style.color=c2cl;
  var cArc=2*Math.PI*52;document.getElementById('progress-arc').setAttribute('stroke-dasharray',cArc);document.getElementById('progress-arc').setAttribute('stroke-dashoffset',cArc*(1-total/100));document.getElementById('progress-arc').setAttribute('stroke',c2cl);
  document.getElementById('chart-percent').textContent=total+'%';
  document.getElementById('live-contradiction').innerHTML='';
 }
 return{total:total,wi:wi,wr:wr,intRaw:ir,intTotal:it,match:m,ai:ai,missingCrit:missingCrit,critTotal:critTotal};
}

function sourceGroupOf(c){return c.source||null;}
function sourceGroupLabel(g){return g==='hh'?'hh.ru':g==='referral'?'Рефералы':g==='walkin'?'Прямое обращение':'Не указан';}
function computeBiasAudit(filterVac){
 var decided=allCandidates().filter(function(c){return c.lastDecision&&(filterVac==='all'||c.lastDecision.vac===filterVac);});
 var groups={};
 decided.forEach(function(c){
  var g=sourceGroupOf(c)||'—';
  if(!groups[g])groups[g]={n:0,rec:0};
  groups[g].n++;
  if(c.lastDecision.verdict==='РЕКОМЕНДОВАН')groups[g].rec++;
 });
 var rows=Object.keys(groups).map(function(g){var d=groups[g];return{group:g,n:d.n,rec:d.rec,rate:d.n?d.rec/d.n:0};});
 var maxRate=rows.reduce(function(mx,r){return Math.max(mx,r.rate);},0);
 rows.forEach(function(r){r.ratio=maxRate>0?r.rate/maxRate:null;});
 return{rows:rows,total:decided.length};
}
function renderBiasAudit(){
 var filt=document.getElementById('audit-vac-filter').value;
 var res=computeBiasAudit(filt);
 var body=document.getElementById('audit-body');
 if(!res.total){body.innerHTML='<div class="rank-empty">Пока нет принятых решений для аудита — сформируйте несколько решений на рабочем месте (кнопка «Сформировать решение»).</div>';return;}
 var lowN=res.rows.some(function(r){return r.n<5;});
 var html='<div class="rank-table-wrap"><table class="rank-table"><thead><tr><th>Канал отклика</th><th>Решений</th><th>Рекомендовано</th><th><span class="tip tip--down" data-tip="Доля кандидатов группы, получивших рекомендацию системы">Доля рекомендованных ⓘ</span></th><th><span class="tip tip--down" data-tip="Во сколько раз доля рекомендованных в этой группе ниже, чем в группе с лучшим результатом. 1.00 — разницы нет.">Коэффициент паритета ⓘ</span></th><th>Статус</th></tr></thead><tbody>';
 html+=res.rows.map(function(r){
  var pct=Math.round(r.rate*100);
  var ratioTxt=r.ratio===null?'—':r.ratio.toFixed(2);
  var status=r.ratio===null?'<span class="pill pill--new">Мало данных</span>':(r.ratio>=0.8?'<span class="pill pill--ok">Норма</span>':'<span class="pill pill--bad">Ниже нормы</span>');
  return'<tr><td>'+sourceGroupLabel(r.group)+'</td><td>'+r.n+'</td><td>'+r.rec+'</td><td>'+pct+'%</td><td>'+ratioTxt+'</td><td>'+status+'</td></tr>';
 }).join('');
 html+='</tbody></table></div>';
 var maxRate=res.rows.reduce(function(mx,r){return Math.max(mx,r.rate);},0);
 var benchRow=res.rows.reduce(function(best,r){return(!best||r.rate>best.rate)?r:best;},null);
 var ratesLine=res.rows.map(function(r){return sourceGroupLabel(r.group)+': '+r.rec+' из '+r.n+' = '+Math.round(r.rate*100)+'%';}).join('; ');
 var ratioLine=res.rows.map(function(r){return r.ratio===null?sourceGroupLabel(r.group)+' — недостаточно данных':sourceGroupLabel(r.group)+': '+Math.round(r.rate*100)+'% ÷ '+Math.round(maxRate*100)+'% = '+r.ratio.toFixed(2);}).join('; ');
 html+='<div class="input-hint" style="margin-top:.75rem;line-height:1.5;">🧮 Арифметика аудита:<br>'
  +'1) Доля рекомендованных по каналам — '+ratesLine+'.<br>'
  +'2) Эталон — канал с максимальной долей: «'+(benchRow?sourceGroupLabel(benchRow.group):'—')+'» ('+Math.round(maxRate*100)+'%).<br>'
  +'3) Коэффициент паритета = доля канала ÷ доля эталона — '+ratioLine+'. Порог нормы — 0.80.</div>';
 if(lowN)html+='<div class="input-hint" style="margin-top:.75rem;color:var(--amber)">⚠️ В одном или нескольких каналах менее 5 решений — статистически значимый вывод пока невозможен, это иллюстрация методики.</div>';
 body.innerHTML=html;
}

/**
 * Запуск интерфейса.
 *
 * Порядок принципиален: сначала с сервера приходят вакансии, кандидаты и уже
 * принятые решения, затем выполняется инициализация прототипа. К моменту первого
 * рендера VACANCIES и DB заполнены, поэтому вся логика отображения ниже работает
 * без изменений — меняется только источник данных.
 */
async function bootFromServer(){
 // Сначала выясняем, кто пользователь и что ему можно: без этого нельзя
 // показывать данные, которые закрыты правами доступа.
 AUTH=await HR_SERVER.loadAuth();
 applyAuthToUi();
 if(AUTH.enabled&&!AUTH.authenticated){
  // Окно приветствия не должно перекрывать форму входа и кнопки интерфейса.
  var intro=document.getElementById('onboard-overlay');
  if(intro)intro.hidden=true;
  showLogin('');
  // Данные не грузим: сервер всё равно ответит 401 на защищённые маршруты.
  return;
 }
 var data=await HR_SERVER.loadAll();
 HR_SERVER.install(data);
 if(!Object.keys(VACANCIES).length){
  toast('В базе нет вакансий: создайте вакансию на рабочем месте','warn');
 }
 initInterface();
 // Восстанавливаем экран из адресной строки. При загрузке страницы событие
 // hashchange не срабатывает (хеш уже есть в URL), поэтому маршрут читаем явно:
 // иначе ссылка на вакансию или кандидата открывала бы стартовый экран.
 await restoreRoute();
 if(AUTH.enabled&&AUTH.user&&AUTH.user.mustChangePassword)showPasswordDialog();
}

function initInterface(){
 renderReqs();fillSelect();
 if(DB.length)updatePreview(DB[0].id);
 // Стартовый экран показываем БЕЗ записи маршрута: исходный адрес из ссылки
 // (например, #/vacancy/<id>) должен остаться нетронутым до restoreRoute().
 showView('pick',{sync:false});
}

/**
 * Кнопки справки и онбординга.
 *
 * Биндинг вынесен из initInterface на верхний уровень осознанно: функция
 * инициализации вызывается после загрузки данных и может выполняться повторно
 * (вход, восстановление маршрута). Обработчики же обязаны существовать всегда —
 * иначе кнопка «Начать работу» на экране приветствия молчит, а окно остаётся
 * поверх интерфейса, полностью блокируя работу.
 */
function bindStaticUi(){
 var overlay=document.getElementById('onboard-overlay');
 var start=document.getElementById('onboard-start');
 var help=document.getElementById('help-btn');
 if(start&&overlay){
  start.onclick=function(){overlay.hidden=true;markOnboarded();};
 }
 if(help&&overlay){
  help.onclick=function(){overlay.hidden=false;};
 }
 // Пользователь, который уже закрывал приветствие, больше его не видит.
 if(overlay&&pastOnboarding())overlay.hidden=true;

 // Этап по умолчанию — первичный отбор: собеседование обычно ещё не прошло.
 applyStageUi();

 // Переключение этапа: отбор по резюме или итоговое решение после встречи.
 document.querySelectorAll('#stage-group .button').forEach(function(btn){
  btn.onclick=function(){
   DECISION_STAGE=btn.dataset.stage;
   applyStageUi();
  };
 });
 var analyzeBtn=document.getElementById('comment-analyze-btn');
 if(analyzeBtn)analyzeBtn.onclick=analyzeRecruiterComment;
 var clearBtn=document.getElementById('comment-clear-btn');
 if(clearBtn)clearBtn.onclick=function(){
  COMMENT_ANALYSIS=null;
  var box=document.getElementById('comment-analysis');
  if(box){box.hidden=true;box.innerHTML='';}
  toast('Разбор очищен','success');
 };
}

/** Признак «онбординг уже пройден» — хранится в браузере пользователя. */
function pastOnboarding(){
 try{return localStorage.getItem('hr-ai:onboarded')==='1';}catch(e){return false;}
}

function markOnboarded(){
 try{localStorage.setItem('hr-ai:onboarded','1');}catch(e){/* приватный режим */}
}

/* ---------------- Этапы процесса: отбор и итоговое решение ---------------- */

 /**
  * Показывает поля, соответствующие этапу процесса.
  *
  * Первичный отбор идёт по резюме — оценку HR давать не за что, поэтому блок
  * собеседования скрыт. После встречи появляется комментарий и его разбор.
  */
 function applyStageUi(){
  document.querySelectorAll('#stage-group .button').forEach(function(btn){
   var active=btn.dataset.stage===DECISION_STAGE;
   btn.classList.toggle('button--primary',active);
   btn.classList.toggle('button--ghost',!active);
  });
  var isFinal=DECISION_STAGE==='final';

  // Блок оценки HR скрываем целиком, а не отдельными полями: на этапе отбора
  // нет ни оценки после собеседования, ни веса, которым её взвешивать, ни
  // итогового балла — оценивать некого. Показывать «Вес HR» без оценки значит
  // предлагать настроить то, чего ещё нет.
  var scoreOnly=document.getElementById('hr-score-only');
  if(scoreOnly)scoreOnly.hidden=!isFinal;

  // Комментарий по итогам встречи и его разбор относятся только к этому этапу.
  var block=document.getElementById('interview-block');
  if(block)block.hidden=!isFinal;

  // Ручное перекрытие балла тоже теряет смысл без самого балла.
  var overrideRow=document.getElementById('hr-override-row');
  if(overrideRow)overrideRow.hidden=!isFinal;

  var hint=document.getElementById('stage-hint');
  if(hint){
   hint.textContent=isFinal
    ?'Собеседование прошло. Внесите комментарий по итогам встречи, разберите его и примите решение.'
    :'Собеседование ещё не прошло: решение принимается по резюме. Посмотрите, что подтверждено, и выберите: звать на собеседование или нет. Оценка по итогам встречи появится на следующем этапе.';
  }

  // Подпись кнопки отражает то, что происходит на этапе: при отборе фиксируется
  // приглашение на встречу, а не итоговое решение по кандидату. Слово «решение»
  // на этапе отбора вводило в заблуждение — оно про этап после собеседования.
  var decideBtn=document.getElementById('decide-btn');
  if(decideBtn){
   decideBtn.textContent=isFinal
    ?'🧠 Сформировать решение'
    :'📨 Зафиксировать отбор';
  }
 }

 /**
  * Разбор комментария рекрутера моделью.
  *
  * Модель приводит свободный текст к структуре: что подтвердилось, что
  * опровергнуто, какие риски и что осталось проверить. Балл от этого не
  * меняется — разбор нужен, чтобы решение принималось с полной картиной.
  */
 function analyzeRecruiterComment(){
  if(!CURR_DEMO||!CURR_DEMO.serverId){toast('Сначала выберите кандидата','warn');return;}
  var vacancyId=currentVacancyServerId();
  if(!vacancyId){toast('Нет связи с сервером','error');return;}
  var area=document.getElementById('recruiter-comment');
  var text=area?area.value.trim():'';
  if(text.length<10){toast('Сначала опишите итоги собеседования — хотя бы пару предложений','warn');return;}

  const target=CURR_DEMO;
  var btn=document.getElementById('comment-analyze-btn'),box=document.getElementById('comment-analysis');
  if(btn)btn.disabled=true;
  if(box){box.hidden=false;box.innerHTML='<div class="input-hint">Разбираем комментарий…</div>';}

  HR_SERVER.request('/api/candidates/'+CURR_DEMO.serverId+'/vacancies/'+vacancyId+'/comment-analysis',
   {method:'POST',body:{comment:text,save:true}})
   .then(function(result){
    if(btn)btn.disabled=false;
    if(CURR_DEMO!==target||currentVacancyServerId()!==vacancyId||area.value.trim()!==text)return;
    COMMENT_ANALYSIS=result.analysis||null;
    renderCommentAnalysis(result);
   })
   .catch(function(error){
    if(btn)btn.disabled=false;
    if(box)box.innerHTML='<div class="input-hint" style="color:var(--red-ink)">Разбор не удался: '+escapeHtml(error.message)+'</div>';
   });
 }

 /** Отрисовка разбора комментария: подтверждено, опровергнуто, риски, проверить. */
 /**
 * Разложение балла в карточке кандидата.
 *
 * Показывает, какая стадия изменила оценку: ядро правила, семантическая проверка,
 * решения специалиста или модель. Если стадии совпали — так и пишем: человек не
 * должен искать разницу там, где её нет.
 *
 * Значения приходят из того же расчёта, что и итог, поэтому разложение и число
 * не могут разойтись: оба берутся из одного ответа сервера.
 */
function renderCardDecomposition(score){
 var box=document.getElementById('score-decomposition');
 if(!box)return;
 if(!score||typeof score.lexicalScore!=='number'){
  box.hidden=true;box.innerHTML='';return;
 }

 var lexical=score.lexicalScore,semantic=score.semanticScore,review=score.reviewScore,model=score.modelScore;
 function round(v){return Math.round(v*100)/100;}
 function row(label,value,extra){
  return'<div class="rank-detail__row"><span>'+label+'</span><span>'+round(value)+'%'
   +(extra?' <span class="rank-sub">'+extra+'</span>':'')+'</span></div>';
 }

 var rows='';
 var changed=false;
 rows+=row('Ядро правила',lexical);
 if(typeof semantic==='number'&&Math.abs(semantic-lexical)>1e-9){
  rows+=row('+ семантическая проверка',semantic,'Δ '+round(semantic-lexical));changed=true;
 }
 if(typeof review==='number'&&Math.abs(review-semantic)>1e-9){
  rows+=row('+ решения специалиста',review,'Δ '+round(review-semantic));changed=true;
 }
 if(typeof model==='number'){
  rows+=row('Модель ранжирования',model,score.modelVersion?('версия '+score.modelVersion):'');changed=true;
 }

 if(!changed){
  box.innerHTML='<div class="input-hint">Все стадии дали одно число: ' + round(lexical)
   + '%. Семантика и решения специалиста оценку не меняли, модель не участвует.</div>';
  box.hidden=false;
  return;
 }

 var source=typeof model==='number'
  ?'правило смешано с оценкой модели по весу вакансии'
  :'модель не участвует: балл считается правилом и решениями специалиста';
 box.innerHTML='<div class="rank-detail__box" style="background:transparent;padding:0">'
  +rows
  +'<div class="rank-detail__total"><span>Итог</span><span>'+round(score.systemScore)+'%</span></div>'
  +'<div class="input-hint">Источник: '+source+'. Разложение считается тем же движком, что и балл.</div>'
  +'</div>';
 box.hidden=false;
}

function renderCommentAnalysis(result){
  var box=document.getElementById('comment-analysis');
  if(!box)return;
  var analysis=result&&result.analysis;
  box.hidden=false;
  if(!analysis){box.innerHTML='<div class="input-hint">Разбор пуст.</div>';return;}

  function list(items,color){
   if(!items||!items.length)return'';
   return'<ul style="margin:.15rem 0 .35rem 1rem;padding:0;font-size:.8125rem">'
    +items.map(function(item){return'<li style="color:'+color+';margin-bottom:.1rem">'+escapeHtml(item)+'</li>';}).join('')
    +'</ul>';
  }

  var html='<div class="card" style="padding:.6rem;border-left:3px solid var(--amber)">'
   +'<div class="card__title" style="font-size:.8125rem">🔍 Разбор комментария</div>'
   +(analysis.summary?'<div class="input-hint" style="margin-bottom:.35rem">'+escapeHtml(analysis.summary)+'</div>':'');

  if(analysis.confirmed&&analysis.confirmed.length){
   html+='<div style="font-size:.75rem;font-weight:600;color:var(--green-ink)">✅ Подтверждено на встрече</div>'+list(analysis.confirmed,'var(--green-ink)');
  }
  if(analysis.refuted&&analysis.refuted.length){
   html+='<div style="font-size:.75rem;font-weight:600;color:var(--red-ink)">⛔ Не подтвердилось</div>'+list(analysis.refuted,'var(--red-ink)');
  }
  if(analysis.contradictions&&analysis.contradictions.length){
   html+='<div style="font-size:.75rem;font-weight:600;color:var(--red-ink)">⚠️ Расхождения с резюме</div>'+list(analysis.contradictions,'var(--red-ink)');
  }
  if(analysis.risks&&analysis.risks.length){
   html+='<div style="font-size:.75rem;font-weight:600;color:var(--amber)">⚠️ Риски и сомнения</div>'+list(analysis.risks,'var(--amber)');
  }
  if(analysis.toVerify&&analysis.toVerify.length){
   html+='<div style="font-size:.75rem;font-weight:600">❓ Осталось проверить</div>'+list(analysis.toVerify,'var(--text-soft)');
  }
  if(!analysis.confirmed.length&&!analysis.refuted.length&&!analysis.risks.length&&!analysis.contradictions.length&&!analysis.toVerify.length){
   html+='<div class="input-hint">Модель не нашла в комментарии сведений по требованиям вакансии.</div>';
  }

  html+='<div class="input-hint" style="margin-top:.3rem">Балл не изменился: разбор даёт картину, решение принимаете вы.'
   +(result&&result.provider==='mock'?' <b>Провайдер-заглушка:</b> разбор шаблонный.':'')
   +(result&&result.error?' Разбор частичный: '+escapeHtml(String(result.error).slice(0,120)):'')
   +'</div></div>';
  box.innerHTML=html;
 }

/* --------------------------- Аутентификация --------------------------- */

 /**
  * Состояние входа и права пользователя.
  *
  * Сервер отдаёт список разрешённых действий (матрица прав), а интерфейс лишь
  * скрывает недоступные кнопки. Это не защита — защита на сервере, — но так
  * пользователь не натыкается на 403 там, где действие всё равно запрещено.
  */
 var AUTH={enabled:false,authenticated:false,user:null};

 function canDo(action){
  if(!AUTH.enabled)return true;
  return !!AUTH.user&&AUTH.user.actions.indexOf(action)!==-1;
 }

 /** Показывает форму входа. */
 function showLogin(message){
  var ov=document.getElementById('login-overlay');
  var err=document.getElementById('login-error');
  if(err)err.textContent=message||'';
  if(ov)ov.hidden=false;
  var email=document.getElementById('login-email');
  if(email)email.focus();
 }

 function hideLogin(){
  var ov=document.getElementById('login-overlay');
  if(ov)ov.hidden=true;
  var err=document.getElementById('login-error');
  if(err)err.textContent='';
 }

 /** Обновляет индикатор пользователя и доступность кнопок по правам. */
 function applyAuthToUi(){
  DraftSource.configure(AUTH.assessmentIndex);
  var label=document.getElementById('current-user');
  var logout=document.getElementById('logout-btn');
  if(AUTH.enabled&&AUTH.authenticated&&AUTH.user){
   if(label)label.textContent=AUTH.user.fullName+' · '+roleLabel(AUTH.user.role);
   if(logout)logout.hidden=false;
  }else{
   if(label)label.textContent=AUTH.enabled?'вход не выполнен':'';
   if(logout)logout.hidden=true;
  }

  // Кнопки, зависящие от прав: скрываем недоступные действия.
  var adminBtn=document.getElementById('admin-btn');
  if(adminBtn)adminBtn.hidden=!canDo('admin');
  var uploadBtn=document.getElementById('upload-btn');
  if(uploadBtn)uploadBtn.disabled=!canDo('manage_candidates');
  var decideBtn=document.getElementById('decide-btn');
  if(decideBtn)decideBtn.disabled=!canDo('decide');
  var refreshBtn=document.getElementById('refresh-ranking');
  if(refreshBtn)refreshBtn.disabled=!canDo('view');
  var newVacBtn=document.getElementById('new-vac-apply');
  if(newVacBtn)newVacBtn.disabled=!canDo('manage_vacancies');
  var parseReqBtn=document.getElementById('new-vac-parse');
  if(parseReqBtn)parseReqBtn.disabled=!canDo('manage_vacancies');
 }

 function roleLabel(role){
  return {admin:'администратор',manager:'руководитель',recruiter:'рекрутер',viewer:'наблюдатель'}[role]||role;
 }

 /** Вход по логину и паролю. */
 function login(email,password){
  return HR_SERVER.request('/api/auth/login',{method:'POST',body:{email:email,password:password}})
   .then(function(){
    return HR_SERVER.loadAuth();
   })
   .then(function(auth){
    AUTH=auth;
    hideLogin();
    applyAuthToUi();
    toast('Вы вошли как '+AUTH.user.fullName,'success');
    if(AUTH.user.mustChangePassword)showPasswordDialog();
    return refreshEverything();
   });
 }

 /** Перерисовка данных после входа (или смены прав). */
 function refreshEverything(){
  return HR_SERVER.loadAll().then(function(data){
   HR_SERVER.install(data);
   fillSelect();
   renderReqs();
   // Возвращаем пользователя на тот экран, который был в ссылке.
   return restoreRoute();
  });
 }

 function logout(){
  HR_SERVER.request('/api/auth/logout',{method:'POST'})
   .catch(function(){/* выход должен работать даже при сетевой ошибке */})
   .then(function(){
    AUTH={enabled:true,authenticated:false,user:null};
    applyAuthToUi();
    showLogin('Вы вышли из системы.');
   });
 }

 function showPasswordDialog(){
  var ov=document.getElementById('password-overlay');
  if(ov)ov.hidden=false;
 }

 function changePassword(){
  var current=document.getElementById('pw-current').value;
  var next=document.getElementById('pw-new').value;
  var repeat=document.getElementById('pw-repeat').value;
  var err=document.getElementById('pw-error');
  if(next.length<10){err.textContent='Новый пароль должен быть не короче 10 символов';return;}
  if(next!==repeat){err.textContent='Пароли не совпадают';return;}
  err.textContent='';
  HR_SERVER.request('/api/auth/password',{method:'POST',body:{currentPassword:current,newPassword:next}})
   .then(function(){
    document.getElementById('password-overlay').hidden=true;
    document.getElementById('pw-current').value='';
    document.getElementById('pw-new').value='';
    document.getElementById('pw-repeat').value='';
    if(AUTH.user)AUTH.user.mustChangePassword=false;
    toast('Пароль изменён','success');
   })
   .catch(function(error){err.textContent=error.message;});
 }

 document.getElementById('login-submit').addEventListener('click',function(){
  var btn=this;btn.disabled=true;
  login(document.getElementById('login-email').value.trim(),document.getElementById('login-password').value)
   .catch(function(error){document.getElementById('login-error').textContent=error.message;})
   .then(function(){btn.disabled=false;});
 });
 document.getElementById('login-password').addEventListener('keydown',function(e){
  if(e.key==='Enter')document.getElementById('login-submit').click();
 });
 document.getElementById('logout-btn').addEventListener('click',logout);
 document.getElementById('pw-save').addEventListener('click',changePassword);
 document.getElementById('pw-later').addEventListener('click',function(){
  document.getElementById('password-overlay').hidden=true;
 });
 // Истёкшая сессия: сервер отвечает 401 — показываем форму входа.
 window.addEventListener('hr-ai:unauthorized',function(){
  if(!AUTH.enabled)return;
  AUTH.authenticated=false;AUTH.user=null;
  applyAuthToUi();
  showLogin('Сессия истекла — войдите заново.');
 });

 /* --------------------------- Журнал действий --------------------------- */

/**
 * Журнал аудита: фильтры по сущности, действию и периоду + выгрузка CSV.
 *
 * Доступен всем ролям (право `view`): прослеживаемость решений не должна быть
 * привилегией администратора. Фильтры применяются на сервере, поэтому журнал
 * объёмом в сотни тысяч записей не перегружает браузер.
 */
var AUDIT_QUERY={entity:'',action:'',from:'',to:'',limit:100};
var AUDIT_FACETS={entities:[],actions:[]};

function openAuditLog(){
 document.getElementById('audit-log-overlay').hidden=false;
 syncHash({view:'audit-log'});
 loadAuditLog();
}

function closeAuditLog(){
 document.getElementById('audit-log-overlay').hidden=true;
 syncHash(CURR_DEMO?{view:'candidate',candidateId:CURR_DEMO.serverId,vacancyId:currentVacancyServerId()}:{view:'vacancies'});
}

async function loadAuditLog(){
 var body=document.getElementById('audit-log-body');
 body.innerHTML='<div class="rank-empty">Загрузка…</div>';
 var params=[];
 if(AUDIT_QUERY.entity)params.push('entity='+encodeURIComponent(AUDIT_QUERY.entity));
 if(AUDIT_QUERY.action)params.push('action='+encodeURIComponent(AUDIT_QUERY.action));
 if(AUDIT_QUERY.from)params.push('from='+encodeURIComponent(AUDIT_QUERY.from));
 if(AUDIT_QUERY.to)params.push('to='+encodeURIComponent(AUDIT_QUERY.to));
 params.push('limit='+AUDIT_QUERY.limit);

 var data;
 try{
  data=await HR_SERVER.request('/api/audit-log?'+params.join('&'));
 }catch(error){
  body.innerHTML='<div class="rank-empty">Не удалось загрузить журнал: '+escapeHtml(error.message)+'</div>';
  return;
 }
 AUDIT_FACETS=data.facets||{entities:[],actions:[]};
 var items=data.items||[];

 var html='<div style="display:flex;gap:.5rem;flex-wrap:wrap;align-items:flex-end;margin-bottom:.6rem">'
  +'<div><label>Сущность</label><select id="audit-entity" style="min-width:150px"><option value="">все</option>'
   +AUDIT_FACETS.entities.map(function(e){return '<option value="'+escapeHtml(e)+'"'+(e===AUDIT_QUERY.entity?' selected':'')+'>'+escapeHtml(e)+'</option>';}).join('')
  +'</select></div>'
  +'<div><label>Действие</label><select id="audit-action" style="min-width:170px"><option value="">все</option>'
   +AUDIT_FACETS.actions.map(function(a){return '<option value="'+escapeHtml(a)+'"'+(a===AUDIT_QUERY.action?' selected':'')+'>'+escapeHtml(a)+'</option>';}).join('')
  +'</select></div>'
  +'<div><label>С даты</label><input type="date" id="audit-from" value="'+escapeHtml(AUDIT_QUERY.from?AUDIT_QUERY.from.slice(0,10):'')+'"></div>'
  +'<div><label>По дату</label><input type="date" id="audit-to" value="'+escapeHtml(AUDIT_QUERY.to?AUDIT_QUERY.to.slice(0,10):'')+'"></div>'
  +'<button class="button button--primary button--sm" id="audit-apply">Применить</button>'
  +'<button class="button button--ghost button--sm" id="audit-reset">Сбросить</button>'
  +'<button class="button button--ghost button--sm" id="audit-csv">📥 CSV</button>'
  +'</div>';

 html+='<div class="input-hint" style="margin-bottom:.4rem">Записей: '+items.length+(items.length>=AUDIT_QUERY.limit?' (показаны последние '+AUDIT_QUERY.limit+')':'')+'</div>';
 html+='<div class="rank-table-wrap" style="max-height:22rem;overflow:auto"><table class="rank-table"><thead><tr>'
  +'<th>Время</th><th>Сущность</th><th>Действие</th><th>Объект</th><th>Автор</th><th>Данные</th></tr></thead><tbody>'
  +(items.length?items.map(function(item){
    return '<tr><td><span class="rank-sub">'+escapeHtml(new Date(item.createdAt).toLocaleString('ru-RU'))+'</span></td>'
     +'<td><span class="tg">'+escapeHtml(item.entity)+'</span></td>'
     +'<td><span class="rank-name" style="font-size:.8125rem">'+escapeHtml(item.action)+'</span></td>'
     +'<td><span class="rank-sub">'+escapeHtml(String(item.entityId).slice(0,18))+'</span></td>'
     +'<td><span class="rank-sub">'+escapeHtml(item.actor||'—')+'</span></td>'
     +'<td><details><summary class="input-hint" style="cursor:pointer">показать</summary><pre class="resume-text" style="max-height:8rem;overflow:auto;font-size:.7rem">'+escapeHtml(JSON.stringify(item.payload,null,1))+'</pre></details></td></tr>';
   }).join(''):'<tr><td colspan="6" class="rank-empty">Записей нет</td></tr>')
  +'</tbody></table></div>';

 body.innerHTML=html;
 wireAuditLog();
}

function wireAuditLog(){
 var apply=document.getElementById('audit-apply');
 if(apply)apply.addEventListener('click',function(){
  AUDIT_QUERY.entity=document.getElementById('audit-entity').value;
  AUDIT_QUERY.action=document.getElementById('audit-action').value;
  var from=document.getElementById('audit-from').value;
  var to=document.getElementById('audit-to').value;
  // Границы суток: пользователь выбирает дату, а фильтр работает по времени.
  AUDIT_QUERY.from=from?from+'T00:00:00.000Z':'';
  AUDIT_QUERY.to=to?to+'T23:59:59.999Z':'';
  void loadAuditLog();
 });
 var reset=document.getElementById('audit-reset');
 if(reset)reset.addEventListener('click',function(){
  AUDIT_QUERY={entity:'',action:'',from:'',to:'',limit:100};
  void loadAuditLog();
 });
 var csv=document.getElementById('audit-csv');
 if(csv)csv.addEventListener('click',function(){
  var params=[];
  if(AUDIT_QUERY.entity)params.push('entity='+encodeURIComponent(AUDIT_QUERY.entity));
  if(AUDIT_QUERY.action)params.push('action='+encodeURIComponent(AUDIT_QUERY.action));
  if(AUDIT_QUERY.from)params.push('from='+encodeURIComponent(AUDIT_QUERY.from));
  if(AUDIT_QUERY.to)params.push('to='+encodeURIComponent(AUDIT_QUERY.to));
  window.location.href='/api/audit-log/export.csv'+(params.length?'?'+params.join('&'):'');
 });
}

 document.getElementById('audit-log-btn').addEventListener('click',openAuditLog);
 document.getElementById('audit-log-close').addEventListener('click',closeAuditLog);
 document.getElementById('audit-log-overlay').addEventListener('click',function(e){if(e.target===this)closeAuditLog();});

/* ------------------------------ Админка ------------------------------ */

 /**
  * Админка данных: удаление записей и сброс к демонстрационному набору.
  *
  * Разрушающие операции защищены на сервере (флаг ADMIN_ENABLED) — интерфейс
  * лишь показывает состояние и требует явного подтверждения. Каждое удаление
  * попадает в audit_log вместе с «паспортом» удалённого объекта.
  */
 var ADMIN_DATA={overview:null,vacancies:[],candidates:[],decisions:[],users:[]};

 function openAdmin(){
  document.getElementById('admin-overlay').hidden=false;
  syncHash({view:'admin'});
  renderAdmin('<div class="rank-empty">Загрузка данных…</div>');
  loadAdminData().catch(function(error){
   renderAdmin('<div class="rank-empty">'+(error.code==='admin_disabled'
    ? 'Админка отключена на сервере. Включите <code>ADMIN_ENABLED=true</code> и перезапустите сервер.'
    : 'Не удалось загрузить данные: '+escapeHtml(error.message))+'</div>');
  });
 }

 function closeAdmin(){
  document.getElementById('admin-overlay').hidden=true;
  // Возврат из админки — на предыдущий осмысленный экран.
  syncHash(CURR_DEMO?{view:'candidate',candidateId:CURR_DEMO.serverId,vacancyId:currentVacancyServerId()}:{view:'vacancies'});
 }

 function renderAdmin(html){
  document.getElementById('admin-body').innerHTML=html;
 }

 /** Загрузка статистики и списков для таблиц. */
 async function loadAdminData(){
  var overview=await HR_SERVER.request('/api/admin/overview');
  ADMIN_DATA.overview=overview;
  var bundled=await Promise.all([
   HR_SERVER.request('/api/vacancies?includeArchived=true'),
   HR_SERVER.request('/api/candidates'),
   HR_SERVER.request('/api/decisions')
  ]);
  ADMIN_DATA.vacancies=bundled[0].items||[];
  ADMIN_DATA.candidates=bundled[1].items||[];
  ADMIN_DATA.decisions=bundled[2].items||[];
  // Пользователи доступны только администратору: для остальных ролей сервер
  // ответит 403, поэтому запрос не выполняем вовсе.
  if(canDo('manage_users')){
   try {
    ADMIN_DATA.users=(await HR_SERVER.request('/api/users')).items||[];
   } catch(e){
    ADMIN_DATA.users=[];
   }
  } else {
   ADMIN_DATA.users=[];
  }
  renderAdminFull();
 }

 /** Полная отрисовка окна админки. */
 function renderAdminFull(){
  var o=ADMIN_DATA.overview;
  var c=o.counts;
  var html='';
  html+='<div class="score-card" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:.5rem">'
   +statTile('Вакансии',c.vacancies)+statTile('Кандидаты',c.candidates)+statTile('Резюме',c.resumes)
   +statTile('Решения',c.decisions)+statTile('Проверки текста',c.textChecks)+statTile('Вызовы ИИ',c.llmCalls)
   +statTile('Записей аудита',c.auditRecords)+statTile('Промпты',c.prompts)+'</div>';

  // ---- Пользователи и роли (только с правом управления) ----
  if(canDo('manage_users')){
   html+='<div style="margin-top:1rem"><div class="card__title">👤 Пользователи ('+ADMIN_DATA.users.length+')</div>'
    +'<div class="rank-table-wrap" style="max-height:14rem;overflow:auto"><table class="rank-table"><thead><tr><th>E-mail</th><th>Имя</th><th>Роль</th><th>Вход</th><th></th></tr></thead><tbody>'
    +(ADMIN_DATA.users.length?ADMIN_DATA.users.map(function(u){
      var isSelf=AUTH.user&&AUTH.user.id===u.id;
      return '<tr'+(u.isActive?'':' style="opacity:.55"')+'><td><div class="rank-name">'+escapeHtml(u.email)+'</div>'
       +(u.mustChangePassword?'<div class="rank-sub" style="color:var(--amber)">требуется смена пароля</div>':'')
       +(u.isActive?'':'<div class="rank-sub" style="color:var(--red-ink)">отключён</div>')+'</td>'
       +'<td><span class="rank-sub">'+escapeHtml(u.fullName)+'</span></td>'
       +'<td><select data-user-role="'+escapeHtml(u.id)+'" style="width:auto;font-size:.75rem;padding:.2rem .3rem">'
         +['admin','manager','recruiter','viewer'].map(function(r){
           return '<option value="'+r+'"'+(r===u.role?' selected':'')+'>'+escapeHtml(roleLabel(r))+'</option>';
          }).join('')+'</select></td>'
       +'<td><span class="rank-sub">'+escapeHtml(u.lastLoginAt?new Date(u.lastLoginAt).toLocaleString('ru-RU'):'никогда')+'</span></td>'
       +'<td style="text-align:right;white-space:nowrap">'
         +'<button class="button button--ghost button--sm" data-user-reset="'+escapeHtml(u.id)+'" data-user-email="'+escapeHtml(u.email)+'">Сбросить пароль</button> '
         +'<button class="button button--ghost button--sm" data-user-toggle="'+escapeHtml(u.id)+'" data-user-active="'+(u.isActive?'1':'0')+'"'+(isSelf?' disabled':'')+'>'+(u.isActive?'Отключить':'Включить')+'</button> '
         +'<button class="button button--ghost button--sm" data-user-del="'+escapeHtml(u.id)+'" data-user-email="'+escapeHtml(u.email)+'"'+(isSelf?' disabled':'')+'>Удалить</button>'
       +'</td></tr>';
     }).join(''):'<tr><td colspan="5" class="rank-empty">Пользователей нет</td></tr>')
    +'</tbody></table></div>'
    +'<div style="display:flex;gap:.4rem;flex-wrap:wrap;margin-top:.5rem;align-items:flex-end">'
    +'<div style="flex:1;min-width:180px"><label>E-mail нового сотрудника</label><input type="email" id="admin-new-user-email" placeholder="ivanov@company.ru" style="margin:0"></div>'
    +'<div style="flex:1;min-width:160px"><label>ФИО</label><input type="text" id="admin-new-user-name" placeholder="Иванов Иван" style="margin:0"></div>'
    +'<div style="min-width:150px"><label>Роль</label><select id="admin-new-user-role" style="margin:0">'
      +['recruiter','manager','viewer','admin'].map(function(r){return '<option value="'+r+'">'+escapeHtml(roleLabel(r))+'</option>';}).join('')
    +'</select></div>'
    +'<button class="button button--primary button--sm" id="admin-create-user">Создать с временным паролем</button>'
    +'</div>'
    +'<div class="input-hint" style="margin-top:.35rem">Пароль генерируется на сервере и показывается один раз; сотрудник обязан сменить его при первом входе.</div></div>';
  }

  // ---- Вакансии ----
  html+='<div style="margin-top:1rem"><div class="card__title">📋 Вакансии ('+ADMIN_DATA.vacancies.length+')</div>'
   +'<div class="rank-table-wrap"><table class="rank-table"><thead><tr><th>Название</th><th>Подразделение</th><th>Требований</th><th></th></tr></thead><tbody>'
   +(ADMIN_DATA.vacancies.length?ADMIN_DATA.vacancies.map(function(v){
     return '<tr><td><div class="rank-name">'+escapeHtml(v.title)+'</div></td>'
      +'<td><span class="rank-sub">'+escapeHtml(v.department||'—')+'</span></td>'
      +'<td>'+(v.requirements?v.requirements.length:0)+'</td>'
      +'<td style="text-align:right"><button class="button button--ghost button--sm" data-admin-del="vacancies" data-id="'+escapeHtml(v.id)+'" data-title="'+escapeHtml(v.title)+'">Удалить</button></td></tr>';
    }).join(''):'<tr><td colspan="4" class="rank-empty">Нет вакансий</td></tr>')
   +'</tbody></table></div>'
   +'<button class="button button--ghost button--sm" data-admin-all="vacancies" style="margin-top:.4rem">Удалить все вакансии…</button></div>';

  // ---- Кандидаты ----
  html+='<div style="margin-top:1rem"><div class="card__title">Кандидаты ('+ADMIN_DATA.candidates.length+')</div>'
   +'<div class="rank-table-wrap" style="max-height:16rem;overflow:auto"><table class="rank-table"><thead><tr><th>Кандидат</th><th>Опыт</th><th>Навыки</th><th></th></tr></thead><tbody>'
   +(ADMIN_DATA.candidates.length?ADMIN_DATA.candidates.map(function(k){
     return '<tr><td><div class="rank-name">'+escapeHtml(k.fullName)+'</div><div class="rank-sub">'+escapeHtml(k.sourceChannel||'—')+'</div></td>'
      +'<td><span class="rank-sub">'+escapeHtml(k.experienceText||'—')+'</span></td>'
      +'<td><span class="rank-sub">'+((k.skills||[]).slice(0,3).map(function(x){return escapeHtml(x.name);}).join(' · ')||'—')+'</span></td>'
      +'<td style="text-align:right"><button class="button button--ghost button--sm" data-admin-del="candidates" data-id="'+escapeHtml(k.id)+'" data-title="'+escapeHtml(k.fullName)+'">Удалить</button></td></tr>';
    }).join(''):'<tr><td colspan="4" class="rank-empty">Нет кандидатов</td></tr>')
   +'</tbody></table></div>'
   +'<button class="button button--ghost button--sm" data-admin-all="candidates" style="margin-top:.4rem">Удалить всех кандидатов…</button></div>';

  // ---- Решения ----
  html+='<div style="margin-top:1rem"><div class="card__title">⚖️ Решения ('+ADMIN_DATA.decisions.length+')</div>'
   +'<div class="rank-table-wrap" style="max-height:16rem;overflow:auto"><table class="rank-table"><thead><tr><th>Дата</th><th>Балл</th><th>Вердикт</th><th></th></tr></thead><tbody>'
   +(ADMIN_DATA.decisions.length?ADMIN_DATA.decisions.map(function(d){
     return '<tr><td><span class="rank-sub">'+escapeHtml(new Date(d.createdAt).toLocaleString('ru-RU'))+'</span></td>'
      +'<td><span class="rank-pct">'+Math.round(d.finalScore)+'</span></td>'
      +'<td><span class="pill '+(d.verdict==='approved'?'pill--ok':d.verdict==='hold'?'pill--hold':'pill--bad')+'">'+escapeHtml(HR_SERVER.verdictRuFromApi(d.verdict))+'</span></td>'
      +'<td style="text-align:right"><button class="button button--ghost button--sm" data-admin-del="decisions" data-id="'+escapeHtml(d.id)+'" data-title="решение от '+escapeHtml(new Date(d.createdAt).toLocaleDateString('ru-RU'))+'">Удалить</button></td></tr>';
    }).join(''):'<tr><td colspan="4" class="rank-empty">Нет решений</td></tr>')
   +'</tbody></table></div>'
   +'<button class="button button--ghost button--sm" data-admin-all="decisions" style="margin-top:.4rem">Удалить все решения…</button></div>';

  // ---- Служебные данные и полный сброс ----
  html+='<div style="margin-top:1.25rem;border-top:2px solid var(--red);padding-top:.75rem">'
   +'<div class="card__title" style="color:var(--red-ink)">⚠️ Опасная зона</div>'
   +'<div class="input-hint" style="margin-bottom:.5rem">Служебные данные: журналы и результаты проверок. Удаление снижает прослеживаемость решений.</div>'
   +'<div style="display:flex;gap:.4rem;flex-wrap:wrap">'
   +'<button class="button button--ghost button--sm" data-admin-all="llm_calls">Очистить журнал ИИ ('+c.llmCalls+')</button>'
   +'<button class="button button--ghost button--sm" data-admin-all="text_checks">Очистить проверки текста ('+c.textChecks+')</button>'
   +'<button class="button button--ghost button--sm" data-admin-all="resumes">Удалить все резюме ('+c.resumes+')</button>'
   +'<button class="button button--ghost button--sm" data-admin-all="audit_log">Очистить журнал действий ('+c.auditRecords+')</button>'
   +'</div>'
   +'<div style="margin-top:.75rem"><div class="card__title">📦 Хранилище оригиналов резюме</div>'
   +'<div id="admin-storage" class="rank-sub">загрузка…</div></div>'
   +'<div class="info-banner" style="margin-top:.75rem"><span class="info-banner__icon">♻️</span>'
   +'<div><b>Сброс к демонстрационному набору.</b> Удаляет все данные и загружает заново 6 вакансий и 14 кандидатов с историей решений — то же, что <code>npm run reset</code>.</div></div>'
   +'<button class="button button--primary button--sm" id="admin-reset">♻️ Сбросить к демо-данным</button>'
   +'</div>';

  // ---- Журнал последних действий ----
  html+='<div style="margin-top:1rem"><div class="card__title">🧾 Последние действия</div>'
   +'<div id="admin-log" class="rank-sub">загрузка…</div></div>';

  renderAdmin(html);
  wireAdmin();

  // Хранилище: расхождения между файлами и записями видны администратору.
  HR_SERVER.request('/api/admin/storage').then(function(storage){
   var box=document.getElementById('admin-storage');
   if(!box)return;
   var orphans=storage.filesWithoutRecords||[];
   var missing=storage.recordsWithoutFiles||[];
   var html='<div>Каталог: <code>'+escapeHtml(storage.uploadDir)+'</code></div>'
    +'<div>Файлов на диске: <b>'+storage.filesOnDisk+'</b> · записей с файлом: <b>'+storage.recordsWithFile+'</b> · объём: <b>'+(storage.totalSizeBytes/1024/1024).toFixed(2)+' МБ</b></div>';
   if(orphans.length){
    html+='<div style="color:var(--amber);margin-top:.3rem">⚠️ Файлов без записей в БД: '+orphans.length+'</div>';
   }
   if(missing.length){
    html+='<div style="color:var(--red-ink);margin-top:.3rem">⛔ Записей без файла на диске: '+missing.length+' — открыть оригинал не получится</div>';
   }
   if(!orphans.length&&!missing.length)html+='<div style="color:var(--ok);margin-top:.3rem">✓ Расхождений нет</div>';
   if(orphans.length)html+='<button class="button button--ghost button--sm" id="admin-cleanup-orphans" style="margin-top:.4rem">Удалить файлы без записей ('+orphans.length+')</button>';
   box.innerHTML=html;

   var cleanup=document.getElementById('admin-cleanup-orphans');
   if(cleanup)cleanup.addEventListener('click',function(){
    confirmDialog('Удалить файлы без записей в базе?','Будут удалены только файлы, на которые нет ссылок в БД. Действие необратимо.','Удалить',function(){
     HR_SERVER.request('/api/admin/storage/cleanup',{method:'POST'})
      .then(function(result){toast('Удалено файлов: '+result.removed.length,'success');return loadAdminData();})
      .catch(function(error){toast('Не удалось очистить: '+error.message,'error');});
    });
   });
  }).catch(function(){});

  HR_SERVER.request('/api/audit-log?limit=20').then(function(log){
   var el=document.getElementById('admin-log');
   if(!el)return;
   var items=(log.items||[]).filter(function(x){return x.action.indexOf('admin_')===0||x.action==='deleted';});
   el.innerHTML=items.length
    ?'<div class="chain-list">'+items.map(function(x){
      return '<div class="chain-item"><span class="chain-item__dot chain-item__dot--red"></span><div>'+escapeHtml(new Date(x.createdAt).toLocaleString('ru-RU'))+' — '+escapeHtml(x.action)+' · '+escapeHtml(x.entity)+' · '+escapeHtml(String((x.payload&&x.payload.count)!=null?x.payload.count:'—'))+' зап.</div></div>';
     }).join('')+'</div>'
    :'Записей об админ-операциях нет.';
  }).catch(function(){});
 }

 /**
  * Пароль для нового пользователя генерируется на клиенте только как значение
  * формы: сервер проверяет его политику и хранит лишь хеш. Алфавит без похожих
  * символов — пароль придётся переписать или продиктовать.
  */
 function temporaryPassword(){
  var alphabet='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#%*+';
  var bytes=new Uint8Array(16);
  if(window.crypto&&window.crypto.getRandomValues)window.crypto.getRandomValues(bytes);
  else for(var i=0;i<bytes.length;i++)bytes[i]=Math.floor(Math.random()*256);
  var out='';
  for(var j=0;j<bytes.length;j++)out+=alphabet[bytes[j]%alphabet.length];
  return out;
 }

 /** Показывает временный пароль один раз — скопировать и передать сотруднику. */
 function showTemporaryPassword(email,password){
  var existing=document.getElementById('admin-temp-password');
  if(existing)existing.remove();
  var overlay=document.createElement('div');
  overlay.className='modal-overlay';
  overlay.id='admin-temp-password';
  overlay.innerHTML='<div class="modal-card" style="max-width:460px">'
   +'<h2 style="font-size:1.15rem">Временный пароль</h2>'
   +'<p>Пользователь <b>'+escapeHtml(email)+'</b> создан. Передайте пароль сотруднику — он обязан сменить его при первом входе.</p>'
   +'<div class="score-card" style="text-align:center;font-family:var(--display);font-size:1.3rem;letter-spacing:.05em" id="admin-temp-password-value">'+escapeHtml(password)+'</div>'
   +'<div class="modal-foot"><button class="button button--ghost" id="admin-temp-password-copy">Скопировать</button>'
   +'<button class="button button--primary" id="admin-temp-password-close">Понятно</button></div></div>';
  document.body.appendChild(overlay);
  document.getElementById('admin-temp-password-close').addEventListener('click',function(){overlay.remove();});
  document.getElementById('admin-temp-password-copy').addEventListener('click',function(){
   var value=document.getElementById('admin-temp-password-value').textContent;
   if(navigator.clipboard&&navigator.clipboard.writeText){
    navigator.clipboard.writeText(value).then(function(){toast('Пароль скопирован','success');});
   }else{
    toast('Скопируйте пароль вручную','warn');
   }
  });
 }

 function statTile(label,value){
  return '<div style="text-align:center;padding:.5rem;border:1px solid var(--steel-100);border-radius:4px;background:var(--paper)">'
   +'<div style="font-family:var(--display);font-size:1.25rem;font-weight:600">'+value+'</div>'
   +'<div class="input-hint">'+escapeHtml(label)+'</div></div>';
 }

 /** Обработчики кнопок админки. */
 function wireAdmin(){
  var root=document.getElementById('admin-body');
  root.querySelectorAll('[data-admin-del]').forEach(function(btn){
   btn.addEventListener('click',function(){
    var entity=btn.getAttribute('data-admin-del'),id=btn.getAttribute('data-id'),title=btn.getAttribute('data-title');
    confirmDialog('Удалить «'+title+'»?','Удаление необратимо. '+(entity==='vacancies'?'Вместе с вакансией удалятся её требования, расчёты и решения по ней.':entity==='candidates'?'Вместе с кандидатом удалятся резюме, навыки, расчёты и решения.':'Запись будет удалена из истории.'),'Удалить',function(){
     HR_SERVER.request('/api/admin/delete',{method:'POST',body:{entity:entity,ids:[id]}})
      .then(function(report){
       toast('Удалено записей: '+report.deleted+' ('+title+')','success');
       return reloadAdminAfterChange();
      })
      .catch(function(error){toast('Удаление не удалось: '+error.message,'error');});
    });
   });
  });
  root.querySelectorAll('[data-admin-all]').forEach(function(btn){
   btn.addEventListener('click',function(){
    var entity=btn.getAttribute('data-admin-all');
    var meta=(ADMIN_DATA.overview.entities||[]).filter(function(e){return e.entity===entity;})[0]||{};
    confirmDialog('Удалить ВСЕ записи: '+(meta.title||entity)+'?',
     'Это массовая операция. Каскадом удалится: '+((meta.cascade||[]).join(', ')||'связанные записи')+'.',
     'Удалить всё',function(){
      HR_SERVER.request('/api/admin/delete',{method:'POST',body:{entity:entity,all:true,confirm:'УДАЛИТЬ'}})
       .then(function(report){
        toast('Удалено записей: '+report.deleted,'success');
        return reloadAdminAfterChange();
       })
       .catch(function(error){toast('Удаление не удалось: '+error.message,'error');});
     });
   });
  });
  // --- Пользователи ---
  root.querySelectorAll('[data-user-role]').forEach(function(select){
   select.addEventListener('change',function(){
    var id=select.getAttribute('data-user-role');
    HR_SERVER.request('/api/users/'+id,{method:'PATCH',body:{role:select.value}})
     .then(function(){toast('Роль изменена на «'+roleLabel(select.value)+'»','success');return loadAdminData();})
     .catch(function(error){toast('Не удалось изменить роль: '+error.message,'error');return loadAdminData();});
   });
  });
  root.querySelectorAll('[data-user-reset]').forEach(function(btn){
   btn.addEventListener('click',function(){
    var id=btn.getAttribute('data-user-reset'),email=btn.getAttribute('data-user-email');
    confirmDialog('Сбросить пароль пользователя '+email+'?','Будет сгенерирован временный пароль, все активные сессии пользователя завершатся.', 'Сбросить',function(){
     HR_SERVER.request('/api/users/'+id+'/reset-password',{method:'POST'})
      .then(function(result){
       // Пароль показываем один раз: сервер его больше не отдаст.
       showTemporaryPassword(email,result.password);
       return loadAdminData();
      })
      .catch(function(error){toast('Не удалось сбросить пароль: '+error.message,'error');});
    });
   });
  });
  root.querySelectorAll('[data-user-toggle]').forEach(function(btn){
   btn.addEventListener('click',function(){
    var id=btn.getAttribute('data-user-toggle');
    var active=btn.getAttribute('data-user-active')==='1';
    HR_SERVER.request('/api/users/'+id,{method:'PATCH',body:{isActive:!active}})
     .then(function(){toast(active?'Пользователь отключён':'Пользователь включён','success');return loadAdminData();})
     .catch(function(error){toast('Не удалось изменить доступ: '+error.message,'error');});
   });
  });
  root.querySelectorAll('[data-user-del]').forEach(function(btn){
   btn.addEventListener('click',function(){
    var id=btn.getAttribute('data-user-del'),email=btn.getAttribute('data-user-email');
    confirmDialog('Удалить пользователя '+email+'?','Учётная запись и её сессии будут удалены. Действия пользователя останутся в журнале.', 'Удалить',function(){
     HR_SERVER.request('/api/users/'+id,{method:'DELETE'})
      .then(function(){toast('Пользователь удалён','success');return loadAdminData();})
      .catch(function(error){toast('Не удалось удалить: '+error.message,'error');});
    });
   });
  });
  var createUserBtn=document.getElementById('admin-create-user');
  if(createUserBtn)createUserBtn.addEventListener('click',function(){
   var email=(document.getElementById('admin-new-user-email').value||'').trim();
   var fullName=(document.getElementById('admin-new-user-name').value||'').trim();
   var role=document.getElementById('admin-new-user-role').value;
   if(!email){toast('Укажите e-mail','warn');return;}
   if(!fullName){toast('Укажите ФИО','warn');return;}
   // Пароль генерирует сервер: клиент его не придумывает и не хранит.
   var generated=temporaryPassword();
   createUserBtn.disabled=true;
   HR_SERVER.request('/api/users',{method:'POST',body:{email:email,fullName:fullName,role:role,password:generated,mustChangePassword:true}})
    .then(function(){
     showTemporaryPassword(email,generated);
     return loadAdminData();
    })
    .catch(function(error){toast('Не удалось создать пользователя: '+error.message,'error');})
    .then(function(){createUserBtn.disabled=false;});
  });

  var resetBtn=document.getElementById('admin-reset');
  if(resetBtn)resetBtn.addEventListener('click',function(){
   confirmDialog('Сбросить базу к демонстрационному набору?',
    'Все текущие вакансии, кандидаты, резюме и решения будут удалены и заменены демо-данными (6 вакансий, 14 кандидатов).',
    'Сбросить',function(){
     HR_SERVER.request('/api/admin/reset-demo',{method:'POST',body:{confirm:'СБРОСИТЬ'}})
      .then(function(result){
       toast('База сброшена: '+result.seed.vacancies+' вакансий, '+result.seed.candidates+' кандидатов','success');
       return HR_SERVER.loadAll().then(function(data){
        HR_SERVER.install(data);
        fillSelect();
        renderReqs();
        showView('pick');
        return reloadAdminAfterChange();
       });
      })
      .catch(function(error){toast('Сброс не удался: '+error.message,'error');});
    });
  });
 }

 /** После изменения данных перечитываем и списки, и окно админки. */
 function reloadAdminAfterChange(){
  return HR_SERVER.loadAll().then(function(data){
   HR_SERVER.install(data);
   fillSelect();
   renderReqs();
   if(CURR_DEMO){
    var refreshed=DB.filter(function(x){return x.serverId===CURR_DEMO.serverId;})[0];
    if(refreshed)loadCandidateIntoWorkspace(refreshed); else {CURR_DEMO=null;showPh();}
   }
   return loadAdminData();
  });
 }

 /**
  * Диалог подтверждения с обязательным вводом слова.
  *
  * confirm() браузера легко «проскочить» двойным Enter — для необратимых
  * операций требуем явное действие: нажать кнопку с понятной формулировкой.
  */
 function confirmDialog(title,description,actionLabel,onConfirm){
  var existing=document.getElementById('admin-confirm');
  if(existing)existing.remove();
  var overlay=document.createElement('div');
  overlay.className='modal-overlay';
  overlay.id='admin-confirm';
  overlay.innerHTML='<div class="modal-card" style="max-width:480px">'
   +'<h2 style="font-size:1.15rem">'+escapeHtml(title)+'</h2>'
   +'<p>'+escapeHtml(description)+'</p>'
   +'<div class="modal-foot">'
   +'<button class="button button--ghost" id="admin-confirm-cancel">Отмена</button>'
   +'<button class="button button--primary" id="admin-confirm-ok">'+escapeHtml(actionLabel)+'</button>'
   +'</div></div>';
  document.body.appendChild(overlay);
  document.getElementById('admin-confirm-cancel').addEventListener('click',function(){overlay.remove();});
  document.getElementById('admin-confirm-ok').addEventListener('click',function(){
   overlay.remove();
   onConfirm();
  });
 }

 document.getElementById('nav-candidates-btn').addEventListener('click',function(){void renderCandidatesScreen();});

 document.getElementById('admin-btn').addEventListener('click',openAdmin);
 document.getElementById('admin-close').addEventListener('click',closeAdmin);
 document.getElementById('admin-overlay').addEventListener('click',function(e){if(e.target===this)closeAdmin();});

 document.getElementById('bias-audit-btn').addEventListener('click',openBiasAudit);
 document.getElementById('audit-close').addEventListener('click',function(){document.getElementById('audit-overlay').hidden=true;});
 document.getElementById('audit-vac-filter').addEventListener('change',renderBiasAudit);

 // вкладки: вакансия
 document.getElementById('vac-tab-active').addEventListener('click',function(){
  this.classList.add('is-active');document.getElementById('vac-tab-new').classList.remove('is-active');
  document.getElementById('vac-panel-active').hidden=false;document.getElementById('vac-panel-new').hidden=true;
 });
 document.getElementById('vac-tab-new').addEventListener('click',function(){
  this.classList.add('is-active');document.getElementById('vac-tab-active').classList.remove('is-active');
  document.getElementById('vac-panel-active').hidden=true;document.getElementById('vac-panel-new').hidden=false;
 });

 function guessMethod(text){
  var t=text.toLowerCase();
  if(/образован|диплом|специалитет|магистратур/.test(t))return'Диплом/документ об образовании';
  if(/опыт/.test(t))return'Резюме + подтверждение на интервью';
  if(/тест|задани/.test(t))return'Резюме + тестовое задание';
  if(/схем|чертеж|техническ/.test(t))return'Резюме + техническое интервью';
  if(/управлен|проект|команд/.test(t))return'Резюме + интервью';
  return'Резюме';
 }
 document.getElementById('new-vac-parse').addEventListener('click',function(){
  var raw=(document.getElementById('new-vac-reqs').value||'').trim();
  if(!raw){toast('Введите хотя бы одно требование','warn');return;}
  NV_LINES=raw.split(/[\n;]+/).map(function(s){return s.trim();}).filter(Boolean);
  var rv=document.getElementById('new-vac-review');
  rv.innerHTML=NV_LINES.map(function(line,i){
   var guess=guessMethod(line);
   return'<div class="nv-row">'
    +'<label class="nv-crit-label"><input type="checkbox" class="nv-crit" data-i="'+i+'" '+(i<3?'checked':'')+'> критично</label>'
    +'<div style="flex:1;"><div class="nv-text">'+escapeHtml(line)+'</div>'
    +'<select class="nv-method" data-i="'+i+'">'+METHODS.map(function(mo){return'<option'+(mo===guess?' selected':'')+'>'+mo+'</option>';}).join('')+'</select></div>'
    +'</div>';
  }).join('');
  document.getElementById('new-vac-hint').hidden=false;
  document.getElementById('new-vac-apply').hidden=false;
  toast('Требования разобраны — проверьте критичность и способ проверки','success');
 });
 /**
  * Сохранение новой вакансии.
  *
  * Вакансия создаётся НА СЕРВЕРЕ (POST /api/vacancies) и сразу становится
  * выбранной: список вакансий перечитывается, а созданная выделяется в
  * рабочем месте и открывается в рейтинге. Так пользователь точно видит, к
  * какой вакансии будут привязаны кандидаты.
  */
 document.getElementById('new-vac-apply').addEventListener('click',function(){
  var btn=this;
  var title=(document.getElementById('new-vac-title').value||'').trim();
  var dept=(document.getElementById('new-vac-dept')?document.getElementById('new-vac-dept').value:'').trim();
  if(!title){toast('Укажите название вакансии','warn');return;}
  if(!NV_LINES.length){toast('Разберите требования кнопкой «Разобрать требования»','warn');return;}
  var rv=document.getElementById('new-vac-review');
  var reqs=NV_LINES.map(function(line,i){
   var critEl=rv.querySelector('.nv-crit[data-i="'+i+'"]');
   var methodEl=rv.querySelector('.nv-method[data-i="'+i+'"]');
   return{text:line,critical:critEl?critEl.checked:false,verificationMethod:methodEl?methodEl.value:'Резюме'};
  });
  btn.disabled=true;
  HR_SERVER.request('/api/vacancies',{method:'POST',body:{title:title,department:dept||null,requirements:reqs}})
   .then(function(created){
    // Запоминаем серверный id и перечитываем данные: иначе интерфейс продолжит
    // работать со старым списком и с чужим кодом вакансии.
    return HR_SERVER.loadAll().then(function(data){
     var code=HR_SERVER.SERVER.codeByVacancyId[created.id]||null;
     HR_SERVER.rememberSelection({vacancyId:created.id,vacancyCode:code});
     HR_SERVER.install(data);
     return {created:created,code:code};
    });
   })
   .then(function(bundle){
    btn.disabled=false;
    document.getElementById('new-vac-title').value='';
    document.getElementById('new-vac-reqs').value='';
    if(document.getElementById('new-vac-dept'))document.getElementById('new-vac-dept').value='';
    rv.innerHTML='';
    document.getElementById('new-vac-hint').hidden=true;
    document.getElementById('new-vac-apply').hidden=true;
    NV_LINES=[];
    var select=document.getElementById('vacancy-select');
    if(select&&bundle.code)select.value=bundle.code;
    updateVacancyUI();
    showView('ranking');
    toast('Вакансия «'+title+'» сохранена. Кандидаты из «Загрузить резюме» будут оцениваться по ней.','success');
   })
   .catch(function(error){
    btn.disabled=false;
    toast('Не удалось сохранить вакансию: '+error.message,'error');
   });
 });

 // вкладки: кандидат
 document.getElementById('cand-tab-pool').addEventListener('click',function(){openCandidateTab('pool');});
 document.getElementById('cand-tab-upload').addEventListener('click',function(){openCandidateTab('upload');});

 // вакансия из списка
 document.getElementById('vacancy-select').addEventListener('change',function(){
  CURR_VAC=this.value;
  HR_SERVER.rememberSelection({vacancyCode:this.value});
  if(CURR_DEMO){CURR_DEMO=null;}
  updateVacancyUI();
  // Пользователь сменил вакансию — показываем рейтинг именно по ней,
  // чтобы не оставаться на карточке кандидата от прошлой вакансии.
  showView('ranking');
 });

 var sbEl=document.getElementById('sidebar');
 function tS(){sbEl.classList.toggle('is-closed');SB=!sbEl.classList.contains('is-closed');}
 function oS(){sbEl.classList.remove('is-closed');SB=true;}
 function cS(){sbEl.classList.add('is-closed');SB=false;}
 // Панель видна при старте: без неё недоступны выбор этапа, оценка, решение и
 // экспорт. Раньше состояние расходилось — флаг SB был false, а класс is-closed
 // не выставлен, поэтому кнопка панели закрывала уже закрытую панель, и открыть
 // её было нечем.
 if(window.innerWidth<=860)cS();else oS();
 document.getElementById('sidebar-toggle').addEventListener('click',function(){
  // Ориентируемся на фактическое состояние панели, а не на флаг: флаг мог
  // разойтись с разметкой, и тогда кнопка панели делала обратное —
  // закрывала панель вместо того, чтобы её показать.
  if(!sbEl.classList.contains('is-closed')){cS();return;}
  oS();
  // Список кандидатов и краткая информация должны соответствовать тому, кто
  // сейчас открыт: иначе на рабочем месте виден прежний человек.
  fillSelect();
 });
 document.getElementById('sidebar-close').addEventListener('click',cS);

 // --- Изменение ширины панели мышкой -------------------------------------
 //
 // Раньше ручка лежала наполовину за краем панели, а её ширина была 10px:
 // попасть по ней мышью почти невозможно, и ширина не менялась. Теперь ручка
 // лежит внутри правого края (16px), ширина сохраняется между сессиями, а
 // двойной клик возвращает исходную.
 var SIDEBAR_DEFAULT_WIDTH=390;
 var SIDEBAR_MIN_WIDTH=360;
 var SIDEBAR_MAX_SHARE=0.75;
 var rz=document.getElementById('sidebar-resizer');
 var rs=false;

 /** Пределы ширины: панель не должна занимать весь экран и не должна исчезнуть. */
 function sidebarWidthLimits(){
  return {min:SIDEBAR_MIN_WIDTH,max:Math.max(SIDEBAR_MIN_WIDTH,Math.round(window.innerWidth*SIDEBAR_MAX_SHARE))};
 }

 /** Применяет ширину панели и запоминает её в браузере. */
 function applySidebarWidth(width,save){
  var limits=sidebarWidthLimits();
  var value=Math.max(limits.min,Math.min(limits.max,Math.round(width)));
  document.documentElement.style.setProperty('--sidebar-width',value+'px');
  if(save){try{localStorage.setItem('hr-ai:sidebar-width',String(value));}catch(e){/* приватный режим */}}
  return value;
 }

 /** Восстанавливает ширину, выбранную пользователем ранее. */
 function restoreSidebarWidth(){
  var stored=null;
  try{stored=parseInt(localStorage.getItem('hr-ai:sidebar-width')||'','10');}catch(e){/* приватный режим */}
  applySidebarWidth(Number.isFinite(stored)&&stored>0?stored:SIDEBAR_DEFAULT_WIDTH,false);
 }

 if(rz){
  rz.addEventListener('mousedown',function(e){
   rs=true;
   rz.classList.add('is-dragging');
   document.body.classList.add('is-resizing');
   e.preventDefault();
  });
  // Двойной клик возвращает исходную ширину: если пользователь увлёкся
  // растягиванием, должен быть простой способ вернуться к привычному виду.
  rz.addEventListener('dblclick',function(e){
   e.preventDefault();
   applySidebarWidth(SIDEBAR_DEFAULT_WIDTH,true);
  });
 }
 document.addEventListener('mousemove',function(e){
  if(!rs)return;
  // Считаем от левого края панели: так ширина не «прыгает», если панель
  // прокручена или страница смещена.
  var left=sbEl.getBoundingClientRect().left;
  applySidebarWidth(e.clientX-left,true);
 });
 document.addEventListener('mouseup',function(){
  if(!rs)return;
  rs=false;
  rz.classList.remove('is-dragging');
  document.body.classList.remove('is-resizing');
 });
 // Клавиатура: панель можно сузить и расширить стрелками. Без этого изменение
 // ширины доступно только мышью.
 if(rz){
  rz.tabIndex=0;
  rz.setAttribute('role','separator');
  rz.setAttribute('aria-orientation','vertical');
  rz.setAttribute('aria-label','Изменить ширину панели: стрелки влево и вправо, двойной клик — вернуть исходную');
  rz.addEventListener('keydown',function(e){
   var step=e.shiftKey?40:16;
   var current=parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width'))||SIDEBAR_DEFAULT_WIDTH;
   if(e.key==='ArrowLeft'){applySidebarWidth(current-step,true);e.preventDefault();}
   else if(e.key==='ArrowRight'){applySidebarWidth(current+step,true);e.preventDefault();}
   else if(e.key==='Home'){applySidebarWidth(SIDEBAR_DEFAULT_WIDTH,true);e.preventDefault();}
  });
 }
 restoreSidebarWidth();

 document.getElementById('back-to-ranking').addEventListener('click',function(){showView('ranking');renderRanking();});
 document.getElementById('change-vac-btn').addEventListener('click',function(){showView('pick');});
 document.getElementById('masthead-logo').addEventListener('click',function(){showView('pick');});

 document.getElementById('candidate-select').addEventListener('change',function(){updatePreview(parseInt(this.value));});

 document.getElementById('load-btn').addEventListener('click',function(){
  var id=parseInt(document.getElementById('candidate-select').value);
  var c=allCandidates().filter(function(x){return x.id===id;})[0];
  if(!c){toast('Кандидат не найден — обновите список','warn');return;}
  loadCandidateIntoWorkspace(c);
 });

 // загрузка резюме файлом/текстом
 var dz=document.getElementById('upload-dropzone'),fi=document.getElementById('upload-file-input');
 dz.addEventListener('click',function(){fi.click();});
 // Клавиатура: зона помечена как кнопка, значит Enter и Space обязаны работать
 // так же, как клик мышью — иначе основной вход в систему недоступен без мыши.
 dz.addEventListener('keydown',function(e){
  if(e.key==='Enter'||e.key===' '||e.key==='Spacebar'){
   e.preventDefault();
   fi.click();
  }
 });
 dz.addEventListener('dragover',function(e){e.preventDefault();dz.classList.add('is-drag');});
 dz.addEventListener('dragleave',function(){dz.classList.remove('is-drag');});
 dz.addEventListener('drop',function(e){
  e.preventDefault();dz.classList.remove('is-drag');
  if(e.dataTransfer.files&&e.dataTransfer.files[0])readResumeFile(e.dataTransfer.files[0]);
 });
 fi.addEventListener('change',function(){if(this.files&&this.files[0])readResumeFile(this.files[0]);});
 /**
  * Выбор файла резюме.
  *
  * PDF не разбирается в браузере: файл сохраняется и уходит на сервер, где его
  * читает собственный парсер (текстовый слой, таблицы, секции). Текстовые файлы
  * дополнительно подставляются в поле ввода — удобно поправить перед отправкой.
  */
 function readResumeFile(file){
  var fn=document.getElementById('upload-filename');
  PENDING_RESUME_FILE=file;
  fn.hidden=false;
  fn.textContent='📎 '+file.name+' · '+Math.max(1,Math.round(file.size/1024))+' КБ';
  if(/\.(txt|md)$/i.test(file.name)){
   var reader=new FileReader();
   reader.onload=function(e){document.getElementById('upload-resume').value=e.target.result;};
   reader.readAsText(file,'utf-8');
  }else if(/\.pdf$/i.test(file.name)){
   document.getElementById('upload-resume').value='';
   toast('PDF будет разобран на сервере: собственный парсер извлечёт текст и профиль','success');
  }else{
   toast('Поддерживаются PDF и текстовые файлы','warn');
   PENDING_RESUME_FILE=null;
   fn.hidden=true;
  }
 }
 /** Соответствие серверной вакансии текущему коду интерфейса. */
 function currentVacancyServerId(){
  var v=activeVacancy();
  return v&&v.id?v.id:null;
 }

 /**
  * Загрузка нового кандидата: текст резюме и ФИО сохраняются на сервере
  * (POST /api/resumes/upload). Сервер извлекает структуру, считает соответствие
  * по всем вакансиям и пишет проверку естественности текста — после ответа
  * интерфейс перечитывает данные, поэтому расчёты приходят из единственного
  * источника истины, а не считаются повторно в браузере.
  */
 /**
  * Загрузка резюме: файл уходит на сервер как есть.
  *
  * Дальше работает серверный конвейер: собственный парсер извлекает текст и
  * профиль (ФИО, стаж, образование, навыки, контакты), при включённом флаге
  * профиль уточняется модулем ИИ, после чего пересчитывается соответствие по
  * всем вакансиям. Интерфейс перечитывает данные и показывает результат.
  */
 document.getElementById('upload-btn').addEventListener('click',function(){
  var btn=this;
  var name=(document.getElementById('upload-name').value||'').trim();
  var resume=(document.getElementById('upload-resume').value||'').trim();
  var source=document.getElementById('upload-source').value||'other';
  var enrich=document.getElementById('upload-enrich').checked;
  if(!name){toast('Укажите ФИО кандидата','warn');return;}
  if(!PENDING_RESUME_FILE&&!resume){toast('Загрузите файл или вставьте текст резюме','warn');return;}
  btn.disabled=true;

  var form=new FormData();
  if(PENDING_RESUME_FILE){
   form.append('file',PENDING_RESUME_FILE,PENDING_RESUME_FILE.name);
  }else{
   form.append('file',new Blob([resume],{type:'text/plain'}),'resume.txt');
  }
  form.append('fullName',name);
  form.append('sourceChannel',source);
  form.append('enrich',enrich?'true':'false');
  if(!PENDING_RESUME_FILE)form.append('resumeText',resume);

  HR_SERVER.request('/api/resumes/upload',{method:'POST',body:form})
   .then(function(uploaded){
    document.getElementById('upload-name').value='';
    document.getElementById('upload-resume').value='';
    document.getElementById('upload-source').value='';
    document.getElementById('upload-filename').hidden=true;
    fi.value='';PENDING_RESUME_FILE=null;

    if(uploaded.queued){
     // Разбор идёт фоном: показываем прогресс и не блокируем интерфейс.
     toast('Резюме принято — разбор идёт в фоне','success');
     return waitForJob(uploaded.jobId,{candidateName:name,candidateId:uploaded.candidate.id,jobId:uploaded.jobId});
    }

    // Синхронный путь (используется при sync=true).
    LAST_ENRICHMENT=uploaded.enrichment||null;
    return HR_SERVER.loadAll().then(function(data){
     HR_SERVER.install(data);
     fillSelect();
     renderReqs();
     var created=DB.filter(function(c){return c.name===name;})[0];
     var info=uploaded.resume||{};
     toast('Резюме разобрано: стр.'+info.pageCount+', версия парсера '+info.parserVersion,'success');
     if(info.ocrNeeded)toast('⚠️ Похоже на скан без текстового слоя: данные неполные','warn');
     if(created){loadCandidateIntoWorkspace(created);renderEnrichment(uploaded.enrichment);runServerAnalysis({candidateId:created.serverId});}
    });
   })
   .catch(function(error){toast('Не удалось обработать резюме: '+error.message,'error');})
   .then(function(){btn.disabled=false;});
 });

 /**
  * Ожидание фоновой задачи разбора.
  *
  * Опрашиваем статус раз в 700 мс: сервер хранит шаг и процент, поэтому
  * пользователь видит «извлекаем текст» → «уточняем профиль через ИИ» →
  * «считаем соответствие». При ошибке показываем её и кнопку повтора.
  */
 function waitForJob(jobId,context){
  var box=document.getElementById('upload-progress');
  var stage=document.getElementById('upload-progress-stage');
  var percent=document.getElementById('upload-progress-percent');
  var bar=document.getElementById('upload-progress-bar');
  var hint=document.getElementById('upload-progress-hint');
  var retry=document.getElementById('upload-retry');
  if(box)box.hidden=false;
  if(retry)retry.hidden=true;
  var attempts=0;
  var MAX_POLLS=200;

  function show(job){
   // Обращения защищены: без панели прогресса разбор всё равно должен доводиться
   // до конца и открывать карточку кандидата.
   if(stage)stage.textContent=job.stage||'обработка';
   if(percent)percent.textContent=(job.progress||0)+'%';
   if(bar){
    bar.style.width=Math.max(2,job.progress||0)+'%';
    bar.style.background=job.status==='failed'?'var(--red)':job.status==='done'?'var(--ok)':'var(--red)';
   }
  }

  function finish(job){
   return HR_SERVER.loadAll().then(function(data){
    HR_SERVER.install(data);
    fillSelect();
    renderReqs();
    var created=DB.filter(function(c){return c.serverId===context.candidateId;})[0];
    if(created){
     loadCandidateIntoWorkspace(created);
     // Сервер уже разобрал резюме — сразу показываем разбор по текущей вакансии.
     runServerAnalysis({candidateId:created.serverId});
    }
    // Результат LLM приходит в самой задаче: показываем его тем же блоком,
    // что и при синхронном разборе.
    var enrichment=job&&job.result?job.result.enrichment:null;
    LAST_ENRICHMENT=enrichment||null;
    renderEnrichment(enrichment);
    return created;
   });
  }

  return new Promise(function(resolve,reject){
   function poll(){
    attempts+=1;
    HR_SERVER.request('/api/jobs/'+jobId).then(function(job){
     show(job);
     if(job.status==='done'){
      if(box)box.hidden=true;
      toast('Резюме разобрано: «'+context.candidateName+'»','success');
      finish(job).then(resolve).catch(resolve);
      return;
     }
     if(job.status==='failed'){
      if(hint){hint.textContent='Ошибка: '+(job.error||'неизвестная');hint.style.color='var(--red-ink)';}
      if(retry)retry.hidden=false;
      retry.onclick=function(){
       retry.disabled=true;
       HR_SERVER.request('/api/jobs/'+jobId+'/retry',{method:'POST'})
        .then(function(){if(hint){hint.textContent='Задача возвращена в очередь…';hint.style.color='';}if(retry)retry.hidden=true;attempts=0;setTimeout(poll,500);})
        .catch(function(error){toast('Не удалось повторить: '+error.message,'error');retry.disabled=false;});
      };
      resolve(null);
      return;
     }
     if(attempts>MAX_POLLS){
      if(hint){hint.textContent='Разбор идёт дольше обычного — проверьте журнал задач.';hint.style.color='var(--amber)';}
      resolve(null);
      return;
     }
     setTimeout(poll,700);
    }).catch(function(error){
     // Сетевой сбой опроса не должен «зависать» интерфейсом навсегда.
     if(attempts>10){reject(error);return;}
     setTimeout(poll,1000);
    });
   }
   poll();
  });
 }

 /**
  * Вывод результата модуля ИИ: что уточнено, что вернула модель, сколько заняло.
  *
  * Блок честно помечает ответ провайдера-заглушки: при LLM_PROVIDER=mock это
  * детерминированный ответ эвристики, а не вывод языковой модели.
  */
 function renderEnrichment(enrichment){
  var card=document.getElementById('main-llm-card');
  var out=document.getElementById('main-llm-output');
  if(!card||!out)return;
  if(!enrichment){
   card.hidden=false;
   out.innerHTML='<div class="input-hint">Профиль ИИ не уточнял (флаг снят). Разбор выполнен только парсером сервера.</div>'
    +'<button class="button button--ghost button--sm" id="enrich-btn" style="margin-top:.5rem">🤖 Уточнить профиль через ИИ</button>';
   wireEnrichButton();
   return;
  }
  var llm=enrichment.llm;
  card.hidden=false;
  var stubBadge=llm.stub?'<span class="ai-badge ai-badge--mixed">провайдер-заглушка (mock)</span>':'<span class="ai-badge ai-badge--human">'+escapeHtml(llm.provider)+'</span>';
  var fields=(enrichment.improvedFields||[]);
  var html='<div style="margin-bottom:.5rem;">'+stubBadge+' <span style="font-size:.75rem;color:var(--steel-500)">модель '+escapeHtml(llm.model)+' · '+llm.latencyMs+' мс'
   +(llm.usage&&llm.usage.promptTokens!=null?' · токены '+llm.usage.promptTokens+'/'+(llm.usage.completionTokens||0):'')
   +' · шаблон '+escapeHtml(llm.promptTemplateCode)+' v'+llm.promptTemplateVersion+'</span></div>';
  html+='<div style="font-size:.75rem;font-weight:500;margin-bottom:.25rem;">Что уточнила модель:</div>';
  html+=fields.length
   ?'<div class="tag-group">'+fields.map(function(f){return'<span class="tg tg--edu">'+escapeHtml(f)+'</span>';}).join('')+'</div>'
   :'<div class="input-hint">Новых данных модель не добавила — профиль парсера уже полный.</div>';
  var e=enrichment.enriched||{};
  html+='<div style="font-size:.75rem;font-weight:500;margin:.5rem 0 .25rem;">Профиль после уточнения:</div><div class="tag-group">'
   +'<span class="tg">ФИО: '+escapeHtml(e.fullName||'—')+'</span>'
   +'<span class="tg">стаж: '+(e.experienceYears!=null?e.experienceYears+' лет':'—')+'</span>'
   +'<span class="tg">образование: '+escapeHtml(e.educationLevel||e.education||'—')+'</span>'
   +((e.companies||[]).length?'<span class="tg">компании: '+escapeHtml(e.companies.join(', '))+'</span>':'')
   +((e.cities||[]).length?'<span class="tg">города: '+escapeHtml(e.cities.join(', '))+'</span>':'')
   +'</div>';
  if((e.skills||[]).length||(e.tools||[]).length){
   html+='<div style="font-size:.75rem;font-weight:500;margin:.5rem 0 .25rem;">Навыки и инструменты:</div><div class="tag-group">'
    +(e.skills||[]).map(function(x){return'<span class="tg tg--hard">'+escapeHtml(x)+'</span>';}).join('')
    +(e.tools||[]).map(function(x){return'<span class="tg">'+escapeHtml(x)+'</span>';}).join('')+'</div>';
  }
  html+='<details style="margin-top:.5rem;"><summary class="input-hint" style="cursor:pointer">Показать ответ модели (JSON)</summary><pre class="resume-text" style="max-height:12rem;overflow:auto;font-size:.7rem;margin-top:.35rem">'+escapeHtml(llm.raw)+'</pre></details>';
  if((enrichment.warnings||[]).length){
   html+='<div class="input-hint" style="color:var(--amber);margin-top:.4rem">⚠️ '+enrichment.warnings.map(function(w){return escapeHtml(w);}).join('<br>⚠️ ')+'</div>';
  }
  html+='<button class="button button--ghost button--sm" id="enrich-btn" style="margin-top:.5rem">↻ Прогнать ИИ повторно</button>';
  out.innerHTML=html;
  wireEnrichButton();
 }

 /**
  * Кнопка ручного решения по требованию.
  * Активное состояние подсвечивается, поэтому видно текущий выбор.
  */
 function reviewButton(requirementId,state,label,review){
  var active=review&&review.state===state;
  return '<button class="button '+(active?'button--active':'button--ghost')+' button--sm" data-review-state="'+state+'" data-review-req="'+escapeHtml(requirementId)+'">'+label+'</button>';
 }

 /**
  * Сохранение ручного решения HR по требованию.
  *
  * `state === null` — снять решение. После ответа сервера перечитываем карточку:
  * балл, предупреждения и источники решений должны быть согласованы.
  */
 function saveReview(requirementId,state){
  if(!CURR_DEMO||!CURR_DEMO.serverId){toast('Сначала загрузите кандидата','warn');return;}
  var vacancyId=currentVacancyServerId();
  if(!vacancyId){toast('Нет связи с сервером','error');return;}
  var url='/api/candidates/'+CURR_DEMO.serverId+'/vacancies/'+vacancyId+'/requirements/'+requirementId;
  var commentBox=document.querySelector('[data-review-comment="'+requirementId+'"]');
  var comment=commentBox?commentBox.value.trim():'';
  // Запоминаем, к кому относится ответ: пользователь может открыть другого
  // кандидата, пока запрос в полёте, и тогда результат нельзя применять к нему.
  var targetCandidateId=CURR_DEMO.serverId;
  var targetVacancyId=vacancyId;
  HR_SERVER.request(url,{method:'PUT',body:{state:state,comment:comment||null}})
   .then(function(result){
    if(!CURR_DEMO||CURR_DEMO.serverId!==targetCandidateId||currentVacancyServerId()!==targetVacancyId){
     toast('Решение сохранено, но вы уже открыли другого кандидата','warn');
     return;
    }
    var d=CURR_DEMO;
    d.serverReviews={};
    (result.reviews||[]).forEach(function(r){d.serverReviews[r.requirementId]=r;});
    // Пересобираем карточку анализа с новыми данными.
    // Передаём счёт целиком, а не три поля: в нём есть разложение по стадиям, и
    // при обрезке карточка теряла показ вклада семантики и решений.
    applyServerAnalysis({
     score:result.score,
     reviews:result.reviews,
     textCheck:d.ai?{percent:d.ai.percent,verdict:d.ai.verdict,fragments:d.ai.frags}:null
    });
    toast(state===null?'Решение снято — требование оценивает система':'Решение HR сохранено: '+state,'success');
   })
   .catch(function(error){toast('Не удалось сохранить решение: '+error.message,'error');});
 }

 // Делегирование: кнопки решений пересоздаются при каждой перерисовке.
 document.addEventListener('click',function(event){
  var target=event.target;
  if(!target||!target.getAttribute)return;
  var state=target.getAttribute('data-review-state');
  var req=target.getAttribute('data-review-req');
  var clear=target.getAttribute('data-review-clear');
  if(state&&req){saveReview(req,state);return;}
  if(clear){saveReview(clear,null);return;}
 });

 /** Повторный прогон ИИ для открытого кандидата. */
 function wireEnrichButton(){
  var btn=document.getElementById('enrich-btn');
  if(!btn)return;
  btn.addEventListener('click',function(){
   if(!CURR_DEMO||!CURR_DEMO.serverId){toast('Сначала загрузите кандидата','warn');return;}
   var self=this;self.disabled=true;
   HR_SERVER.request('/api/resumes/enrich',{method:'POST',body:{candidateId:CURR_DEMO.serverId}})
    .then(function(enrichment){
     self.disabled=false;
     LAST_ENRICHMENT=enrichment;
     renderEnrichment(enrichment);
     toast('Профиль уточнён: '+(enrichment.improvedFields.length?enrichment.improvedFields.join(', '):'новых полей нет'),'success');
     return HR_SERVER.loadAll().then(function(data){
      HR_SERVER.install(data);
      renderReqs();
      var refreshed=DB.filter(function(c){return c.serverId===CURR_DEMO.serverId;})[0];
      if(refreshed)loadCandidateIntoWorkspace(refreshed);
     });
    })
    .catch(function(error){self.disabled=false;toast('ИИ не смог уточнить профиль: '+error.message,'error');});
  });
 }

 /**
  * Шаг «Анализ резюме»: пересчёт соответствия на сервере.
  *
  * Сервер — источник истины: он разбирает текст, сопоставляет требования
  * (словари, синонимы, доменные группы, отрицания) и сохраняет снимок матча.
  * Интерфейс получает готовый результат: какие требования закрыты, какими
  * цитатами, и какова взвешенная оценка соответствия.
  */
 function applyServerAnalysis(view){
  var d=CURR_DEMO;
  if(!d||!view)return;
  var evaluations=view.score.evaluations||[];
  var serverIdx=[];
  var reqTexts=getReqTexts();
  evaluations.forEach(function(e,i){if(e.covered)serverIdx.push(i);});
  d.matchIdx[CURR_VAC]=serverIdx;
  // Снимок-детализация для шага «Проверка текста» и протокола решения.
  d.serverEvaluations=evaluations;
  d.serverSystemScore=view.score.systemScore;
  d.serverMissingCritical=view.score.missingCritical||[];
  if(view.textCheck)d.ai=HR_SERVER.textCheckToAi(view.textCheck);

  var po=document.getElementById('main-parse-output'),mc=document.getElementById('main-parse-card');
  mc.hidden=false;
  d.serverReviews={};
  (view.reviews||[]).forEach(function(r){d.serverReviews[r.requirementId]=r;});
  var html='';
  evaluations.forEach(function(e){
   var cls=e.covered?'chain-item__dot--green':'chain-item__dot--red';
   var review=e.review;
   var sourceBadge=e.source==='hr'
    ? '<span class="tg" style="background:var(--amber-wash);border-color:var(--amber)">решение HR</span>'
    : e.source==='semantic'
     ? '<span class="tg" style="background:var(--steel-050);border-color:var(--steel-300)">🤖 модель</span>'
     : '<span class="tg">правила</span>';
   var disagree=(e.source==='hr'&&e.systemCovered!==e.covered)
    ? '<div style="font-size:.7rem;color:var(--amber)">⚠️ HR не согласен с системой (система: '+(e.systemCovered?'подтверждено':'не подтверждено')+')</div>'
    : '';
   const state=e.covered?'Подтверждено':review?.state==='mismatch'?'Не соответствует':review?.state==='needs_check'?'Требует проверки':e.evidence?'Не подтверждено':'Нет подтверждения в тексте';
   html+='<div class="chain-item" data-criterion data-critical="'+!!e.requirement.critical+'" data-open="'+!e.covered+'"><span class="chain-item__dot '+cls+'"></span><div style="flex:1;">'
    +'<div class="criterion-state">'+state+'</div>'
    +'<div><b>'+escapeHtml(e.requirement.text)+'</b>'+(e.requirement.critical?' <span class="tg tg--hard">критично</span>':'')+' '+sourceBadge+'</div>'
    +'<div style="font-size:.7rem;color:var(--steel-500)">метод: '+escapeHtml(Assessment.method(e.method))+' · оценка уверенности метода '+Math.round((e.confidence||0)*100)+'%</div>'
    +(e.evidence?'<div style="font-size:.7rem;color:var(--steel-500)">Основание: '+escapeHtml(e.evidence)+'</div>':'')
    +disagree
    +(review&&review.comment?'<div style="font-size:.7rem;color:var(--graphite-900)">💬 '+escapeHtml(review.comment)+'</div>':'')
    +'<div style="margin-top:.3rem;display:flex;gap:.3rem;flex-wrap:wrap" data-review-group="'+escapeHtml(e.requirement.id)+'">'
      +reviewButton(e.requirement.id,'confirmed','✅ Подтверждено',review)
      +reviewButton(e.requirement.id,'needs_check','❓ Требует проверки',review)
      +reviewButton(e.requirement.id,'mismatch','⛔ Не соответствует',review)
      +(review?'<button class="button button--ghost button--sm" data-review-clear="'+escapeHtml(e.requirement.id)+'">↺ Автооценка</button>':'')
    +'</div>'
    +'<div class="input-hint" data-review-comment-box="'+escapeHtml(e.requirement.id)+'" '+(review?'':'hidden')+'>'
      +'<input type="text" data-review-comment="'+escapeHtml(e.requirement.id)+'" placeholder="Комментарий к решению (что проверили, где видели документ)" value="'+escapeHtml(review&&review.comment?review.comment:'')+'" style="font-size:.75rem;padding:.3rem .4rem">'
    +'</div>'
    +'</div></div>';
  });
  html+='<div class="input-hint" style="margin-top:.35rem">Решения HR перекрывают вывод системы и сразу пересчитывают соответствие. Все правки попадают в журнал аудита.</div>';
  po.innerHTML=html;
  Assessment.display(view.score);
  d.serverScores ||= {};
  d.serverScores[CURR_VAC]=view.score.systemScore;
  HR_SERVER.SERVER.rankingDetail=null;
  document.getElementById('match-slider-side').value=view.score.systemScore;
  document.getElementById('match-val-side').textContent=view.score.systemScore+'%';
  document.getElementById('match-bar-side').style.width=Math.max(0,Math.min(100,view.score.systemScore))+'%';
  document.getElementById('match-bar-side').style.background=pctColor(view.score.systemScore);
  renderCardDecomposition(view.score);
  document.getElementById('match-val-side-pct').textContent=view.score.systemScore;
  calc();
  document.getElementById('b3').classList.add('is-done');
 }

 /**
  * История решений по кандидату.
  *
  * Показываем все решения по всем вакансиям: важно видеть не только текущий
  * вердикт, но и то, что решение менялось, кем и с каким обоснованием —
  * решение в системе неизменяемо, и спорную ситуацию надо чем-то разбирать.
  */
 function loadDecisionHistory(candidateId){
  var box=document.getElementById('candidate-history');
  var body=document.getElementById('candidate-history-body');
  if(!box||!body)return;
  box.hidden=false;
  body.innerHTML='<div class="input-hint">Загрузка…</div>';
  HR_SERVER.request('/api/candidates/'+candidateId+'/decisions')
   .then(function(data){
    if(CURR_DEMO?.serverId!==candidateId)return;
    var items=data.items||[];
    if(items.length===0){
     body.innerHTML='<div class="input-hint">Решений по этому кандидату пока нет.</div>';
     return;
    }
    var verdictLabel={approved:'Рекомендован',hold:'На паузе',rejected:'Отказ'};
    var stageLabel={screening:'📄 Отбор по резюме',final:'🎤 После собеседования'};
    body.innerHTML='<div class="rank-table-wrap"><table class="rank-table"><thead><tr>'
     +'<th>Дата</th><th>Этап</th><th>Вакансия</th><th>Решение</th><th>Баллы</th><th>Автор</th><th>Обоснование</th></tr></thead><tbody>'
     +items.map(function(item){
       var score='система '+Math.round(item.systemScore)
        +(item.stage==='final'?' · HR '+Math.round(item.hrScore):'')
        +(item.manualOverride?' · <b>ручное перекрытие</b>':'');
       var reason=[item.overrideReason,item.recruiterComment].filter(Boolean).join(' · ')||'—';
       // Разбор комментария показываем отдельной строкой: он объясняет, что
       // изменилось после встречи, и на балл при этом не влиял.
       var analysis=item.commentAnalysis;
       var analysisHtml='';
       if(analysis){
        var parts=[];
        if(analysis.confirmed&&analysis.confirmed.length)parts.push('<span style="color:var(--green-ink)">✅ подтверждено: '+analysis.confirmed.length+'</span>');
        if(analysis.refuted&&analysis.refuted.length)parts.push('<span style="color:var(--red-ink)">⛔ не подтвердилось: '+analysis.refuted.length+'</span>');
        if(analysis.risks&&analysis.risks.length)parts.push('<span style="color:var(--amber)">⚠️ рисков: '+analysis.risks.length+'</span>');
        if(analysis.contradictions&&analysis.contradictions.length)parts.push('<span style="color:var(--red-ink)">расхождений: '+analysis.contradictions.length+'</span>');
        if(parts.length)analysisHtml='<div class="rank-sub" style="margin-top:.15rem">🔍 '+parts.join(' · ')+'</div>';
       }
       return'<tr><td><span class="rank-sub">'+escapeHtml(new Date(item.createdAt).toLocaleString('ru-RU'))+'</span></td>'
        +'<td><span class="rank-sub">'+escapeHtml(stageLabel[item.stage]||'—')+'</span>'
          +(item.previousDecisionId?'<div class="rank-sub" style="color:var(--steel-500)">↳ после отбора</div>':'')+'</td>'
        +'<td>'+escapeHtml(item.vacancyTitle)+'</td>'
        +'<td><b>'+escapeHtml(verdictLabel[item.verdict]||item.verdict)+'</b> <span class="rank-sub">итог '+Math.round(item.finalScore)+'</span></td>'
        +'<td><span class="rank-sub">'+score+'</span></td>'
        +'<td><span class="rank-sub">'+escapeHtml(item.interviewedBy||item.decidedBy||'не указан')+'</span></td>'
        +'<td><span class="rank-sub">'+escapeHtml(reason)+'</span>'+analysisHtml+'</td></tr>';
     }).join('')
     +'</tbody></table></div>';
   })
   .catch(function(error){
    body.innerHTML='<div class="input-hint" style="color:var(--red-ink)">Не удалось загрузить историю: '+escapeHtml(error.message)+'</div>';
   });
 }

 /**
  * Запрашивает у сервера анализ пары кандидат×вакансия и отрисовывает его.
  *
  * Вынесено отдельно, потому что анализ нужен не только по кнопке: сразу после
  * загрузки резюме пользователь ожидает увидеть разбор — какие требования
  * закрыты, чем подтверждены и какие решения HR по ним уже есть. Без этого
  * карточка выглядела «пустой»: кнопок подтверждения требований не возникало,
  * пока не нажмёшь «Анализировать» вручную.
  */
 function runServerAnalysis(options){
  var opts=options||{};
  var candidateId=opts.candidateId||(CURR_DEMO&&CURR_DEMO.serverId);
  var vacancyId=opts.vacancyId||currentVacancyServerId();
  if(!candidateId||!vacancyId)return Promise.resolve(null);
  return HR_SERVER.request('/api/candidates/'+candidateId+'/vacancies/'+vacancyId)
   .then(function(view){
    // Отрисовываем только если пользователь всё ещё смотрит ЭТОГО кандидата
    // ПО ЭТОЙ вакансии: иначе разбор одной вакансии лёг бы в другую.
    if(CURR_DEMO&&CURR_DEMO.serverId===candidateId&&currentVacancyServerId()===vacancyId){
     applyServerAnalysis(view);
    }
    if(opts.toast)toast('Анализ выполнен на сервере','success');
    return view;
   })
   .catch(function(error){
    if(CURR_DEMO?.serverId===candidateId&&currentVacancyServerId()===vacancyId){
      document.getElementById('assessment-note').textContent='Ошибка расчёта. Нажмите «Пересчитать», чтобы повторить запрос.';
    }
    if(opts.toast)toast('Анализ не удался: '+error.message,'error');
    return null;
   });
 }

 /**
  * Семантический проход: модель уточняет требования, которые правила не закрыли.
  *
  * Итоговый балл считает движок, поэтому после прохода перечитываем карточку
  * целиком: балл, предупреждения и источники решений должны быть согласованы.
  */
 /**
  * Проверочные вопросы к интервью.
  *
  * Система честно говорит «резюме требование не подтверждает», но не говорит,
  * что с этим делать. Здесь получаем список: что спросить, на что смотреть в
  * ответе и какое доказательство принять. Вопросы формируются под способ
  * проверки требования и сохраняются, чтобы список не менялся до встречи.
  */
 document.getElementById('interview-btn').addEventListener('click',function(){
  if(!CURR_DEMO||!CURR_DEMO.serverId){toast('Сначала выберите кандидата','warn');return;}
  var vacancyId=currentVacancyServerId();
  if(!vacancyId){toast('Нет связи с сервером','error');return;}
  const target=CURR_DEMO;
  var btn=this,box=document.getElementById('interview-questions');
  btn.disabled=true;
  box.hidden=false;
  box.innerHTML='<div class="input-hint">Формируем вопросы по неподтверждённым требованиям…</div>';
  HR_SERVER.request('/api/candidates/'+CURR_DEMO.serverId+'/vacancies/'+vacancyId+'/interview-questions',{method:'POST',body:{}})
   .then(function(result){
    btn.disabled=false;
    if(CURR_DEMO!==target||currentVacancyServerId()!==vacancyId)return;
    if(result.error&&(!result.items||result.items.length===0)){
     box.innerHTML='<div class="input-hint" style="color:var(--amber)">⚠️ Вопросы сформировать не удалось: '+escapeHtml(result.error)+'</div>';
     return;
    }
    if(!result.items.length){
     box.innerHTML='<div class="input-hint">Все требования вакансии подтверждены резюме — вопросов для интервью нет.</div>';
     return;
    }
    box.innerHTML='<div class="card__title" style="font-size:.8125rem">🎤 Что спросить на интервью'
     +(result.cached?' <span class="rank-sub">(сохранённый список от '+escapeHtml(new Date(result.cachedAt).toLocaleDateString('ru-RU'))+')</span>':'')
     +'</div>'
     +result.items.map(function(item){
       return'<div class="chain-item" style="align-items:flex-start"><span class="chain-item__dot '+(item.critical?'chain-item__dot--red':'chain-item__dot--amber')+'"></span>'
        +'<div style="flex:1">'
        +'<div><b>'+escapeHtml(item.requirementText)+'</b>'+(item.critical?' <span class="tg tg--hard">критично</span>':'')+'</div>'
        +'<div class="rank-sub">способ проверки: '+escapeHtml(item.verificationMethod)+'</div>'
        +'<div style="margin-top:.25rem">'+escapeHtml(item.question)+'</div>'
        +(item.lookFor?'<div class="input-hint">На что смотреть: '+escapeHtml(item.lookFor)+'</div>':'')
        +(item.proof?'<div class="input-hint">Доказательство: '+escapeHtml(item.proof)+'</div>':'')
        +'</div></div>';
     }).join('')
     +'<div style="margin-top:.5rem;display:flex;gap:.4rem;flex-wrap:wrap">'
      +'<button class="button button--ghost button--sm" id="interview-copy">📋 Скопировать список</button>'
      +'<button class="button button--ghost button--sm" id="interview-regen">↻ Перегенерировать</button>'
      +'<button class="button button--ghost button--sm" id="interview-print">🖨️ Печать</button>'
     +'</div>'
     +'<div class="input-hint" style="margin-top:.35rem">'+(result.provider==='mock'?'⚠️ Провайдер-заглушка: формулировки шаблонные. С реальной моделью вопросы будут содержательнее.':'Модель: '+escapeHtml(result.model))+'</div>';

    var copy=document.getElementById('interview-copy');
    if(copy)copy.onclick=function(){
     var text=result.items.map(function(item,i){
      var line=(i+1)+'. '+item.requirementText+(item.critical?' (критично)':'');
      line+='\n   Вопрос: '+item.question;
      if(item.lookFor)line+='\n   Смотреть: '+item.lookFor;
      if(item.proof)line+='\n   Доказательство: '+item.proof;
      return line;
     }).join('\n\n');
     copyToClipboard(text,'Список вопросов скопирован');
    };
    var regen=document.getElementById('interview-regen');
    if(regen)regen.onclick=function(){
     box.innerHTML='<div class="input-hint">Перегенерируем…</div>';
     HR_SERVER.request('/api/candidates/'+CURR_DEMO.serverId+'/vacancies/'+vacancyId+'/interview-questions',{method:'POST',body:{regenerate:true}})
      .then(function(){document.getElementById('interview-btn').click();})
      .catch(function(error){toast('Не удалось перегенерировать: '+error.message,'error');});
    };
    var print=document.getElementById('interview-print');
    if(print)print.onclick=function(){
     var win=window.open('','_blank');
     if(!win){toast('Браузер заблокировал окно печати','warn');return;}
     win.document.write('<html><head><meta charset="utf-8"><title>Вопросы к интервью</title></head><body>'
      +'<h2>'+escapeHtml(CURR_DEMO.name)+' — вопросы к интервью</h2>'
      +result.items.map(function(item,i){
        return '<p><b>'+(i+1)+'. '+escapeHtml(item.requirementText)+'</b>'+(item.critical?' (критично)':'')
         +'<br>'+escapeHtml(item.question)
         +(item.lookFor?'<br><i>Смотреть: '+escapeHtml(item.lookFor)+'</i>':'')
         +(item.proof?'<br><i>Доказательство: '+escapeHtml(item.proof)+'</i>':'')+'</p>';
      }).join('')
      +'</body></html>');
     win.document.close();
     win.print();
    };
   })
   .catch(function(error){
    btn.disabled=false;
    box.innerHTML='<div class="input-hint" style="color:var(--red-ink)">Не удалось получить вопросы: '+escapeHtml(error.message)+'</div>';
   });
 });

 document.getElementById('semantic-btn').addEventListener('click',function(){
  if(!CURR_DEMO||!CURR_DEMO.serverId){toast('Сначала выберите кандидата','warn');return;}
  var vacancyId=currentVacancyServerId();
  if(!vacancyId){toast('Нет связи с сервером','error');return;}
  var btn=this,hint=document.getElementById('semantic-hint');
  btn.disabled=true;
  hint.hidden=false;hint.style.color='var(--steel-500)';
  hint.textContent='Модель анализирует требования, которые не подтверждены правилами…';
  HR_SERVER.request('/api/candidates/'+CURR_DEMO.serverId+'/vacancies/'+vacancyId+'/semantic-match',{method:'POST',body:{}})
   .then(function(result){
    btn.disabled=false;
    var report=result.report||{};
    if(report.error){
     hint.style.color='var(--amber)';
     // Сбой модели не блокирует работу: показываем причину и оставляем оценку правил.
     hint.textContent='⚠️ Модель недоступна ('+report.error+'). Оценка осталась по правилам.';
     toast('Семантический анализ не выполнен: '+report.error,'warn');
     return;
    }
    hint.style.color='var(--steel-500)';
    if(report.confirmed>0){
     var names=(report.findings||[]).filter(function(f){return f.covered;}).map(function(f){return f.evidence||'';});
     hint.textContent='Модель дополнительно подтвердила требований: '+report.confirmed
      +' · модель: '+report.model+' · '+report.latencyMs+' мс'
      +(names.length?' · цитаты: '+names.slice(0,2).map(function(x){return '«'+x.slice(0,60)+'»';}).join(' '):'');
    }else{
     hint.textContent='Модель не подтвердила дополнительных требований (проверено: '+report.requestedRequirements.length
      +') · модель: '+report.model+' · '+report.latencyMs+' мс';
    }
    // Перечитываем карточку: источник решений и балл приходят с сервера.
    runServerAnalysis({candidateId:CURR_DEMO.serverId,vacancyId:vacancyId});
    toast('Семантический анализ завершён: подтверждено моделью '+report.confirmed,'success');
   })
   .catch(function(error){
    btn.disabled=false;
    hint.hidden=false;hint.style.color='var(--red-ink)';
    hint.textContent='Не удалось выполнить анализ: '+error.message;
    toast('Семантический анализ не удался: '+error.message,'error');
   });
 });

 document.getElementById('parse-btn').addEventListener('click',function(){
  if(!CURR_DEMO){toast('Сначала загрузите кандидата','warn');return;}
  var vacancyId=currentVacancyServerId();
  if(!vacancyId||!CURR_DEMO.serverId){toast('Нет связи с сервером: обновите страницу','error');return;}
  var btn=this,sp=document.getElementById('parse-spinner'),st=document.getElementById('parse-status');
  btn.disabled=true;sp.hidden=false;st.hidden=true;
  runServerAnalysis({candidateId:CURR_DEMO.serverId,vacancyId:vacancyId,toast:true})
   .then(function(){
    sp.hidden=true;btn.disabled=false;st.hidden=false;
   });
 });

 /**
  * Шаг «Проверка текста»: запуск детектора типового/ИИ-подобного текста на
  * сервере (POST /api/candidates/:id/text-check). Результат сохраняется в БД и
  * попадает в протокол решения; на итоговый балл он по-прежнему не влияет.
  */
 document.getElementById('detect-btn').addEventListener('click',function(){
  if(!CURR_DEMO||!CURR_DEMO.serverId){toast('Сначала загрузите кандидата','warn');return;}
  var btn=this,sp=document.getElementById('detect-spinner'),st=document.getElementById('detect-status');
  btn.disabled=true;sp.hidden=false;st.hidden=true;
  HR_SERVER.request('/api/candidates/'+CURR_DEMO.serverId+'/text-check',{method:'POST'})
   .then(function(check){
    sp.hidden=true;btn.disabled=false;st.hidden=false;
    var ai=HR_SERVER.textCheckToAi(check);
    CURR_DEMO.ai=ai;
    var dout=document.getElementById('main-detect-output'),dc=document.getElementById('main-detect-card');
    dc.hidden=false;
    var cls=ai.verdict==='ai-generated'?'ai':ai.verdict==='mixed'?'mixed':'human';
    var lbl=ai.verdict==='ai-generated'?'Высокая типовость текста':ai.verdict==='mixed'?'Частично типовой текст':'Естественный текст';
    dout.innerHTML='<div style="margin-bottom:.5rem;"><span class="ai-badge ai-badge--'+cls+'">'+lbl+'</span> Уверенность: <strong>'+ai.percent+'%</strong></div><div class="input-hint" style="margin-bottom:.4rem;">Справочный сигнал для HR — не влияет на итоговый балл автоматически. Движок: <code>'+escapeHtml(check.engine)+'</code></div>';
    if(ai.frags&&ai.frags.length){dout.innerHTML+='<div style="font-size:.75rem;font-weight:500;margin-bottom:.25rem;">🔍 Отмеченные фрагменты:</div>'+ai.frags.map(function(f){return'<div style="padding:.35rem .5rem;margin-bottom:.2rem;background:var(--red-wash);border-left:2px solid var(--red);font-size:.8125rem;border-radius:2px;"><i>«'+escapeHtml(f.text)+'»</i><div style="font-size:.65rem;color:var(--steel-500);margin-top:.1rem">'+escapeHtml(f.reason)+'</div></div>';}).join('');}
    document.getElementById('b4').classList.add('is-done');
    if(ai.verdict==='ai-generated')toast('⚠️ Текст резюме требует уточнения у кандидата','warn');
    else toast('Проверка выполнена: '+ai.percent+'%','success');
    calc();
   })
   .catch(function(error){
    sp.hidden=true;btn.disabled=false;
    toast('Проверка не удалась: '+error.message,'error');
   });
 });

 document.getElementById('wi-slider').addEventListener('input',function(){document.getElementById('wi-val').textContent=parseFloat(this.value).toFixed(2);document.getElementById('wi-label').textContent=parseFloat(this.value).toFixed(2);document.getElementById('wr-label').textContent=(1-parseFloat(this.value)).toFixed(2);calc();});
 document.getElementById('interview-slider').addEventListener('input',function(){
  // Значение ввёл человек — только теперь его можно записывать в решение.
  HR_SCORE_SET=true;
  // Подтверждение относится к конкретному значению: изменил оценку — подтверди снова.
  var confirmBox=document.getElementById('hr-score-confirm');
  if(confirmBox)confirmBox.checked=false;
  document.getElementById('interview-val').textContent=this.value;
  document.getElementById('interview-val-side').textContent=this.value;
  var hint=document.getElementById('interview-hint');
  if(hint)hint.hidden=true;
  calc();
 });
 document.getElementById('recruiter-comment').addEventListener('input',calc);
 document.getElementById('match-slider-side').addEventListener('input',function(){document.getElementById('match-val-side').textContent=this.value+'%';document.getElementById('match-val-side-pct').textContent=this.value;calc();});

 document.querySelectorAll('#hr-verdict-group .button').forEach(function(btn){
  btn.addEventListener('click',function(){
   var v=this.getAttribute('data-v');HR_VERDICT=v;
   document.querySelectorAll('#hr-verdict-group .button').forEach(function(b){b.classList.remove('button--active');});
   this.classList.add('button--active');
   document.getElementById('hr-status').textContent='Решение HR: '+{approved:'✅ Рекомендую',hold:'⏸️ На паузе',rejected:'❌ Отказать'}[v];
   if(document.getElementById('hr-override').checked)calc();
  });
 });
 document.getElementById('hr-override').addEventListener('change',function(){
  document.getElementById('override-reason').hidden=!this.checked;
  if(this.checked&&HR_VERDICT)calc();
 });

 /**
  * Фиксация решения: весь расчёт делает сервер.
  *
  * Клиент передаёт оценку HR, вес и (при необходимости) ручное перекрытие с
  * обоснованием. Сервер применяет формулу, пороги вакансии, собирает
  * расхождения, сохраняет неизменяемую запись решения и возвращает готовый
  * снимок — интерфейс только отображает его. Благодаря этому результат в UI и
  * в протоколе/аудите всегда совпадает.
  */
 document.getElementById('decide-btn').addEventListener('click',function(){
  if(!CURR_DEMO){toast('Загрузите кандидата','warn');return;}
  var vacancyId=currentVacancyServerId();
  if(!vacancyId||!CURR_DEMO.serverId){toast('Нет связи с сервером: обновите страницу','error');return;}

  // Первичный отбор идёт по резюме: человека ещё не видели, оценивать нечего.
  // Оценку HR и подтверждение требуем только на этапе итогового решения —
  // иначе система заставляла бы выдумывать оценку до собеседования.
  var isFinal=DECISION_STAGE==='final';
  if(isFinal&&!HR_SCORE_SET){
   // Без собственной оценки решение не фиксируем: иначе в протокол уйдёт вывод
   // системы, подписанный человеком, который его не проверял.
   toast('Укажите оценку HR: передвиньте ползунок «Оценка HR»','warn');
   var slider=document.getElementById('interview-slider');
   if(slider)slider.focus();
   return;
  }
  if(!HR_VERDICT){
   toast('Выберите решение: рекомендую, на паузе или отказать','warn');
   return;
  }
  if(isFinal){
   // Подтверждение проверяем последним: оно относится к уже введённой оценке,
   // поэтому сначала требуем саму оценку и вердикт, а не наоборот.
   var scoreConfirmed=document.getElementById('hr-score-confirm');
   if(!scoreConfirmed||!scoreConfirmed.checked){
    toast('Подтвердите, что оценка дана вами по итогам собеседования','warn');
    if(scoreConfirmed)scoreConfirmed.focus();
    return;
   }
  }
  // Комментарий — вход для итогового решения, и его смысл разбирает модель.
  // Предупреждаем, если разбор не сделан: иначе рекрутер может его не заметить.
  var commentText=(document.getElementById('recruiter-comment').value||'').trim();
  if(isFinal&&commentText.length>=10&&!COMMENT_ANALYSIS){
   toast('Комментарий не разобран: нажмите «Разобрать комментарий», чтобы решение опиралось на анализ','warn');
  }
  var overrideUsed=document.getElementById('hr-override').checked;
  if(overrideUsed&&!(document.getElementById('override-reason').value||'').trim()){
   toast('Укажите обоснование ручного решения','warn');return;
  }
  var btn=this;btn.disabled=true;
  var payload={
   candidateId:CURR_DEMO.serverId,
   vacancyId:vacancyId,
   // На этапе отбора оценка HR не даётся: передаём 0, чтобы не подставлять
   // машинное значение под видом человеческого.
   hrScore:isFinal?(parseInt(document.getElementById('interview-slider').value)||0):0,
   hrWeight:isFinal?parseFloat(document.getElementById('wi-slider').value):0,
   stage:DECISION_STAGE,
   recruiterComment:isFinal?(commentText||null):null,
   commentAnalysis:isFinal?(COMMENT_ANALYSIS||null):null,
   interviewedBy:isFinal?(AUTH.user?AUTH.user.fullName:null):null,
   hrVerdict:HR_VERDICT,
   manualOverride:overrideUsed,
   overrideReason:overrideUsed?(document.getElementById('override-reason').value||'').trim():null
  };
  HR_SERVER.request('/api/decisions',{method:'POST',body:payload})
   .then(function(result){
    btn.disabled=false;
    if(CURR_DEMO?.serverId!==payload.candidateId||currentVacancyServerId()!==payload.vacancyId){
     toast('Заключение сохранено для предыдущего резюме','success');return;
    }
    renderServerDecision(result);
    return HR_SERVER.loadAll().then(function(data){
     HR_SERVER.install(data);
     renderRanking();
    });
   })
   .catch(function(error){
    btn.disabled=false;
    toast('Не удалось зафиксировать решение: '+error.message,'error');
   });
 });

 /**
  * Отрисовка решения, рассчитанного сервером: вердикт, цепочка обоснования,
  * расхождения, альтернативные вакансии и адреса выгрузок.
  */
 function renderServerDecision(result){
  var decision=result.decision;
  var color=pctColor(decision.finalScore);
  var arcLength=2*Math.PI*52,offset=arcLength*(1-decision.finalScore/100);
  document.getElementById('progress-arc').setAttribute('stroke-dasharray',arcLength);
  document.getElementById('progress-arc').setAttribute('stroke-dashoffset',offset);
  document.getElementById('progress-arc').setAttribute('stroke',color);
  document.getElementById('chart-percent').textContent=decision.finalScore+'%';
  document.getElementById('verdict-score').textContent=decision.finalScore;
  document.getElementById('verdict-score').style.color=color;
  var verdictLabel=decision.verdict==='approved'?'РЕКОМЕНДОВАН':decision.verdict==='hold'?'НА ПАУЗЕ':'ОТКАЗ';
  document.getElementById('verdict-text').textContent=verdictLabel;
  document.getElementById('verdict-text').style.color=color;
  document.getElementById('verdict-sub').textContent=decision.manualOverride?'Балл установлен HR вручную':'Итоговый балл кандидата';
  SERVER_DECISION_ID=decision.id;

  document.getElementById('reasoning-list').innerHTML=decision.reasons.map(function(text,index){
   var isLast=index===decision.reasons.length-1;
   var dot='<span class="chain-item__dot'+(isLast?(decision.finalScore>=70?' chain-item__dot--green':decision.finalScore>=40?' chain-item__dot--amber':' chain-item__dot--red'):'')+'"></span>';
   return'<div class="chain-item">'+dot+escapeHtml(text)+'</div>';
  }).join('');

  renderHRScale({intTotal:decision.hrScore,match:decision.systemScore,ai:CURR_DEMO.ai||{percent:0}});

  document.getElementById('penalties-list').innerHTML=(decision.discrepancies&&decision.discrepancies.length)
   ?decision.discrepancies.map(function(d){
     return'<div class="pros-cons-list__item '+(d.severity==='info'?'':'pros-cons-list__item--con')+'"><div class="pros-cons-list__text">'+(d.severity==='critical'?'⛔':d.severity==='warning'?'⚠️':'ℹ️')+' '+escapeHtml(d.message)+'</div><div class="pros-cons-list__reason">'+escapeHtml(d.hint)+'</div></div>';
    }).join('')
   :'<div class="pros-cons-list__item"><div class="pros-cons-list__text">✓ Предупреждений нет</div></div>';

  var critReqs=getReqs();
  var critTotal=critReqs.filter(function(r){return r.crit;}).length;
  var covered=critTotal-(decision.missingCritical||[]).length;
  document.getElementById('factors-list').innerHTML=
   '<div class="factor-tile"><div class="factor-tile__icon">🧑‍💼</div><div class="factor-tile__value" style="color:var(--ok)">'+(decision.hrWeight*decision.hrScore).toFixed(1)+'</div><div class="factor-tile__label">HR</div><div class="factor-tile__weight">вес '+(decision.hrWeight*100).toFixed(0)+'%</div></div>'
   +'<div class="factor-tile"><div class="factor-tile__icon">🤖</div><div class="factor-tile__value" style="color:var(--amber)">'+(decision.systemWeight*decision.systemScore).toFixed(1)+'</div><div class="factor-tile__label">Система</div><div class="factor-tile__weight">вес '+(decision.systemWeight*100).toFixed(0)+'%</div></div>'
   +(critTotal?'<div class="factor-tile"><div class="factor-tile__icon">❗</div><div class="factor-tile__value" style="color:'+((decision.missingCritical||[]).length?'var(--red)':'var(--ok)')+'">'+covered+'/'+critTotal+'</div><div class="factor-tile__label">Критичные</div></div>':'')
   +'<div class="factor-tile" style="background:var(--graphite-900)"><div class="factor-tile__icon">🎯</div><div class="factor-tile__value" style="color:var(--paper)">'+decision.finalScore+'</div><div class="factor-tile__label" style="color:rgba(255,255,255,.7)">ИТОГО</div></div>';

  document.getElementById('pros-list').innerHTML='<div class="pros-cons-list__item"><div class="pros-cons-list__text">Протокол рассчитан сервером</div><div class="pros-cons-list__reason">Подробные плюсы и минусы — в выгрузке JSON/отчёта (кнопки ниже).</div></div>';
  document.getElementById('cons-list').innerHTML=(decision.missingCritical||[]).length
   ?decision.missingCritical.map(function(text){return'<div class="pros-cons-list__item pros-cons-list__item--con"><div class="pros-cons-list__text">❗ '+escapeHtml(text)+'</div><div class="pros-cons-list__reason">Критичное требование не подтверждено текстом резюме</div></div>';}).join('')
   :'<div class="pros-cons-list__item"><div class="pros-cons-list__text">Существенных недостатков по требованиям не выявлено</div></div>';

  var altHtml='';
  var prefs=(result.alternatives||[]).filter(function(a){return a.vacancyId!==currentVacancyServerId();}).slice(0,3);
  if(prefs.length){
   altHtml+='<div style="font-size:.75rem;font-weight:500;margin-bottom:.3rem;">🎯 Альтернативные вакансии (по расчёту сервера)</div>';
   altHtml+=prefs.map(function(a){
    return'<div class="alt-vacancy"><div class="alt-vacancy__match">'+Math.round(a.match)+'%</div><div class="alt-vacancy__info"><div class="alt-vacancy__title">'+escapeHtml(a.title)+'</div><div class="alt-vacancy__reason">'+escapeHtml(a.reason||'')+'</div></div></div>';
   }).join('');
  }else{
   altHtml+='<div style="font-size:.75rem;color:var(--steel-500)">Альтернативных вакансий с высоким соответствием не найдено</div>';
  }
  altHtml+='<div class="export-actions" style="margin-top:.6rem;">'
   +'<button class="button button--primary button--sm" id="export-json-server">📥 JSON (сервер)</button>'
   +'<button class="button button--primary button--sm" id="export-report-server">📄 Отчёт (сервер)</button>'
   +'<button class="button button--ghost button--sm" id="export-csv-server">Журнал решения</button></div>';
  document.getElementById('alt-vacancies-list').innerHTML=altHtml;

  document.getElementById('export-json-server').addEventListener('click',function(){downloadDecision(decision.id,'json');});
  document.getElementById('export-report-server').addEventListener('click',function(){downloadDecision(decision.id,'txt');});
  document.getElementById('export-csv-server').addEventListener('click',function(){
   HR_SERVER.request('/api/audit-log?entity=decision&entityId='+encodeURIComponent(decision.id)+'&limit=100')
    .then(function(log){
     var lines=(log.items||[]).map(function(entry){return entry.createdAt+' | '+entry.action+' | '+JSON.stringify(entry.payload);});
     saveFile('decision-'+decision.id.slice(0,8)+'-log.txt',lines.join('\r\n'));
    })
    .catch(function(error){toast('Журнал недоступен: '+error.message,'error');});
  });

  var diff=Math.abs(decision.hrScore-decision.systemScore);
  document.getElementById('live-contradiction').innerHTML=diff>40
   ?'<div class="flag-warn"><span>💡</span> Расхождение оценок: HR='+decision.hrScore+' vs система='+Math.round(decision.systemScore)+' (разница '+Math.round(diff)+').</div>'
   :'';
  showRes();
  document.getElementById('b5').classList.add('is-done');
  document.getElementById('saved-assessment').scrollIntoView({block:'start'});
  toast('Решение зафиксировано: '+verdictLabel,'success');
 }

 /** Скачивание протокола, сформированного сервером. */
 function downloadDecision(decisionId,format){
  HR_SERVER.request('/api/decisions/'+encodeURIComponent(decisionId)+'/export.'+format)
   .then(function(){})
   .catch(function(){});
  window.location.href='/api/decisions/'+encodeURIComponent(decisionId)+'/export.'+format;
 }

 document.getElementById('export-json-btn').addEventListener('click',function(){
  if(!SERVER_DECISION_ID){toast('Сначала сформируйте решение','warn');return;}
  window.location.href='/api/decisions/'+encodeURIComponent(SERVER_DECISION_ID)+'/export.json';
 });
 document.getElementById('export-report-btn').addEventListener('click',function(){
  if(!SERVER_DECISION_ID){toast('Сначала сформируйте решение','warn');return;}
  window.location.href='/api/decisions/'+encodeURIComponent(SERVER_DECISION_ID)+'/export.txt';
 });

 document.getElementById('b1').classList.add('is-done');updateProgress(2);
 calc();

bindStaticUi();

// Кнопки «Назад»/«Вперёд» должны возвращать на предыдущий экран: без этого
// обработчика адресная строка менялась, а содержимое оставалось прежним —
// хотя README обещает обратное.
window.addEventListener('hashchange',function(){void restoreRoute();});

document.addEventListener('DOMContentLoaded',function(){
 bindStaticUi();
 bootFromServer().catch(function(error){
  var shell=document.getElementById('vacancy-pick-shell');
  if(shell)shell.innerHTML='<div class="rank-empty">Не удалось получить данные от API: '+escapeHtml(error.message)+'<br>Проверьте, что сервер запущен (<code>npm run dev</code>) и миграции применены (<code>npm run migrate</code>).</div>';
  toast('Сервер недоступен: '+error.message,'error');
 });
});

function updateOriginal(c){
 // Оригинал документа: HR должен иметь возможность открыть исходный PDF,
 // а не только извлечённый текст.
 var orig=document.getElementById('candidate-original');
 if(orig){
  if(c.resumeId){
   orig.hidden=false;
   orig.innerHTML='<a class="button button--ghost button--sm" href="/api/resumes/'+encodeURIComponent(c.resumeId)+'/file" target="_blank" rel="noopener">📎 Открыть оригинал резюме</a>'
    +'<span class="input-hint" style="margin-left:.5rem">файл отдаётся сервером с проверкой целостности (sha256)</span>';
  }else{
   orig.hidden=true;orig.innerHTML='';
  }
 }
}
