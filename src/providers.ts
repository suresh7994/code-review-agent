// providers.ts — ChatClient abstraction over two wire formats:
// Anthropic (tool_use/tool_result blocks) and Groq (OpenAI-compatible
// tool_calls). The agent loop works in normalized GenMsg messages and each
// adapter translates to/from its API.
import Anthropic from '@anthropic-ai/sdk';
import { TOOL_SCHEMAS } from './tools.js';

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

// Normalized conversation the agent loop keeps. Adapters convert per request.
export type GenMsg =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface ChatClient {
  send(
    system: string,
    msgs: GenMsg[],
  ): Promise<{ text: string; toolCalls: ToolCall[] }>;
}

// Provider precedence: explicit arg > AI_PROVIDER env > anthropic.
// Models overridable via CLAUDE_MODEL / GROQ_MODEL.
export function makeClient(provider?: string, model?: string): ChatClient {
  const p = provider || process.env.AI_PROVIDER || 'anthropic';

  const anthropic = () => {
    if (!process.env.ANTHROPIC_API_KEY)
      throw new Error('ANTHROPIC_API_KEY not set (copy .env.example to .env)');
    return new AnthropicClient(
      model || process.env.CLAUDE_MODEL || 'claude-sonnet-5-5',
    );
  };
  const groq = () => {
    if (!process.env.GROQ_API_KEY)
      throw new Error('GROQ_API_KEY not set (copy .env.example to .env)');
    return new GroqClient(
      process.env.GROQ_API_KEY,
      model || process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
    );
  };

  let client: ChatClient;
  switch (p) {
    case 'anthropic':
      client = anthropic();
      // Free-tier Groq daily quota is easy to exhaust — fall back to the
      // other provider automatically when its key exists.
      return process.env.GROQ_API_KEY
        ? new FallbackClient(client, groq())
        : client;
    case 'groq':
      client = groq();
      return process.env.ANTHROPIC_API_KEY
        ? new FallbackClient(client, anthropic())
        : client;
    default:
      throw new Error(`unknown provider "${p}" (anthropic | groq)`);
  }
}

// Try the primary provider first; if it hits a rate limit / quota error,
// switch to the fallback permanently for the rest of the run.
class FallbackClient implements ChatClient {
  private active: ChatClient;

  constructor(
    private primary: ChatClient,
    private fallback: ChatClient,
  ) {
    this.active = primary;
  }

  async send(system: string, msgs: GenMsg[]) {
    if (this.active === this.fallback) return this.fallback.send(system, msgs);
    try {
      return await this.primary.send(system, msgs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/rate.?limit|quota|429|insufficient/i.test(msg)) throw e;
      console.log('  provider quota exhausted — switching to fallback provider');
      this.active = this.fallback;
      return this.fallback.send(system, msgs);
    }
  }
}

// --- Anthropic (claude-sonnet-5-5) ---
export class AnthropicClient implements ChatClient {
  private client = new Anthropic(); // reads ANTHROPIC_API_KEY

  constructor(private model: string) {}

  async send(system: string, msgs: GenMsg[]) {
    const messages: Anthropic.MessageParam[] = [];
    for (const m of msgs) {
      if (m.role === 'tool') {
        // Consecutive tool results must live in ONE user message.
        const block: Anthropic.ToolResultBlockParam = {
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          content: m.content,
        };
        const last = messages[messages.length - 1];
        if (last && last.role === 'user' && Array.isArray(last.content))
          (last.content as Anthropic.ToolResultBlockParam[]).push(block);
        else messages.push({ role: 'user', content: [block] });
      } else if (m.role === 'assistant') {
        const content: Anthropic.ContentBlockParam[] = [];
        if (m.content) content.push({ type: 'text', text: m.content });
        for (const tc of m.toolCalls)
          content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input });
        messages.push({ role: 'assistant', content });
      } else {
        messages.push({ role: 'user', content: m.content });
      }
    }

    const res = await this.client.messages.create({
      model: this.model,
      max_tokens: 8192,
      system,
      tools: TOOL_SCHEMAS,
      messages,
    });
    const text = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();
    const toolCalls = res.content
      .filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')
      .map((b) => ({ id: b.id, name: b.name, input: b.input as Record<string, unknown> }));
    return { text, toolCalls };
  }
}

// --- Groq (OpenAI-compatible chat completions) ---
export class GroqClient implements ChatClient {
  constructor(
    private key: string,
    private model: string,
  ) {}

  async send(system: string, msgs: GenMsg[]) {
    const messages: Record<string, unknown>[] = [{ role: 'system', content: system }];
    for (const m of msgs) {
      if (m.role === 'tool') {
        messages.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
      } else if (m.role === 'assistant') {
        messages.push({
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.input) },
          })),
        });
      } else {
        messages.push({ role: 'user', content: m.content });
      }
    }

    const tools = TOOL_SCHEMAS.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));

    // Free-tier Groq limits are tight (8K TPM/model) — retry 429s using the
    // "try again in Ns" hint from the error message before giving up.
    let data: any;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + this.key,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          messages,
          tools,
          tool_choice: 'auto',
          max_completion_tokens: 8192,
        }),
      });
      data = await res.json();
      if (res.ok) break;

      const msg = data.error?.message || res.statusText;
      const waitMatch = /try again in ([\d.]+)s/i.exec(msg);
      if ((res.status === 429 || /rate limit/i.test(msg)) && attempt < 3) {
        const waitMs = Math.min((waitMatch ? Number(waitMatch[1]) : 5) * 1000 + 500, 45_000);
        console.log(`  rate limited — retrying in ${Math.round(waitMs / 1000)}s`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw new Error(msg);
    }

    const msg = data.choices[0].message;
    const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((tc: any) => {
      let input: Record<string, unknown> = {};
      try { input = JSON.parse(tc.function.arguments); } catch { }
      return { id: tc.id, name: tc.function.name, input };
    });
    return { text: (msg.content ?? '').trim(), toolCalls };
  }
}
