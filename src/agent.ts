// agent.ts — manual agentic loop: send messages, run tool calls, return
// results, repeat until submit_review or the model stops calling tools.
import { SYSTEM_PROMPT } from './prompts.js';
import { runTool, TOOL_SCHEMAS, type Review, type ToolContext } from './tools.js';
import type { ChatClient, GenMsg } from './providers.js';

const MAX_ITERATIONS = 15;
const KNOWN_TOOLS = new Set(TOOL_SCHEMAS.map((t) => t.name));

export interface AgentResult {
  review: Review | null;
  finalText: string; // last assistant text, for diagnostics on failure
}

const MAX_NUDGES = 2; // retries when the model answers with text instead of submit_review
const MAX_API_ERRORS = 3; // consecutive provider rejections (e.g. invalid tool args)

export async function runAgent(
  client: ChatClient,
  ctx: ToolContext,
  onProgress?: (msg: string) => void,
): Promise<AgentResult> {
  const msgs: GenMsg[] = [
    {
      role: 'user',
      content:
        `Review the changes on the current branch of the repository compared ` +
        `to the base branch "${ctx.base}". Start with get_changed_files.`,
    },
  ];
  let finalText = '';
  let nudges = 0;
  let apiErrors = 0;

  const progress = (msg: string) => {
    console.log(msg);
    onProgress?.(msg);
  };

  for (let i = 1; i <= MAX_ITERATIONS; i++) {
    // Some providers (Groq) reject the whole request with a 400 when the
    // model emits a tool call that fails schema validation. Hand the error
    // back to the model so it can retry with valid arguments instead of
    // aborting the run.
    let res;
    try {
      res = await client.send(SYSTEM_PROMPT, msgs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/tool call validation/i.test(msg) && apiErrors < MAX_API_ERRORS) {
        apiErrors++;
        progress(`  [${i}/${MAX_ITERATIONS}] API rejected a malformed tool call — retrying`);
        msgs.push({
          role: 'user',
          content:
            `Your last tool call was rejected by the API: ${msg} ` +
            'Retry the call with arguments that satisfy the tool schema — ' +
            'all required parameters must be present.',
        });
        continue;
      }
      throw e;
    }
    apiErrors = 0;
    if (res.text) finalText = res.text;

    // Some models (esp. smaller Groq ones) hallucinate tool names like
    // "commentary"/"json". Drop them BEFORE they enter history — otherwise
    // replaying them makes the next API call fail tool validation.
    const validCalls = res.toolCalls.filter((tc) => KNOWN_TOOLS.has(tc.name));
    const badNames = [
      ...new Set(
        res.toolCalls.filter((tc) => !KNOWN_TOOLS.has(tc.name)).map((tc) => tc.name),
      ),
    ];
    msgs.push({ role: 'assistant', content: res.text, toolCalls: validCalls });

    if (validCalls.length === 0) {
      // Also covers the model answering with plain text instead of
      // submit_review — remind it a couple times before giving up.
      let hint: string | null = null;
      if (badNames.length > 0) {
        hint =
          `There is no tool named ${badNames.map((n) => `"${n}"`).join(', ')}. ` +
          `Only these tools exist: ${[...KNOWN_TOOLS].join(', ')}. ` +
          'Call one of them — use submit_review when you are done reviewing.';
      } else if (!ctx.review) {
        hint =
          'You must finish by calling the submit_review tool with your ' +
          'structured findings (summary, issues, missing_tests, verdict). ' +
          'Call it now — do not reply with text.';
      }
      if (hint && nudges < MAX_NUDGES) {
        nudges++;
        progress(
          `  [${i}/${MAX_ITERATIONS}] ` +
            (badNames.length
              ? `ignoring unknown tool call(s): ${badNames.join(', ')}`
              : 'model stopped without submit_review') +
            ' — nudging',
        );
        msgs.push({ role: 'user', content: hint });
        continue;
      }
      break; // model stopped calling tools
    }

    if (badNames.length > 0)
      progress(
        `  [${i}/${MAX_ITERATIONS}] dropped unknown tool call(s): ${badNames.join(', ')}`,
      );

    for (const tc of validCalls) {
      const args = JSON.stringify(tc.input);
      progress(`  [${i}/${MAX_ITERATIONS}] ${tc.name}(${args.length > 120 ? args.slice(0, 120) + '…' : args})`);
      const output = await runTool(ctx, tc.name, tc.input);
      msgs.push({ role: 'tool', toolCallId: tc.id, content: output });
    }

    if (ctx.review) return { review: ctx.review, finalText }; // submit_review ends the loop
  }

  return { review: ctx.review, finalText };
}
