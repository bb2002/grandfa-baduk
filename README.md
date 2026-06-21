# 할아버지 바둑 (grandfa-baduk)

할아버지를 위한 1인용 AI 대국 바둑 사이트. Cloudflare Workers(정적 자산)로 호스팅하고,
KataGo **Human SL 모델**(`b18c384nbt-humanv0`)을 브라우저 안에서 직접 실행해
**18급~1급**의 "사람처럼 두는" AI를 제공한다. 서버 추론 비용 0원.

## 구조

```
public/            # 정적 자산 (Workers Assets로 서빙)
  index.html       # 홈/설정/대국 화면 (노인 접근성: 큰 글씨·버튼, 착수 확인)
  js/game.js       # 바둑 룰 엔진 (따냄·패·자살수·계가, 한국룰 덤 6.5)
  js/board.js      # 캔버스 바둑판 렌더러
  js/ai.js         # 엔진 워커 클라이언트 + 휴리스틱 폴백
  js/main.js       # 앱 로직 (대국 진행, 무르기, 기보 저장, 계가)
  js/engine-worker.js  # 빌드 산출물 (engine/ → esbuild)
  models/          # 모델 99MB를 24MiB 청크 4개로 분할 (Workers 25MiB 한도)
  tfjs/            # TF.js WASM 백엔드 바이너리
  _headers         # COOP/COEP (WASM 멀티스레드용)
engine/            # TypeScript 엔진 소스 (워커로 번들됨)
  vendor/          # web-katrain(MIT)에서 벤더링 — .bin.gz 파서 + TF.js 실행기
                   #   (meta encoder 지원은 이 프로젝트에서 추가)
  sgfMetadata.ts   # KataGo humanSLProfile → 192차원 메타 입력 인코딩 (직접 포팅)
  worker.ts        # 모델 로딩 + 1visit 정책 샘플링 + ownership 평가
src/worker.js      # Cloudflare Worker 엔트리 (정적 서빙 + 향후 /api)
```

## AI 동작 방식

- KataGo v1.15 Human SL 모델: `rank_18k`~`rank_1k` 프로필로 해당 기력의 인간 기보 분포를 모방
- 검색(MCTS) 없이 **신경망 1회 평가 + temperature 1.0 샘플링** = 공식 권장 기력 재현 방식
- 착수 합법성(패/자살수)은 메인 스레드 룰 엔진이 마스크로 보장
- 계가 시 모델 ownership으로 죽은 돌 자동 표시 (수동 수정 가능)
- WebGPU → WASM(멀티스레드) → CPU 순 폴백; 모델 로드 실패 시 휴리스틱 AI로 폴백

## 개발

```bash
npm install
npm run build:engine   # engine/ → public/js/engine-worker.js
npm run typecheck
npm run dev            # wrangler dev (localhost:8787)
npm run deploy         # workers.dev 배포
```

엔진 정합성 테스트(Node, ~30초):

```bash
# /tmp/b18c384nbt-humanv0.bin.gz 필요 (KataGo v1.15.0 릴리스에서 다운로드)
npx esbuild engine/test-node.ts --bundle --platform=node --format=cjs --outfile=/tmp/test-engine.cjs
node --max-old-space-size=6144 /tmp/test-engine.cjs
```

## 라이선스 출처

- `engine/vendor/` — [web-katrain](https://github.com/Sir-Teo/web-katrain) (MIT)
- 모델 가중치 — [KataGo](https://github.com/lightvector/KataGo) v1.15.0 릴리스 (b18c384nbt-humanv0)
- 메타 인코딩 — KataGo `sgfmetadata.py`/`sgfmetadata.cpp` 포팅 (MIT 호환)
