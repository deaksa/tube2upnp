// Which code is running: the git commit (and branch) it was built from, so the status page
// can say more than the version, which stays the same between releases.
// The Docker build writes build-info.json from the repository's .git (it isn't copied into
// the image itself); a checkout run with node reads .git directly.

import { readFileSync } from 'node:fs';
import path from 'node:path';

/** { commit, ref } of the repository at `dir`, from its .git files (no git binary), or null. */
export function readGit(dir) {
  try {
    const git = path.join(dir, '.git');
    const head = readFileSync(path.join(git, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40}$/.test(head)) return { commit: head.slice(0, 7), ref: null }; // detached
    const ref = /^ref: (refs\/heads\/[\w./-]+)$/.exec(head)?.[1];
    if (!ref || ref.includes('..')) return null;
    let sha = null;
    try {
      sha = readFileSync(path.join(git, ref), 'utf8').trim();
    } catch {
      // Not a loose ref: look in packed-refs ("<sha> <ref>" lines).
      const packed = readFileSync(path.join(git, 'packed-refs'), 'utf8');
      sha = packed.split('\n').map((l) => l.split(' ')).find(([, r]) => r === ref)?.[0] ?? null;
    }
    if (!/^[0-9a-f]{40}$/.test(sha ?? '')) return null;
    return { commit: sha.slice(0, 7), ref: ref.slice('refs/heads/'.length) };
  } catch {
    return null;
  }
}

/** The build of the app in `appDir`: build-info.json (Docker), else its .git, else null. */
export function buildInfo(appDir) {
  try {
    const b = JSON.parse(readFileSync(path.join(appDir, 'build-info.json'), 'utf8'));
    if (typeof b?.commit === 'string' && /^[0-9a-f]{7,40}$/.test(b.commit)) {
      return { commit: b.commit.slice(0, 7), ref: typeof b.ref === 'string' ? b.ref : null };
    }
  } catch { /* not a Docker build */ }
  return readGit(appDir);
}

// `node src/buildInfo.js <dir>` (the Docker build): print the build info of <dir> as JSON.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  process.stdout.write(JSON.stringify(readGit(process.argv[2] ?? '.') ?? {}));
}
