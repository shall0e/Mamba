const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Artwork, exactGameName } = require('../src/core/artwork.cjs');
const { Downloads } = require('../src/core/downloads.cjs');
test('artwork matches the exact game and reuses its local cache', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mamba-art-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const artwork = new Artwork(
    dir,
    { searchIndex: [{ id: 'portal', name: 'Portal' }] },
    async (url) => {
      calls++;
      if (String(url).includes('storesearch'))
        return Response.json({
          items: [
            { id: 620, name: 'Portal 2' },
            { id: 400, name: 'Portal' },
          ],
        });
      assert.match(String(url), /\/400\/library_hero.jpg$/);
      return new Response(Buffer.from('fixture'), { headers: { 'content-type': 'image/png' } });
    },
  );
  assert.equal(await artwork.get('portal'), 'data:image/png;base64,Zml4dHVyZQ==');
  await artwork.get('portal');
  assert.equal(calls, 2);
  assert.equal(await artwork.get('missing'), null);
  assert.equal(exactGameName('Portal', 'Portal 2'), false);
});
test('artwork falls back to the supplied cover when the Steam hero is invalid', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mamba-art-fallback-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const calls = [];
  const artwork = new Artwork(
    dir,
    { getGame: () => ({ name: 'Portal', steamId: 400, cover: 'https://example.test/cover.jpg' }) },
    async (url) => {
      calls.push(String(url));
      if (calls.length === 1)
        return new Response('missing', { headers: { 'content-type': 'text/html' } });
      return new Response(Buffer.from('fallback'), { headers: { 'content-type': 'image/jpeg' } });
    },
  );
  assert.equal(await artwork.get('portal'), 'data:image/jpeg;base64,ZmFsbGJhY2s=');
  assert.match(calls[0], /\/400\/library_hero.jpg$/);
  assert.equal(calls[1], 'https://example.test/cover.jpg');
});
test('Steam hero takes precedence over an embedded saved cover and caches it', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mamba-art-embedded-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const catalog = {
    getGame: () => ({ name: 'Portal', steamId: 400, cover: 'data:image/png;base64,b2xk' }),
  };
  const artwork = new Artwork(dir, catalog, async (url) => {
    calls++;
    assert.match(String(url), /\/400\/library_hero.jpg$/);
    return new Response(Buffer.from('hero'), { headers: { 'content-type': 'image/jpeg' } });
  });
  assert.equal(await artwork.get('portal'), 'data:image/jpeg;base64,aGVybw==');
  assert.equal(await artwork.get('portal'), 'data:image/jpeg;base64,aGVybw==');
  assert.equal(calls, 1);
});
test('embedded saved cover remains available when the Steam hero fails', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mamba-art-embedded-fallback-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cover = 'data:image/png;base64,b2xk';
  const artwork = new Artwork(
    dir,
    { getGame: () => ({ name: 'Portal', steamId: 400, cover }) },
    async () => {
      throw Error('offline');
    },
  );
  assert.equal(await artwork.get('portal'), cover);
});
test('one-click download resolves once and uses the selected release and link', async () => {
  let resolutions = 0;
  let selected;
  const downloads = new Downloads(
    '.',
    () => ({ torboxApiKey: 'key', preferredDownloadService: 'torbox', cachedOnly: true }),
    {
      byId: new Map([
        [
          'release',
          {
            links: [
              null,
              null,
              { uri: 'https://cdn.test/game.zip', services: ['torbox'], cached: false },
            ],
          },
        ],
      ]),
      resolveGame: async () => {
        resolutions++;
        return { name: 'Portal', best: { gameId: 'release', linkIndex: 2, services: ['direct'] } };
      },
    },
    {},
  );
  downloads.start = async (...args) => {
    selected = args;
    return 'job';
  };
  assert.deepEqual(await Promise.all([downloads.startBest('game'), downloads.startBest('game')]), [
    'job',
    'job',
  ]);
  assert.equal(resolutions, 1);
  assert.deepEqual(selected, ['release', 2, 'Portal', 'direct']);
});
test('automatic download samples equivalent direct mirrors and keeps the fastest', async () => {
  const uris = [
    'https://slow.test/game.zip',
    'https://fast.test/game.zip',
    'https://dead.test/game.zip',
  ];
  const option = (linkIndex, score = 3000, extra = {}) => ({
    gameId: 'release',
    linkIndex,
    available: true,
    services: ['direct'],
    traits: { portable: true, installer: false, score },
    ...extra,
  });
  const options = [option(0), option(1, 2900), option(2), option(3, 1000)];
  const fetched = [];
  const transport = async (url, init = {}) => {
    fetched.push([init.method || 'GET', new URL(url).hostname]);
    if (url.includes('dead')) throw Error('offline');
    if (init.method === 'HEAD') return new Response(null, { headers: { 'content-length': '10' } });
    const slow = url.includes('slow');
    const body = new ReadableStream({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, slow ? 40 : 1));
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    return new Response(body);
  };
  let selected;
  const downloads = new Downloads(
    '.',
    () => ({ enabledDownloadServices: ['direct'] }),
    {
      byId: new Map([
        [
          'release',
          { links: [...uris, 'https://other.test/game.zip'].map((uri) => ({ uri, services: [] })) },
        ],
      ]),
      resolveGame: async () => ({ name: 'Portal', options, best: options[0] }),
    },
    {},
    { transport },
  );
  downloads.start = async (...args) => {
    selected = args;
    return 'job';
  };
  await downloads.startBest('game');
  assert.deepEqual(selected, ['release', 1, 'Portal', 'direct']);
  assert.ok(!fetched.some(([, host]) => host === 'other.test'), 'lower tier is not probed');
});
test('automatic download speed-tests cached TorBox releases and removes probe transfers', async () => {
  const option = (linkIndex) => ({
    gameId: 'release',
    linkIndex,
    available: true,
    cached: true,
    services: ['torbox', 'direct'],
    traits: { portable: true, installer: false, score: 8000 },
  });
  const options = [option(0), option(1), option(2)];
  const removed = [];
  const created = [];
  const torbox = {
    list: async (kind) => (kind === 'torrents' ? [{ id: 'mine-2' }] : []),
    create: async (uri, cachedOnly) => {
      assert.equal(cachedOnly, true, 'probes never queue uncached transfers');
      const id = uri.includes('two') ? 'mine-2' : 'probe-' + created.length;
      created.push(id);
      return { kind: 'torrents', id };
    },
    info: async (_kind, id) => ({ download_finished: true, files: [{ id: 0, size: 10 }] }),
    downloadLink: async (_kind, id) => 'https://cdn.test/' + id,
    remove: async (kind, id) => removed.push(kind + ':' + id),
  };
  const transport = async (url) => {
    const slow = !url.includes('mine-2');
    return new Response(
      new ReadableStream({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, slow ? 40 : 1));
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
      }),
    );
  };
  let selected;
  const magnet = (name) => 'magnet:?xt=urn:btih:' + name.padEnd(40, '0').replace(/[^a-f0-9]/g, 'a');
  const downloads = new Downloads(
    '.',
    () => ({ torboxApiKey: 'key', enabledDownloadServices: ['torbox', 'direct'] }),
    {
      byId: new Map([
        [
          'release',
          {
            links: ['one', 'two', 'three'].map((name) => ({
              uri: name === 'two' ? 'https://host.test/two.zip' : magnet(name),
              services: ['torbox'],
              cached: true,
            })),
          },
        ],
      ]),
      resolveGame: async () => ({ name: 'Portal', options, best: options[0] }),
    },
    {},
    { transport, apiFactory: () => torbox },
  );
  downloads.start = async (...args) => {
    selected = args;
    return 'job';
  };
  await downloads.startBest('game');
  assert.deepEqual(selected, ['release', 1, 'Portal', 'torbox']);
  assert.equal(created.length, 3);
  assert.deepEqual(removed.sort(), ['torrents:probe-0', 'torrents:probe-2']);
});
test('TorBox is chosen whenever it can serve a release', () => {
  const { chooseService } = require('../src/core/download-services.cjs');
  const config = {
    torboxApiKey: 'key',
    realDebridApiKey: 'rd',
    enabledDownloadServices: ['torbox', 'realdebrid', 'direct'],
    preferredDownloadService: 'direct',
  };
  const link = { uri: 'https://host.test/game.zip', services: ['realdebrid', 'torbox'] };
  assert.equal(chooseService(link, config), 'torbox');
  assert.equal(chooseService(link, config, 'realdebrid'), 'realdebrid');
  assert.equal(chooseService({ ...link, services: ['realdebrid'] }, config), 'direct');
});
test('unavailable game does not start a download', async () => {
  const downloads = new Downloads(
    '.',
    () => ({}),
    { resolveGame: async () => ({ message: 'No compatible download' }) },
    {},
  );
  downloads.start = () => assert.fail('must not download');
  await assert.rejects(downloads.startBest('game'), /No compatible download/);
});
