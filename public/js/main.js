// 할아버지 바둑 — 앱 메인 로직 (화면 전환, 대국 진행, 계가, 저장)
import { Game, computeScore, BLACK, WHITE, opponent } from './game.js';
import { Board } from './board.js';
import {
  LEVELS,
  DEFAULT_LEVEL,
  getAIMove,
  getOwnership,
  prepareEngine,
  setEngineProgressListener,
} from './ai.js';
import { Sounds } from './sound.js';
import { downloadSGF, saveCurrentGame, loadSavedGame, clearSavedGame } from './sgf.js';

const $ = (id) => document.getElementById(id);

const SETTINGS_KEY = 'grandfa-baduk.settings';

const app = {
  game: null,
  board: null,
  sounds: new Sounds(),
  phase: 'home',          // home | setup | play | scoring | over
  ghost: null,            // 착수 확인 대기 중인 자리 {x,y}
  deadMarks: new Set(),
  aiThinking: false,
  // 설정
  levelIndex: DEFAULT_LEVEL,
  playerColor: BLACK,
  handicap: 0,            // 0=호선, 2~9=접바둑
};

// ── 설정 저장/복원 ──────────────────────────────────────────────
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    if (Number.isInteger(s.levelIndex) && s.levelIndex >= 0 && s.levelIndex < LEVELS.length) {
      app.levelIndex = s.levelIndex;
    }
    if (s.playerColor === BLACK || s.playerColor === WHITE) app.playerColor = s.playerColor;
    if (Number.isInteger(s.handicap)) app.handicap = s.handicap;
    if (typeof s.sound === 'boolean') app.sounds.enabled = s.sound;
  } catch { /* 기본값 사용 */ }
}

function persistSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      levelIndex: app.levelIndex,
      playerColor: app.playerColor,
      handicap: app.handicap,
      sound: app.sounds.enabled,
    }));
  } catch { /* noop */ }
}

// ── 화면 전환 ──────────────────────────────────────────────────
function showScreen(name) {
  for (const s of ['home', 'setup', 'game']) {
    $(`screen-${s}`).classList.toggle('hidden', s !== name);
  }
  if (name === 'game' && app.board) app.board.fit();
}

// ── 오버레이 (결과 발표 / 확인 대화) ─────────────────────────────
function showOverlay(message, detail, buttons) {
  $('overlay-message').textContent = message;
  $('overlay-detail').textContent = detail || '';
  const wrap = $('overlay-buttons');
  wrap.innerHTML = '';
  for (const { label, primary, onClick } of buttons) {
    const b = document.createElement('button');
    b.className = `btn btn-xl${primary ? ' btn-primary' : ''}`;
    b.textContent = label;
    b.addEventListener('click', () => { hideOverlay(); onClick?.(); });
    wrap.appendChild(b);
  }
  $('overlay').classList.remove('hidden');
}

function hideOverlay() { $('overlay').classList.add('hidden'); }

function askConfirm(message, detail = '') {
  return new Promise((resolve) => {
    showOverlay(message, detail, [
      { label: '예', primary: true, onClick: () => resolve(true) },
      { label: '아니요', onClick: () => resolve(false) },
    ]);
  });
}

// ── 대국 시작/이어두기 ──────────────────────────────────────────
function startNewGame() {
  app.game = new Game({ size: 19, handicap: app.handicap });
  app.ghost = null;
  app.deadMarks = new Set();
  app.phase = 'play';
  clearSavedGame();
  persistSettings();
  showScreen('game');
  updateUI();
  maybeRunAI();
}

function continueSavedGame() {
  const data = loadSavedGame();
  if (!data) return;
  const game = new Game({ size: data.size, handicap: data.handicap, komi: data.komi });
  for (const m of data.moves) {
    if (m.pass) game.pass();
    else {
      const r = game.play(m.x, m.y);
      if (r.illegal) { // 저장 데이터 손상 — 새 대국으로
        clearSavedGame();
        return startNewGame();
      }
    }
  }
  const s = data.settings || {};
  if (Number.isInteger(s.levelIndex) && s.levelIndex >= 0 && s.levelIndex < LEVELS.length) {
    app.levelIndex = s.levelIndex;
  }
  if (s.playerColor === BLACK || s.playerColor === WHITE) app.playerColor = s.playerColor;
  app.handicap = data.handicap;
  app.game = game;
  app.ghost = null;
  app.deadMarks = new Set();
  app.phase = game.gameOver ? 'scoring' : 'play';
  showScreen('game');
  updateUI();
  maybeRunAI();
}

function autoSave() {
  if (app.game && app.phase !== 'over') {
    saveCurrentGame(app.game, { levelIndex: app.levelIndex, playerColor: app.playerColor });
  }
}

// ── 착수 흐름 ──────────────────────────────────────────────────
function onPointClick(x, y) {
  if (app.phase === 'scoring') return toggleDeadGroup(x, y);
  if (app.phase !== 'play' || app.aiThinking) return;
  if (app.game.toMove !== app.playerColor) return;

  if (app.game.get(x, y) !== 0) return;

  // 같은 자리 다시 누르면 확정, 다른 자리면 고스트 이동
  if (app.ghost && app.ghost.x === x && app.ghost.y === y) {
    confirmMove();
  } else {
    if (!app.game.isLegal(x, y)) {
      flashStatus('그 자리에는 둘 수 없습니다');
      return;
    }
    app.ghost = { x, y };
    updateUI();
  }
}

function confirmMove() {
  if (!app.ghost || app.phase !== 'play' || app.aiThinking) return;
  const { x, y } = app.ghost;
  app.ghost = null;

  const result = app.game.play(x, y);
  if (result.illegal) {
    flashStatus(result.illegal === 'ko' ? '패입니다. 다른 곳에 두세요' : '그 자리에는 둘 수 없습니다');
    updateUI();
    return;
  }

  app.sounds.stone();
  if (result.captured.length) app.sounds.capture(result.captured.length);
  autoSave();
  updateUI();
  maybeRunAI();
}

async function maybeRunAI() {
  if (app.phase !== 'play' || app.game.gameOver) return;
  if (app.game.toMove === app.playerColor) return;

  app.aiThinking = true;
  updateUI();

  try {
    const move = await getAIMove(app.game, app.levelIndex);
    app.aiThinking = false;
    if (app.phase !== 'play') return; // 그 사이 화면이 바뀌었으면 무시

    if (move.resign) {
      finishGame({
        winner: app.playerColor,
        resultText: `${app.playerColor === BLACK ? '흑' : '백'} 불계승 (상대 기권)`,
        byResign: true,
      });
      return;
    }

    if (move.pass) {
      app.game.pass();
      if (app.game.gameOver) {
        autoSave();
        enterScoring();
        return;
      }
      flashStatus('상대가 한 수 쉬었습니다');
    } else {
      const r = app.game.play(move.x, move.y);
      if (r.illegal) { // 안전망: AI가 비합법 수를 내면 패스 처리
        app.game.pass();
      } else {
        app.sounds.stone();
        if (r.captured.length) {
          app.sounds.capture(r.captured.length);
          flashStatus(`상대가 ${r.captured.length}점을 따냈습니다`);
        }
      }
    }
    autoSave();
    updateUI();
  } catch (err) {
    app.aiThinking = false;
    console.error('AI 오류:', err);
    flashStatus('상대가 잠시 고민에 빠졌습니다. 다시 시도해 주세요');
    updateUI();
  }
}

function onPass() {
  if (app.phase !== 'play' || app.aiThinking || app.game.toMove !== app.playerColor) return;
  app.ghost = null;
  app.game.pass();
  autoSave();
  if (app.game.gameOver) {
    enterScoring();
    return;
  }
  updateUI();
  maybeRunAI();
}

function onUndo() {
  if (app.phase === 'scoring') return;
  if (app.phase !== 'play' || app.aiThinking) return;
  app.ghost = null;
  if (app.game.moves.length === 0) return;
  // 보통 AI 수 + 내 수 = 2수를 무른다. 내 차례로 돌아오면 멈춘다.
  app.game.undo();
  if (app.game.toMove !== app.playerColor && app.game.moves.length > 0) {
    app.game.undo();
  }
  autoSave();
  updateUI();
  maybeRunAI();
}

async function onResign() {
  if (app.phase !== 'play') return;
  const ok = await askConfirm('정말 기권하시겠습니까?');
  if (!ok) { updateUI(); return; }
  finishGame({
    winner: opponent(app.playerColor),
    resultText: `${opponent(app.playerColor) === BLACK ? '흑' : '백'} 불계승`,
    byResign: true,
  });
}

// ── 계가 ──────────────────────────────────────────────────────
async function enterScoring() {
  app.phase = 'scoring';
  app.ghost = null;
  app.deadMarks = new Set();
  flashStatus('대국이 끝났습니다. 죽은 돌을 확인해 주세요');
  updateUI();

  // AI가 죽은 돌을 미리 추정해 표시 (그룹 단위, 할아버지가 눌러서 수정 가능)
  const ownership = await getOwnership(app.game);
  if (!ownership || app.phase !== 'scoring') return;
  const g = app.game;
  const visited = new Set();
  for (let y = 0; y < g.size; y++) {
    for (let x = 0; x < g.size; x++) {
      const i = g.idx(x, y);
      const color = g.board[i];
      if (color === 0 || visited.has(i)) continue;
      const group = g.groupAndLiberties(x, y);
      let sum = 0;
      for (const [sx, sy] of group.stones) {
        const si = g.idx(sx, sy);
        visited.add(si);
        sum += ownership[si]; // 흑 관점
      }
      const avg = sum / group.stones.length;
      const dead = (color === BLACK && avg < -0.45) || (color === WHITE && avg > 0.45);
      if (dead) for (const [sx, sy] of group.stones) app.deadMarks.add(g.idx(sx, sy));
    }
  }
  updateUI();
}

function toggleDeadGroup(x, y) {
  const g = app.game.groupAndLiberties(x, y);
  if (!g) return;
  const indices = g.stones.map(([sx, sy]) => app.game.idx(sx, sy));
  const marking = !app.deadMarks.has(indices[0]);
  for (const i of indices) {
    if (marking) app.deadMarks.add(i);
    else app.deadMarks.delete(i);
  }
  updateUI();
}

function onScoreDone() {
  const score = computeScore(app.game, app.deadMarks);
  finishGame(score);
}

function onScoreCancel() {
  // 두 번의 패스를 무르고 대국 재개
  app.game.undo();
  app.game.undo();
  app.phase = 'play';
  app.deadMarks = new Set();
  autoSave();
  updateUI();
  maybeRunAI();
}

function finishGame(score) {
  app.phase = 'over';
  clearSavedGame();

  const playerWon = score.winner === app.playerColor;
  const title = playerWon ? '🎉 할아버지 승리!' : '아쉽게 졌습니다';
  let detail = score.resultText;
  if (!score.byResign && score.blackScore !== undefined) {
    detail = `흑: ${score.blackScore}집  ·  백: ${score.whiteScore}집 (덤 ${score.komi}집 포함)\n${score.resultText}`;
  }

  const resultForSGF = score.byResign
    ? `${score.winner === BLACK ? 'B' : 'W'}+R`
    : `${score.winner === BLACK ? 'B' : 'W'}+${score.margin}`;

  updateUI();
  showOverlay(title, detail, [
    { label: '한 판 더 두기', primary: true, onClick: () => { showScreen('setup'); app.phase = 'setup'; updateSetupUI(); } },
    { label: '기보 저장', onClick: () => {
        downloadSGF(app.game, { playerColor: app.playerColor, levelLabel: LEVELS[app.levelIndex].label, result: resultForSGF });
        goHome();
      } },
    { label: '처음으로', onClick: goHome },
  ]);
}

function goHome() {
  app.phase = 'home';
  app.game = null;
  showScreen('home');
  updateHomeUI();
}

// ── UI 갱신 ────────────────────────────────────────────────────
let statusTimer = null;
function flashStatus(msg) {
  const el = $('status');
  el.textContent = msg;
  el.classList.add('alert');
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { el.classList.remove('alert'); updateStatus(); }, 2500);
}

function updateStatus() {
  const el = $('status');
  if (!app.game) return;
  if (app.phase === 'scoring') {
    el.textContent = '죽은 돌을 눌러 표시한 뒤 [계가 확정]을 눌러 주세요';
  } else if (app.phase === 'over') {
    el.textContent = '대국이 끝났습니다';
  } else if (app.aiThinking) {
    el.textContent = '상대가 생각하고 있습니다…';
  } else if (app.game.toMove === app.playerColor) {
    el.textContent = app.ghost ? '한 번 더 누르면 착수합니다' : '할아버지 차례입니다';
  } else {
    el.textContent = '상대 차례입니다';
  }
}

function updateUI() {
  if (!app.game || !app.board) return;
  const g = app.game;

  // 계가 중이면 실시간 집 미리보기
  let owner = null;
  if (app.phase === 'scoring') {
    owner = computeScore(g, app.deadMarks).owner;
  }

  const last = g.lastMove();
  app.board.setState({
    grid: g.board,
    last: last ? [last.x, last.y] : null,
    ghost: app.ghost ? { ...app.ghost, color: app.playerColor } : null,
    deadMarks: app.deadMarks,
    owner,
    hoverColor: app.playerColor,
    interactive: (app.phase === 'play' && !app.aiThinking && g.toMove === app.playerColor)
      || app.phase === 'scoring',
  });

  $('info-level').textContent = `상대: ${LEVELS[app.levelIndex].label}`;
  $('info-move').textContent = `${g.moves.length}수`;
  $('cap-black').textContent = g.captures[BLACK];
  $('cap-white').textContent = g.captures[WHITE];

  $('btn-confirm').disabled = !app.ghost || app.phase !== 'play' || app.aiThinking;
  $('btn-undo').disabled = app.phase !== 'play' || app.aiThinking || g.moves.length === 0;
  $('btn-pass').disabled = app.phase !== 'play' || app.aiThinking || g.toMove !== app.playerColor;
  $('btn-resign').disabled = app.phase !== 'play';

  $('play-actions').classList.toggle('hidden', app.phase === 'scoring');
  $('btn-confirm').classList.toggle('hidden', app.phase === 'scoring');
  $('scoring-actions').classList.toggle('hidden', app.phase !== 'scoring');

  updateStatus();
}

function updateHomeUI() {
  const saved = loadSavedGame();
  $('btn-continue').classList.toggle('hidden', !saved || !saved.moves.length);
}

function updateSetupUI() {
  $('level-value').textContent = LEVELS[app.levelIndex].label;
  $('handicap-value').textContent = app.handicap >= 2 ? `${app.handicap}점` : '호선';
  $('komi-info').textContent = app.handicap >= 2 ? '덤: 백 0.5집' : '덤: 백 6.5집';
  for (const b of $('color-group').querySelectorAll('button')) {
    b.classList.toggle('selected', Number(b.dataset.color) === app.playerColor);
  }
}

function updateSoundButton() {
  $('btn-sound').textContent = app.sounds.enabled ? '🔊 소리 켬' : '🔇 소리 끔';
}

// ── 엔진 로딩 상태 표시 ─────────────────────────────────────────
function updateEngineStatus(p) {
  let text = '';
  if (p.stage === 'download') {
    const pct = Math.round((p.loaded / p.total) * 100);
    text = `바둑 AI 내려받는 중… ${pct}%`;
  } else if (p.stage === 'decompress' || p.stage === 'build') {
    text = '바둑 AI 준비 중…';
  } else if (p.stage === 'ready') {
    text = ''; // 준비 완료 — 표시 제거
  } else if (p.stage === 'failed') {
    text = '간단 AI 모드로 둡니다 (모델을 불러오지 못했습니다)';
  }
  for (const id of ['engine-status-home', 'engine-status-game']) {
    const el = $(id);
    el.textContent = text;
    el.classList.toggle('hidden', !text);
  }
}

// ── 이벤트 연결 ────────────────────────────────────────────────
function init() {
  loadSettings();

  app.board = new Board($('board'), { size: 19, onPointClick });

  // 모델 다운로드를 홈 화면에서부터 미리 시작 (최초 1회, 이후 브라우저 캐시)
  setEngineProgressListener(updateEngineStatus);
  prepareEngine().catch(() => updateEngineStatus({ stage: 'failed' }));

  // 홈
  $('btn-new').addEventListener('click', () => { app.phase = 'setup'; showScreen('setup'); updateSetupUI(); });
  $('btn-continue').addEventListener('click', continueSavedGame);

  // 설정
  $('level-down').addEventListener('click', () => { app.levelIndex = Math.max(0, app.levelIndex - 1); updateSetupUI(); });
  $('level-up').addEventListener('click', () => { app.levelIndex = Math.min(LEVELS.length - 1, app.levelIndex + 1); updateSetupUI(); });
  $('handicap-down').addEventListener('click', () => { app.handicap = app.handicap <= 2 ? 0 : app.handicap - 1; updateSetupUI(); });
  $('handicap-up').addEventListener('click', () => { app.handicap = app.handicap === 0 ? 2 : Math.min(9, app.handicap + 1); updateSetupUI(); });
  $('color-group').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-color]');
    if (b) { app.playerColor = Number(b.dataset.color); updateSetupUI(); }
  });
  $('btn-start').addEventListener('click', startNewGame);
  $('btn-setup-back').addEventListener('click', goHome);

  // 대국
  $('btn-confirm').addEventListener('click', confirmMove);
  $('btn-undo').addEventListener('click', onUndo);
  $('btn-pass').addEventListener('click', onPass);
  $('btn-resign').addEventListener('click', onResign);
  $('btn-score-done').addEventListener('click', onScoreDone);
  $('btn-score-cancel').addEventListener('click', onScoreCancel);
  $('btn-save-sgf').addEventListener('click', () => {
    if (app.game) downloadSGF(app.game, { playerColor: app.playerColor, levelLabel: LEVELS[app.levelIndex].label });
  });
  $('btn-sound').addEventListener('click', () => {
    app.sounds.enabled = !app.sounds.enabled;
    persistSettings();
    updateSoundButton();
  });
  $('btn-home').addEventListener('click', async () => {
    if (app.phase === 'play' && app.game.moves.length > 0) {
      const ok = await askConfirm('대국을 잠시 멈추고 나가시겠습니까?', '두던 판은 저장됩니다. 처음 화면에서 이어둘 수 있습니다.');
      if (!ok) { updateUI(); return; }
      autoSave();
    }
    goHome();
  });

  updateSoundButton();
  updateHomeUI();
  showScreen('home');
}

init();
