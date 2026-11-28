const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { downloadFile } = require('../src/core/downloads.cjs');
const { extractArchive, unpack, sevenZipPath, run } = require('../src/core/library.cjs');

const SIZE = 40 * 1024 * 1024 + 12345;
const content = randomBytes(SIZE);
function rangedServer({ ranges = true, failFrom = Infinity, etag = '"v1"' } = {}) {
  const log = { requests: 0, ranged: 0, active: 0, peak: 0 };
  const transport = async (_url, init = {}) => {
    log.requests++;
    const match = /^bytes=(\d+)-(\d*)$/.exec(init.headers?.Range || '');
    if (init.headers?.['If-Range'] && init.headers['If-Range'] !== etag) {
      return new Response(content, { status: 200, headers: { etag } });
    }
    if (!ranges || !match)
      return new Response(content, {
        headers: { etag, 'content-length': String(SIZE) },
      });
    log.ranged++;
    const from = Number(match[1]);
    const to = match[2] ? Number(match[2]) : SIZE - 1;
    // Simulates a host that drops later segments: they fail without being retried.
    if (from >= failFrom) return new Response('gone', { status: 404 });
    const slice = content.subarray(from, to + 1);
    let offset = 0;
    log.active++;
    log.peak = Math.max(log.peak, log.active);
    const body = new ReadableStream({
      async pull(controller) {
        await new Promise((resolve) => setImmediate(resolve));
        if (offset >= slice.length) {
          log.active--;
          return controller.close();
        }
        controller.enqueue(slice.subarray(offset, offset + 1024 * 1024));
        offset += 1024 * 1024;
      },
    });
    return new Response(body, {
      status: 206,
      headers: {
        etag,
        'content-range': `bytes ${from}-${to}/${SIZE}`,
        'content-length': String(slice.length),
      },
    });
  };
  return { transport, log };
}
async function folder(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mamba-fast-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('large downloads use parallel ranged segments and produce identical bytes', async (t) => {
  const dir = await folder(t);
  const target = path.join(dir, 'game.7z');
  const { transport, log } = rangedServer();
  let last = 0;
  await downloadFile(
    'https://cdn.test/game.7z',
    target,
    SIZE,
    undefined,
    (received) => (last = received),
    transport,
    undefined,
    { segmented: true },
  );
  assert.ok(content.equals(await fs.readFile(target)));
  assert.equal(last, SIZE);
  assert.equal(log.ranged, 3, 'one request per 16 MiB segment');
  assert.ok(log.peak > 1, 'segments download concurrently');
  await assert.rejects(fs.stat(target + '.part'));
});

test('segmented downloads resume completed segments after an interruption', async (t) => {
  const dir = await folder(t);
  const target = path.join(dir, 'game.7z');
  const broken = rangedServer({ failFrom: 1 });
  await assert.rejects(
    downloadFile(
      'https://cdn.test/game.7z',
      target,
      SIZE,
      undefined,
      () => {},
      broken.transport,
      undefined,
      {
        segmented: true,
      },
    ),
  );
  const { transport, log } = rangedServer();
  await downloadFile(
    'https://cdn.test/game.7z',
    target,
    SIZE,
    undefined,
    () => {},
    transport,
    undefined,
    {
      segmented: true,
    },
  );
  assert.ok(content.equals(await fs.readFile(target)));
  assert.equal(log.ranged, 2, 'only the unfinished segments are fetched again');
});

test('servers without range support fall back to a single stream', async (t) => {
  const dir = await folder(t);
  const target = path.join(dir, 'game.7z');
  const { transport, log } = rangedServer({ ranges: false });
  await downloadFile(
    'https://cdn.test/game.7z',
    target,
    SIZE,
    undefined,
    () => {},
    transport,
    undefined,
    {
      segmented: true,
    },
  );
  assert.ok(content.equals(await fs.readFile(target)));
  assert.equal(log.requests, 2, 'one capability probe, then one full stream');
});

test('changed content restarts a segmented resume instead of mixing versions', async (t) => {
  const dir = await folder(t);
  const target = path.join(dir, 'game.7z');
  const broken = rangedServer({ failFrom: 1 });
  await assert.rejects(
    downloadFile(
      'https://cdn.test/game.7z',
      target,
      SIZE,
      undefined,
      () => {},
      broken.transport,
      undefined,
      {
        segmented: true,
      },
    ),
  );
  const { transport, log } = rangedServer({ etag: '"v2"' });
  await downloadFile(
    'https://cdn.test/game.7z',
    target,
    SIZE,
    undefined,
    () => {},
    transport,
    undefined,
    {
      segmented: true,
    },
  );
  assert.ok(content.equals(await fs.readFile(target)));
  assert.equal(log.ranged, 3, 'every segment is fetched again from the new version');
});

test('corrupt archives are reported as invalid during extraction', async (t) => {
  const dir = await folder(t);
  await fs.writeFile(path.join(dir, 'game.exe'), randomBytes(256 * 1024));
  const archive = path.join(dir, 'game.7z');
  await run(sevenZipPath(), ['a', '-mx=1', archive, path.join(dir, 'game.exe')]);
  const bytes = await fs.readFile(archive);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  await fs.writeFile(archive, bytes);
  await assert.rejects(extractArchive(archive, path.join(dir, 'out')), (error) => {
    assert.equal(error.code, 'ARCHIVE_INVALID');
    assert.equal(error.file, archive);
    return true;
  });
});

test('loose downloaded files are linked into the payload without altering originals', async (t) => {
  const dir = await folder(t);
  const raw = path.join(dir, 'raw');
  await fs.mkdir(path.join(raw, 'Game', 'Data'), { recursive: true });
  await fs.writeFile(path.join(raw, 'Game', 'Game.exe'), 'MZ game');
  await fs.writeFile(path.join(raw, 'Game', 'Data', 'pak0.pak'), 'data');
  const payload = path.join(dir, 'payload');
  const found = await unpack(raw, payload, {}, () => {});
  assert.match(found.executable, /Game\.exe$/);
  assert.equal(await fs.readFile(path.join(payload, 'Data', 'pak0.pak'), 'utf8'), 'data');
  assert.equal(await fs.readFile(path.join(raw, 'Game', 'Game.exe'), 'utf8'), 'MZ game');
});

test('a stored TorBox ZIP is written straight into the installed layout without extraction', async (t) => {
  const { Downloads } = require('../src/core/downloads.cjs');
  const { Library } = require('../src/core/library.cjs');
  const { checkpoint } = require('../src/core/recovery.cjs');
  const { randomUUID } = require('node:crypto');
  const dir = await folder(t);
  const source = path.join(dir, 'source', 'Fixture Game');
  await fs.mkdir(path.join(source, 'data'), { recursive: true });
  const files = { 'FixtureGame.exe': randomBytes(34 * 1024 * 1024) };
  for (let i = 0; i < 40; i++) files[`data/part${i}.pak`] = randomBytes(1000 + i * 4000);
  for (const [name, bytes] of Object.entries(files))
    await fs.writeFile(path.join(source, name), bytes);
  const zip = path.join(dir, 'source.zip');
  await run(sevenZipPath(), ['a', '-tzip', '-mx=0', zip, source]);
  const archive = await fs.readFile(zip);
  const root = path.join(dir, 'Games');
  const config = {
    automaticGameDetection: false,
    downloadPath: root,
    torboxApiKey: 'key',
    enabledDownloadServices: ['torbox'],
    autoInstall: false,
    transferTimeoutMinutes: 5,
  };
  let fullDownloads = 0;
  const transport = async (_url, init = {}) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.Range || '');
    if (!match) {
      fullDownloads++;
      return new Response(archive);
    }
    const [from, to] = [Number(match[1]), Number(match[2])];
    return new Response(archive.subarray(from, to + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${from}-${to}/${archive.length}` },
    });
  };
  const job = {
    id: randomUUID(),
    gameId: 'fixture-release',
    uri: `magnet:?xt=urn:btih:${'b'.repeat(40)}`,
    name: 'Fixture Game',
    root,
    service: 'torbox',
    status: 'queued',
    recovery: checkpoint(false),
  };
  const queue = new Downloads(dir, () => config, {}, new Library(() => config), {
    isOnline: () => true,
    checkDisk: async () => ({}),
    transport,
    apiFactory: () => ({
      create: async () => ({ kind: 'torrents', id: 1 }),
      info: async () => ({
        download_finished: true,
        files: [{ id: 0, name: 'Fixture Game/Fixture Game.zip', size: archive.length }],
      }),
      downloadLink: async () => 'https://cdn.test/zip',
    }),
  });
  queue.jobs.push(job);
  t.after(async () => {
    queue.stop();
    await queue.persistQueue;
  });
  await queue.pump();
  assert.ok(['completed', 'needs-setup'].includes(job.status), job.status + ': ' + job.message);
  assert.equal(fullDownloads, 0, 'the archive itself is never downloaded');
  for (const [name, bytes] of Object.entries(files))
    assert.ok(bytes.equals(await fs.readFile(path.join(job.folder, name))), name);
  const top = await fs.readdir(job.folder);
  assert.ok(!top.some((name) => /\.zip$|^\.mamba-transfer$/i.test(name)), top.join(', '));
});

async function storedZip(dir, files, compress = false) {
  const source = path.join(dir, 'zip-source', 'Game');
  for (const [name, bytes] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await fs.writeFile(path.join(source, name), bytes);
  }
  const zip = path.join(dir, compress ? 'compressed.zip' : 'stored.zip');
  await run(sevenZipPath(), ['a', '-tzip', compress ? '-mx=5' : '-mx=0', zip, source]);
  return fs.readFile(zip);
}
function zipServer(archive, { corrupt, log = { ranged: 0 } } = {}) {
  const served = corrupt ? Buffer.from(archive) : archive;
  if (corrupt) served[corrupt] ^= 0xff;
  return async (_url, init = {}) => {
    const [from, to] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range).slice(1).map(Number);
    log.ranged++;
    return new Response(served.subarray(from, to + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${from}-${to}/${served.length}` },
    });
  };
}
const { downloadStoredZip, crc32Combine } = require('../src/core/zip-stream.cjs');
const { atomicJson } = require('../src/core/library.cjs');
const { delay } = require('../src/core/torbox.cjs');
const unzipInto = (archive, folder, journal, transport, signal) =>
  downloadStoredZip({
    url: 'https://cdn.test/zip',
    folder,
    total: archive.length,
    journal,
    transport,
    atomicJson,
    delay,
    signal,
  });

test('CRC-32 combination matches a CRC of the concatenated data', () => {
  const { crc32 } = require('node:zlib');
  const a = randomBytes(70001);
  const b = randomBytes(12345);
  assert.equal(crc32Combine(crc32(a), crc32(b), b.length), crc32(Buffer.concat([a, b])));
});

test('streamed ZIP entries that fail their CRC are rejected', async (t) => {
  const dir = await folder(t);
  const archive = await storedZip(dir, {
    'big.bin': randomBytes(20 * 1024 * 1024),
    'a.txt': randomBytes(900),
  });
  await assert.rejects(
    unzipInto(
      archive,
      path.join(dir, 'out'),
      path.join(dir, 'j.json'),
      zipServer(archive, { corrupt: archive.length >> 1 }),
    ),
    { code: 'ZIP_CRC' },
  );
});

test('compressed ZIPs and hosts without ranges fall back to normal extraction', async (t) => {
  const dir = await folder(t);
  const archive = await storedZip(
    dir,
    { 'a.txt': Buffer.from('compressible '.repeat(50000)) },
    true,
  );
  assert.equal(
    await unzipInto(archive, path.join(dir, 'out'), path.join(dir, 'j.json'), zipServer(archive)),
    false,
  );
  const stored = await storedZip(dir, { 'a.txt': randomBytes(1000) });
  assert.equal(
    await unzipInto(
      stored,
      path.join(dir, 'out'),
      path.join(dir, 'k.json'),
      async () => new Response(stored),
    ),
    false,
  );
});

test('an interrupted streamed ZIP resumes without refetching finished parts', async (t) => {
  const dir = await folder(t);
  const files = { 'big.bin': randomBytes(40 * 1024 * 1024 + 3) };
  for (let i = 0; i < 30; i++) files[`small/${i}.dat`] = randomBytes(600 * 1024);
  const archive = await storedZip(dir, files);
  const out = path.join(dir, 'out');
  const journal = path.join(dir, 'j.json');
  const controller = new AbortController();
  let calls = 0;
  const first = zipServer(archive);
  await assert.rejects(
    unzipInto(
      archive,
      out,
      journal,
      async (url, init) => {
        if (++calls === 6) setTimeout(() => controller.abort(), 0);
        return first(url, init);
      },
      controller.signal,
    ),
  );
  const log = { ranged: 0 };
  assert.equal(await unzipInto(archive, out, journal, zipServer(archive, { log })), true);
  for (const [name, bytes] of Object.entries(files))
    assert.ok(bytes.equals(await fs.readFile(path.join(out, 'Game', name))), name);
  assert.ok(log.ranged < calls + 8, `resume fetched ${log.ranged} ranges`);
});

test('a retry after a failed folder cleanup reuses the finished extraction', async (t) => {
  const dir = await folder(t);
  const raw = path.join(dir, 'raw');
  const payload = path.join(dir, 'payload');
  await fs.mkdir(raw);
  // Re-extracting this would fail, proving the finished payload is reused instead.
  await fs.writeFile(path.join(raw, 'game.zip'), 'not really an archive');
  const nested = path.join(payload, 'Teardown (2022)');
  await fs.mkdir(path.join(nested, 'data'), { recursive: true });
  await fs.writeFile(path.join(nested, 'teardown.exe'), 'MZ');
  await fs.writeFile(path.join(nested, 'data', 'a.pak'), 'data');
  // The journal left behind when the first wrapper rename was refused by Windows.
  await fs.writeFile(
    path.join(payload, '.mamba-flatten.json'),
    JSON.stringify({
      nested,
      holding: path.join(payload, '.mamba-wrapper-00000000-0000-0000-0000-000000000000'),
      children: ['data', 'teardown.exe'],
      duplicateHelper: false,
    }),
  );
  const messages = [];
  const found = await unpack(raw, payload, {}, (message) => messages.push(message));
  assert.match(found.executable, /teardown\.exe$/);
  assert.ok(!messages.some((message) => /^Extracting/.test(message)), messages.join(', '));
  assert.equal(await fs.readFile(path.join(payload, 'data', 'a.pak'), 'utf8'), 'data');
  const left = await fs.readdir(payload);
  assert.ok(!left.some((name) => /^\.mamba-(?:extracted|flatten)/.test(name)), left.join(', '));
});

test('the executable named after the game wins over test and helper builds', async (t) => {
  const { detect } = require('../src/core/library.cjs');
  const dir = await folder(t);
  const game = path.join(dir, 'Teardown');
  await fs.mkdir(game);
  await fs.writeFile(path.join(game, 'teardown.exe'), Buffer.alloc(3000));
  await fs.writeFile(path.join(game, 'teardown_modtest.exe'), Buffer.alloc(2990));
  await fs.writeFile(path.join(game, 'crashpad_handler.exe'), Buffer.alloc(500));
  const found = await detect(game);
  assert.equal(found.confidence, 'high');
  assert.equal(path.basename(found.executable), 'teardown.exe');
});

test('downloads waiting for setup complete once the library reports the game installed', async () => {
  const { Downloads } = require('../src/core/downloads.cjs');
  const queue = new Downloads(os.tmpdir(), () => ({}), {}, {});
  queue.persist = async () => {};
  const waiting = { id: 'a', status: 'needs-setup', folder: 'D:/Games/Teardown' };
  const other = { id: 'b', status: 'needs-setup', folder: 'D:/Games/Other' };
  queue.jobs.push(waiting, other);
  await queue.settleSetup([
    {
      folder: 'd:/games/teardown',
      status: 'installed',
      executable: 'D:/Games/Teardown/teardown.exe',
    },
    { folder: 'D:/Games/Other', status: 'needs-setup', executable: null },
  ]);
  assert.equal(waiting.status, 'completed');
  assert.equal(other.status, 'needs-setup');
});
