/** Historical config name rankingModelWeight denotes the RULE's share. */
export function blendScores(review: number, model: number | null, ruleShare: number) {
  if (!Number.isFinite(ruleShare) || ruleShare < 0 || ruleShare > 1) {
    throw new RangeError('Вес правила должен быть в диапазоне от 0 до 1');
  }
  const ruleWeight = model === null ? 1 : ruleShare;
  const modelWeight = 1 - ruleWeight;
  const source = modelWeight === 0 ? 'rule' : ruleWeight === 0 ? 'model' : 'mixed';
  const score = model === null ? review :
    Math.round(Math.min(100, Math.max(0, review * ruleWeight + model * modelWeight)) * 100) / 100;
  const description = model === null ? null :
    `Модель ранжирования: ${model}% (вес ${Number(modelWeight.toFixed(8))}) → системный балл ${score}%`;
  return { score, ruleWeight, modelWeight, source, description } as const;
}
