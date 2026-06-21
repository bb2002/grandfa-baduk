/// <reference lib="webworker" />
// 할아버지 바둑 — KataGo Human SL 엔진 워커.
// 모델(.bin.gz, 청크 분할)을 로드하고, 요청마다 신경망 1회 평가로
// 지정한 기력 프로필(rank_18k~rank_9d)의 인간형 착수를 샘플링한다.
import * as tf from '@tensorflow/tfjs';
import '@tensorflow/tfjs-backend-webgpu';
import '@tensorflow/tfjs-backend-wasm';
import { setThreadsCount, setWasmPaths } from '@tensorflow/tfjs-backend-wasm';

import { parseKataGoModelV8 } from './vendor/loadModelV8';
import { KataGoModelV8Tf } from './vendor/modelV8';
import { fillInputsV7Fast, type RecentMove } from './vendor/featuresV7Fast';
import {
  BOARD_AREA,
  BOARD_SIZE,
  PASS_MOVE,
  computeLadderFeaturesV7KataGoInto,
  computeLadderedStonesV7KataGoInto,
  computeLibertyMapInto,
  playMove,
  type SimPosition,
  type StoneColor,
} from './vendor/fastBoard';
import { postprocessKataGoV8 } from './vendor/evalV8';
import { metadataRowForProfile, META_INPUT_NUM_CHANNELS } from './sgfMetadata';
import type { GameRules, Player } from './vendor/shim-types';

// ── 메시지 타입 ────────────────────────────────────────────────
type WireMove = { pos: number; player: Player }; // pos: 0..360, 패스는 -1

type PositionMsg = {
  stones: Uint8Array;
  prevStones?: Uint8Array;
  prevPrevStones?: Uint8Array;
  moves: WireMove[];
  currentPlayer: Player;
  komi: number;
  rules: GameRules;
};

type InMsg =
  | { type: 'init'; chunkUrls: string[]; totalBytes: number; wasmPrefix: string; backend?: 'webgpu' | 'wasm' | 'cpu' }
  | ({ type: 'genmove'; id: number; profile: string; temperature?: number; legalMask: Uint8Array } & PositionMsg)
  | ({ type: 'evalpos'; id: number; profile: string } & PositionMsg);

type OutMsg =
  | { type: 'progress'; stage: 'download' | 'decompress' | 'build'; loaded: number; total: number }
  | { type: 'ready'; backend: string; modelName: string }
  | { type: 'init_error'; message: string }
  | {
      type: 'genmove_result';
      id: number;
      ok: boolean;
      error?: string;
      movePos?: number; // 0..360, 패스는 -1
      passProb?: number;
      bestProb?: number;
      winrateBlack?: number;
      scoreLeadBlack?: number;
      ownershipBlack?: Float32Array;
    }
  | {
      type: 'evalpos_result';
      id: number;
      ok: boolean;
      error?: string;
      winrateBlack?: number;
      scoreLeadBlack?: number;
      ownershipBlack?: Float32Array;
    };

const post = (msg: OutMsg, transfer?: Transferable[]) =>
  transfer ? self.postMessage(msg, transfer) : self.postMessage(msg);

// ── 모델 로딩 ──────────────────────────────────────────────────
let model: KataGoModelV8Tf | null = null;
let modelName = '';

async function initBackend(pref?: 'webgpu' | 'wasm' | 'cpu'): Promise<void> {
  const tryBackend = async (name: string): Promise<boolean> => {
    try {
      const ok = await tf.setBackend(name);
      if (!ok) return false;
      await tf.ready();
      return true;
    } catch {
      return false;
    }
  };

  if ((!pref || pref === 'webgpu') && (await tryBackend('webgpu'))) return;
  if (!pref || pref === 'webgpu' || pref === 'wasm') {
    try {
      if ((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true) {
        const hc = self.navigator?.hardwareConcurrency ?? 1;
        setThreadsCount(Math.max(1, Math.min(8, hc)));
      }
    } catch {
      /* 스레드 설정 실패는 무시 */
    }
    if (await tryBackend('wasm')) return;
  }
  await tryBackend('cpu');
}

async function fetchChunks(urls: string[], totalBytes: number): Promise<Uint8Array> {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const url of urls) {
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error(`모델 다운로드 실패: ${res.status} ${url}`);
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > totalBytes) throw new Error('모델 크기가 매니페스트와 다릅니다');
      out.set(value, offset);
      offset += value.length;
      post({ type: 'progress', stage: 'download', loaded: offset, total: totalBytes });
    }
  }
  if (offset !== totalBytes) throw new Error(`모델 크기 불일치: ${offset} != ${totalBytes}`);
  return out;
}

async function gunzipIfNeeded(data: Uint8Array): Promise<Uint8Array> {
  if (!(data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b)) return data;
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function handleInit(msg: Extract<InMsg, { type: 'init' }>): Promise<void> {
  setWasmPaths(msg.wasmPrefix);
  await initBackend(msg.backend);
  tf.enableProdMode();

  const gz = await fetchChunks(msg.chunkUrls, msg.totalBytes);
  post({ type: 'progress', stage: 'decompress', loaded: 0, total: 1 });
  const raw = await gunzipIfNeeded(gz);
  post({ type: 'progress', stage: 'build', loaded: 0, total: 1 });

  const parsed = parseKataGoModelV8(raw);
  const candidate = new KataGoModelV8Tf(parsed);

  // 워밍업 (셰이더 컴파일/메모리 할당 선행)
  const spatial = tf.zeros([1, BOARD_SIZE, BOARD_SIZE, 22], 'float32') as tf.Tensor4D;
  const global = tf.zeros([1, 19], 'float32') as tf.Tensor2D;
  const meta = candidate.hasMetaEncoder
    ? (tf.zeros([1, META_INPUT_NUM_CHANNELS], 'float32') as tf.Tensor2D)
    : undefined;
  try {
    const out = candidate.forward(spatial, global, meta);
    await out.policy.data();
    out.policy.dispose();
    out.policyPass.dispose();
    out.value.dispose();
    out.scoreValue.dispose();
    out.ownership.dispose();
  } finally {
    spatial.dispose();
    global.dispose();
    meta?.dispose();
  }

  model = candidate;
  modelName = parsed.modelName;
  post({ type: 'ready', backend: tf.getBackend(), modelName });
}

// ── 입력 조립 (web-katrain worker.ts의 fillInputsV7FastForPosition 로직을 단순화) ──
const spatialBuf = new Float32Array(BOARD_AREA * 22);
const globalBuf = new Float32Array(19);
const libertyMap = new Uint8Array(BOARD_AREA);
const laddered = new Uint8Array(BOARD_AREA);
const ladderWorking = new Uint8Array(BOARD_AREA);
const prevLaddered = new Uint8Array(BOARD_AREA);
const prevPrevLaddered = new Uint8Array(BOARD_AREA);
const koSimStones = new Uint8Array(BOARD_AREA);
const koSimPos: SimPosition = { stones: koSimStones, koPoint: -1 };
const koCaptureStack: number[] = [];

function toRecentMoves(moves: WireMove[]): RecentMove[] {
  return moves.map((m) => ({ move: m.pos < 0 ? PASS_MOVE : m.pos, player: m.player }));
}

function playerColor(p: Player): StoneColor {
  return p === 'black' ? 1 : 2;
}

function koPointAfterMove(prevStones: Uint8Array, move: WireMove | undefined): number {
  if (!move || move.pos < 0) return -1;
  koSimStones.set(prevStones);
  koSimPos.koPoint = -1;
  koCaptureStack.length = 0;
  try {
    playMove(koSimPos, move.pos, playerColor(move.player), koCaptureStack);
    return koSimPos.koPoint;
  } catch {
    return -1;
  }
}

function countHistoryTurnsIncluded(recentMoves: RecentMove[], currentPlayer: Player): number {
  const last = recentMoves[recentMoves.length - 1];
  if (last && last.move === PASS_MOVE) return 0; // conservativePassAndIsRoot=true 기준
  const opp: Player = currentPlayer === 'black' ? 'white' : 'black';
  const expected: Player[] = [opp, currentPlayer, opp, currentPlayer, opp];
  let included = 0;
  for (let i = 0; i < 5; i++) {
    const m = recentMoves[recentMoves.length - 1 - i];
    if (!m || m.player !== expected[i]) break;
    included++;
  }
  return included;
}

function fillPosition(p: PositionMsg): void {
  const stones = p.stones;
  const prevStones = p.prevStones ?? stones;
  const prevPrevStones = p.prevPrevStones ?? prevStones;

  const lastMove = p.moves[p.moves.length - 1];
  const prevMove = p.moves[p.moves.length - 2];
  const koPoint = p.prevStones ? koPointAfterMove(prevStones, lastMove) : -1;
  const prevKoPoint = p.prevPrevStones ? koPointAfterMove(prevPrevStones, prevMove) : -1;

  const recentMoves = toRecentMoves(p.moves);
  const included = countHistoryTurnsIncluded(recentMoves, p.currentPlayer);
  const prevLadderStones = included < 1 ? stones : prevStones;
  const prevLadderKo = included < 1 ? koPoint : prevKoPoint;
  const prevPrevLadderStones = included < 2 ? prevLadderStones : prevPrevStones;
  const prevPrevLadderKo = included < 2 ? prevLadderKo : -1;

  computeLibertyMapInto(stones, libertyMap);
  computeLadderFeaturesV7KataGoInto({
    stones,
    koPoint,
    currentPlayer: playerColor(p.currentPlayer),
    outLadderedStones: laddered,
    outLadderWorkingMoves: ladderWorking,
  });
  computeLadderedStonesV7KataGoInto({ stones: prevLadderStones, koPoint: prevLadderKo, outLadderedStones: prevLaddered });
  computeLadderedStonesV7KataGoInto({
    stones: prevPrevLadderStones,
    koPoint: prevPrevLadderKo,
    outLadderedStones: prevPrevLaddered,
  });

  fillInputsV7Fast({
    stones,
    koPoint,
    currentPlayer: p.currentPlayer,
    recentMoves,
    komi: p.komi,
    rules: p.rules,
    conservativePassAndIsRoot: true,
    libertyMap,
    ladderedStones: laddered,
    prevLadderedStones: prevLaddered,
    prevPrevLadderedStones: prevPrevLaddered,
    ladderWorkingMoves: ladderWorking,
    outSpatial: spatialBuf,
    outGlobal: globalBuf,
  });
}

// ── 평가 실행 ──────────────────────────────────────────────────
async function runForward(p: PositionMsg, profile: string): Promise<{
  policyLogits: Float32Array; // 361개 (채널 0)
  passLogit: number;
  winrateBlack: number;
  scoreLeadBlack: number;
  ownershipBlack: Float32Array;
}> {
  if (!model) throw new Error('모델이 아직 로드되지 않았습니다');
  fillPosition(p);

  const spatial = tf.tensor4d(spatialBuf, [1, BOARD_SIZE, BOARD_SIZE, 22]);
  const global = tf.tensor2d(globalBuf, [1, 19]);
  const meta = model.hasMetaEncoder
    ? tf.tensor2d(metadataRowForProfile(profile, p.currentPlayer, BOARD_AREA), [1, META_INPUT_NUM_CHANNELS])
    : undefined;

  try {
    const out = model.forward(spatial, global, meta);
    const [policyArr, passArr, valueArr, scoreArr, ownershipArr] = await Promise.all([
      out.policy.data(),
      out.policyPass.data(),
      out.value.data(),
      out.scoreValue.data(),
      out.ownership.data(),
    ]);
    out.policy.dispose();
    out.policyPass.dispose();
    out.value.dispose();
    out.scoreValue.dispose();
    out.ownership.dispose();

    // policy [1,19,19,C] NHWC에서 채널 0 추출
    const C = model.policyOutChannels;
    const policyLogits = new Float32Array(BOARD_AREA);
    for (let pos = 0; pos < BOARD_AREA; pos++) policyLogits[pos] = policyArr[pos * C];
    const passLogit = passArr[0];

    const evaled = postprocessKataGoV8({
      nextPlayer: p.currentPlayer,
      valueLogits: valueArr,
      scoreValue: scoreArr,
      postProcessParams: model.postProcessParams,
    });

    // ownership은 현재 두는 쪽 관점 → 흑 관점으로 변환
    const sign = p.currentPlayer === 'black' ? 1 : -1;
    const ownershipBlack = new Float32Array(BOARD_AREA);
    for (let pos = 0; pos < BOARD_AREA; pos++) ownershipBlack[pos] = sign * ownershipArr[pos];

    return {
      policyLogits,
      passLogit,
      winrateBlack: evaled.blackWinProb,
      scoreLeadBlack: evaled.blackScoreLead,
      ownershipBlack,
    };
  } finally {
    spatial.dispose();
    global.dispose();
    meta?.dispose();
  }
}

// 합법 수 위에서 temperature 샘플링. 패스는 샘플링에서 제외하고 확률만 보고.
// legalMask: 메인 스레드가 패(동형반복)·자살수까지 검증한 361칸 마스크 (1=합법)
function samplePolicy(
  policyLogits: Float32Array,
  passLogit: number,
  legalMask: Uint8Array,
  temperature: number
): { movePos: number; passProb: number; bestProb: number } {
  // softmax(전체 362) 기준 패스 확률 계산
  let maxAll = passLogit;
  for (let i = 0; i < BOARD_AREA; i++) if (policyLogits[i] > maxAll) maxAll = policyLogits[i];
  let sumAll = Math.exp(passLogit - maxAll);
  let bestProbNumer = 0;
  for (let i = 0; i < BOARD_AREA; i++) {
    const e = Math.exp(policyLogits[i] - maxAll);
    sumAll += e;
    if (legalMask[i] && e > bestProbNumer) bestProbNumer = e;
  }
  const passProb = Math.exp(passLogit - maxAll) / sumAll;
  const bestProb = bestProbNumer / sumAll;

  const T = Math.max(0.05, temperature);
  let maxLegal = -Infinity;
  for (let i = 0; i < BOARD_AREA; i++) {
    if (legalMask[i] && policyLogits[i] > maxLegal) maxLegal = policyLogits[i];
  }
  if (!Number.isFinite(maxLegal)) return { movePos: -1, passProb, bestProb };

  let sum = 0;
  const weights = new Float64Array(BOARD_AREA);
  for (let i = 0; i < BOARD_AREA; i++) {
    if (!legalMask[i]) continue;
    const w = Math.exp((policyLogits[i] - maxLegal) / T);
    weights[i] = w;
    sum += w;
  }
  let r = Math.random() * sum;
  for (let i = 0; i < BOARD_AREA; i++) {
    if (weights[i] === 0) continue;
    r -= weights[i];
    if (r <= 0) return { movePos: i, passProb, bestProb };
  }
  return { movePos: -1, passProb, bestProb };
}

// ── 메시지 루프 ────────────────────────────────────────────────
let queue: Promise<void> = Promise.resolve();

async function handle(msg: InMsg): Promise<void> {
  if (msg.type === 'init') {
    try {
      await handleInit(msg);
    } catch (err) {
      post({ type: 'init_error', message: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (msg.type === 'genmove') {
    try {
      const r = await runForward(msg, msg.profile);
      const { movePos, passProb, bestProb } = samplePolicy(
        r.policyLogits,
        r.passLogit,
        msg.legalMask,
        msg.temperature ?? 1.0
      );
      post(
        {
          type: 'genmove_result',
          id: msg.id,
          ok: true,
          movePos,
          passProb,
          bestProb,
          winrateBlack: r.winrateBlack,
          scoreLeadBlack: r.scoreLeadBlack,
          ownershipBlack: r.ownershipBlack,
        },
        [r.ownershipBlack.buffer]
      );
    } catch (err) {
      post({ type: 'genmove_result', id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (msg.type === 'evalpos') {
    try {
      const r = await runForward(msg, msg.profile);
      post(
        {
          type: 'evalpos_result',
          id: msg.id,
          ok: true,
          winrateBlack: r.winrateBlack,
          scoreLeadBlack: r.scoreLeadBlack,
          ownershipBlack: r.ownershipBlack,
        },
        [r.ownershipBlack.buffer]
      );
    } catch (err) {
      post({ type: 'evalpos_result', id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

self.onmessage = (ev: MessageEvent<InMsg>) => {
  const msg = ev.data;
  queue = queue.then(() => handle(msg));
};
