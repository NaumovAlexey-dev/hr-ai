import { mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
const path = './data/demo';
await mkdir(path,{recursive:true});
const firstRun = !existsSync(path+'/demo.sqlite');
const password = process.env.DEMO_PASSWORD || ('Hr7!'+randomBytes(16).toString('hex'));
Object.assign(process.env,{
  HOST:'127.0.0.1', PORT:process.env.DEMO_PORT || '3427', ASSESSMENT_INDEX:'',
  DATABASE_URL:'sqlite:'+path+'/demo.sqlite',UPLOAD_DIR:path+'/uploads',
  SEED_ON_START:'true', AUTH_ENABLED:'true', ADMIN_ENABLED:'true',
  ADMIN_EMAIL:'demo@hr-ai.local', ADMIN_PASSWORD:password, WORKER_ENABLED:'true',
  MODEL_RANKING_ENABLED:'false',LLM_PROVIDER:'mock',LOG_LEVEL:'warn',
});
console.log('Локальный демостенд http://127.0.0.1:'+process.env.PORT+'   demo@hr-ai.local');
if(firstRun && !process.env.DEMO_PASSWORD) console.log('Сохраните пароль для следующих входов:',password);
await import('../src/server.ts');
