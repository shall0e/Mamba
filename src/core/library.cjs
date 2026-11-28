const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { atomicJson } = require('./catalog.cjs');

function within(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('Path escapes the configured game folder.');
  return path.resolve(candidate);
}
const LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY']);
// Antivirus scanners and the search indexer briefly hold freshly extracted files open,
// which makes Windows reject folder renames. Retry with backoff before giving up.
async function move(from, to, attempts = process.platform === 'win32' ? 8 : 1) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fs.rename(from, to);
    } catch (error) {
      if (attempt >= attempts || !LOCKED.has(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(2000, 100 * 2 ** attempt)));
    }
  }
}
async function removeFolder(folder) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fs.rmdir(folder);
    } catch (error) {
      if (attempt >= 6 || !LOCKED.has(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
    }
  }
}
async function safePath(root, candidate) {
  const original = within(root, candidate);
  const relative = path.relative(path.resolve(root), original);
  const base = await fs.realpath(root);
  const target = within(base, path.join(base, relative));
  let current = base;
  for (const part of path.relative(base, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) break;
    if (stat.isSymbolicLink() || path.relative(await fs.realpath(current), current) !== '')
      throw Error('Unsafe linked game path. Existing files were preserved.');
  }
  return original;
}
function safeName(value) {
  let name = String(value || '')
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 110)
    .replace(/[. ]+$/g, '');
  if (!name || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = 'Game_' + name;
  return name;
}
async function walk(root, depth = 6) {
  const files = [];
  async function visit(folder, level) {
    if (level > depth) return;
    for (const item of await fs.readdir(folder, { withFileTypes: true })) {
      if (item.isSymbolicLink())
        throw new Error('Symbolic links in game content are not supported.');
      const file = within(root, path.join(folder, item.name));
      if (item.isDirectory()) {
        if (
          !/^(?:__MACOSX|\.mamba(?:-.*)?|node_modules|redist|_commonredist|directx|vcredist)$/i.test(
            item.name,
          )
        )
          await visit(file, level + 1);
      } else if (item.isFile()) files.push(file);
    }
  }
  await visit(root, 0);
  return files;
}
async function finishFlatten(root, transaction) {
  const holding = await safePath(root, within(root, transaction.holding));
  const nested = within(root, transaction.nested);
  const inPlace = transaction.inPlace === true && holding === nested;
  if (!inPlace && !path.basename(holding).startsWith('.mamba-wrapper-'))
    throw Error('Invalid folder cleanup checkpoint.');
  const exists = await fs.lstat(holding).catch(() => null);
  if (exists) {
    for (const name of transaction.children) {
      if (path.basename(name) !== name || name === '..')
        throw Error('Invalid folder cleanup checkpoint.');
      const source = within(holding, path.join(holding, name));
      const destination = await safePath(root, path.join(root, name));
      if (await fs.lstat(source).catch(() => null)) {
        if (await fs.lstat(destination).catch(() => null))
          throw Error('Folder cleanup found a collision. Existing files were preserved.');
        await move(source, destination);
      } else if (!(await fs.lstat(destination).catch(() => null)))
        throw Error('Folder cleanup requires review.');
    }
    if (transaction.duplicateHelper)
      await fs.unlink(path.join(holding, 'ADD-GAME.cmd')).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    await removeFolder(holding);
  } else if (!(await fs.lstat(nested).catch(() => null))) {
    // All moves may have completed before the journal was removed.
    for (const name of transaction.children)
      if (!(await fs.lstat(within(root, path.join(root, name))).catch(() => null)))
        throw Error('Folder cleanup requires review.');
  }
  await fs.rm(path.join(root, '.mamba-flatten.json'), { force: true });
  return { from: nested, to: root };
}
async function flatten(root) {
  const moves = [];
  const journal = path.join(root, '.mamba-flatten.json');
  const pending = await fs.readFile(journal, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (pending) moves.push(await finishFlatten(root, JSON.parse(pending)));
  for (let count = 0; count < 12; count++) {
    const entries = await fs.readdir(root, { withFileTypes: true });
    if (entries.some((entry) => entry.isSymbolicLink()))
      throw new Error('Symbolic links in game content are not supported.');

    if (
      entries.some(
        (entry) =>
          entry.isFile() &&
          /\.(exe|com|bat|cmd|ps1|lnk)$/i.test(entry.name) &&
          !/^(?:setup|install|unins|uninstall|crash|vc_redist|dxsetup|ADD-GAME\.cmd$)/i.test(
            entry.name,
          ),
      )
    )
      break;
    const folders = [];
    for (const entry of entries.filter((entry) => entry.isDirectory())) {
      if (/^(?:\.mamba|__MACOSX|_?redist|_commonredist|directx|vcredist|support)/i.test(entry.name))
        continue;
      if ((await fs.readdir(within(root, path.join(root, entry.name)))).length) folders.push(entry);
    }
    if (folders.length !== 1) break;

    if (
      /^(?:binaries|bin|win64|win32|engine|data|content|assets|resources)$/i.test(folders[0].name)
    )
      break;
    const nested = within(root, path.join(root, folders[0].name));
    await walk(nested, 20);
    let children = await fs.readdir(nested);
    let duplicateHelper;
    if (
      children.includes('ADD-GAME.cmd') &&
      entries.some((entry) => entry.name === 'ADD-GAME.cmd')
    ) {
      const outer = await fs.readFile(path.join(root, 'ADD-GAME.cmd'), 'utf8');
      const inner = await fs.readFile(path.join(nested, 'ADD-GAME.cmd'), 'utf8');
      const owned = (text) =>
        text.includes('MAMBA_GAME_FOLDER') || text.includes('run-game-helper.ps1');
      if (owned(outer) && owned(inner)) {
        duplicateHelper = inner;
        children = children.filter((name) => name !== 'ADD-GAME.cmd');
      }
    }
    const collisions = children.filter((name) =>
      entries.some(
        (entry) => entry !== folders[0] && entry.name.toLowerCase() === name.toLowerCase(),
      ),
    );
    if (collisions.length) break;
    let holding = within(
      root,
      path.join(root, '.mamba-wrapper-' + require('node:crypto').randomUUID()),
    );
    const checkpoint = { nested, holding, children, duplicateHelper: Boolean(duplicateHelper) };
    await atomicJson(journal, checkpoint);
    let inPlace = false;
    try {
      await move(nested, holding);
    } catch (error) {
      // Windows refuses to rename a folder while any file inside it is open. When no child
      // shares the wrapper's own name, move the children out directly instead.
      const own = folders[0].name.toLowerCase();
      if (!LOCKED.has(error.code) || children.some((name) => name.toLowerCase() === own)) {
        await fs.rm(journal, { force: true });
        throw error;
      }
      holding = nested;
      inPlace = true;
      await atomicJson(journal, { ...checkpoint, holding, inPlace });
    }
    const moved = [];
    try {
      for (const entry of children) {
        await move(path.join(holding, entry), within(root, path.join(root, entry)));
        moved.push(entry);
      }
      if (duplicateHelper) await fs.unlink(path.join(holding, 'ADD-GAME.cmd'));
      await removeFolder(holding);
      await fs.rm(journal, { force: true });
      moves.push({ from: nested, to: root });
    } catch (error) {
      if (duplicateHelper)
        await fs.writeFile(path.join(holding, 'ADD-GAME.cmd'), duplicateHelper).catch(() => {});
      for (const entry of moved.reverse())
        await move(path.join(root, entry), path.join(holding, entry));
      if (!inPlace) await move(holding, nested);
      await fs.rm(journal, { force: true });
      throw error;
    }
  }
  return moves;
}
async function detect(root, { name } = {}) {
  const files = await walk(root);
  // The game's own name (folder or title) identifies its main executable among helpers.
  const simple = (value) =>
    String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
  const titles = [name, path.basename(root)].map(simple).filter((value) => value.length >= 3);
  const matchesTitle = (file) => {
    const base = simple(
      path
        .basename(file, path.extname(file))
        .replace(/(?:[-_ ]?(?:x64|win64|dx1[12]|vulkan))+$/i, ''),
    );
    return (
      base.length >= 3 &&
      titles.some((title) => title === base || title.startsWith(base) || base.startsWith(title))
    );
  };
  const installer =
    files.find((file) =>
      /(^|[-_. ])(setup|install|installer)([-_. ].*)?\.exe$/i.test(path.basename(file)),
    ) ||
    files.find((file) => /\.msi$/i.test(file)) ||
    null;
  const candidates = files.filter(
    (file) =>
      /\.exe$/i.test(file) &&
      !/(^|[\\/])(__?redist|directx|vcredist|support|prerequisites|installer|md5|jre\d*|java)([\\/]|$)/i.test(
        file,
      ) &&
      !/^(unins|uninstall|setup|install|crash|unitycrash|dxsetup|vc_redist|ueprereq|report|update|quicksfv|verify|7z|javaw?\.exe)/i.test(
        path.basename(file),
      ),
  );
  const ranked = await Promise.all(
    candidates.map(async (file) => ({
      file,
      size: (await fs.stat(file)).size,
      score:
        (/shipping\.exe$/i.test(file) ? 30 : 0) +
        (path.dirname(file) === root ? 15 : 0) -
        (/launcher/i.test(path.basename(file)) ? 5 : 0) -
        (/(?:_dev|editor|server)\.exe$/i.test(file) ? 40 : 0) -
        (/(?:mod[-_ ]?test|[-_ ]test|benchmark|handler|helper|config|settings|tools?)\.exe$/i.test(
          file,
        )
          ? 30
          : 0) +
        (matchesTitle(file) ? 25 : 0),
    })),
  );
  ranked.sort((a, b) => b.score - a.score || b.size - a.size);
  const scripts = files.filter(
    (file) =>
      /\.(bat|cmd|ps1|lnk)$/i.test(file) &&
      !/^(?:unins|uninstall|setup|install|update|ADD-GAME\.cmd$)/i.test(path.basename(file)),
  );
  const startScripts = scripts.filter(
    (file) =>
      !/server/i.test(path.basename(file)) &&
      /^[!_ ]*(?:start|launch|play)(?:[_. -]|$)/i.test(path.basename(file)),
  );
  const launcher =
    startScripts.length === 1
      ? startScripts[0]
      : ranked[0]?.file || (scripts.length === 1 ? scripts[0] : null);
  return {
    installer,
    confidence:
      launcher &&
      (startScripts.length === 1 || ranked.length === 1 || ranked[0]?.score > ranked[1]?.score)
        ? 'high'
        : 'review',
    executable: launcher,
    executables: [
      ...new Set([launcher, ...ranked.map((entry) => entry.file), ...scripts].filter(Boolean)),
    ].slice(0, 30),
  };
}
async function finalizeInstallation(
  folder,
  name,
  { releaseId, executable, status = 'installed', beforeRename, afterRename } = {},
) {
  const root = path.resolve(folder);
  const parent = path.dirname(root);
  const saved = JSON.parse(
    await fs.readFile(path.join(root, '.mamba-game.json'), 'utf8').catch(() => '{}'),
  );
  if (!executable && !(await detect(root)).executable)
    throw new Error('Choose a game launcher with ADD-GAME.cmd before finishing setup.');
  let selected = executable ? within(root, executable) : null;
  for (const move of await flatten(root))
    if (selected && (selected === move.from || selected.startsWith(move.from + path.sep)))
      selected = path.join(move.to, path.relative(move.from, selected));
  const destination = within(parent, path.join(parent, safeName(name)));
  if (destination.toLowerCase() !== root.toLowerCase()) {
    if (await fs.lstat(destination).catch(() => null))
      throw new Error(
        `The folder ${safeName(name)} already exists. Both installations were preserved.`,
      );
    await beforeRename?.(root, destination);
    await fs.rename(root, destination);
    await afterRename?.(destination);
  }
  const actual = destination.toLowerCase() === root.toLowerCase() ? root : destination;
  if (selected) selected = path.join(actual, path.relative(root, selected));
  const found = await detect(actual);
  if (selected && !(await fs.lstat(selected).catch(() => null))?.isFile())
    throw new Error('The selected launcher was not found after folder cleanup.');
  const manifest = {
    ...saved,
    name,
    releaseId: releaseId || saved.releaseId,
    status,
    repairPending: false,
    installedAt: saved.installedAt || new Date().toISOString(),
    executable: selected || found.executable,
  };
  await atomicJson(path.join(actual, '.mamba-game.json'), manifest);
  await require('./game-helper.cjs').installGameHelper(actual);
  return { folder: actual, ...found, executable: manifest.executable, manifest };
}
function run(
  file,
  args,
  {
    signal,
    maxOutput = 32 * 1024 * 1024,
    acceptedCodes = [0],
    onStdout,
    windowsVerbatimArguments = false,
  } = {},
) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments,
      signal,
      cwd: path.dirname(file),
    });
    child.stdin?.end();
    let output = '';
    let errors = '';
    let exceeded = false;
    child.stdout?.on('data', (chunk) => {
      onStdout?.(String(chunk));
      output += chunk;
      if (output.length > maxOutput) {
        exceeded = true;
        child.kill();
      }
    });
    child.stderr?.on('data', (chunk) => {
      errors = (errors + chunk).slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code) =>
      acceptedCodes.includes(code) && !exceeded
        ? resolve(output)
        : reject(
            new Error(
              exceeded
                ? 'Archive listing is too large.'
                : `Process failed (${code}): ${(errors + output).slice(-1500)}`,
            ),
          ),
    );
  });
}
function sevenZipPath() {
  if (process.platform !== 'win32') return process.env.MAMBA_7ZIP_PATH || '7z';
  if (process.env.MAMBA_7ZIP_PATH) return process.env.MAMBA_7ZIP_PATH;
  const local = path.join(__dirname, '../..', 'vendor', '7zip', '7z.exe');
  if (require('node:fs').existsSync(local)) return local;
  return path.join(process.env.MAMBA_RESOURCES_PATH || process.resourcesPath, '7zip', '7z.exe');
}
function validateArchiveListing(listing, destination) {
  const content = listing.split('----------').slice(1).join('----------');
  if (!content.trim()) throw new Error('Could not inspect archive contents.');
  for (const line of content.split(/\r?\n/)) {
    if (
      /^(Symbolic Link|Hard Link|Copy Link) =[ \t]*\S/i.test(line) ||
      /^Attributes = .*\bl/i.test(line)
    )
      throw new Error('Archive contains links.');
    if (!line.startsWith('Path = ')) continue;
    const name = line.slice(7).replaceAll('\\', '/');
    if (
      name.startsWith('/') ||
      name.includes(':') ||
      name.split('/').some((part) => part === '..' || /^\.mamba(?:-|$)/i.test(part))
    )
      throw new Error('Archive contains an unsafe path.');
    within(destination, path.join(destination, name));
  }
}
async function extractArchive(
  archive,
  destination,
  { signal, password = '', verifiedArchives, onProgress } = {},
) {
  const seven = sevenZipPath();
  const args = [`-p${password || '__MAMBA_NO_ARCHIVE_PASSWORD__'}`];
  const listing = await run(seven, ['l', '-slt', ...args, '--', archive], { signal });
  validateArchiveListing(listing, destination);
  await fs.mkdir(destination, { recursive: true });
  const expanded = [...listing.matchAll(/^Size = (\d+)\r?$/gm)].reduce(
    (total, match) => total + Number(match[1]),
    0,
  );
  if (!Number.isSafeInteger(expanded))
    throw new Error('The archive reported an invalid unpacked size.');
  if (expanded)
    await require('./experience.cjs').ensureSpace(destination, expanded, {
      multiplier: 1,
      reserve: 256 * 1024 ** 2,
    });
  let tail = '';
  // Extraction verifies every entry's CRC, so a separate `7z t` pass is unnecessary.
  // -mmt=on lets 7-Zip use all cores for formats with multithreaded decoders.
  try {
    await run(
      seven,
      ['x', '-y', '-aoa', '-bsp1', '-mmt=on', ...args, `-o${destination}`, '--', archive],
      {
        signal,
        onStdout: (chunk) => {
          tail += chunk;
          const matches = [...tail.matchAll(/(?:^|[\s\r\b])(\d{1,3})%/g)];
          if (matches.length) onProgress?.(Math.min(100, Number(matches.at(-1)[1])));
          tail = tail.slice(-32);
        },
      },
    );
  } catch (cause) {
    if (signal?.aborted) throw cause;
    throw require('./verification.cjs').archiveError(cause, archive);
  }
  onProgress?.(100);
  await walk(destination, 20);
}
function archiveStarts(files) {
  return files.filter((file) => {
    const name = path.basename(file);
    if (/\.part\d+\.rar$/i.test(name)) return /\.part0*1\.rar$/i.test(name);
    return /\.(zip|7z|rar)$/i.test(name) || /\.(7z|zip)\.001$/i.test(name);
  });
}
// Mirrors a downloaded tree into the payload. Hard links make this instant on the same volume
// while the downloaded originals stay intact for retries; other volumes or file systems
// without link support fall back to copying.
async function linkFile(from, to) {
  try {
    await fs.link(from, to);
  } catch (error) {
    if (error.code === 'EEXIST') throw error;
    await fs.copyFile(from, to, require('node:fs').constants.COPYFILE_EXCL);
  }
}
async function linkTree(from, to) {
  const stat = await fs.lstat(from);
  if (stat.isSymbolicLink()) throw Error('Symbolic links in game content are not supported.');
  if (!stat.isDirectory()) return linkFile(from, to);
  await fs.mkdir(to);
  // Download journals stay with the downloads; they are not game content.
  const entries = (await fs.readdir(from)).filter((name) => !/^\.mamba-transfer$/i.test(name));
  // Bounded concurrency keeps large trees fast without exhausting file handles.
  for (let start = 0; start < entries.length; start += 32)
    await Promise.all(
      entries
        .slice(start, start + 32)
        .map((name) => linkTree(path.join(from, name), path.join(to, name))),
    );
}
async function copyArchiveSidecars(source, destination) {
  await fs.mkdir(destination, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw Error('Symbolic links in game content are not supported.');
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyArchiveSidecars(from, to);
    else if (!/\.(?:zip|7z|rar|r\d+|(?:7z|zip)\.\d+)$/i.test(entry.name)) await linkFile(from, to);
  }
}
// Written once the downloads are fully extracted into the payload, so a retry after a later
// failure (for example a locked folder during cleanup) skips re-extracting everything.
const EXTRACTED_MARKER = '.mamba-extracted';
async function extractionComplete(payload) {
  for (const name of [EXTRACTED_MARKER, '.mamba-flatten.json'])
    if (await fs.lstat(path.join(payload, name)).catch(() => null)) return true;
  return false;
}
async function unpack(downloads, payload, options, notify) {
  const resumed = await extractionComplete(payload).catch(() => false);
  await fs.mkdir(payload, { recursive: true });
  const files = resumed ? [] : await walk(downloads);
  const initial = resumed ? {} : await detect(downloads);
  const archives = initial.installer || initial.executable ? [] : archiveStarts(files);
  if (resumed) notify('Finishing extracted files', null);
  else if (!archives.length) {
    const names = (await fs.readdir(downloads)).filter((name) => !/^\.mamba-transfer$/i.test(name));
    let copied = 0;
    for (const name of names) {
      if (/^\.mamba-transfer$/i.test(name)) continue;
      await linkTree(path.join(downloads, name), path.join(payload, name));
      notify('Preparing game files', (++copied / names.length) * 100);
    }
  } else {
    for (const [index, archive] of archives.entries()) {
      const message = `Extracting ${path.basename(archive)}`;
      notify(message, (index / archives.length) * 100);
      await extractArchive(archive, payload, {
        ...options,
        onProgress: (percent) => notify(message, ((index + percent / 100) / archives.length) * 100),
      });
    }
  }
  if (!resumed) await fs.writeFile(path.join(payload, EXTRACTED_MARKER), '');
  await flatten(payload);
  await fs.rm(path.join(payload, EXTRACTED_MARKER), { force: true });
  for (let depth = 0; depth < 4; depth++) {
    const found = await detect(payload);
    if (found.executable || found.installer) break;
    const nestedArchives = archiveStarts(await walk(payload, 2));
    if (!nestedArchives.length) break;
    const nested = path.join(path.dirname(payload), `unpack-${depth}`);
    for (const [index, archive] of nestedArchives.entries()) {
      const message = `Extracting nested archive ${path.basename(archive)}`;
      notify(message, (index / nestedArchives.length) * 100);
      await extractArchive(archive, nested, {
        ...options,
        onProgress: (percent) =>
          notify(message, ((index + percent / 100) / nestedArchives.length) * 100),
      });
    }
    // Keep sidecar content from the wrapper, without recursively extracting its archives again.
    await copyArchiveSidecars(payload, nested);
    const old = path.join(path.dirname(payload), `archive-layer-${depth}`);
    await move(payload, old);
    await move(nested, payload);
    await flatten(payload);
  }
  return detect(payload);
}
async function installerType(file) {
  if (/\.msi$/i.test(file)) return 'msi';
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const first = Buffer.alloc(Math.min(size, 8 * 1024 * 1024));
    await handle.read(first, 0, first.length, 0);
    const tail = Buffer.alloc(Math.min(size, 1024 * 1024));
    await handle.read(tail, 0, tail.length, Math.max(0, size - tail.length));
    const text = first.toString('latin1') + tail.toString('latin1');
    if (/Inno Setup Setup Data|Inno Setup/.test(text)) return 'inno';
    if (/NullsoftInst|Nullsoft Install System/.test(text)) return 'nsis';
    return null;
  } finally {
    await handle.close();
  }
}
async function installerCommand(installer, destination) {
  const type = await installerType(installer);
  if (!type) return null;
  if (type === 'msi')
    return {
      file: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe'),
      args: [
        '/i',
        installer,
        '/qn',
        '/norestart',
        `INSTALLDIR=${destination}`,
        `TARGETDIR=${destination}`,
      ],
    };
  const args =
    type === 'inno'
      ? ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', `/DIR=${destination}`]
      : ['/S', `/D=${destination}`];
  return { file: installer, args, windowsVerbatimArguments: type === 'nsis' };
}
async function autoInstall(installer, destination, signal) {
  if (process.platform !== 'win32') return false;
  const command = await installerCommand(installer, destination);
  if (!command) return false;
  await run(command.file, command.args, {
    signal,
    acceptedCodes: [0, 3010],
    windowsVerbatimArguments: command.windowsVerbatimArguments,
  });
  return true;
}

class Library {
  constructor(getConfig, { repair, identify, imports = () => [] } = {}) {
    this.imports = imports;
    this.getConfig = getConfig;
    this.repair = repair;
    this.identify = identify;
    this.items = [];
    this.installations = [];
    this.queue = Promise.resolve();
  }
  scan() {
    const task = this.queue.catch(() => {}).then(() => this.performScan());
    this.queue = task;
    return task;
  }
  async performScan() {
    const config = await this.getConfig();
    const items = [];
    const discovered =
      config.automaticGameDetection === false
        ? { roots: [], games: [] }
        : await require('./system-games.cjs').discoverSystemGames();
    const entries = [];
    const seen = new Set();
    for (const root of await require('./library-folders.cjs').scanRoots(config, discovered.roots)) {
      const steamNames = await require('./installed-metadata.cjs').steamFolders(root);
      const children = await fs.readdir(root, { withFileTypes: true }).catch((error) => {
        if (['ENOENT', 'ENODEV', 'EACCES', 'EPERM', 'ENOTDIR'].includes(error.code)) return [];
        throw error;
      });
      for (const entry of children) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
        const folder = within(root, path.join(root, entry.name));
        if (seen.has(folder.toLowerCase())) continue;
        seen.add(folder.toLowerCase());
        entries.push({
          name: steamNames.get(entry.name.toLowerCase()) || entry.name,
          folder,
          imported:
            path.resolve(root).toLowerCase() !== path.resolve(config.downloadPath).toLowerCase(),
        });
      }
    }
    for (const folder of [...this.imports(), ...discovered.games]) {
      const resolved = path.resolve(folder);
      if (seen.has(resolved.toLowerCase())) continue;
      seen.add(resolved.toLowerCase());
      entries.push({ name: path.basename(resolved), folder: resolved, imported: true });
    }
    for (const entry of entries) {
      let folder = entry.folder;
      try {
        let manifest = {};
        try {
          manifest = JSON.parse(await fs.readFile(path.join(folder, '.mamba-game.json'), 'utf8'));
        } catch {}
        let found = await detect(folder);
        if (manifest.repairPending && this.repair && !entry.imported) {
          try {
            const repaired = await this.repair({ folder, manifest, found });
            if (repaired) {
              folder = repaired.folder;
              found = repaired;
              manifest = repaired.manifest;
            }
          } catch {}
        }
        if (!found.executable && !found.installer && !manifest.name) continue;
        const id = require('node:crypto')
          .createHash('sha256')
          .update(folder)
          .digest('hex')
          .slice(0, 24);
        let executable = found.executable;
        if (manifest.executable) {
          try {
            const candidate = within(folder, path.resolve(folder, manifest.executable));
            await safePath(folder, candidate);
            if ((await fs.lstat(candidate).catch(() => null))?.isFile()) executable = candidate;
          } catch {}
        }
        const localMetadata = await require('./installed-metadata.cjs').installedMetadata(folder);
        const created = (await fs.stat(folder)).birthtimeMs;
        items.push({
          id,
          cover: localMetadata.cover || null,
          name: localMetadata.name || manifest.name || entry.name,
          folder,
          folderExists: true,
          imported: entry.imported,
          releaseId: manifest.releaseId || null,
          version: manifest.version || null,
          installedAt:
            manifest.installedAt || (created > 0 ? new Date(created).toISOString() : null),
          launcherSelected: !!manifest.launcherSelected,
          launchOptions: manifest.launchOptions || {},
          executable,
          installer: found.installer,
          repairPending: Boolean(manifest.repairPending),
          status:
            !manifest.setupInterrupted && manifest.status !== 'needs-setup' && executable
              ? 'installed'
              : !executable && !found.installer
                ? 'not-installed'
                : 'needs-setup',
          executables: found.executables,
        });
      } catch {}
    }
    if (this.identify) {
      const grouped = await require('./game-identity.cjs').groupInstallations(items, this.identify);
      this.items = grouped.items;
      this.installations = grouped.installations;
    } else {
      this.items = items.sort((a, b) => a.name.localeCompare(b.name));
      this.installations = this.items;
    }
    return this.items;
  }
  get(id) {
    return (
      this.items.find((game) => game.id === id) || this.installations.find((game) => game.id === id)
    );
  }
}
module.exports = {
  Library,
  move,
  extractionComplete,
  within,
  safePath,
  safeName,
  walk,
  flatten,
  detect,
  finalizeInstallation,
  run,
  validateArchiveListing,
  extractArchive,
  sevenZipPath,
  archiveStarts,
  unpack,
  autoInstall,
  installerCommand,
  atomicJson,
};
