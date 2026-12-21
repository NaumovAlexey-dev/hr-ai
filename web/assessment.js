// Adapt the existing controls without duplicating form state or handlers.
const Assessment = (() => {
  const el=id=>document.getElementById(id);
  const pick=el('ranking-shell'), result=el('main-shell');
  const sidebar=document.querySelector('.sidebar__body');
  const toolbar=pick.querySelector('.rank-toolbar');
  const filters=el('rank-filter').parentElement;
  const comparison=document.createElement('section');
  comparison.id='comparison';
  comparison.hidden=true;
  comparison.append(filters);
  while(toolbar.nextElementSibling) comparison.append(toolbar.nextElementSibling);
  pick.insertAdjacentHTML('beforeend',`
    <div class="intake">
      <section id="resume-input" class="paper"></section>
      <section class="paper"><div class="eyebrow">ПРОФИЛЬ ВАКАНСИИ</div>
      <h2>Что будем проверять</h2><div id="criteria"></div></section>
    </div>
    <button class="button button--ghost" id="compare" aria-controls="comparison" aria-expanded="false">Сравнить кандидатов по этой вакансии ↓</button>`);
  pick.append(comparison);
  function toggleComparison(open){
    comparison.hidden=!open;
    el('compare').setAttribute('aria-expanded',String(open));
    el('compare').textContent=open?'Скрыть сравнение ↑':'Сравнить кандидатов по этой вакансии ↓';
    if(!open) resetQueue();
    renderRanking();
  }
  el('compare').onclick=()=>toggleComparison(comparison.hidden);
  const [left,right]=result.querySelectorAll(':scope > .column');
  const profile=el('candidate-name').closest('.card');
  const conclusion=el('analysis-results').closest('.card');
  el('vacancy-title-main').closest('.card').hidden=true;
  right.prepend(profile,el('b5'));
  left.prepend(el('main-parse-card'));
  left.append(el('b3'),el('b4'),el('main-detect-card'));
  result.append(conclusion);
  conclusion.id='saved-assessment';
  for(const [id,title] of [['b2','Резюме для оценки'],['b3','Уточнить результат'],['b4','Дополнительная проверка текста'],['b5','Заключение специалиста']]){
    el(id).querySelector('.block__title').textContent=title;
  }
  el('main-parse-card').querySelector('.card__title').textContent='Проверка требований';
  el('load-btn').textContent='Оценить выбранное резюме';
  el('upload-btn').textContent='Загрузить и оценить';
  el('cand-tab-pool').textContent='Из локальной базы';
  el('cand-tab-upload').textContent='Файл или текст';
  el('cand-tab-pool').before(el('cand-tab-upload'));
  el('parse-btn').textContent='Пересчитать';
  el('semantic-btn').textContent='Уточнить с помощью ИИ';
  el('interview-btn').textContent='Вопросы к интервью';
  el('back-to-ranking').parentElement.hidden=true;

  result.insertAdjacentHTML('afterbegin',`
    <header class="assessment-head">
      <div class="assessment-nav"><button class="button button--ghost button--sm" id="other-resume">← Другое резюме</button>
      <button class="button button--ghost button--sm" id="other-role">Сменить вакансию</button>
      <button class="button button--ghost button--sm" id="print-fit">Печать оценки</button><button class="button button--primary button--sm" id="to-opinion">К заключению ↓</button></div>
      <div class="eyebrow">РЕЗУЛЬТАТ ОЦЕНКИ РЕЗЮМЕ</div>
      <h1 id="subject"></h1><p id="role-name"></p>
      <div class="snapshot" aria-live="polite">
        <div class="summary-score"><span>Соответствие вакансии</span><strong id="fit">—</strong><small>Системный балл</small></div>
        <div><span>Критичные</span><strong id="must">—</strong><small>Подтверждено</small></div>
        <div><span>Желательные</span><strong id="nice">—</strong><small>Подтверждено</small></div>
        <div id="probation"><span>Испытательный срок</span><strong>Прогноз недоступен</strong><small>Нет проверенной модели на данных о прохождении срока. Балл соответствия не показывает вероятность удержания.</small></div>
      </div>
      <p role="status" id="assessment-note"></p>
    </header>`);
  el('print-fit').onclick=()=>window.print();
  el('other-resume').onclick=()=>showView('ranking');
  el('other-role').onclick=()=>showView('pick');
  el('to-opinion').onclick=()=>el('b5').scrollIntoView({block:'start'});
  el('main-parse-output').insertAdjacentHTML('beforebegin',`
    <div class="evidence-filters" role="group" aria-label="Фильтр требований">
      <button data-filter="all" aria-pressed="true">Все</button>
      <button data-filter="critical" aria-pressed="false">Критичные</button>
      <button data-filter="open" aria-pressed="false">Уточнить</button>
    </div><p id="no-criteria" hidden>По этому фильтру требований нет.</p>`);
  let mode='all';
  function filter(){
    let n=0;
    for(const row of el('main-parse-output').querySelectorAll('[data-criterion]')){
      row.hidden=mode!=='all' && row.dataset[mode]!=='true';
      if(!row.hidden)n++;
    }
    el('no-criteria').hidden=n!==0;
    for(const b of document.querySelectorAll('[data-filter]'))b.setAttribute('aria-pressed',String(b.dataset.filter===mode));
  }
  for(const b of document.querySelectorAll('[data-filter]'))b.onclick=()=>{mode=b.dataset.filter;filter();};
  function enter(view){
    document.body.dataset.screen=view;
    if(view==='ranking'){
      el('sidebar').classList.add('is-closed');
      SB=false;
      openCandidateTab(canDo('manage_candidates')?'upload':'pool');
      el('resume-input').append(el('b2'));
      toggleComparison(false);
      const criteria=el('criteria');
      criteria.replaceChildren();
      for(const r of getReqs()){
        const item=document.createElement('div'), label=document.createElement('b');
        label.textContent=r.crit?'Критичное':'Желательное';
        label.className=r.crit?'essential':'';
        item.append(label,document.createTextNode(r.t));
        criteria.append(item);
      }
      if(!criteria.childElementCount)criteria.textContent='У вакансии пока нет требований.';
    }else{
      sidebar.append(el('b2'));
      el('b2').hidden=view!=='detail';
    }
    if(view==='ranking')el('b2').hidden=false;
    if(view==='detail'){
      el('sidebar').classList.add('is-closed');
      SB=false;
      el('print-fit').disabled=true;
      mode='all';
      el('subject').textContent=CURR_DEMO?.name||'Резюме';
      el('role-name').textContent=[getVacTitle(),getVacDept()].filter(Boolean).join(' · ');
      for(const id of ['fit','must','nice'])el(id).textContent='—';
      el('assessment-note').textContent='Проверяем требования вакансии…';
      el('decide-btn').disabled=true;
    }
    window.scrollTo(0,0);
  }
  function display(score){
    const rows=score.evaluations||[];
    el('fit').textContent=rows.length?score.systemScore+'%':'—';
    for(const flag of [true,false]){
      const group=rows.filter(e=>!!e.requirement.critical===flag);
      el(flag?'must':'nice').textContent=group.length?group.filter(e=>e.covered).length+' / '+group.length:'—';
    }
    const missing=rows.filter(e=>!e.covered);
    const critical=missing.filter(e=>e.requirement.critical);
    el('assessment-note').textContent=!rows.length?'Добавьте требования для расчёта.':missing.length?
      'Без подтверждения: '+missing.length+'. Из них критичных: '+critical.length+'. Отсутствие сведений в резюме само по себе не означает несоответствие.':
      'Все требования подтверждены. Проверьте основания оценки перед заключением.';
    el('decide-btn').disabled=!rows.length||!canDo('decide');
    el('print-fit').disabled=!rows.length;
    filter();
  }
  const methods={phrase:'точная фраза',keyword:'ключевые слова',stem:'основы слов',synonym:'синонимы',none:'совпадений нет',years:'срок работы',manual:'проверка специалиста',semantic:'семантический анализ'};
  const method=key=>methods[key]||'сопоставление текста';
  return {enter,display,method};
})();
