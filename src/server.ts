// server.ts — tiny web UI for the review agent.
//   npm run ui  →  http://localhost:3737
// GET /              → public/index.html
// GET /api/review    → SSE stream; params: pr (required), base, provider
// POST /api/comment  → {pr, action: approve|request-changes|comment, body}
//                      posts a real review to the PR via `gh pr review`
// POST /api/merge    → {pr, method: merge|squash|rebase}
//                      merges the PR via `gh pr merge`
// POST /api/close    → {pr}              closes the PR via `gh pr close`
// POST /api/delete-branch → {pr}         deletes the PR's head branch via `gh api`
// Events: progress (string), done (Review JSON), fail (string)
// ('fail' not 'error' — EventSource reserves 'error' for network failures)
import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { runAgent } from './agent.js';
import { makeClient } from './providers.js';
import { git, prepareTarget, prState } from './pr.js';
import type { ToolContext } from './tools.js';

const PORT = Number(process.env.PORT) || 3737;
const INDEX_HTML = fs.readFileSync(
  new URL('../public/index.html', import.meta.url),
);

function sse(
  res: http.ServerResponse,
  event: string,
  data: unknown,
): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function handleReview(
  url: URL,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  const pr = url.searchParams.get('pr')?.trim();
  const base = url.searchParams.get('base')?.trim() || undefined;
  const provider = url.searchParams.get('provider')?.trim() || undefined;
  const model = url.searchParams.get('model')?.trim() || undefined;

  let aborted = false;
  let cleanup = () => {};
  req.on('close', () => {
    aborted = true;
    cleanup();
  });
  const progress = (msg: string) => {
    if (!aborted) sse(res, 'progress', msg);
  };

  (async () => {
    if (!pr) throw new Error('missing ?pr= parameter');
    // Up-front PR state check: a merged PR has nothing to review — don't
    // clone the repo or spend API calls. (Closed PRs still get reviewed.)
    const state = prState(pr);
    if (state === 'MERGED') {
      progress('PR is already merged — skipping review');
      sse(res, 'done', {
        review: {
          summary:
            'This pull request is already merged — its changes are in the base branch.',
          issues: [],
          missing_tests: [],
          verdict: 'approve',
        },
        state,
        files: [],
      });
      return;
    }
    if (state === 'CLOSED')
      progress('PR is closed (not merged) — reviewing anyway');

    const target = prepareTarget({ prUrl: pr, base }, progress);
    cleanup = target.cleanup;
    if (target.prNum)
      progress(`PR #${target.prNum} checked out — base: ${target.base}`);

    // Short-circuit before spending API calls: if the diff vs base is empty
    // there is nothing to review (usually means the PR is already merged).
    const changed = git(target.repo, [
      'diff', '--name-status', `${target.base}...HEAD`,
    ]).trim();
    if (!changed) {
      const latest = pr ? prState(pr) : null; // re-check: it may have just merged
      const reason =
        latest === 'MERGED'
          ? 'the pull request is already merged — its changes are in the base branch.'
          : latest === 'CLOSED'
            ? 'the pull request was closed without merging.'
            : 'the branch has no commits the base does not already contain.';
      progress('No changes vs base — skipping review');
      sse(res, 'done', {
        review: {
          summary: `No changes detected vs ${target.base}: ${reason}`,
          issues: [],
          missing_tests: [],
          verdict: 'approve',
        },
        state: latest,
        base: target.base,
        files: [],
      });
      return;
    }

    const client = makeClient(provider, model);
    const ctx: ToolContext = { repo: target.repo, base: target.base, review: null };
    const { review, finalText } = await runAgent(client, ctx, progress);
    if (!review)
      throw new Error(
        'Agent finished without submitting a review.' +
          (finalText ? '\n\nLast response:\n' + finalText : ''),
      );
    if (!aborted)
      sse(res, 'done', {
        review,
        base: target.base,
        files: changedFiles(target.repo, target.base),
      });
  })()
    .catch((e) => {
      if (!aborted)
        sse(res, 'fail', e instanceof Error ? e.message : String(e));
    })
    .finally(() => {
      cleanup();
      res.end();
    });
}

// Changed files vs base (name-status) + each file's diff, capped so a huge
// PR can't blow up the SSE payload.
const MAX_FILES = 50;
const MAX_DIFF_CHARS = 20_000;

function changedFiles(
  repo: string,
  base: string,
): { path: string; status: string; diff: string }[] {
  const out = git(repo, ['diff', '--name-status', `${base}...HEAD`]).trim();
  if (!out) return [];
  return out
    .split('\n')
    .slice(0, MAX_FILES)
    .map((line) => {
      const parts = line.split('\t');
      const status = parts[0];
      const p = parts[parts.length - 1]; // renames: "R100\told\tnew" → new
      let diff = '';
      try {
        diff = git(repo, ['diff', `${base}...HEAD`, '--', p]);
      } catch {
        // leave empty — still list the file
      }
      if (diff.length > MAX_DIFF_CHARS)
        diff = diff.slice(0, MAX_DIFF_CHARS) + '\n… [truncated]';
      return { path: p, status, diff };
    });
}

const REVIEW_ACTIONS: Record<string, string> = {
  approve: '--approve',
  'request-changes': '--request-changes',
  comment: '--comment',
};

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 64 * 1024) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

// Post a human review to the GitHub PR. `gh pr review` accepts the PR URL
// directly and uses the caller's gh auth.
async function handleComment(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const json = (status: number, data: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  try {
    const { pr, action, body } = JSON.parse(await readBody(req));
    const flag = REVIEW_ACTIONS[action];
    if (!pr || !/^https?:\/\/(www\.)?github\.com\//.test(pr))
      return json(400, { ok: false, error: 'invalid GitHub PR URL' });
    if (!flag) return json(400, { ok: false, error: 'invalid action' });
    if (action !== 'approve' && !body?.trim())
      return json(400, { ok: false, error: 'comment text is required' });

    const args = ['pr', 'review', pr, flag];
    if (body?.trim()) args.push('--body', body);
    execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    json(200, { ok: true });
  } catch (e) {
    const msg =
      (e as { stderr?: string })?.stderr?.trim() ||
      (e instanceof Error ? e.message : String(e));
    json(500, { ok: false, error: msg });
  }
}

const MERGE_METHODS: Record<string, string> = {
  merge: '--merge',
  squash: '--squash',
  rebase: '--rebase',
};

// Merge the PR via `gh pr merge`. Requires gh auth with merge permissions.
async function handleMerge(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const json = (status: number, data: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  try {
    const { pr, method } = JSON.parse(await readBody(req));
    const flag = MERGE_METHODS[method];
    if (!pr || !/^https?:\/\/(www\.)?github\.com\//.test(pr))
      return json(400, { ok: false, error: 'invalid GitHub PR URL' });
    if (!flag) return json(400, { ok: false, error: 'invalid merge method' });

    execFileSync('gh', ['pr', 'merge', pr, flag], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    json(200, { ok: true });
  } catch (e) {
    const msg =
      (e as { stderr?: string })?.stderr?.trim() ||
      (e instanceof Error ? e.message : String(e));
    json(500, { ok: false, error: msg });
  }
}

function isGithubPrUrl(pr: unknown): pr is string {
  return typeof pr === 'string' && /^https?:\/\/(www\.)?github\.com\//.test(pr);
}

function ghError(e: unknown): string {
  return (
    (e as { stderr?: string })?.stderr?.trim() ||
    (e instanceof Error ? e.message : String(e))
  );
}

// Close the PR (without merging).
async function handleClose(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const json = (status: number, data: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  try {
    const { pr } = JSON.parse(await readBody(req));
    if (!isGithubPrUrl(pr)) return json(400, { ok: false, error: 'invalid GitHub PR URL' });
    execFileSync('gh', ['pr', 'close', pr], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    json(200, { ok: true });
  } catch (e) {
    json(500, { ok: false, error: ghError(e) });
  }
}

// Delete the PR's head branch on the remote. Resolve the head repo first so
// fork PRs point at the fork, not the base repo.
async function handleDeleteBranch(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const json = (status: number, data: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  try {
    const { pr } = JSON.parse(await readBody(req));
    if (!isGithubPrUrl(pr)) return json(400, { ok: false, error: 'invalid GitHub PR URL' });

    const info = execFileSync(
      'gh',
      [
        'pr', 'view', pr, '--json',
        'headRefName,headRepository,headRepositoryOwner', '--jq',
        '[.headRepositoryOwner.login, .headRepository.name, .headRefName] | @tsv',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim().split('\t');
    const [owner, repo, branch] = info;
    if (!owner || !repo || !branch)
      return json(500, { ok: false, error: 'could not resolve PR head branch' });

    execFileSync(
      'gh',
      ['api', `repos/${owner}/${repo}/git/refs/heads/${branch}`, '-X', 'DELETE'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    json(200, { ok: true, branch });
  } catch (e) {
    json(500, { ok: false, error: ghError(e) });
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(INDEX_HTML);
  } else if (url.pathname === '/api/review' && req.method === 'GET') {
    handleReview(url, req, res);
  } else if (url.pathname === '/api/comment' && req.method === 'POST') {
    void handleComment(req, res);
  } else if (url.pathname === '/api/merge' && req.method === 'POST') {
    void handleMerge(req, res);
  } else if (url.pathname === '/api/close' && req.method === 'POST') {
    void handleClose(req, res);
  } else if (url.pathname === '/api/delete-branch' && req.method === 'POST') {
    void handleDeleteBranch(req, res);
  } else {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  }
});

// If the preferred port is busy (e.g. an older `npm run ui` still running),
// walk forward until we find a free one instead of crashing.
let port = PORT;
server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE' && port < PORT + 20) {
    port++;
    server.listen(port);
  } else {
    throw e;
  }
});
server.on('listening', () => {
  console.log(`Code review UI → http://localhost:${port}`);
});
server.listen(port);
