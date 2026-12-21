import {expect,test} from '@playwright/test';
import {E2E_ADMIN} from './global-setup';

test('E-Staff заполняет только черновики вакансии и резюме', async({page})=>{
  const noSession=await page.request.post('/api/estaff/draft',{data:{type:'resume',id:'c1'}});
  expect([401,403]).toContain(noSession.status());
  await page.goto('/');
  await page.fill('#login-email',E2E_ADMIN.email);
  await page.fill('#login-password',E2E_ADMIN.password);
  await page.click('#login-submit');
  await expect(page.locator('#login-overlay')).toBeHidden();
  if(await page.isVisible('#onboard-start'))await page.click('#onboard-start');
  await page.click('#vac-tab-new');
  async function getDraft(selector:string,id:string){
    const panel=page.locator(selector+' .source-panel').first();
    await panel.locator('summary').click();
    await panel.locator('input').fill(id);
    await panel.locator('button').click();
    await expect(panel.locator('[role=status]')).toContainText('Индекс от');
  }
  await getDraft('#vac-panel-new','v1');
  await expect(page.locator('#new-vac-title')).toHaveValue('Инженер АСУ');
  await expect(page.locator('#new-vac-reqs')).toHaveValue('Опыт программирования');
  await page.locator('.vac-card[data-vac]').first().click();
  await getDraft('#cand-panel-upload','c1');
  await expect(page.locator('#upload-name')).toHaveValue('Тестовый Профиль');
  await expect(page.locator('#upload-resume')).toHaveValue('Опыт наладки ПЛК 3 года');
  await expect(page.locator('#upload-enrich')).not.toBeChecked();
  await expect(page.locator('#main-shell')).toBeHidden();
});
