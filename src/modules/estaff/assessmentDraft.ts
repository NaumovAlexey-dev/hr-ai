import { openIndexReadOnly, ESTAFF_INDEX_SCHEMA_VERSION } from './indexSchema.ts';
import { ValidationError } from '../../domain/types.ts';

/** Read just the requested fields. The source path is supplied by the operator. */
export function assessmentDraft(path: string, type: 'vacancy' | 'resume', id: string) {
  const db = openIndexReadOnly(path);
  try {
    const meta = db.prepare('select value from meta where key=?');
    if (Number(meta.get('schemaVersion')?.value) !== ESTAFF_INDEX_SCHEMA_VERSION)
      throw new ValidationError('Проверьте версию индекса E-Staff');
    const sql = type === 'vacancy'
      ? 'select name as title, description as content from vacancies where id=?'
      : `select c.fullname as title,r.text as content from candidates c
          join candidate_resume r on c.id=r.candidate_id where c.id=? and r.resolved=1`;
    const item = db.prepare(sql).get(id);
    if (!item) return null;
    return {
      title: String(item.title ?? '').trim(),
      content: String(item.content ?? '').trim(),
      builtAt: String(meta.get('builtAt')?.value ?? ''),
    };
  } finally { db.close(); }
}
