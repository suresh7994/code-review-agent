# Code Review Agent

A small CLI agent (TypeScript + `@anthropic-ai/sdk`) that reviews the changes
on the current branch of a git repo compared to a base branch, then writes a
review report to `review.md` and `review.json`.

The agent loop is implemented by hand — no framework. Claude decides which
tools to call, the loop runs them and feeds back `tool_result` blocks until
the model submits a structured review via `submit_review` (max 15 iterations).

## Setup

```bash
npm install
cp .env.example .env   # paste your API key
```

Two providers are supported — pick with `--provider` or `AI_PROVIDER` in `.env`:

| Provider | Env var | Default model |
|---|---|---|
| `anthropic` (default) | `ANTHROPIC_API_KEY` | `claude-sonnet-5-5` |
| `groq` | `GROQ_API_KEY` | `openai/gpt-oss-120b` |

## Usage

```bash
npm run review -- --repo /path/to/local/repo --base main
npm run review -- --repo /path/to/local/repo --base main --provider groq
npm run review -- --pr https://github.com/owner/repo/pull/123
```

- `--repo` — path to the local git repository (required unless `--pr`)
- `--pr` — GitHub PR URL; the repo is cloned to a temp dir, the PR head is
  fetched and checked out, and the temp clone is deleted when done.
  `gh repo clone` is used when the `gh` CLI is installed (handles auth for
  private repos), otherwise https, then ssh.
- `--base` — base ref to diff against. With `--repo` defaults to `main`; with
  `--pr` defaults to the PR's base branch (via `gh pr view`, falling back to
  the repo's default branch).
- `--provider` — `anthropic` or `groq` (default `anthropic`)

The diff is `git diff <base>...HEAD` (merge-base), i.e. only what the branch
changed. Output files are written to the directory you run from.

## Use as a GitHub Action

This repo ships a composite action (`action.yml`) — add it to any repository
to review every PR automatically.

1. Push this repo to GitHub (needs to be reachable by `uses:` — public, or
   same org with access).
2. In the repo you want reviewed, add `.github/workflows/ai-review.yml`:

```yaml
name: AI code review
on: pull_request

permissions:
  contents: read
  pull-requests: write   # lets the action post approve/request-changes reviews

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0   # needed to compute the merge-base diff

      - uses: <owner>/code-review-agent@main
        with:
          provider: anthropic          # or groq
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          # groq_api_key: ${{ secrets.GROQ_API_KEY }}
          # model: claude-sonnet-5-5   # optional override
```

What it does per PR: checks out the diff vs the base branch, runs the agent,
then posts a **real PR review** — `approve` or `request_changes` matching the
verdict (falls back to a plain comment if the token lacks review permission).
`review.md`/`review.json` are also uploaded as a workflow artifact.

## Web UI

```bash
npm run ui   # → http://localhost:3737  (PORT env to change)
```

Paste a GitHub PR URL and hit Review. Progress (clone + each tool call)
streams over SSE into the page; the result shows the verdict, issues grouped
by severity, and suggested tests. Same `.env` keys as the CLI.

## Tools the agent can call

| Tool | What it does |
|---|---|
| `get_changed_files` | `git diff --name-status` vs base |
| `get_diff(path)` | unified diff for one file (truncated at 20k chars) |
| `read_file(path, start?, end?)` | file content, confined to the repo, optional line range |
| `search_code(query)` | `git grep -n` over tracked files |
| `submit_review(review)` | structured verdict — ends the loop |

## Output

- `review.json` — the raw structured review
- `review.md` — verdict + summary, issues grouped by severity
  (high → medium → low, each with `file:line`, category, problem, fix),
  then suggested tests.

Nothing is posted anywhere — reports are local files only.
