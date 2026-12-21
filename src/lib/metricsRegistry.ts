/**
 * Реестр метрик в формате Prometheus.
 *
 * Зачем свой, а не `prom-client`: нужны счётчики, датчики и гистограммы, а это
 * сотня строк; внешняя зависимость в контуре предприятия — отдельное согласование
 * при обновлениях. Формат текстовый, проверяемый тестом целиком.
 *
 * Правило, которое легко нарушить и трудно исправить: **в метках не бывает
 * идентификаторов, имён и логинов.** Только категории с ограниченным числом
 * значений. Иначе метрика превращается в базу данных, а Prometheus — в неё же:
 * каждая новая серия это отдельный ряд на диске.
 *
 * Реестр не знает про HTTP и Fastify: его наполняют доменные модули, а отдаёт
 * слой API. Так метрики можно проверять в тестах без поднятия сервера.
 */

export type Labels = Record<string, string | number | boolean>;

interface Series {
  labels: Labels;
  value: number;
}

interface MetricDefinition {
  name: string;
  help: string;
  type: 'counter' | 'gauge' | 'histogram';
  /** Границы корзин для гистограмм (в единицах измерения метрики). */
  buckets?: number[];
  series: Map<string, Series>;
  /** Для гистограмм: сумма и число наблюдений по каждой серии. */
  sums?: Map<string, { sum: number; count: number; counts: number[] }>;
}

/** Ключ серии: стабильный порядок меток, чтобы рендер не «прыгал». */
function seriesKey(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}="${String(labels[key]).replace(/"/g, '\\"')}"`)
    .join(',');
}

function formatValue(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 1e6) / 1e6);
}

export class MetricsRegistry {
  private readonly metrics = new Map<string, MetricDefinition>();

  private definition(
    name: string,
    help: string,
    type: MetricDefinition['type'],
    buckets?: number[],
  ): MetricDefinition {
    const existing = this.metrics.get(name);
    if (existing) return existing;
    const created: MetricDefinition = {
      name,
      help,
      type,
      buckets,
      series: new Map(),
      sums: type === 'histogram' ? new Map() : undefined,
    };
    this.metrics.set(name, created);
    return created;
  }

  /** Увеличивает счётчик. */
  counter(name: string, help: string, labels: Labels = {}, delta = 1): void {
    const definition = this.definition(name, help, 'counter');
    const key = seriesKey(labels);
    const existing = definition.series.get(key);
    if (existing) existing.value += delta;
    else definition.series.set(key, { labels, value: delta });
  }

  /** Устанавливает значение датчика. */
  gauge(name: string, help: string, labels: Labels = {}, value: number): void {
    const definition = this.definition(name, help, 'gauge');
    definition.series.set(seriesKey(labels), { labels, value });
  }

  /** Добавляет наблюдение в гистограмму. */
  observe(name: string, help: string, buckets: number[], labels: Labels, value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    const definition = this.definition(name, help, 'histogram', buckets);
    const key = seriesKey(labels);
    if (!definition.series.has(key)) definition.series.set(key, { labels, value: 0 });
    const aggregate = definition.sums!.get(key) ?? {
      sum: 0,
      count: 0,
      counts: new Array(definition.buckets!.length).fill(0),
    };
    aggregate.sum += value;
    aggregate.count += 1;
    definition.buckets!.forEach((boundary, index) => {
      if (value <= boundary) aggregate.counts[index] += 1;
    });
    definition.sums!.set(key, aggregate);
  }

  /** Сбрасывает всё: нужно в тестах. */
  reset(): void {
    this.metrics.clear();
  }

  /** Текст в формате Prometheus text exposition 0.0.4. */
  render(): string {
    const lines: string[] = [];
    for (const definition of this.metrics.values()) {
      lines.push(`# HELP ${definition.name} ${definition.help}`);
      lines.push(`# TYPE ${definition.name} ${definition.type}`);

      const series = [...definition.series.values()].sort((a, b) =>
        seriesKey(a.labels).localeCompare(seriesKey(b.labels)),
      );

      for (const item of series) {
        const labels = seriesKey(item.labels);
        if (definition.type !== 'histogram') {
          lines.push(`${definition.name}${labels ? `{${labels}}` : ''} ${formatValue(item.value)}`);
          continue;
        }
        const aggregate = definition.sums!.get(seriesKey(item.labels))!;
        definition.buckets!.forEach((boundary, index) => {
          const bucketLabels = `${labels ? `${labels},` : ''}le="${boundary}"`;
          lines.push(`${definition.name}_bucket{${bucketLabels}} ${aggregate.counts[index]}`);
        });
        const infLabels = `${labels ? `${labels},` : ''}le="+Inf"`;
        lines.push(`${definition.name}_bucket{${infLabels}} ${aggregate.count}`);
        lines.push(`${definition.name}_sum${labels ? `{${labels}}` : ''} ${formatValue(aggregate.sum)}`);
        lines.push(`${definition.name}_count${labels ? `{${labels}}` : ''} ${aggregate.count}`);
      }

      // Гистограмма без наблюдений должна отдавать хотя бы +Inf = 0: иначе
      // панель «нет данных» не отличить от «метрика не объявлена».
      if (definition.type === 'histogram' && series.length === 0) {
        lines.push(`${definition.name}_bucket{le="+Inf"} 0`);
        lines.push(`${definition.name}_sum 0`);
        lines.push(`${definition.name}_count 0`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}

/** Общий реестр процесса: доменные модули пишут, слой API отдаёт. */
export const metricsRegistry = new MetricsRegistry();

/** Корзины длительности в секундах: от 5 мс до 10 с. */
export const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** Корзины оценки соответствия: 0..100 шагом 10. */
export const SCORE_BUCKETS = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

/** Корзины длительности вызова языковой модели: от 100 мс до минуты. */
export const LLM_DURATION_BUCKETS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60];
