/** Pure selectors shared by the table, quick filters and CSV export. */
const Queue = (() => {
  const normalize = value => String(value ?? '').toLocaleLowerCase('ru').replaceAll('ё', 'е').trim();
  function months(candidate) {
    if (Number.isFinite(candidate.experienceYears)) return candidate.experienceYears * 12;
    const text = normalize(candidate.experience).replace(',', '.');
    const years = text.match(/(\d+(?:\.\d+)?)\s*(?:лет|год|г\.)/);
    const rest = text.match(/(\d+)\s*мес/);
    if (!years && !rest) return /^\d+(\.\d+)?$/.test(text) ? Number(text) * 12 : -1;
    return Number(years?.[1] || 0) * 12 + Number(rest?.[1] || 0);
  }
  function matches(text, query) {
    const haystack = normalize(text);
    return normalize(query).split(/\s+/).every(word => haystack.includes(word));
  }
  function summary(rows) {
    return [
      ['all', 'В списке', rows.length],
      ['none', 'Без решения', rows.filter(r => !r.status).length],
      ['critical', 'Проверить требования', rows.filter(r => r.missing.length).length],
      ['approved', 'Рекомендованы', rows.filter(r => r.status === 'approved').length],
    ];
  }
  return { matches, months, summary };
})();
