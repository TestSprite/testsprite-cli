// Preload in the CLI child so `setup` validates its key without opening API sockets.
globalThis.fetch = async (url, init) => {
  const { pathname } = new URL(String(url));
  if (pathname !== '/api/cli/v1/me' || (init?.method ?? 'GET') !== 'GET') {
    throw new Error(`Unexpected request in setup fixture: ${init?.method ?? 'GET'} ${url}`);
  }
  return new Response(
    JSON.stringify({
      userId: '11111111-1111-4111-8111-111111111111',
      keyId: 'key_setup_fixture',
      scopes: ['read:projects', 'read:tests', 'write:tests', 'run:tests'],
      env: 'development',
    }),
    { headers: { 'content-type': 'application/json' } },
  );
};
