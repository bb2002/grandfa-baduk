// KataGo Human SL 모델의 humanSLProfile → 192차원 메타 입력 벡터 인코딩.
// KataGo python/katago/game/sgfmetadata.py (get_metadata_row) 와
// cpp/neuralnet/sgfmetadata.cpp (makeBasicRankProfile, getProfile) 의 충실한 포팅.
import type { Player } from './vendor/shim-types';

export const META_INPUT_NUM_CHANNELS = 192;

const SOURCE_KGS = 2;

interface SGFMetadata {
  inverseBRank: number; // 9d=1 … 1d=9, 1k=10 … 20k=29
  inverseWRank: number;
  bIsHuman: boolean;
  wIsHuman: boolean;
  gameIsUnrated: boolean;
  gameRatednessIsUnknown: boolean;
  tcIsByoYomi: boolean;
  mainTimeSeconds: number;
  periodTimeSeconds: number;
  byoYomiPeriods: number;
  canadianMoves: number;
  gameDateDays: number; // 1970-01-01 기준 경과일
  source: number;
}

function daysSinceEpoch(year: number, month: number, day: number): number {
  return Math.round(Date.UTC(year, month - 1, day) / 86400000);
}

// sgfmetadata.cpp makeBasicRankProfile과 동일 (KGS 소스, 비요미 20분+30초×5)
function makeBasicRankProfile(inverseRank: number, preAZ: boolean): SGFMetadata {
  return {
    inverseBRank: inverseRank,
    inverseWRank: inverseRank,
    bIsHuman: true,
    wIsHuman: true,
    gameIsUnrated: false,
    gameRatednessIsUnknown: true,
    tcIsByoYomi: true,
    mainTimeSeconds: 1200,
    periodTimeSeconds: 30,
    byoYomiPeriods: 5,
    canadianMoves: 0,
    gameDateDays: preAZ ? daysSinceEpoch(2016, 9, 1) : daysSinceEpoch(2020, 3, 1),
    source: SOURCE_KGS,
  };
}

// "rank_5d" / "preaz_3k" 형식의 프로필명 파싱 (sgfmetadata.cpp getProfile의 부분집합)
export function getProfileMetadata(profileName: string): SGFMetadata {
  const m = /^(rank|preaz)_(\d{1,2})([dk])$/.exec(profileName);
  if (!m) throw new Error(`Unsupported humanSLProfile: ${profileName}`);
  const n = Number(m[2]);
  let inverseRank: number;
  if (m[3] === 'd') {
    if (n < 1 || n > 9) throw new Error(`Invalid dan rank: ${profileName}`);
    inverseRank = 10 - n; // 9d=1 … 1d=9
  } else {
    if (n < 1 || n > 20) throw new Error(`Invalid kyu rank: ${profileName}`);
    inverseRank = 9 + n; // 1k=10 … 20k=29
  }
  return makeBasicRankProfile(inverseRank, m[1] === 'preaz');
}

// sgfmetadata.py get_metadata_row와 동일한 192-float 행 생성
export function fillMetadataRow(meta: SGFMetadata, nextPlayer: Player, boardArea: number, out: Float32Array): void {
  if (out.length !== META_INPUT_NUM_CHANNELS) throw new Error('meta row buffer must be length 192');
  out.fill(0);

  const plaIsWhite = nextPlayer === 'white';
  const plaIsHuman = plaIsWhite ? meta.wIsHuman : meta.bIsHuman;
  const oppIsHuman = plaIsWhite ? meta.bIsHuman : meta.wIsHuman;
  out[0] = plaIsHuman ? 1 : 0;
  out[1] = oppIsHuman ? 1 : 0;
  // [2..5]: unranked/rankUnknown 플래그 — 기본 프로필에서는 모두 false → 0

  const RANK_START_IDX = 6;
  const RANK_LEN_PER_PLA = 34;
  const invPlaRank = plaIsWhite ? meta.inverseWRank : meta.inverseBRank;
  const invOppRank = plaIsWhite ? meta.inverseBRank : meta.inverseWRank;
  for (let i = 0; i < Math.min(invPlaRank, RANK_LEN_PER_PLA); i++) out[RANK_START_IDX + i] = 1;
  for (let i = 0; i < Math.min(invOppRank, RANK_LEN_PER_PLA); i++) out[RANK_START_IDX + RANK_LEN_PER_PLA + i] = 1;

  out[74] = meta.gameRatednessIsUnknown ? 0.5 : meta.gameIsUnrated ? 1.0 : 0.0;

  // [75..81] 시간제 one-hot: 우리 프로필은 항상 비요미
  out[79] = meta.tcIsByoYomi ? 1 : 0;
  if (!meta.tcIsByoYomi) out[75] = 1; // tcIsUnknown fallback

  const mainTimeCapped = Math.min(Math.max(meta.mainTimeSeconds, 0), 3 * 86400);
  const periodTimeCapped = Math.min(Math.max(meta.periodTimeSeconds, 0), 86400);
  out[82] = 0.4 * (Math.log(mainTimeCapped + 60.0) - 6.5);
  out[83] = 0.3 * (Math.log(periodTimeCapped + 1.0) - 3.0);
  const byoYomiCapped = Math.min(Math.max(meta.byoYomiPeriods, 0), 50);
  const canadianCapped = Math.min(Math.max(meta.canadianMoves, 0), 50);
  out[84] = 0.5 * (Math.log(byoYomiCapped + 2.0) - 1.5);
  out[85] = 0.25 * (Math.log(canadianCapped + 2.0) - 1.5);

  // [86] 판 크기 — export 시 feature_mask로 0이 되지만 원본과 동일하게 채워둔다
  out[86] = 0.5 * Math.log(boardArea / 361.0);

  // [87..150] 날짜의 sin/cos 32주기 인코딩
  const DATE_START_IDX = 87;
  const DATE_LEN = 32;
  let period = 7.0;
  const factor = Math.pow(80000.0, 1.0 / (DATE_LEN - 1));
  const twopi = 6.283185307179586476925;
  for (let i = 0; i < DATE_LEN; i++) {
    const numRevolutions = meta.gameDateDays / period;
    out[DATE_START_IDX + i * 2 + 0] = Math.cos(numRevolutions * twopi);
    out[DATE_START_IDX + i * 2 + 1] = Math.sin(numRevolutions * twopi);
    period *= factor;
  }

  // [151..166] 출처 one-hot
  out[151 + meta.source] = 1;
}

export function metadataRowForProfile(profileName: string, nextPlayer: Player, boardArea = 361): Float32Array {
  const out = new Float32Array(META_INPUT_NUM_CHANNELS);
  fillMetadataRow(getProfileMetadata(profileName), nextPlayer, boardArea, out);
  return out;
}
