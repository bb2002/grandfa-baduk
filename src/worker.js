// 할아버지 바둑 — Worker 엔트리.
// 정적 자산은 Workers Assets가 우선 서빙하고, 그 외 요청만 여기로 온다.
// 추후 /api/* 라우트(한국어 해설, 음성 안내 등 Workers AI 기능)를 여기에 추가한다.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      return Response.json({ error: 'not implemented yet' }, { status: 501 });
    }

    // SPA 폴백: 알 수 없는 경로는 index.html로
    return env.ASSETS.fetch(new Request(new URL('/', request.url), request));
  },
};
