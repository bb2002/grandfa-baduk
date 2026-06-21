// SGF 기보 생성/다운로드 + localStorage 자동 저장
import { BLACK } from './game.js';

const SGF_COORDS = 'abcdefghijklmnopqrs';

export function toSGF(game, { playerColor, levelLabel, result = '' } = {}) {
  const date = new Date().toISOString().slice(0, 10);
  const pb = playerColor === BLACK ? '할아버지' : `AI (${levelLabel})`;
  const pw = playerColor === BLACK ? `AI (${levelLabel})` : '할아버지';

  let sgf = `(;GM[1]FF[4]CA[UTF-8]AP[grandfa-baduk]SZ[${game.size}]` +
    `KM[${game.komi}]RU[Korean]PB[${pb}]PW[${pw}]DT[${date}]`;
  if (game.handicap >= 2 && game.handicapStones.length) {
    sgf += `HA[${game.handicap}]AB`;
    for (const [x, y] of game.handicapStones) {
      sgf += `[${SGF_COORDS[x]}${SGF_COORDS[y]}]`;
    }
  }
  if (result) sgf += `RE[${result}]`;

  for (const m of game.moves) {
    const c = m.color === BLACK ? 'B' : 'W';
    sgf += m.pass ? `;${c}[]` : `;${c}[${SGF_COORDS[m.x]}${SGF_COORDS[m.y]}]`;
  }
  return sgf + ')';
}

export function downloadSGF(game, meta) {
  const sgf = toSGF(game, meta);
  const date = new Date().toISOString().slice(0, 10);
  const blob = new Blob([sgf], { type: 'application/x-go-sgf' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `바둑기보_${date}_${meta.levelLabel || ''}.sgf`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ── 진행 중 대국 자동 저장 ─────────────────────────────────────────
const SAVE_KEY = 'grandfa-baduk.current';

export function saveCurrentGame(game, settings) {
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify({
      v: 1,
      size: game.size,
      handicap: game.handicap,
      komi: game.komi,
      moves: game.moves,
      settings,
      savedAt: Date.now(),
    }));
  } catch { /* 저장 실패는 치명적이지 않음 */ }
}

export function loadSavedGame() {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (data.v !== 1 || !Array.isArray(data.moves)) return null;
    return data;
  } catch {
    return null;
  }
}

export function clearSavedGame() {
  try { localStorage.removeItem(SAVE_KEY); } catch { /* noop */ }
}
