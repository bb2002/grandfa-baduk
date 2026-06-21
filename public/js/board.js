// 바둑판 캔버스 렌더러 — 큰 돌, 고대비, 고스트 돌(착수 확인), 죽은 돌 표시, 집 오버레이.
import { EMPTY, BLACK, WHITE } from './game.js';

const WOOD = '#dcb35c';
const WOOD_EDGE = '#c9a04e';
const LINE = '#5b4a21';

export class Board {
  constructor(canvas, { size = 19, onPointClick = null, showCoords = true } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.size = size;
    this.onPointClick = onPointClick;
    this.showCoords = showCoords;

    // 렌더 상태
    this.grid = new Int8Array(size * size);
    this.last = null;          // [x,y]
    this.ghost = null;         // {x,y,color}
    this.hover = null;         // [x,y]
    this.hoverColor = BLACK;
    this.deadMarks = new Set();// 죽은 돌 인덱스
    this.owner = null;         // Int8Array 집 오버레이
    this.interactive = true;

    canvas.addEventListener('pointerdown', (e) => this.handlePointer(e));
    canvas.addEventListener('pointermove', (e) => this.handleHover(e));
    canvas.addEventListener('pointerleave', () => { this.hover = null; this.render(); });

    this.resizeObserver = new ResizeObserver(() => this.fit());
    this.resizeObserver.observe(canvas.parentElement);
    this.fit();
  }

  setSize(size) {
    this.size = size;
    this.grid = new Int8Array(size * size);
    this.fit();
  }

  fit() {
    const parent = this.canvas.parentElement;
    const px = Math.min(parent.clientWidth, parent.clientHeight);
    if (px <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    this.cssSize = px;
    this.canvas.style.width = `${px}px`;
    this.canvas.style.height = `${px}px`;
    this.canvas.width = Math.round(px * dpr);
    this.canvas.height = Math.round(px * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    this.margin = this.showCoords ? px * 0.055 : px * 0.035;
    this.cell = (px - 2 * this.margin) / (this.size - 1);
    this.stoneR = this.cell * 0.47;
    this.render();
  }

  toPx(x, y) {
    return [this.margin + x * this.cell, this.margin + y * this.cell];
  }

  toGrid(e) {
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const x = Math.round((px - this.margin) / this.cell);
    const y = Math.round((py - this.margin) / this.cell);
    if (x < 0 || x >= this.size || y < 0 || y >= this.size) return null;
    const [cx, cy] = this.toPx(x, y);
    const dist = Math.hypot(px - cx, py - cy);
    if (dist > this.cell * 0.49) return null; // 교점에서 너무 멀면 무시 (오클릭 방지)
    return [x, y];
  }

  handlePointer(e) {
    if (!this.interactive || !this.onPointClick) return;
    const p = this.toGrid(e);
    if (p) this.onPointClick(p[0], p[1]);
  }

  handleHover(e) {
    if (!this.interactive) return;
    const p = this.toGrid(e);
    const changed = JSON.stringify(p) !== JSON.stringify(this.hover);
    if (changed) { this.hover = p; this.render(); }
  }

  setState({ grid, last, ghost, deadMarks, owner, hoverColor, interactive } = {}) {
    if (grid !== undefined) this.grid = grid;
    if (last !== undefined) this.last = last;
    if (ghost !== undefined) this.ghost = ghost;
    if (deadMarks !== undefined) this.deadMarks = deadMarks;
    if (owner !== undefined) this.owner = owner;
    if (hoverColor !== undefined) this.hoverColor = hoverColor;
    if (interactive !== undefined) this.interactive = interactive;
    this.render();
  }

  starPoints() {
    if (this.size === 19) {
      const pts = [];
      for (const a of [3, 9, 15]) for (const b of [3, 9, 15]) pts.push([a, b]);
      return pts;
    }
    if (this.size === 13) return [[3, 3], [9, 3], [3, 9], [9, 9], [6, 6]];
    if (this.size === 9) return [[2, 2], [6, 2], [2, 6], [6, 6], [4, 4]];
    return [];
  }

  render() {
    const ctx = this.ctx;
    const s = this.cssSize;
    if (!s) return;

    // 나무판
    ctx.clearRect(0, 0, s, s);
    const woodGrad = ctx.createLinearGradient(0, 0, s, s);
    woodGrad.addColorStop(0, WOOD);
    woodGrad.addColorStop(1, WOOD_EDGE);
    ctx.fillStyle = woodGrad;
    ctx.fillRect(0, 0, s, s);

    // 격자
    ctx.strokeStyle = LINE;
    ctx.lineWidth = Math.max(1, s / 600);
    const [x0, y0] = this.toPx(0, 0);
    const [x1, y1] = this.toPx(this.size - 1, this.size - 1);
    ctx.beginPath();
    for (let i = 0; i < this.size; i++) {
      const [vx] = this.toPx(i, 0);
      ctx.moveTo(vx, y0); ctx.lineTo(vx, y1);
      const [, hy] = this.toPx(0, i);
      ctx.moveTo(x0, hy); ctx.lineTo(x1, hy);
    }
    ctx.stroke();

    // 테두리 굵게
    ctx.lineWidth = Math.max(2, s / 300);
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);

    // 화점
    ctx.fillStyle = LINE;
    for (const [sx, sy] of this.starPoints()) {
      const [px, py] = this.toPx(sx, sy);
      ctx.beginPath();
      ctx.arc(px, py, Math.max(2.5, this.cell * 0.11), 0, Math.PI * 2);
      ctx.fill();
    }

    // 좌표
    if (this.showCoords) {
      ctx.fillStyle = '#6b5a2a';
      ctx.font = `${Math.max(10, this.margin * 0.42)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let i = 0; i < this.size; i++) {
        const [px] = this.toPx(i, 0);
        ctx.fillText(String(i + 1), px, this.margin * 0.4);
        const [, py] = this.toPx(0, i);
        ctx.fillText(String(i + 1), this.margin * 0.4, py);
      }
    }

    // 집 오버레이 (계가 화면)
    if (this.owner) {
      for (let i = 0; i < this.owner.length; i++) {
        if (this.owner[i] === EMPTY) continue;
        const [px, py] = this.toPx(i % this.size, (i / this.size) | 0);
        ctx.fillStyle = this.owner[i] === BLACK ? 'rgba(20,20,20,0.85)' : 'rgba(250,250,250,0.95)';
        const r = this.cell * 0.16;
        ctx.fillRect(px - r, py - r, r * 2, r * 2);
        ctx.strokeStyle = 'rgba(0,0,0,0.35)';
        ctx.lineWidth = 1;
        ctx.strokeRect(px - r, py - r, r * 2, r * 2);
      }
    }

    // 돌
    for (let i = 0; i < this.grid.length; i++) {
      const c = this.grid[i];
      if (c === EMPTY) continue;
      const x = i % this.size, y = (i / this.size) | 0;
      const dead = this.deadMarks.has(i);
      this.drawStone(x, y, c, dead ? 0.45 : 1);
      if (dead) this.drawDeadMark(x, y, c);
    }

    // 마지막 수 표시
    if (this.last) {
      const [lx, ly] = this.last;
      const c = this.grid[ly * this.size + lx];
      if (c !== EMPTY) {
        const [px, py] = this.toPx(lx, ly);
        ctx.strokeStyle = c === BLACK ? '#fff' : '#000';
        ctx.lineWidth = Math.max(2, this.stoneR * 0.14);
        ctx.beginPath();
        ctx.arc(px, py, this.stoneR * 0.5, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // 고스트 돌 (착수 확인 대기)
    if (this.ghost) {
      this.drawStone(this.ghost.x, this.ghost.y, this.ghost.color, 0.55);
      const [px, py] = this.toPx(this.ghost.x, this.ghost.y);
      ctx.strokeStyle = '#d33';
      ctx.lineWidth = Math.max(2.5, this.stoneR * 0.16);
      ctx.setLineDash([6, 5]);
      ctx.beginPath();
      ctx.arc(px, py, this.stoneR + 3, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 호버 미리보기
    if (this.hover && !this.ghost) {
      const [hx, hy] = this.hover;
      if (this.grid[hy * this.size + hx] === EMPTY) {
        this.drawStone(hx, hy, this.hoverColor, 0.25);
      }
    }
  }

  drawStone(x, y, color, alpha = 1) {
    const ctx = this.ctx;
    const [px, py] = this.toPx(x, y);
    const r = this.stoneR;
    ctx.save();
    ctx.globalAlpha = alpha;

    // 그림자
    if (alpha === 1) {
      ctx.beginPath();
      ctx.arc(px + r * 0.08, py + r * 0.12, r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(0,0,0,0.25)';
      ctx.fill();
    }

    const grad = ctx.createRadialGradient(px - r * 0.35, py - r * 0.35, r * 0.1, px, py, r);
    if (color === BLACK) {
      grad.addColorStop(0, '#666');
      grad.addColorStop(1, '#0a0a0a');
    } else {
      grad.addColorStop(0, '#ffffff');
      grad.addColorStop(1, '#cfcfcf');
    }
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();
    if (color === WHITE) {
      ctx.strokeStyle = 'rgba(0,0,0,0.3)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.restore();
  }

  drawDeadMark(x, y, color) {
    const ctx = this.ctx;
    const [px, py] = this.toPx(x, y);
    const r = this.stoneR * 0.5;
    ctx.strokeStyle = color === BLACK ? '#eee' : '#222';
    ctx.lineWidth = Math.max(2, this.stoneR * 0.18);
    ctx.beginPath();
    ctx.moveTo(px - r, py - r); ctx.lineTo(px + r, py + r);
    ctx.moveTo(px + r, py - r); ctx.lineTo(px - r, py + r);
    ctx.stroke();
  }
}
