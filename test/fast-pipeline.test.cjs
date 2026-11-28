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
