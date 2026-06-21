// AI — KataGo Human SL 모델(브라우저 추론, 워커) + 휴리스틱 폴백.
// 엔진은 1 visit 정책 샘플링으로 18급~9단의 "사람 같은" 착수를 생성한다.
import { EMPTY, BLACK, WHITE, opponent } from './game.js';

// 난이도 목록: 18급 → 1급 (KataGo humanSLProfile 매핑)
// temp 1.0 = 해당 기력의 인간 플레이에 가장 가까운 샘플링 (KataGo 공식 가이드)
export const LEVELS = [];
for (let k = 18; k >= 1; k--) LEVELS.push({ label: `${k}급`, profile: `rank_${k}k`, temp: 1.0 });
export const DEFAULT_LEVEL = LEVELS.findIndex((l) => l.label === '5급');

const SIZE = 19;
const AREA = SIZE * SIZE;

// ── 엔진 워커 클라이언트 ────────────────────────────────────────
let worker = null;
let initPromise = null;
let engineReady = false;
let engineFailed = false;
let nextId = 1;
const pending = new Map();
let progressListener = null;

export function setEngineProgressListener(cb) {
  progressListener = cb;
}

export function engineState() {
  if (engineFailed) return 'failed';
  if (engineReady) return 'ready';
  if (initPromise) return 'loading';
  return 'idle';
}

export function prepareEngine() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const res = await fetch('/models/manifest.json');
    if (!res.ok) throw new Error(`모델 매니페스트 로드 실패: ${res.status}`);
    const manifest = await res.json();

    worker = new Worker('/js/engine-worker.js');
    worker.onmessage = (ev) => handleWorkerMessage(ev.data);
    worker.onerror = (e) => {
      const p = pending.get('init');
      if (p) {
        pending.delete('init');
        p.reject(new Error(`엔진 워커 오류: ${e.message || 'unknown'}`));
      }
    };

    const ready = new Promise((resolve, reject) => pending.set('init', { resolve, reject }));
    worker.postMessage({
      type: 'init',
      chunkUrls: manifest.chunks.map((c) => `/${c}`),
      totalBytes: manifest.totalBytes,
      wasmPrefix: '/tfjs/',
    });
    const info = await ready;
    engineReady = true;
    return info;
  })().catch((err) => {
    engineFailed = true;
    throw err;
  });
  return initPromise;
}

function handleWorkerMessage(msg) {
  if (msg.type === 'progress') {
    progressListener?.(msg);
    return;
  }
  if (msg.type === 'ready') {
    progressListener?.({ stage: 'ready', loaded: 1, total: 1, backend: msg.backend });
    const p = pending.get('init');
    if (p) {
      pending.delete('init');
      p.resolve(msg);
    }
    return;
  }
  if (msg.type === 'init_error') {
    const p = pending.get('init');
    if (p) {
      pending.delete('init');
      p.reject(new Error(msg.message));
    }
    return;
  }
  const p = pending.get(msg.id);
  if (p) {
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg);
    else p.reject(new Error(msg.error || '엔진 응답 오류'));
  }
}

function request(msg) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id });
  });
}

function positionPayload(game) {
  const snaps = game.snapshots;
  return {
    stones: Uint8Array.from(game.board),
    prevStones: snaps.length >= 1 ? Uint8Array.from(snaps[snaps.length - 1].board) : undefined,
    prevPrevStones: snaps.length >= 2 ? Uint8Array.from(snaps[snaps.length - 2].board) : undefined,
    moves: game.moves.map((m) => ({
      pos: m.pass ? -1 : m.y * SIZE + m.x,
      player: m.color === BLACK ? 'black' : 'white',
    })),
    currentPlayer: game.toMove === BLACK ? 'black' : 'white',
    komi: game.komi,
    rules: 'korean',
  };
}

function legalMaskFor(game) {
  const mask = new Uint8Array(AREA);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      if (game.isLegal(x, y)) mask[y * SIZE + x] = 1;
    }
  }
  return mask;
}

// 게임별 AI 저승률 연속 카운트 (기권 판단용)
const lowWinStreaks = new WeakMap();

async function engineMove(game, level) {
  const res = await request({
    type: 'genmove',
    profile: level.profile,
    temperature: level.temp,
    legalMask: legalMaskFor(game),
    ...positionPayload(game),
  });

  const aiColor = game.toMove;
  const aiWin = aiColor === BLACK ? res.winrateBlack : 1 - res.winrateBlack;

  // 기권: 종반에 승률이 바닥이면 깨끗하게 돌을 거둔다
  let streak = lowWinStreaks.get(game) ?? 0;
  if (game.moves.length > 120 && aiWin < 0.02) streak += 1;
  else streak = 0;
  lowWinStreaks.set(game, streak);
  if (streak >= 3) return { resign: true };

  // 패스: 인간 모델의 패스 판단은 신뢰도가 낮아(공식 권고) 보수적으로만
  const lastMove = game.moves[game.moves.length - 1];
  const opponentJustPassed = !!(lastMove && lastMove.pass);
  if (res.movePos < 0) return { pass: true };
  if (res.passProb > 0.95) return { pass: true };
  if (opponentJustPassed && (res.passProb > 0.25 || res.bestProb < 0.02)) return { pass: true };

  return { x: res.movePos % SIZE, y: (res.movePos / SIZE) | 0 };
}

// 계가 보조: 강한 프로필(9단)의 ownership으로 죽은 돌 추정 (흑 관점 Float32Array(361))
export async function getOwnership(game) {
  try {
    await prepareEngine();
    const res = await request({ type: 'evalpos', profile: 'rank_9d', ...positionPayload(game) });
    return res.ownershipBlack;
  } catch {
    return null;
  }
}

// ── 공개 API: 착수 생성 (엔진 실패 시 휴리스틱 폴백) ──────────────
export async function getAIMove(game, levelIndex) {
  const level = LEVELS[Math.max(0, Math.min(LEVELS.length - 1, levelIndex))];
  const minDelay = new Promise((r) => setTimeout(r, 500)); // 너무 빨리 두면 어색하니 최소 지연

  try {
    await prepareEngine();
    const [move] = await Promise.all([engineMove(game, level), minDelay]);
    return move;
  } catch (err) {
    console.warn('엔진을 사용할 수 없어 보조 AI로 둡니다:', err);
    await minDelay;
    return getHeuristicMove(game, levelIndex);
  }
}

// ── 휴리스틱 폴백 (모델 로드 실패/미지원 브라우저용) ──────────────
function isOwnEye(game, x, y, color) {
  for (const [nx, ny] of game.neighbors(x, y)) {
    if (game.get(nx, ny) !== color) return false;
  }
  let enemyDiag = 0,
    totalDiag = 0;
  for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const nx = x + dx,
      ny = y + dy;
    if (!game.inBounds(nx, ny)) continue;
    totalDiag++;
    if (game.get(nx, ny) === opponent(color)) enemyDiag++;
  }
  if (totalDiag < 4) return enemyDiag === 0;
  return enemyDiag <= 1;
}

function scoreMove(game, x, y, color) {
  const enemy = opponent(color);
  let score = 0;

  const result = game.play(x, y);
  if (result.illegal) return -Infinity;

  score += result.captured.length * 30;

  const own = game.groupAndLiberties(x, y);
  if (own.liberties.size === 1) score -= 35;
  else score += Math.min(own.liberties.size, 4) * 2;

  for (const [nx, ny] of game.neighbors(x, y)) {
    if (game.get(nx, ny) === enemy) {
      const g = game.groupAndLiberties(nx, ny);
      if (g.liberties.size === 1) score += 10 + g.stones.length * 3;
      else if (g.liberties.size === 2) score += 4;
    }
  }

  game.undo();

  const moveNum = game.moves.length;
  const size = game.size;
  const edge = Math.min(x, y, size - 1 - x, size - 1 - y);
  if (moveNum < 40) {
    if (edge === 2 || edge === 3) score += 7;
    else if (edge <= 1) score -= 8;
    else if (edge > 5) score -= 2;
  } else if (edge === 0) score -= 3;

  for (const [nx, ny] of game.neighbors(x, y)) {
    if (game.get(nx, ny) === color) {
      const g = game.groupAndLiberties(nx, ny);
      if (g.liberties.size === 1) score += 18 + g.stones.length * 2;
    }
  }

  const last = game.lastMove();
  if (last) {
    const d = Math.abs(last.x - x) + Math.abs(last.y - y);
    score += Math.max(0, 8 - d) * 0.8;
  }

  return score;
}

function getHeuristicMove(game, levelIndex) {
  const color = game.toMove;
  const candidates = [];

  for (let y = 0; y < game.size; y++) {
    for (let x = 0; x < game.size; x++) {
      if (game.get(x, y) !== EMPTY) continue;
      if (isOwnEye(game, x, y, color)) continue;
      const s = scoreMove(game, x, y, color);
      if (s === -Infinity) continue;
      candidates.push({ x, y, s });
    }
  }

  if (candidates.length === 0) return { pass: true };

  candidates.sort((a, b) => b.s - a.s);

  const lastMoveWasPass = game.moves.length > 0 && game.moves[game.moves.length - 1].pass;
  if (lastMoveWasPass && candidates[0].s < 5 && game.moves.length > game.size * game.size * 0.5) {
    return { pass: true };
  }

  const t = levelIndex / (LEVELS.length - 1);
  const topK = Math.max(1, Math.round(20 - t * 19));
  const pool = candidates.slice(0, Math.min(topK, candidates.length));
  const pick = pool[Math.floor(Math.random() * pool.length)];
  return { x: pick.x, y: pick.y };
}
