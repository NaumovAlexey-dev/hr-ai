import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';

/**
 * Реестр версий моделей (UC18).
 *
 * Зачем реестр, а не файл. Файл отвечает на вопрос «что сейчас работает», но не
 * на «что работало раньше, с каким качеством и почему вернули предыдущую».
 * Реестр хранит все зарегистрированные версии с манифестом и метриками, а
 * активная версия — это указатель, а не замена артефакта: откат не требует
 * повторной загрузки и не может «потерять» версию.
 *
 * Артефакт и манифест хранятся целиком (JSON), а не путём к файлу: версия должна
 * оставаться воспроизводимой, даже если файл на диске заменят или удалят.
 * Хэш фиксируется в снимке решения, поэтому восстановление расчёта через год
 * опирается на ту же модель, а не на «текущую».
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('model_registry')
    .addColumn('model', 'text', (col) => col.notNull())
    .addColumn('version', 'text', (col) => col.notNull())
    .addColumn('status', 'text', (col) => col.notNull().defaultTo('registered'))
    .addColumn('artifact', 'text', (col) => col.notNull())
    .addColumn('manifest', 'text', (col) => col.notNull())
    .addColumn('hash', 'text', (col) => col.notNull())
    .addColumn('features', 'text', (col) => col.notNull())
    .addColumn('metrics', 'text', (col) => col.notNull())
    .addColumn('dataset', 'text')
    // Предыдущая активная версия: по ней делается откат, без неё пришлось бы
    // угадывать «предыдущую» по времени активации.
    .addColumn('previous_version', 'text')
    .addColumn('registered_at', 'text', (col) => col.notNull())
    .addColumn('registered_by', 'text')
    .addColumn('activated_at', 'text')
    .addColumn('activated_by', 'text')
    .addPrimaryKeyConstraint('model_registry_pk', ['model', 'version'])
    .execute();

  // Поиск активной версии — самый частый запрос: список версий смотрит человек,
  // активную читает каждый расчёт.
  await db.schema
    .createIndex('model_registry_active_idx')
    .on('model_registry')
    .columns(['model', 'status'])
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('model_registry').execute();
}
