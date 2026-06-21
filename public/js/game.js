// 바둑 룰 엔진 — 착수, 따냄, 자살수 금지, 패(동형반복 금지), 무르기, 계가.
// 한국룰: 집(territory) 계산, 호선 덤 6.5집, 접바둑 덤 0.5집.

export const EMPTY = 0;
export const BLACK = 1;
export const WHITE = 2;

export function opponent(color) {
  return color === BLACK ? WHITE : BLACK;
}

// ── Zobrist 해시 (동형반복/superko 검사용) ──────────────────────────
// 결정적 PRNG(mulberry32)로 매 로드마다 같은 테이블 생성.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}

const MAX_POINTS = 19 * 19;
const zobrist = (() => {
  const rng = mulberry32(0xBADA55);
  const table = [new Uint32Array(MAX_POINTS), new Uint32Array(MAX_POINTS),
                 new Uint32Array(MAX_POINTS), new Uint32Array(MAX_POINTS)];
  for (const t of table) for (let i = 0; i < MAX_POINTS; i++) t[i] = rng();
  return table; // [흑 h1, 백 h1, 흑 h2, 백 h2]
})();

// 접바둑 화점 배치 순서 (19줄 기준)
const HANDICAP_19 = [
  [15, 3], [3, 15], [15, 15], [3, 3],
  [9, 9], [3, 9], [15, 9], [9, 3], [9, 15],
];

export class Game {
  constructor({ size = 19, handicap = 0, komi = null } = {}) {
    this.size = size;
    this.handicap = handicap;
    this.komi = komi !== null ? komi : (handicap >= 2 ? 0.5 : 6.5);
    this.board = new Int8Array(size * size);
    this.toMove = BLACK;
    this.captures = { [BLACK]: 0, [WHITE]: 0 }; // 각 색이 잡은 상대 돌 수
    this.moves = [];        // {x,y,color} 또는 {pass:true,color}
    this.snapshots = [];    // 무르기용: 착수 직전 상태
    this.hash1 = 0; this.hash2 = 0;
    this.hashHistory = new Set();
    this.consecutivePasses = 0;

    this.handicapStones = [];
    if (handicap >= 2 && size === 19) {
      for (const [x, y] of HANDICAP_19.slice(0, Math.min(handicap, 9))) {
        this.setStone(x, y, BLACK);
        this.handicapStones.push([x, y]);
      }
      this.toMove = WHITE;
    }
    this.hashHistory.add(this.hashKey());
  }

  idx(x, y) { return y * this.size + x; }
  get(x, y) { return this.board[this.idx(x, y)]; }
  inBounds(x, y) { return x >= 0 && x < this.size && y >= 0 && y < this.size; }

  neighbors(x, y) {
    const out = [];
    if (x > 0) out.push([x - 1, y]);
    if (x < this.size - 1) out.push([x + 1, y]);
    if (y > 0) out.push([x, y - 1]);
    if (y < this.size - 1) out.push([x, y + 1]);
    return out;
  }

  setStone(x, y, color) {
    const i = this.idx(x, y);
    const prev = this.board[i];
    if (prev !== EMPTY) {
      this.hash1 ^= zobrist[prev - 1][i];
      this.hash2 ^= zobrist[prev + 1][i];
    }
    this.board[i] = color;
    if (color !== EMPTY) {
      this.hash1 ^= zobrist[color - 1][i];
      this.hash2 ^= zobrist[color + 1][i];
    }
  }

  hashKey() { return this.hash1 * 0x100000000 + this.hash2; }

  // 연결된 돌 무리와 활로 계산
  groupAndLiberties(x, y) {
    const color = this.get(x, y);
    if (color === EMPTY) return null;
    const stones = [];
    const liberties = new Set();
    const seen = new Set();
    const stack = [[x, y]];
    seen.add(this.idx(x, y));
    while (stack.length) {
      const [cx, cy] = stack.pop();
      stones.push([cx, cy]);
      for (const [nx, ny] of this.neighbors(cx, cy)) {
        const ni = this.idx(nx, ny);
        const v = this.board[ni];
        if (v === EMPTY) {
          liberties.add(ni);
        } else if (v === color && !seen.has(ni)) {
          seen.add(ni);
          stack.push([nx, ny]);
        }
      }
    }
    return { color, stones, liberties };
  }

  snapshot() {
    return {
      board: this.board.slice(),
      toMove: this.toMove,
      captures: { ...this.captures },
      hash1: this.hash1, hash2: this.hash2,
      consecutivePasses: this.consecutivePasses,
    };
  }

  restore(s) {
    this.board = s.board.slice();
    this.toMove = s.toMove;
    this.captures = { ...s.captures };
    this.hash1 = s.hash1; this.hash2 = s.hash2;
    this.consecutivePasses = s.consecutivePasses;
  }

  // 착수 시도. 성공 시 {captured} 반환, 실패 시 {illegal: 사유} 반환.
  play(x, y) {
    if (!this.inBounds(x, y)) return { illegal: 'out' };
    if (this.get(x, y) !== EMPTY) return { illegal: 'occupied' };

    const color = this.toMove;
    const enemy = opponent(color);
    const before = this.snapshot();

    this.setStone(x, y, color);

    // 상대 사석 제거
    const captured = [];
    for (const [nx, ny] of this.neighbors(x, y)) {
      if (this.get(nx, ny) !== enemy) continue;
      const g = this.groupAndLiberties(nx, ny);
      if (g.liberties.size === 0) {
        for (const [sx, sy] of g.stones) {
          if (this.get(sx, sy) === enemy) {
            this.setStone(sx, sy, EMPTY);
            captured.push([sx, sy]);
          }
        }
      }
    }

    // 자살수 검사
    const own = this.groupAndLiberties(x, y);
    if (own.liberties.size === 0) {
      this.restore(before);
      return { illegal: 'suicide' };
    }

    // 동형반복(패 포함) 검사
    const key = this.hashKey();
    if (this.hashHistory.has(key)) {
      this.restore(before);
      return { illegal: 'ko' };
    }

    // 확정
    this.captures[color] += captured.length;
    this.consecutivePasses = 0;
    this.snapshots.push(before);
    this.hashHistory.add(key);
    this.moves.push({ x, y, color });
    this.toMove = enemy;
    return { captured };
  }

  pass() {
    const before = this.snapshot();
    this.snapshots.push(before);
    this.moves.push({ pass: true, color: this.toMove });
    this.consecutivePasses += 1;
    this.toMove = opponent(this.toMove);
  }

  // 마지막 수 무르기 (한 수). 성공 시 true.
  undo() {
    if (this.moves.length === 0) return false;
    const lastMove = this.moves.pop();
    const s = this.snapshots.pop();
    if (!lastMove.pass) this.hashHistory.delete(this.hashKey());
    this.restore(s);
    return true;
  }

  isLegal(x, y) {
    if (!this.inBounds(x, y) || this.get(x, y) !== EMPTY) return false;
    const before = this.snapshot();
    const result = this.play(x, y);
    if (result.illegal) return false;
    // play()가 성공했으므로 되돌린다
    this.moves.pop();
    this.snapshots.pop();
    this.hashHistory.delete(this.hashKey());
    this.restore(before);
    return true;
  }

  legalMoves() {
    const out = [];
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        if (this.isLegal(x, y)) out.push([x, y]);
      }
    }
    return out;
  }

  // 마지막으로 실제 놓인 돌 (마지막 수 표시용)
  lastMove() {
    for (let i = this.moves.length - 1; i >= 0; i--) {
      if (!this.moves[i].pass) return this.moves[i];
    }
    return null;
  }

  get gameOver() { return this.consecutivePasses >= 2; }
}

// ── 계가 (한국룰: 집 + 사석 + 덤) ──────────────────────────────────
// deadIndices: 죽은 돌로 표시된 교점 인덱스 Set
export function computeScore(game, deadIndices = new Set()) {
  const size = game.size;
  const n = size * size;

  // 죽은 돌을 들어낸 가상 바둑판
  const board = game.board.slice();
  const deadByColor = { [BLACK]: 0, [WHITE]: 0 };
  for (const i of deadIndices) {
    const c = board[i];
    if (c !== EMPTY) {
      deadByColor[c] += 1;
      board[i] = EMPTY;
    }
  }

  // 빈 영역 flood fill → 단일 색으로만 둘러싸이면 그 색의 집
  const territory = { [BLACK]: 0, [WHITE]: 0 };
  const owner = new Int8Array(n); // 시각화용: 0 없음, 1 흑집, 2 백집
  const visited = new Uint8Array(n);

  for (let start = 0; start < n; start++) {
    if (board[start] !== EMPTY || visited[start]) continue;
    const region = [];
    const borders = new Set();
    const stack = [start];
    visited[start] = 1;
    while (stack.length) {
      const i = stack.pop();
      region.push(i);
      const x = i % size, y = (i / size) | 0;
      const neigh = [];
      if (x > 0) neigh.push(i - 1);
      if (x < size - 1) neigh.push(i + 1);
      if (y > 0) neigh.push(i - size);
      if (y < size - 1) neigh.push(i + size);
      for (const ni of neigh) {
        if (board[ni] === EMPTY) {
          if (!visited[ni]) { visited[ni] = 1; stack.push(ni); }
        } else {
          borders.add(board[ni]);
        }
      }
    }
    if (borders.size === 1) {
      const c = borders.has(BLACK) ? BLACK : WHITE;
      territory[c] += region.length;
      for (const i of region) owner[i] = c;
    }
  }

  // 포로 = 대국 중 따낸 돌 + 계가 시 들어낸 죽은 돌
  const blackPrisoners = game.captures[BLACK] + deadByColor[WHITE];
  const whitePrisoners = game.captures[WHITE] + deadByColor[BLACK];

  const blackScore = territory[BLACK] + blackPrisoners;
  const whiteScore = territory[WHITE] + whitePrisoners + game.komi;
  const margin = Math.abs(blackScore - whiteScore);
  const winner = blackScore > whiteScore ? BLACK : WHITE;

  return {
    territory, owner,
    blackPrisoners, whitePrisoners,
    blackScore, whiteScore,
    komi: game.komi,
    winner, margin,
    resultText: `${winner === BLACK ? '흑' : '백'} ${margin}집 승`,
  };
}
