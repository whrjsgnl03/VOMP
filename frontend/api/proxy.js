// Vercel 화면과 같은 주소에서 GCP 백엔드로 /api 요청을 전달한다.
const BACKEND = 'https://34-10-86-12.sslip.io';
const FORWARD = ['accept', 'authorization', 'content-type', 'cookie'];

async function handle(request) {
  const url = new URL(request.url);
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
  const origin = request.headers.get('origin');
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host');
  const path = url.searchParams.get('__path') || '';
  const pageView = path === 'page-view' && request.method === 'POST';

  // 방문 수집 출처는 백엔드가 등록 URL과 대조한다.
  if (write && !pageView && (request.headers.get('sec-fetch-site') === 'cross-site'
    || (origin && origin !== 'https://' + host))) {
    return new Response(null, { status: 403 });
  }

  url.searchParams.delete('__path');
  const target = new URL(BACKEND + '/api/' + path.split('/').map(encodeURIComponent).join('/'));
  if (!target.pathname.startsWith('/api/')) return new Response(null, { status: 404 });
  target.search = url.searchParams.toString();

  const headers = new Headers();
  for (const name of pageView ? ['content-type', 'origin'] : FORWARD) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // 백엔드가 방문자별로 요청 수를 셀 수 있게 주소를 전달한다. x-real-ip는 Vercel이 정한다.
  if (process.env.VOMP_PROXY_SECRET) {
    headers.set('x-vomp-proxy', process.env.VOMP_PROXY_SECRET);
    headers.set('x-vomp-client', request.headers.get('x-real-ip') || '');
  }

  let upstream;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers,
      body: write ? await request.arrayBuffer() : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    return Response.json({ detail: '백엔드에 연결하지 못했습니다. 잠시 뒤 다시 시도하세요.' }, { status: 502 });
  }

  const out = new Headers({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  const responseHeaders = ['content-type', 'retry-after'];
  if (pageView) responseHeaders.push('access-control-allow-origin', 'vary');
  for (const name of responseHeaders) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  for (const cookie of upstream.headers.getSetCookie()) {
    out.append('Set-Cookie', /;\s*secure/i.test(cookie) ? cookie : cookie + '; Secure');
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export default { fetch: handle };
