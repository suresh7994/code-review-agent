// pr.ts — turn a GitHub PR URL (or a local repo path) into a {repo, base}
// the agent can diff. Shared by the CLI (index.ts) and the web UI
// (server.ts). Throws on error; callers decide how to report and must call
// target.cleanup() when done.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function has(cmd: string): boolean {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Parse "https://github.com/<owner>/<repo>/pull/<n>" (optionally followed by
// /files, /commits, etc.). The pull/N/head ref convention is GitHub-specific.
export function parsePrUrl(
  url: string,
): { ownerRepo: string; https: string; ssh: string; num: string } | null {
  const m = url.match(
    /^https?:\/\/(www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/pull\/(\d+)(?:[/?#]|$)/i,
  );
  if (!m) return null;
  const ownerRepo = `${m[2]}/${m[3]}`;
  return {
    ownerRepo,
    https: `https://github.com/${ownerRepo}.git`,
    ssh: `git@github.com:${ownerRepo}.git`,
    num: m[4],
  };
}

// Clone the PR's repo into a temp dir and check out the PR head. Prefers
// `gh repo clone` (handles auth for private repos), then https, then ssh.
function fetchPr(
  url: string,
  onProgress?: (msg: string) => void,
): { repo: string; num: string; cleanup: () => void } {
  const pr = parsePrUrl(url);
  if (!pr)
    throw new Error(
      `cannot parse PR URL "${url}" ` +
        '(expected https://github.com/<owner>/<repo>/pull/<number>)',
    );
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'code-review-'));
  const cleanup = () => fs.rmSync(repo, { recursive: true, force: true });

  const attempts: [string, string[]][] = [];
  if (has('gh')) attempts.push(['gh', ['repo', 'clone', pr.ownerRepo, repo]]);
  attempts.push(['git', ['clone', '--quiet', pr.https, repo]]);
  attempts.push(['git', ['clone', '--quiet', pr.ssh, repo]]);

  let cloned = false;
  for (const [cmd, args] of attempts) {
    // git clone wants a missing or empty dir — clear any partial attempt.
    fs.rmSync(repo, { recursive: true, force: true });
    try {
      execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      cloned = true;
      break;
    } catch {
      // try next clone method
    }
  }
  if (!cloned) {
    cleanup();
    throw new Error(
      `could not clone ${pr.ownerRepo} (private repo? check gh auth or ssh keys)`,
    );
  }

  try {
    onProgress?.(`Fetching PR #${pr.num} head…`);
    git(repo, ['fetch', '--quiet', 'origin', `pull/${pr.num}/head:pr-${pr.num}`]);
    git(repo, ['checkout', '--quiet', `pr-${pr.num}`]);
  } catch (e) {
    cleanup();
    throw new Error(
      `could not fetch PR #${pr.num}: ${e instanceof Error ? e.message : e}`,
    );
  }
  return { repo, num: pr.num, cleanup };
}

// Best-effort base branch for a GitHub PR: `gh pr view` when available,
// otherwise the remote's default branch.
function prBase(url: string, repo: string): string {
  if (has('gh')) {
    try {
      const b = execFileSync(
        'gh',
        ['pr', 'view', url, '--json', 'baseRefName', '--jq', '.baseRefName'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      if (b) return b;
    } catch {
      // fall through to remote default
    }
  }
  try {
    return git(repo, [
      'symbolic-ref',
      '--short',
      'refs/remotes/origin/HEAD',
    ]).replace(/^origin\//, '');
  } catch {
    return 'main';
  }
}

// PR state: 'OPEN' | 'CLOSED' | 'MERGED' (null when gh is unavailable/fails).
export function prState(url: string): string | null {
  if (!has('gh')) return null;
  try {
    return (
      execFileSync(
        'gh',
        ['pr', 'view', url, '--json', 'state', '--jq', '.state'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim() || null
    );
  } catch {
    return null;
  }
}

export interface Target {
  repo: string;
  base: string;
  prNum: string | null;
  cleanup: () => void;
}

// Resolve either --repo or --pr into a validated repo + base ref. Validates
// the repo and base before the caller spends API calls.
export function prepareTarget(
  opts: { repoPath?: string; prUrl?: string; base?: string },
  onProgress?: (msg: string) => void,
): Target {
  const { repoPath, prUrl, base } = opts;
  if (repoPath && prUrl)
    throw new Error('pass either a repo path or a PR URL, not both');
  if (!repoPath && !prUrl) throw new Error('repo path or PR URL is required');

  let repo: string;
  let ref: string;
  let prNum: string | null = null;
  let cleanup = () => {};

  if (prUrl) {
    onProgress?.('Cloning repository…');
    const fetched = fetchPr(prUrl, onProgress);
    repo = fetched.repo;
    prNum = fetched.num;
    cleanup = fetched.cleanup;
    // Fresh clone: only the default branch exists locally; everything else is
    // under origin/, so diff against the remote-tracking ref.
    ref = 'origin/' + (base || prBase(prUrl, repo));
  } else {
    repo = path.resolve(repoPath!);
    ref = base || 'main';
  }

  try {
    git(repo, ['rev-parse', '--is-inside-work-tree']);
  } catch {
    cleanup();
    throw new Error(`${repo} is not a git repository`);
  }
  try {
    git(repo, ['rev-parse', '--verify', ref]);
  } catch {
    cleanup();
    throw new Error(`base ref "${ref}" not found in ${repo}`);
  }
  return { repo, base: ref, prNum, cleanup };
}
