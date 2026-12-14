// report.ts — write review.md (readable, grouped by severity) + review.json.
import fs from 'node:fs';
import path from 'node:path';
import type { Review } from './tools.js';

const SEVERITY_ORDER = ['high', 'medium', 'low'] as const;

export function writeReports(review: Review, outDir: string): void {
  fs.writeFileSync(
    path.join(outDir, 'review.json'),
    JSON.stringify(review, null, 2) + '\n',
  );

  const md: string[] = [
    '# Code Review',
    '',
    `**Verdict:** ${review.verdict === 'approve' ? 'APPROVE' : 'REQUEST CHANGES'}`,
    '',
    '## Summary',
    '',
    review.summary,
    '',
    '## Issues',
    '',
  ];

  const issues = review.issues ?? [];
  if (issues.length === 0) {
    md.push('No issues found.', '');
  } else {
    for (const sev of SEVERITY_ORDER) {
      const group = issues.filter((i) => i.severity === sev);
      if (group.length === 0) continue;
      md.push(`### ${sev[0].toUpperCase()}${sev.slice(1)}`);
      for (const i of group) {
        md.push(
          `- **${i.file}:${i.line}** \`[${i.category}]\` ${i.problem}`,
          `  - *Fix:* ${i.suggestion}`,
        );
      }
      md.push('');
    }
  }

  md.push('## Suggested tests', '');
  const tests = review.missing_tests ?? [];
  if (tests.length === 0) md.push('- (none)', '');
  else for (const t of tests) md.push(`- ${t}`);
  md.push('');

  fs.writeFileSync(path.join(outDir, 'review.md'), md.join('\n'));
}
