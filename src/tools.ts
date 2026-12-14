// tools.ts — tool implementations + JSON schemas + dispatch.
// Every tool returns a string; errors are returned as text so the model can
// react instead of the loop crashing.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';

const execFileP = promisify(execFile);
const MAX_OUTPUT = 20_000;   // chars — diffs/files longer than this are truncated
const MAX_SEARCH_LINES = 200;

export interface ReviewIssue {
  file: string;
  line: number;
  severity: 'high' | 'medium' | 'low';
  category: 'bug' | 'security' | 'performance' | 'tests' | 'style';
  problem: string;
  suggestion: string;
}

export interface Review {
  summary: string;
  issues: ReviewIssue[];
  missing_tests: string[];
  verdict: 'approve' | 'request_changes';
}

// Shared per-run state: submit_review writes into ctx.review, ending the loop.
export interface ToolContext {
  repo: string;
  base: string;
  review: Review | null;
}

export const TOOL_SCHEMAS: Anthropic.Tool[] = [
  {
    name: 'get_changed_files',
    description:
      'List files changed on the current branch compared to the base branch ' +
      '(git diff --name-status). Returns one "STATUS<TAB>path" line per file. ' +
      'Call this first.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_diff',
    description:
      'Get the unified diff for one changed file vs the base branch. ' +
      'Large diffs are truncated at 20k characters.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repo-relative file path' },
      },
      required: ['path'],
    },
  },
  {
    name: 'read_file',
    description:
      'Read a file from the repo, optionally a line range. Use it to see ' +
      'surrounding context a diff does not show. Paths are restricted to ' +
      'inside the repo. Output is truncated at 20k characters.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repo-relative file path' },
        start_line: { type: 'number', description: '1-based first line (optional)' },
        end_line: { type: 'number', description: '1-based last line, inclusive (optional)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_code',
    description:
      'Search tracked files in the repo for a string or symbol (git grep -n). ' +
      'Returns "path:line:text" matches, capped at 200 lines.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal string or symbol to find' },
      },
      required: ['query'],
    },
  },
  {
    name: 'submit_review',
    description:
      'Submit the final code review. Call this once, when you are done. ' +
      'Ends the review.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Overall summary, 2-3 lines' },
        issues: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              file: { type: 'string' },
              line: { type: 'number' },
              severity: { type: 'string', enum: ['high', 'medium', 'low'] },
              category: {
                type: 'string',
                enum: ['bug', 'security', 'performance', 'tests', 'style'],
              },
              problem: { type: 'string' },
              suggestion: { type: 'string' },
            },
            required: ['file', 'line', 'severity', 'category', 'problem', 'suggestion'],
          },
        },
        missing_tests: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tests that should exist but are missing',
        },
        verdict: { type: 'string', enum: ['approve', 'request_changes'] },
      },
      required: ['summary', 'issues', 'missing_tests', 'verdict'],
    },
  },
];

async function git(repo: string, args: string[]): Promise<string> {
  const { stdout } = await execFileP('git', ['-C', repo, ...args], {
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

// Keep only paths that resolve to inside the repo — blocks ../ escapes and
// absolute paths.
function resolveInside(repo: string, p: string): string {
  if (!p || path.isAbsolute(p)) throw new Error(`invalid path: ${p}`);
  const resolved = path.resolve(repo, p);
  if (resolved !== repo && !resolved.startsWith(repo + path.sep))
    throw new Error(`path escapes repo: ${p}`);
  return resolved;
}

function truncate(s: string): string {
  return s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + '\n… [truncated]' : s;
}

export async function runTool(
  ctx: ToolContext,
  name: string,
  input: Record<string, unknown>,
): Promise<string> {
  try {
    switch (name) {
      case 'get_changed_files': {
        const out = await git(ctx.repo, ['diff', '--name-status', `${ctx.base}...HEAD`]);
        return out.trim() || '(no changes vs ' + ctx.base + ')';
      }

      case 'get_diff': {
        const p = String(input.path ?? '');
        const out = await git(ctx.repo, ['diff', `${ctx.base}...HEAD`, '--', p]);
        return truncate(out.trim() || `(no diff for ${p})`);
      }

      case 'read_file': {
        const resolved = resolveInside(ctx.repo, String(input.path ?? ''));
        const text = fs.readFileSync(resolved, 'utf8');
        const start = Number(input.start_line) || 1;
        const end = Number(input.end_line) || 0;
        let out = text;
        if (input.start_line != null || input.end_line != null) {
          const lines = text.split('\n');
          out = lines.slice(start - 1, end > 0 ? end : undefined).join('\n');
        }
        return truncate(out || `(empty file or range)`);
      }

      case 'search_code': {
        const q = String(input.query ?? '');
        if (!q) return 'error: query is required';
        try {
          const out = await git(ctx.repo, ['grep', '-n', '-I', '-e', q]);
          const lines = out.split('\n');
          return lines.length > MAX_SEARCH_LINES
            ? lines.slice(0, MAX_SEARCH_LINES).join('\n') + '\n… [truncated]'
            : out.trim() || '(no matches)';
        } catch {
          return '(no matches)'; // git grep exits 1 on zero matches
        }
      }

      case 'submit_review': {
        ctx.review = input as unknown as Review;
        return 'Review submitted.';
      }

      default:
        return `error: unknown tool "${name}"`;
    }
  } catch (e) {
    return `error: ${e instanceof Error ? e.message : String(e)}`;
  }
}
