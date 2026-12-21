import { OperationNodeTransformer, type KyselyPlugin, type PluginTransformQueryArgs, type PluginTransformResultArgs, type QueryResult, type RootOperationNode, type UnknownRow } from 'kysely';

/**
 * Плагин совместимости булевых значений с SQLite.
 *
 * Проблема: `better-sqlite3` принимает только числа, строки, bigint, буферы и
 * null — передача `true/false` падает с «SQLite3 can only bind numbers…».
 * В PostgreSQL, наоборот, булев тип родной.
 *
 * Решение: перед выполнением запроса заменяем булевы параметры на 1/0, но
 * только для SQLite. Так код верхних слоёв остаётся диалект-нейтральным
 * (в нём булевы значения — обычные boolean), а различия СУБД изолированы
 * в одном месте. Обратное преобразование (1/0 → boolean) делают репозитории
 * через хелпер `asBool`.
 */
export class BooleanNormalizerPlugin implements KyselyPlugin {
  private readonly transformer = new BooleanParameterTransformer();

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    return this.transformer.transformNode(args.node);
  }

  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return args.result;
  }
}

class BooleanParameterTransformer extends OperationNodeTransformer {
  protected override transformValue(node: Parameters<OperationNodeTransformer['transformValue']>[0]) {
    const transformed = super.transformValue(node);
    if (typeof transformed.value === 'boolean') {
      return { ...transformed, value: transformed.value ? 1 : 0 };
    }
    return transformed;
  }

  /**
   * Multi-row и обычные INSERT компилируются в PrimitiveValueListNode —
   * значения там лежат «сырым» массивом, минуя transformValue. Это основной
   * путь записи в приложении, поэтому обработка здесь обязательна.
   */
  protected override transformPrimitiveValueList(
    node: Parameters<OperationNodeTransformer['transformPrimitiveValueList']>[0],
  ) {
    const transformed = super.transformPrimitiveValueList(node);
    return {
      ...transformed,
      values: transformed.values.map((value) => (typeof value === 'boolean' ? (value ? 1 : 0) : value)),
    };
  }
}
