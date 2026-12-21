import { readFile } from 'node:fs/promises';
import { buildModel, hashArtifact, parseModelArtifact } from '../src/modules/matching/rankingModel.ts';
import { knownFeatureNames } from '../src/modules/matching/features.ts';

const raw = await readFile(process.argv[2] ?? 'data/models/ranking.example.json', 'utf8');
const artifact = parseModelArtifact(JSON.parse(raw));
const model = buildModel(artifact, hashArtifact(raw), knownFeatureNames());
if (model.unavailableFeatures.length) {
  throw new Error('В приложении нет признаков: ' + model.unavailableFeatures.join(', '));
}
console.log('Совместимый формат',model.version,model.hash,model.features.length,'признаков');
if (process.argv[3]) {
  const cases = JSON.parse(await readFile(process.argv[3], 'utf8'));
  if (!Array.isArray(cases) || !cases.length) throw new Error('Нужны контрольные векторы');
  for (const [i,item] of cases.entries()) {
    if (!Number.isFinite(item.expected) || !model.features.every(k=>Number.isFinite(item.input?.[k]))) {
      throw new Error('Неполный контрольный пример '+i);
    }
    const p = model.predict(item.input);
    if (!Number.isFinite(p) || Math.abs(p-item.expected)>1e-10) throw new Error('Расхождение на примере '+i);
  }
  console.log('Подтверждено прогнозов',cases.length);
}
