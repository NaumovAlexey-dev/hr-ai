// Populate editable fields only. Sending the draft is a separate user action.
const DraftSource = (() => {
  function attach(type, container, permission) {
    const vacancy=type==='vacancy';
    const panel=document.createElement('details');
    panel.className='source-panel';
    panel.hidden=true;
    const label=vacancy?'вакансии':'кандидата';
    panel.innerHTML=`<summary>Из индекса E-Staff</summary>
      <label>ID ${label}<input type="text" maxlength="128" autocomplete="off"></label>
      <button class="button button--ghost button--sm" type="button">Получить данные</button>
      <p class="input-hint" role="status"></p>`;
    document.getElementById(container).prepend(panel);
    const input=panel.querySelector('input'), status=panel.querySelector('p'), button=panel.querySelector('button');
    const title=document.getElementById(vacancy?'new-vac-title':'upload-name');
    const content=document.getElementById(vacancy?'new-vac-reqs':'upload-resume');
    button.onclick=async()=>{
      const id=input.value.trim();
      if(!id){status.textContent='Укажите ID '+label;return;}
      const context=currentVacancyServerId();
      button.disabled=true;
      status.textContent='Ищем запись…';
      try {
        const draft=await HR_SERVER.request('/api/estaff/draft',{method:'POST',body:{type,id}});
        if(id!==input.value.trim()||context!==currentVacancyServerId()||panel.hidden){
          status.textContent='Выбор изменился. Повторите запрос.';return;
        }
        if(!vacancy&&!draft.content){status.textContent='Текст резюме в индексе отсутствует.';return;}
        const dept=document.getElementById('new-vac-dept');
        if((title.value||content.value||(vacancy?dept.value:PENDING_RESUME_FILE))&&!window.confirm('Заменить заполненные поля данными из E-Staff?')){
          status.textContent='Поля оставлены без изменений.';return;
        }
        if(vacancy){
          dept.value='';
          document.getElementById('new-vac-review').replaceChildren();
          document.getElementById('new-vac-apply').hidden=true;
          document.getElementById('new-vac-hint').hidden=true;
        }else{
          PENDING_RESUME_FILE=null;
          document.getElementById('upload-file-input').value='';
          document.getElementById('upload-filename').hidden=true;
          document.getElementById('upload-source').value='';
          document.getElementById('upload-enrich').checked=false;
        }
        title.value=draft.title;
        content.value=draft.content;
        status.textContent=(draft.builtAt?'Индекс от '+new Date(draft.builtAt).toLocaleDateString('ru')+'. ':'')+
          (vacancy?'Проверьте описание и оставьте по одному требованию на строку.':'Проверьте текст. При оценке копия сохранится в приложении.');
      }catch(error){status.textContent=error.message;}
      finally{button.disabled=false;}
    };
    return enabled=>{panel.hidden=!(enabled&&canDo(permission));};
  }
  const sources=[attach('vacancy','vac-panel-new','manage_vacancies'),attach('resume','cand-panel-upload','manage_candidates')];
  return {configure:enabled=>sources.forEach(show=>show(enabled))};
})();
