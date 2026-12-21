import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blendScores } from '../src/modules/matching/blend.ts';
import { computeSystemScore } from '../src/modules/matching/score.ts';

test('Несимметричные веса совпадают в пояснении и расчёте', () => {
  const requirements = ['Python','Java','SQL','Docker','Kotlin'].map((text,seq) =>
    ({text,seq,critical:true,id:String(seq),weight:1,verificationMethod:'Резюме',vacancyId:'v',note:null}));
  const result = computeSystemScore({requirements,resumeText:'Python Java SQL Docker',
    config:{rankingModelWeight:0.7},modelScorer:()=>({probability:0.6,hash:'test',version:'test'})});
  assert.equal(result.reviewScore,80);
  assert.equal(result.systemScore,74);
  assert.match(result.arithmetic.join(' '), /вес 0\.3\)/);
});
test('Крайние веса и отсутствие модели', () => {
  for (const [model, weight, expected, source] of [[60,0,60,'model'],[60,1,80,'rule'],
    [null,0,80,'rule'],[60,0.5,70,'mixed']] as const) {
    const b = blendScores(80,model,weight);
    assert.equal(b.score,expected);
    assert.equal(b.source,source);
    assert.equal(b.ruleWeight + b.modelWeight,1);
  }
  assert.throws(()=>blendScores(80,60,1.1),RangeError);
});

import { parseModelArtifact } from '../src/modules/matching/rankingModel.ts';
test('Ошибки артефакта нельзя молча преобразовать в нулевой вклад',()=>{
  const base={algorithm:'logistic_regression',version:'a',features:['x'],coefficients:[1],intercept:0};
  for(const patch of [{intercept:null},{coefficients:[null]},{features:['x',' x '],coefficients:[1,2]}]){
    assert.throws(()=>parseModelArtifact({...base,...patch}));
  }
});
