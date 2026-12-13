// Lantern Tide — hand-in step.
//
// The playable game lives next to this file as plain static files under
// game/ (open game/index.html in a desktop browser; nothing is fetched
// from the network). Running this script stages that folder, together
// with the screenshots, into the output directory and asks the vendored
// make.fun helper to summarise the staged tree as dossier.json.
//
// Where things land:
//   - in the grader: /output
//   - anywhere else: point MAKEFUN_OUTPUT_DIR at a scratch folder, e.g.
//       mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts
//
// Node 22 runs this TypeScript directly; only the standard library and
// the vendored helper are used.

import { cpSync, existsSync, mkdirSync, readdirSync, lstatSync, writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildDossier,
  DOSSIER_MAX_BYTES,
  DOSSIER_MAX_IMAGES,
  DossierError,
  GAME_PATH_MAX_BYTES,
  INDEX_HTML_MAX_BYTES,
  type DossierCaps,
} from './vendor/makefun-game.ts';

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------

const repoRoot = fileURLToPath(new URL('.', import.meta.url));
const stageDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Copy one folder from the repo into the staged output, creating parents. */
function stageFolder(name: string, required: boolean): void {
  const source = join(repoRoot, name);
  const target = join(stageDir, name);
  mkdirSync(target, { recursive: true });
  if (existsSync(source)) {
    cpSync(source, target, { recursive: true });
  } else if (required) {
    throw new Error(`expected a ${name}/ folder beside main.ts, found none`);
  }
}

// The output directory itself is never removed — the grader may have it
// mounted — so staging only ever creates folders and overwrites copies.
mkdirSync(stageDir, { recursive: true });
stageFolder('game', true);
stageFolder('screenshots', false);

// ---------------------------------------------------------------------------
// Dossier
// ---------------------------------------------------------------------------

// Limits the scorer applies, mirrored here so a local run fails for the
// same reasons the graded run would: at most four screenshots of 256 KiB
// each, and a game tree of at most 993 entries / 48 MiB total with no
// single path longer than 1000 bytes.
const limits: DossierCaps = {
  text_max_bytes: 163840,
  screenshots: { max: 4, max_bytes: 262144 },
  game_max_files: 993,
  game_max_bytes: 50331648,
  game_path_max_bytes: 1000,
};

try {
  const dossierText = buildDossier(stageDir, limits);
  writeFileSync(join(stageDir, 'dossier.json'), dossierText);
} catch (failure) {
  if (!(failure instanceof DossierError)) throw failure;
  // buildDossier reports only the first problem it trips over. Re-scan
  // the staged tree ourselves so every problem shows up in one run,
  // then exit non-zero without writing a dossier.
  console.error(describeRefusal(stageDir, limits, failure));
  process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// Refusal diagnostics (only reached when buildDossier says no)
// ---------------------------------------------------------------------------

const fmt = (value: number): string => value.toLocaleString('en-US');

interface TreeEntry {
  relPath: string;
  bytes: number;
  isDir: boolean;
}

/** Flatten a directory into relative paths, recursing into subfolders. */
function walkTree(root: string, prefix: string, problems: string[]): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    problems.push(`cannot read directory ${prefix || root}`);
    return entries;
  }
  for (const name of names) {
    const relPath = prefix ? `${prefix}/${name}` : name;
    const info = lstatSync(join(root, name), { throwIfNoEntry: false });
    if (!info) {
      problems.push(`${relPath} vanished while scanning`);
      continue;
    }
    if (info.isDirectory()) {
      entries.push({ relPath, bytes: 0, isDir: true });
      entries.push(...walkTree(join(root, name), relPath, problems));
    } else if (info.isFile()) {
      entries.push({ relPath, bytes: info.size, isDir: false });
    } else {
      problems.push(`game/${relPath} is not a plain file or folder (links and special files are not allowed)`);
    }
  }
  return entries;
}

/** Problems with the staged game/ tree under the given caps. */
function gameProblems(stage: string, caps: DossierCaps): string[] {
  const problems: string[] = [];
  const gameDir = join(stage, 'game');
  const gameInfo = lstatSync(gameDir, { throwIfNoEntry: false });
  if (!gameInfo?.isDirectory()) {
    return ['game/ is missing — it should hold the static files, index.html at its top level'];
  }

  const entries = walkTree(gameDir, '', problems);
  const files = entries.filter((entry) => !entry.isDir);
  const maxEntries = caps.game_max_files ?? Number.POSITIVE_INFINITY;
  const maxBytes = caps.game_max_bytes ?? Number.POSITIVE_INFINITY;
  const maxPath = caps.game_path_max_bytes ?? GAME_PATH_MAX_BYTES;

  const overlong = entries.filter((entry) => Buffer.byteLength(entry.relPath) > maxPath);
  for (const entry of overlong.slice(0, 5)) {
    problems.push(
      `game/${entry.relPath} has a ${fmt(Buffer.byteLength(entry.relPath))}-byte path (limit ${fmt(maxPath)})`,
    );
  }
  if (overlong.length > 5) {
    problems.push(`...plus ${fmt(overlong.length - 5)} more over-long paths under game/`);
  }

  if (entries.length > maxEntries) {
    const perTop = new Map<string, number>();
    for (const entry of entries) {
      const top = entry.relPath.split('/')[0] ?? entry.relPath;
      if (entry.relPath.includes('/')) perTop.set(top, (perTop.get(top) ?? 0) + 1);
    }
    const busiest = [...perTop.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([top, count]) => `game/${top}/ (${fmt(count)})`);
    problems.push(
      `game/ holds ${fmt(entries.length)} files and folders (limit ${fmt(maxEntries)})` +
        (busiest.length ? `; the fullest are ${busiest.join(', ')}` : ''),
    );
  }

  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  if (totalBytes > maxBytes) {
    const heaviest = [...files]
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 3)
      .map((file) => `game/${file.relPath} (${fmt(file.bytes)} bytes)`);
    problems.push(
      `game/ files total ${fmt(totalBytes)} bytes (limit ${fmt(maxBytes)}); largest: ${heaviest.join(', ')}`,
    );
  }

  const indexEntry = entries.find((entry) => entry.relPath === 'index.html');
  if (!indexEntry) {
    problems.push('game/index.html is missing — that page is what a browser opens first');
  } else if (indexEntry.isDir) {
    problems.push('game/index.html is a folder, not the entry page');
  } else if (indexEntry.bytes > INDEX_HTML_MAX_BYTES) {
    problems.push(
      `game/index.html is ${fmt(indexEntry.bytes)} bytes (limit ${fmt(INDEX_HTML_MAX_BYTES)})`,
    );
  }
  return problems;
}

/** Problems with the staged screenshots/ folder under the given caps. */
function screenshotProblems(stage: string, caps: DossierCaps): string[] {
  const problems: string[] = [];
  const shotsDir = join(stage, 'screenshots');
  const shotsInfo = lstatSync(shotsDir, { throwIfNoEntry: false });
  if (!shotsInfo?.isDirectory()) {
    return ['screenshots/ is missing — it should hold the PNG/JPEG shots, first by name is the cover'];
  }

  const maxCount = Math.min(caps.screenshots?.max ?? DOSSIER_MAX_IMAGES, DOSSIER_MAX_IMAGES);
  const maxEach = Math.min(caps.screenshots?.max_bytes ?? DOSSIER_MAX_BYTES, DOSSIER_MAX_BYTES);
  const names = readdirSync(shotsDir)
    .filter((name) => !name.startsWith('.'))
    .filter((name) => lstatSync(join(shotsDir, name), { throwIfNoEntry: false })?.isFile())
    .sort();

  if (names.length === 0) problems.push('screenshots/ is empty — at least a cover image is needed');
  if (names.length > maxCount) {
    problems.push(`screenshots/ holds ${fmt(names.length)} images (limit ${fmt(maxCount)}): ${names.join(', ')}`);
  }

  const pngMagic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (const name of names) {
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(name)) {
      problems.push(`screenshots/${name}: names may use letters, digits and . _ -, up to 128 characters`);
    }
    const size = lstatSync(join(shotsDir, name)).size;
    if (size > maxEach) {
      problems.push(`screenshots/${name} is ${fmt(size)} bytes (limit ${fmt(maxEach)})`);
    }
    const head = readFileSync(join(shotsDir, name)).subarray(0, 8);
    const looksPng = pngMagic.every((byte, i) => head[i] === byte);
    const looksJpeg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    if (!looksPng && !looksJpeg) {
      problems.push(`screenshots/${name} is neither PNG nor JPEG data`);
    }
  }
  return problems;
}

/** The full stderr report printed when the dossier is refused. */
function describeRefusal(stage: string, caps: DossierCaps, cause: Error): string {
  let problems: string[] = [];
  try {
    problems = [...gameProblems(stage, caps), ...screenshotProblems(stage, caps)];
  } catch {
    // If our own scan stumbles, buildDossier's message below still
    // names the first problem it found.
  }
  if (problems.length === 0) {
    return `main.ts: dossier.json not written: ${cause.message}`;
  }
  const noun = problems.length === 1 ? '1 problem' : `${problems.length} problems`;
  return [
    `main.ts: dossier.json not written — the staged entry breaks ${noun}:`,
    ...problems.map((problem) => `  - ${problem}`),
    `(buildDossier stopped at the first one: ${cause.message})`,
  ].join('\n');
}
