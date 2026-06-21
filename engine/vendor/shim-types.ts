// web-katrain의 src/types.ts + utils/gameLogic.ts에서 엔진이 쓰는 최소 부분만 발췌한 shim.
export type Player = 'black' | 'white';
export type Intersection = Player | null;
export type BoardState = Intersection[][];
export type GameRules = 'japanese' | 'chinese' | 'korean';
export type KataGoBackendPreference = 'wasm' | 'webgpu' | 'cpu';

export interface Move {
  x: number;
  y: number;
  player: Player;
}

export const getOpponent = (player: Player): Player => (player === 'black' ? 'white' : 'black');
