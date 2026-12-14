// index.ts — CLI entry: npm run review -- --repo <path> --base main
//                          npm run review -- --pr <github-pr-url>
import 'dotenv/config';
import { runAgent } from './agent.js';
import { writeReports } from './report.js';
import type { ToolContext } from './tools.js';
import { makeClient, type ChatClient } from './providers.js';
import { git, prepareTarget, prState, type Target } from './pr.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function fail(msg: string): never {
  console.error('error:', msg);
  process.exit(1);
}

function main(): void {
  const prUrl = arg('pr');
  const repoArg = arg('repo');
  if (repoArg && prUrl) fail('pass either --repo or --pr, not both');
  if (!repoArg && !prUrl) {
    console.error(
      'usage: npm run review -- --repo <path-to-repo> [--base main] [--provider anthropic|groq] [--model <id>]\n' +
        '       npm run review -- --pr <github-pr-url> [--base main] [--provider anthropic|groq] [--model <id>]',
    );
    process.exit(1);
  }

  if (prUrl) {
    const state = prState(prUrl);
    if (state === 'MERGED') {
      console.log('PR is already merged — nothing to review.');
      process.exit(0);
    }
    if (state === 'CLOSED')
      console.log('Note: PR is closed (not merged) — reviewing anyway.');
  }

  let target: Target;
  try {
    target = prepareTarget({
      repoPath: repoArg,
      prUrl,
      base: arg('base'),
    });
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
  const { repo, base, prNum, cleanup } = target;
  // Delete the temp clone (if any) whenever we exit, incl. Ctrl-C.
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM'] as const)
    process.on(sig, () => process.exit(128 + (sig === 'SIGINT' ? 2 : 15)));

  let client: ChatClient;
  try {
    client = makeClient(arg('provider'), arg('model'));
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }

  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  console.log(prNum ? `Reviewing PR #${prNum}` : `Reviewing ${repo}`);
  console.log(`  branch: ${branch}  vs  base: ${base}\n`);

  const ctx: ToolContext = { repo, base, review: null };

  runAgent(client, ctx)
    .then(({ review, finalText }) => {
      if (!review) {
        console.error('\nAgent finished without calling submit_review.');
        if (finalText) console.error('Last response:\n' + finalText);
        process.exit(1);
      }
      writeReports(review, process.cwd());
      console.log(
        `\nVerdict: ${review.verdict} — ${review.issues.length} issue(s), ` +
          `${review.missing_tests.length} suggested test(s)`,
      );
      console.log('Wrote review.md and review.json');
    })
    .catch((e) => {
      console.error('error:', e instanceof Error ? e.message : e);
      process.exit(1);
    });
}

main();
