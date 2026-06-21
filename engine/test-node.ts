// Node 환경 검증 스크립트: 모델 파싱 + meta encoder + forward 정합성 확인.
// 사용: npx esbuild engine/test-node.ts --bundle --platform=node --format=cjs \
//        --outfile=/tmp/test-engine.cjs && node /tmp/test-engine.cjs
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import * as tf from '@tensorflow/tfjs';
import { parseKataGoModelV8 } from './vendor/loadModelV8';
import { KataGoModelV8Tf } from './vendor/modelV8';
import { fillInputsV7Fast } from './vendor/featuresV7Fast';
import { metadataRowForProfile } from './sgfMetadata';

async function main(): Promise<void> {
  await tf.setBackend('cpu');
  await tf.ready();
  tf.enableProdMode();

  const t0 = Date.now();
  const raw = new Uint8Array(gunzipSync(readFileSync('/tmp/b18c384nbt-humanv0.bin.gz')));
  console.log('gunzipped bytes:', raw.length);

  const parsed = parseKataGoModelV8(raw);
  console.log(
    'parsed:',
    parsed.modelName,
    '| modelVersion', parsed.modelVersion,
    '| metaEncoderVersion', parsed.metaEncoderVersion,
    '| blocks', parsed.trunk.numBlocks,
    '| trunkC', parsed.trunk.trunkNumChannels,
    '| metaEncoder?', !!parsed.trunk.metaEncoder,
    '| policyC', parsed.policyOutChannels
  );

  const model = new KataGoModelV8Tf(parsed);

  // 빈 바둑판, 흑 차례, 덤 6.5, 한국룰
  const spatial = new Float32Array(361 * 22);
  const globalArr = new Float32Array(19);
  fillInputsV7Fast({
    stones: new Uint8Array(361),
    koPoint: -1,
    currentPlayer: 'black',
    recentMoves: [],
    komi: 6.5,
    rules: 'korean',
    conservativePassAndIsRoot: true,
    outSpatial: spatial,
    outGlobal: globalArr,
  });

  for (const profile of ['rank_18k', 'rank_1d', 'rank_9d']) {
    const meta = metadataRowForProfile(profile, 'black', 361);
    const s = tf.tensor4d(spatial, [1, 19, 19, 22]);
    const g = tf.tensor2d(globalArr, [1, 19]);
    const m = tf.tensor2d(meta, [1, 192]);
    const out = model.forward(s, g, m);
    const [pol, pass, val] = await Promise.all([out.policy.data(), out.policyPass.data(), out.value.data()]);

    const C = model.policyOutChannels;
    const entries: { i: number; l: number }[] = [];
    for (let i = 0; i < 361; i++) entries.push({ i, l: pol[i * C] });
    let mx = pass[0];
    for (const e of entries) if (e.l > mx) mx = e.l;
    let sum = Math.exp(pass[0] - mx);
    for (const e of entries) sum += Math.exp(e.l - mx);
    entries.sort((a, b) => b.l - a.l);
    const top = entries
      .slice(0, 5)
      .map((e) => `(${(e.i % 19) + 1},${((e.i / 19) | 0) + 1}) ${((Math.exp(e.l - mx) / sum) * 100).toFixed(1)}%`);

    const wl = [val[0], val[1], val[2]];
    const mv = Math.max(wl[0], wl[1], wl[2]);
    const ex = wl.map((v) => Math.exp(v - mv));
    const es = ex[0] + ex[1] + ex[2];

    console.log(
      profile.padEnd(9),
      'top5:', top.join('  '),
      '| black win%', ((ex[0] / es) * 100).toFixed(1),
      '| pass%', ((Math.exp(pass[0] - mx) / sum) * 100).toFixed(3)
    );

    s.dispose(); g.dispose(); m.dispose();
    out.policy.dispose(); out.policyPass.dispose(); out.value.dispose(); out.scoreValue.dispose(); out.ownership.dispose();
  }

  console.log('elapsed:', ((Date.now() - t0) / 1000).toFixed(1), 's');
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
