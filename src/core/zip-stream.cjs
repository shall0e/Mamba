// Streams a stored (uncompressed) ZIP straight into its extracted layout.
//
// Download services such as TorBox repackage large torrents as stored ZIPs. Downloading the
// ZIP and then extracting it writes every byte twice and, on hard drives, spends most of the
// time seeking between the archive and the output. Here the central directory is read with a
// few small range requests, then parallel ranged connections write each entry's bytes directly
// to its final file, verifying every entry's CRC-32. Anything unusual (compression, encryption,
// links, unsafe or non-UTF-8 names, overlapping entries) is reported as unsupported so the
// caller can fall back to a normal download followed by 7-Zip extraction.
const fs = require('node:fs/promises');
const path = require('node:path');
const { crc32 } = require('node:zlib');
const { createHash } = require('node:crypto');

const UNIT_SIZE = 16 * 1024 * 1024;
const CONNECTIONS = 8;
const IDLE_TIMEOUT = 60000;
const MAX_DIRECTORY = 256 * 1024 * 1024;
const TAIL = 128 * 1024;

class Unsupported extends Error {}
const unsupported = (message) => {
  throw new Unsupported(message);
};

// zlib's crc32_combine: the CRC of A+B from crc(A), crc(B) and len(B).
function gf2Times(matrix, vector) {
  let sum = 0;
  for (let i = 0; vector; vector >>>= 1, i++) if (vector & 1) sum ^= matrix[i];
  return sum >>> 0;
}
function gf2Square(square, matrix) {
  for (let n = 0; n < 32; n++) square[n] = gf2Times(matrix, matrix[n]);
}
function crc32Combine(crc1, crc2, length2) {
  if (length2 <= 0) return crc1 >>> 0;
  const even = new Array(32);
  const odd = new Array(32);
  odd[0] = 0xedb88320;
  for (let n = 1, row = 1; n < 32; n++, row = (row << 1) >>> 0) odd[n] = row;
  gf2Square(even, odd);
  gf2Square(odd, even);
  let crc = crc1 >>> 0;
  let length = length2;
  do {
    gf2Square(even, odd);
    if (length % 2) crc = gf2Times(even, crc);
    length = Math.floor(length / 2);
    if (!length) break;
    gf2Square(odd, even);
    if (length % 2) crc = gf2Times(odd, crc);
    length = Math.floor(length / 2);
  } while (length);
  return (crc ^ crc2) >>> 0;
}

const u64 = (buffer, offset) => {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) unsupported('ZIP offset is too large.');
  return Number(value);
};
const unsafePart = (part) =>
  !part ||
  part === '.' ||
  part === '..' ||
  /^\.mamba(?:-|$)/i.test(part) ||
  /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
  /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part);

function decodeName(raw, flags, extras) {
  if (flags & 0x800) return raw.toString('utf8');
  const unicode = extras.get(0x7075);
  if (unicode && unicode.length > 5 && unicode[0] === 1)
    return unicode.subarray(5).toString('utf8');
  if (raw.every((byte) => byte < 0x80)) return raw.toString('latin1');
  return unsupported('ZIP entry names use a legacy code page.');
}
function parseExtras(buffer) {
  const extras = new Map();
  for (let offset = 0; offset + 4 <= buffer.length;) {
    const id = buffer.readUInt16LE(offset);
    const size = buffer.readUInt16LE(offset + 2);
    extras.set(id, buffer.subarray(offset + 4, offset + 4 + size));
    offset += 4 + size;
  }
  return extras;
}

// Parses and validates the central directory, returning the entries in file order.
function parseDirectory(directory, count, directoryOffset) {
  const entries = [];
  const names = new Set();
  let offset = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > directory.length || directory.readUInt32LE(offset) !== 0x02014b50)
      unsupported('ZIP central directory is malformed.');
    const madeBy = directory.readUInt16LE(offset + 4) >> 8;
    const flags = directory.readUInt16LE(offset + 8);
    const method = directory.readUInt16LE(offset + 10);
    const crc = directory.readUInt32LE(offset + 16);
    let compressed = directory.readUInt32LE(offset + 20);
    let size = directory.readUInt32LE(offset + 24);
    const nameLength = directory.readUInt16LE(offset + 28);
    const extraLength = directory.readUInt16LE(offset + 30);
    const commentLength = directory.readUInt16LE(offset + 32);
    const attributes = directory.readUInt32LE(offset + 38);
    let local = directory.readUInt32LE(offset + 42);
    const raw = directory.subarray(offset + 46, offset + 46 + nameLength);
    const extras = parseExtras(
      directory.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength),
    );
    const zip64 = extras.get(0x0001);
    let cursor = 0;
    const wide = () => {
      if (!zip64 || cursor + 8 > zip64.length) unsupported('ZIP64 data is missing.');
      const value = u64(zip64, cursor);
      cursor += 8;
      return value;
    };
    if (size === 0xffffffff) size = wide();
    if (compressed === 0xffffffff) compressed = wide();
    if (local === 0xffffffff) local = wide();
    if (flags & 0x41) unsupported('ZIP is encrypted.');
    if (method !== 0) unsupported('ZIP entries are compressed.');
    if (compressed !== size) unsupported('Stored ZIP entry sizes disagree.');
    if (madeBy === 3 && ((attributes >>> 16) & 0o170000) === 0o120000)
      unsupported('ZIP contains links.');
    const name = decodeName(raw, flags, extras).replaceAll('\\', '/');
    const directoryEntry = name.endsWith('/');
    const parts = name.replace(/\/$/, '').split('/');
    if (name.startsWith('/') || parts.some(unsafePart)) unsupported('ZIP contains an unsafe path.');
    const key = parts.join('/').toLowerCase();
    if (names.has(key)) unsupported('ZIP contains colliding names.');
    names.add(key);
    if (local >= directoryOffset) unsupported('ZIP entry lies outside the archive.');
    entries.push({ index, name: parts.join('/'), directory: directoryEntry, crc, size, local });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  // A file and a folder cannot share a path.
  for (const entry of entries) {
    const parts = entry.name.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      const parent = parts.slice(0, depth).join('/').toLowerCase();
      if (entries.some((other) => !other.directory && other.name.toLowerCase() === parent))
        unsupported('ZIP contains colliding names.');
    }
  }
  entries.sort((a, b) => a.local - b.local);
  for (let i = 0; i < entries.length; i++) {
    entries[i].end = i + 1 < entries.length ? entries[i + 1].local : directoryOffset;
    if (entries[i].end - entries[i].local < 30 + entries[i].size)
      unsupported('ZIP entries overlap.');
  }
  return entries;
}

// Reads the ZIP's end records and central directory with range requests.
async function readIndex(range, total) {
  const tailStart = Math.max(0, total - TAIL);
  const tail = await range(tailStart, total - 1);
  let end = -1;
  for (let i = tail.length - 22; i >= 0; i--)
    if (tail.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) unsupported('ZIP end record was not found.');
  let count = tail.readUInt16LE(end + 10);
  let directorySize = tail.readUInt32LE(end + 12);
  let directoryOffset = tail.readUInt32LE(end + 16);
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    const locator = end - 20;
    if (locator < 0 || tail.readUInt32LE(locator) !== 0x07064b50)
      unsupported('ZIP64 locator was not found.');
    const recordOffset = u64(tail, locator + 8);
    const record =
      recordOffset >= tailStart
        ? tail.subarray(recordOffset - tailStart, recordOffset - tailStart + 56)
        : await range(recordOffset, recordOffset + 55);
    if (record.length < 56 || record.readUInt32LE(0) !== 0x06064b50)
      unsupported('ZIP64 end record is malformed.');
    count = u64(record, 32);
    directorySize = u64(record, 40);
    directoryOffset = u64(record, 48);
  }
  if (!count || directorySize > MAX_DIRECTORY || directoryOffset + directorySize > total)
    unsupported('ZIP central directory is unusable.');
  const directory =
    directoryOffset >= tailStart
      ? tail.subarray(directoryOffset - tailStart, directoryOffset - tailStart + directorySize)
      : await range(directoryOffset, directoryOffset + directorySize - 1);
  if (directory.length !== directorySize) unsupported('ZIP central directory is truncated.');
  return {
    entries: parseDirectory(directory, count, directoryOffset),
    digest: createHash('sha256').update(directory).digest('hex'),
  };
}

// Groups whole small entries into ~UNIT_SIZE ranges and splits large entries into chunks.
function plan(entries) {
  const units = [];
  let group = null;
  for (const entry of entries) {
    if (!entry.directory && entry.size > UNIT_SIZE) {
      group = null;
      entry.chunks = Math.ceil(entry.size / UNIT_SIZE);
      units.push({ kind: 'header', entry, from: entry.local, to: entry.local + 29 });
      for (let chunk = 0; chunk < entry.chunks; chunk++) units.push({ kind: 'data', entry, chunk });
      continue;
    }
    if (!group || group.to + 1 - group.from >= UNIT_SIZE) {
      group = { kind: 'group', entries: [], from: entry.local, to: entry.end - 1 };
      units.push(group);
    }
    group.entries.push(entry);
    group.to = entry.end - 1;
  }
  units.forEach((unit, index) => (unit.index = index));
  return units;
}

function crcError(name) {
  return Object.assign(new Error(`Downloaded data failed its integrity check (${name}).`), {
    retryable: true,
    code: 'ZIP_CRC',
  });
}

// Downloads `url` (a stored ZIP of `total` bytes) into `folder`. Returns false when the ZIP
// or server is unsupported before anything is written; otherwise resolves once every entry is
// written and verified. `journal` is a JSON file recording completed units for resuming.
async function downloadStoredZip({
  url,
  folder,
  total,
  journal,
  signal,
  transport = fetch,
  onProgress = () => {},
  atomicJson,
  retryAfter = () => null,
  delay,
}) {
  const controller = new AbortController();
  const shared = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const open = async (from, to) => {
    const idle = new AbortController();
    let timer;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () =>
          idle.abort(Object.assign(Error('Download connection timed out'), { code: 'ETIMEDOUT' })),
        IDLE_TIMEOUT,
      );
      timer.unref?.();
    };
    touch();
    let response;
    try {
      response = await transport(url, {
        signal: AbortSignal.any([shared, idle.signal]),
        headers: { 'Accept-Encoding': 'identity', Range: `bytes=${from}-${to}` },
      });
    } catch (error) {
      clearTimeout(timer);
      if (idle.signal.aborted && !shared.aborted) throw idle.signal.reason;
      throw error;
    }
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
    const encoding = response.headers.get('content-encoding');
    if (
      response.status !== 206 ||
      !response.body ||
      (encoding && encoding !== 'identity') ||
      !match ||
      Number(match[1]) !== from ||
      Number(match[2]) !== to ||
      Number(match[3]) !== total
    ) {
      clearTimeout(timer);
      await response.body?.cancel().catch(() => {});
      const status = response.status;
      throw Object.assign(new Error(`File download failed (${status})`), {
        status,
        retryAfter: retryAfter(response.headers.get('retry-after')),
        retryable: [408, 429, 500, 502, 503, 504].includes(status),
        limited: [403, 429, 503].includes(status),
        mismatch: status === 200 || status === 206,
      });
    }
    return {
      reader: response.body.getReader(),
      touch,
      stop: () => clearTimeout(timer),
      idle,
    };
  };
  const read = async (from, to) => {
    const stream = await open(from, to);
    const parts = [];
    try {
      for (;;) {
        const { done, value } = await stream.reader.read();
        if (done) break;
        stream.touch();
        parts.push(value);
      }
    } finally {
      stream.stop();
    }
    return Buffer.concat(parts);
  };

  let index;
  try {
    index = await readIndex(read, total);
  } catch (error) {
    if (error instanceof Unsupported || error.mismatch || [416, 501].includes(error.status))
      return false;
    throw error;
  }
  const { entries, digest } = index;
  const units = plan(entries);
  let saved = {};
  try {
    saved = JSON.parse(await fs.readFile(journal, 'utf8')) || {};
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
  }
  const resume = saved.mode === 'unzipped' && saved.digest === digest && saved.total === total;
  const done = new Set(resume && Array.isArray(saved.done) ? saved.done : []);
  const parts = new Map(resume && saved.parts ? Object.entries(saved.parts) : []);
  const starts = new Map(resume && saved.starts ? Object.entries(saved.starts) : []);
  if (!resume) await fs.rm(folder, { recursive: true, force: true });
  if (resume && saved.complete) {
    onProgress(total, total, 0);
    return true;
  }

  const target = (entry) => path.join(folder, ...entry.name.split('/'));
  await fs.mkdir(folder, { recursive: true });
  const folders = new Set();
  for (const entry of entries)
    folders.add(entry.directory ? target(entry) : path.dirname(target(entry)));
  for (const item of [...folders].sort()) await fs.mkdir(item, { recursive: true });

  let saving = Promise.resolve();
  const save = (extra = {}) =>
    (saving = saving
      .catch(() => {})
      .then(() =>
        atomicJson(journal, {
          mode: 'unzipped',
          digest,
          total,
          done: [...done],
          parts: Object.fromEntries(parts),
          starts: Object.fromEntries(starts),
          ...extra,
        }),
      ));
  await fs.mkdir(path.dirname(journal), { recursive: true });
  await save();

  const span = (unit) =>
    unit.kind === 'group'
      ? unit.to + 1 - unit.from
      : unit.kind === 'header'
        ? 30
        : Math.min(UNIT_SIZE, unit.entry.size - unit.chunk * UNIT_SIZE);
  let received = units.filter((unit) => done.has(unit.index)).reduce((sum, u) => sum + span(u), 0);
  const meter = { last: Date.now(), bytes: 0, speed: 0 };
  const advance = (bytes) => {
    received += bytes;
    meter.bytes += bytes;
    const now = Date.now();
    if (now - meter.last >= 1000) {
      meter.speed = (meter.bytes * 1000) / (now - meter.last);
      meter.bytes = 0;
      meter.last = now;
    }
    onProgress(received, total, meter.speed);
  };
  onProgress(received, total, 0);

  // Streams one group: walks each entry's local header, then writes its data to its file.
  const runGroup = async (unit) => {
    const stream = await open(unit.from, unit.to);
    let position = unit.from;
    let counted = 0;
    let entry = 0;
    let state = 'skip';
    let header = Buffer.alloc(0);
    let need = 0;
    let handle = null;
    let crc = 0;
    let written = 0;
    const finishFile = async () => {
      await handle.close();
      handle = null;
      const current = unit.entries[entry];
      if (crc >>> 0 !== current.crc) throw crcError(current.name);
      entry++;
      state = 'skip';
    };
    const begin = async () => {
      const current = unit.entries[entry];
      if (current.directory || current.size === 0) {
        if (!current.directory) await (await fs.open(target(current), 'w')).close();
        else if (current.crc !== 0) throw crcError(current.name);
        entry++;
        state = 'skip';
        return;
      }
      handle = await fs.open(target(current), 'w');
      crc = 0;
      written = 0;
      state = 'data';
    };
    try {
      for (;;) {
        const { done: finished, value } = await stream.reader.read();
        if (finished) break;
        stream.touch();
        let chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        while (chunk.length) {
          if (entry >= unit.entries.length) {
            position += chunk.length;
            break;
          }
          const current = unit.entries[entry];
          if (state === 'skip') {
            const gap = Math.min(chunk.length, Math.max(0, current.local - position));
            chunk = chunk.subarray(gap);
            position += gap;
            if (position === current.local) {
              state = 'header';
              header = Buffer.alloc(0);
              need = 30;
            }
            continue;
          }
          if (state === 'header' || state === 'name') {
            const take = Math.min(need - header.length, chunk.length);
            header = Buffer.concat([header, chunk.subarray(0, take)]);
            chunk = chunk.subarray(take);
            position += take;
            if (header.length < need) continue;
            if (state === 'header') {
              if (header.readUInt32LE(0) !== 0x04034b50) throw crcError(current.name);
              need = 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
              state = 'name';
              if (header.length < need) continue;
            }
            if (position + current.size > current.end) throw crcError(current.name);
            await begin();
            continue;
          }
          const take = Math.min(current.size - written, chunk.length);
          const piece = chunk.subarray(0, take);
          await handle.write(piece, 0, piece.length, written);
          crc = crc32(piece, crc);
          written += take;
          chunk = chunk.subarray(take);
          position += take;
          if (written === current.size) await finishFile();
        }
        const delta = position - unit.from - counted;
        counted += delta;
        advance(delta);
      }
      if (entry < unit.entries.length || position !== unit.to + 1)
        throw Object.assign(new Error('Download segment was incomplete'), { retryable: true });
    } catch (error) {
      advance(-counted);
      stream.reader.cancel().catch(() => {});
      if (stream.idle.signal.aborted && !shared.aborted) throw stream.idle.signal.reason;
      throw error;
    } finally {
      stream.stop();
      await handle?.close().catch(() => {});
    }
  };
  // Large entries: one small request finds where the data starts, then chunks are fetched.
  const runHeader = async (unit) => {
    const header = await read(unit.from, unit.to);
    if (header.length !== 30 || header.readUInt32LE(0) !== 0x04034b50)
      throw crcError(unit.entry.name);
    const start = unit.entry.local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    if (start + unit.entry.size > unit.entry.end) throw crcError(unit.entry.name);
    starts.set(String(unit.entry.index), start);
    await (await fs.open(target(unit.entry), 'a')).close();
    advance(30);
  };
  const runData = async (unit) => {
    const start = starts.get(String(unit.entry.index));
    const offset = unit.chunk * UNIT_SIZE;
    const length = Math.min(UNIT_SIZE, unit.entry.size - offset);
    const stream = await open(start + offset, start + offset + length - 1);
    const handle = await fs.open(target(unit.entry), 'r+');
    let written = 0;
    let crc = 0;
    try {
      for (;;) {
        const { done: finished, value } = await stream.reader.read();
        if (finished) break;
        stream.touch();
        if (written + value.byteLength > length) throw crcError(unit.entry.name);
        await handle.write(value, 0, value.byteLength, offset + written);
        crc = crc32(value, crc);
        written += value.byteLength;
        advance(value.byteLength);
      }
      if (written !== length)
        throw Object.assign(new Error('Download segment was incomplete'), { retryable: true });
    } catch (error) {
      advance(-written);
      stream.reader.cancel().catch(() => {});
      if (stream.idle.signal.aborted && !shared.aborted) throw stream.idle.signal.reason;
      throw error;
    } finally {
      stream.stop();
      await handle.close().catch(() => {});
    }
    const key = String(unit.entry.index);
    parts.set(key, { ...(parts.get(key) || {}), [unit.chunk]: [crc >>> 0, length] });
  };
  const run = (unit) =>
    unit.kind === 'group'
      ? runGroup(unit)
      : unit.kind === 'header'
        ? runHeader(unit)
        : runData(unit);

  // A data chunk can start only after its entry's header unit has finished.
  const queue = units.filter((unit) => !done.has(unit.index));
  const ready = (unit) => unit.kind !== 'data' || starts.has(String(unit.entry.index));
  const waiters = new Set();
  const wake = () => {
    for (const resolve of waiters) resolve();
    waiters.clear();
  };
  let workers = 0;
  const transient = (error) =>
    !!error.retryable ||
    /terminated|fetch failed|ECONN|ETIMEDOUT|UND_ERR_|timed out/i.test(
      `${error.message} ${error.code} ${error.cause?.code}`,
    );
  const worker = async () => {
    workers++;
    try {
      while (queue.length) {
        shared.throwIfAborted();
        const at = queue.findIndex(ready);
        if (at < 0) {
          await new Promise((resolve) => waiters.add(resolve));
          continue;
        }
        const [unit] = queue.splice(at, 1);
        for (let attempt = 0; ; attempt++) {
          try {
            await run(unit);
            done.add(unit.index);
            save().catch(() => {});
            wake();
            break;
          } catch (error) {
            if (shared.aborted) throw error;
            if (workers > 1 && (error.limited || transient(error)) && attempt === 0) {
              queue.unshift(unit);
              wake();
              return;
            }
            if (!transient(error) || attempt >= 3) throw error;
            await delay(500 * (attempt + 1), shared);
          }
        }
      }
    } finally {
      workers--;
      wake();
    }
  };
  try {
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(CONNECTIONS, queue.length) }, () =>
        worker().catch((error) => {
          controller.abort(error);
          throw error;
        }),
      ),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw signal?.aborted ? signal.reason : controller.signal.reason || failure.reason;
    while (queue.length) await worker();
  } finally {
    await saving.catch(() => {});
  }
  signal?.throwIfAborted();
  for (const entry of entries.filter((item) => item.chunks)) {
    const pieces = parts.get(String(entry.index)) || {};
    let crc = 0;
    for (let chunk = 0; chunk < entry.chunks; chunk++) {
      const piece = pieces[chunk];
      if (!piece) throw crcError(entry.name);
      crc = chunk ? crc32Combine(crc, piece[0], piece[1]) : piece[0];
    }
    if (crc !== entry.crc) {
      // Refetch the whole entry next time rather than guessing which chunk was bad.
      for (const unit of units) if (unit.entry === entry) done.delete(unit.index);
      parts.delete(String(entry.index));
      await save();
      throw crcError(entry.name);
    }
  }
  await save({ complete: true });
  onProgress(total, total, 0);
  return true;
}

async function storedZipComplete(journal) {
  try {
    const saved = JSON.parse(await fs.readFile(journal, 'utf8'));
    return saved?.mode === 'unzipped' && saved.complete === true;
  } catch {
    return false;
  }
}

module.exports = { downloadStoredZip, storedZipComplete, crc32Combine, parseDirectory, plan };
