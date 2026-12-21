import { expect,test } from '@playwright/test';
import { E2E_ADMIN } from './global-setup';

for (const width of [1440,390]) {
  test('Поиск и управление очередью '+width, async ({page})=>{
    const errors:string[]=[];
    page.on('pageerror', e=>errors.push(e.message));
    await page.setViewportSize({width,height:930});
    const requests:string[]=[];
    page.on('request',req=>{if(req.url().endsWith('/resume')) requests.push(req.url());});
    await page.goto('/');
    await expect(page.locator('#login-submit')).toHaveCSS('background-color','rgb(220, 5, 49)');
    await page.fill('#login-email',E2E_ADMIN.email);
    await page.fill('#login-password',E2E_ADMIN.password);
    await page.click('#login-submit');
    await expect(page.locator('#login-overlay')).toBeHidden();
    if(await page.isVisible('#onboard-start'))await page.click('#onboard-start');
    const cards=page.locator('[data-vac].vac-card');
    await expect(cards.first()).toBeVisible();
    expect(requests.length).toBeLessThanOrEqual(1);
    if(width>860)await page.click('#sidebar-close');
    await page.fill('#vac-search','___xxx');
    await expect(cards).toHaveCount(0);
    await page.fill('#vac-search','');
    if(process.env.SHOTS){
      await page.locator('#vac-search').blur();
      await page.mouse.move(0,0);
      await expect(page.locator('#toast-container').locator(':scope > *')).toHaveCount(0,{timeout:10000});
    }
    await page.evaluate(()=>window.scrollTo(0,0));
    if(process.env.SHOTS)await page.screenshot({path:process.env.SHOTS+'/vac-'+width+'.png'});
    await cards.first().click();
    await expect(page.locator('#comparison')).toBeHidden();
    await page.click('#compare');
    const rows=page.locator('#ranking-body tr[data-id]');
    await expect(rows.first()).toBeVisible();
    await page.locator('[data-rank-check]').first().check();
    await expect(page.locator('#bulk-bar')).toBeVisible();
    await page.fill('#queue-search','___xxx');
    await expect(rows).toHaveCount(0);
    await expect(page.locator('#bulk-bar')).toBeHidden();
    await page.fill('#queue-search','');
    await page.click('[data-queue=none]');
    await expect(page.locator('#rank-filter')).toHaveValue('none');
    await page.click('[data-queue=all]');
    await expect(rows.first().locator('.rank-name')).toBeVisible();
    const recommended=await page.locator('#ranking-body .pill--ok').count();
    expect(recommended).toBeGreaterThan(0);
    await expect(page.locator('[data-queue=approved] b')).toHaveText(String(recommended));
    await page.click('[data-queue=approved]');
    await expect(rows).toHaveCount(recommended);
    await page.click('[data-queue=all]');
    await page.locator('[data-rank-expand]').first().click();
    await expect(page.locator('.rank-detail')).toContainText('правило');
    await page.evaluate(()=>window.scrollTo(0,0));
    if(process.env.SHOTS)await page.screenshot({path:process.env.SHOTS+'/rank-'+width+'.png'});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.locator('[data-rank-check]').first().check();
    await page.click('#change-vac-btn');
    await cards.nth(1).click();
    await expect(page.locator('#bulk-bar')).toBeHidden();
    await expect(page.locator('.rank-detail')).toHaveCount(0);
    await page.click('#nav-candidates-btn');
    await expect(page.locator('#cand-search')).toBeVisible();
    await page.click('#masthead-logo');
    await expect(cards.first()).toBeVisible();
    expect(errors).toEqual([]);
  });
}
