import { refusedTemperature, sendsTemperature } from './temperature.js';
import { ANSWER_MS, LIST_MS, STREAM_MS, fetchFailure, httpFailure, sseLines, unreachable } from './errors.js';
import type {
  AiProvider,
  AiProviderId,
  AiReply,
  AiRequest,
  AiStream,
  AiToolCall,
  AiTurn,
  AiUsage,
} from './types.js';

/**
 * The OpenAI chat-completions protocol — and, with a base URL, most of the rest.
 *
 * This adapter is built twice: once pointed at OpenAI, once as "OpenAI
 * compatible" pointed wherever the person says. That second one is what makes
 * "whatever API we want" true rather than a promise, because OpenRouter, Groq,
 * Together, DeepSeek, Mistral, Azure, vLLM and Ollama all speak this protocol.
 * One adapter, and the provider list stops being a list of integrations we had
 * time for.
 *
 * ─── The sharp edge: streamed tool calls ────────────────────────────────────
 *
 * A streamed tool call does not arrive whole. The name and id come in one
 * delta, then the arguments arrive as a series of string fragments, each
 * carrying an `index` saying which call it belongs to:
 *
 *   delta.tool_calls[0] = { index: 0, id: 'call_a', function: { name: 'getTasks', arguments: '' } }
 *   delta.tool_calls[0] = { index: 0, function: { arguments: '{"per' } }
 *   delta.tool_calls[0] = { index: 0, function: { arguments: 'son":"Akmal"}' } }
 *
 * So they are accumulated by index and parsed once at the end. Parsing a
 * fragment as it arrives gives `{"per` — invalid JSON — and the tempting fix of
 * "parse what parses" silently drops half the arguments, which looks like the
 * model asking a vaguer question than it did.
 */

/** Tokens, as OpenAI counts them: the prompt count includes what came from the cache. */
type OpenAiUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
};
const usageOf = (u: OpenAiUsage | null | undefined): AiUsage | undefined => {
  if (!u) return undefined;
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    input: Math.max(0, (u.prompt_tokens ?? 0) - cached),
    output: u.completion_tokens ?? 0,
    cacheRead: cached,
    cacheCreation: 0,
  };
};

type ToolCallDelta = {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
};

type Message = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null | { type: 'text'; text: string }[];
  tool_call_id?: string;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
};

/**
 * A tool result has to name the call it answers.
 *
 * OpenAI refuses a `tool` message whose `tool_call_id` matches nothing it
 * asked for, so an id is synthesised where one is somehow missing rather than
 * sending an empty string and getting a 400 about the shape of our request.
 */
const idFor = (name: string, id: string | undefined, at: number) => id ?? `call_${at}_${name}`;

function messagesFrom(system: string, turns: AiTurn[], context?: string): Message[] {
  const out: Message[] = [{ role: 'system', content: system }];
  const newest = turns.map((t) => t.role).lastIndexOf('user');
  turns.forEach((turn, at) => {
    if (turn.role === 'user') {
      // The per-request context, as its own part ahead of the newest question.
      out.push(
        at === newest && context
          ? {
              role: 'user',
              content: [
                { type: 'text', text: context },
                { type: 'text', text: turn.text },
              ],
            }
          : { role: 'user', content: turn.text },
      );
      return;
    }
    if (turn.role === 'tool') {
      // One message per result, not one message with several — the protocol
      // pairs them one to one.
      for (const r of turn.results) {
        out.push({
          role: 'tool',
          tool_call_id: idFor(r.name, r.id, at),
          content: JSON.stringify(r.result),
        });
      }
      // A tool message carries only its result, so a line after them is the user's.
      if (turn.followUp) out.push({ role: 'user', content: turn.followUp });
      return;
    }
    out.push({
      role: 'assistant',
      content: turn.text ?? null,
      ...(turn.calls?.length
        ? {
            tool_calls: turn.calls.map((c) => ({
              id: idFor(c.name, c.id, at),
              type: 'function' as const,
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          }
        : {}),
    });
  });
  return out;
}

/** Arguments arrive as text, and a model can send text that is not JSON. */
function parseArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function make(opts: {
  id: AiProviderId;
  label: string;
  defaultModel: string;
  defaultBaseUrl: string;
  needsBaseUrl?: boolean;
  /**
   * Whether to hide the models that cannot hold a conversation.
   *
   * On for OpenAI, whose /models lists embeddings, image, audio and moderation
   * models beside the chat ones. Off for a compatible endpoint, where model
   * names are whatever that server calls them and a filter would hide the only
   * model it has.
   */
  filterModels: boolean;
}): AiProvider {
  const { label, defaultBaseUrl } = opts;
  const base = (req: AiRequest) => req.baseUrl || defaultBaseUrl;

  const bodyFor = (req: AiRequest, stream: boolean) => ({
    model: req.model,
    messages: messagesFrom(req.system, req.turns, req.context),
    ...(req.tools.length
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
          // The last round: the tools stay declared, but the model has to answer.
          ...(req.toolChoice === 'none' ? { tool_choice: 'none' } : {}),
        }
      : {}),
    // Left out for a model that has refused it — see ./temperature.
    ...(sendsTemperature(label, req.model) ? { temperature: req.temperature } : {}),
    /*
     * `max_completion_tokens` against OpenAI, `max_tokens` against a compatible
     * server. OpenAI renamed it and its current models reject the old name;
     * most third-party implementations only ever implemented the old one.
     */
    ...(opts.id === 'OPENAI'
      ? { max_completion_tokens: req.maxOutputTokens }
      : { max_tokens: req.maxOutputTokens }),
    ...(stream ? { stream: true } : {}),
    /*
     * The token count on a streamed answer comes only when asked for. OpenAI
     * only: an older compatible server can reject a field it does not know,
     * and a count is not worth a broken answer. Many send one anyway, and it
     * is read whenever it arrives.
     */
    ...(stream && opts.id === 'OPENAI' ? { stream_options: { include_usage: true } } : {}),
  });

  const post = async (req: AiRequest, stream: boolean) => {
    const send = async () => {
      try {
        return await fetch(`${base(req)}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${req.apiKey}` },
          body: JSON.stringify(bodyFor(req, stream)),
          signal: AbortSignal.timeout(stream ? STREAM_MS : ANSWER_MS),
        });
      } catch (e) {
        throw fetchFailure(label, e);
      }
    };
    let res = await send();
    if (!res.ok) {
      let body = await res.text().catch(() => '');
      // Once more without `temperature`, for a model that no longer takes it.
      if (refusedTemperature(label, req.model, res.status, body)) {
        res = await send();
        if (res.ok) return res;
        body = await res.text().catch(() => '');
      }
      throw httpFailure({
        label,
        status: res.status,
        body,
        model: req.model,
        organizationId: stream ? 'stream' : 'ask',
      });
    }
    return res;
  };

  return {
    id: opts.id,
    label,
    defaultModel: opts.defaultModel,
    defaultBaseUrl,
    ...(opts.needsBaseUrl ? { needsBaseUrl: true } : {}),

    async listModels(apiKey, baseUrl) {
      let res: Response;
      try {
        res = await fetch(`${baseUrl || defaultBaseUrl}/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(LIST_MS),
        });
      } catch (e) {
        throw fetchFailure(label, e);
      }
      if (!res.ok) {
        throw httpFailure({
          label,
          status: res.status,
          body: await res.text().catch(() => ''),
          model: '',
          organizationId: 'listing models',
        });
      }
      const data = (await res.json()) as { data?: { id?: string }[] };
      const names = (data.data ?? []).map((m) => m.id ?? '').filter(Boolean);
      if (!opts.filterModels) return names.sort();
      return names
        .filter((n) => !/embedding|moderation|whisper|tts|audio|dall-e|image|realtime|transcribe/.test(n))
        .sort();
    },

    async complete(req): Promise<AiReply> {
      const res = await post(req, false);
      const data = (await res.json()) as {
        choices?: { message?: { content?: string | null; tool_calls?: ToolCallDelta[] } }[];
        usage?: OpenAiUsage | null;
      };
      const message = data.choices?.[0]?.message;
      const usage = usageOf(data.usage);
      return {
        ...(usage ? { usage } : {}),
        text: (message?.content ?? '').trim(),
        calls: (message?.tool_calls ?? [])
          .filter((c) => c.function?.name)
          .map((c) => ({
            name: c.function!.name!,
            args: parseArgs(c.function!.arguments),
            id: c.id,
          })),
      };
    },

    stream(req): AiStream {
      return (async function* () {
        const res = await post(req, true);
        if (!res.body) throw unreachable(label);

        // Keyed by the `index` the protocol sends, because that is the only
        // thing tying a fragment to the call it belongs to.
        const building = new Map<number, { id?: string; name: string; args: string }>();
        let text = '';
        let usage: AiUsage | undefined;

        for await (const payload of sseLines(res.body)) {
          let parsed: {
            choices?: { delta?: { content?: string | null; tool_calls?: ToolCallDelta[] } }[];
            usage?: OpenAiUsage | null;
          };
          try {
            parsed = JSON.parse(payload);
          } catch {
            continue;
          }
          // The count arrives in a chunk of its own, with no choices.
          usage = usageOf(parsed.usage) ?? usage;
          const delta = parsed.choices?.[0]?.delta;
          if (!delta) continue;
          if (delta.content) {
            text += delta.content;
            yield { text: delta.content };
          }

          for (const piece of delta.tool_calls ?? []) {
            const at = piece.index ?? 0;
            const held = building.get(at) ?? { name: '', args: '' };
            building.set(at, {
              id: piece.id ?? held.id,
              name: piece.function?.name ?? held.name,
              // Appended, never replaced. This is the whole bug this class of
              // adapter gets wrong.
              args: held.args + (piece.function?.arguments ?? ''),
            });
          }
        }

        return {
          ...(usage ? { usage } : {}),
          text: text.trim(),
          calls: [...building.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, c]) => c)
            .filter((c) => c.name)
            .map<AiToolCall>((c) => ({ name: c.name, args: parseArgs(c.args), id: c.id })),
        };
      })();
    },
  };
}

export const openai = make({
  id: 'OPENAI',
  label: 'OpenAI',
  defaultModel: 'gpt-4.1-mini',
  defaultBaseUrl: 'https://api.openai.com/v1',
  filterModels: true,
});

export const openaiCompatible = make({
  id: 'OPENAI_COMPATIBLE',
  label: 'OpenAI-compatible',
  defaultModel: '',
  // No default worth having: the point of this one is that the person says.
  defaultBaseUrl: '',
  needsBaseUrl: true,
  filterModels: false,
});
