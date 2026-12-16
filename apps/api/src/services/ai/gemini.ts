import { ANSWER_MS, LIST_MS, STREAM_MS, fetchFailure, httpFailure, sseLines } from './errors.js';
import type { AiProvider, AiReply, AiRequest, AiStream, AiToolCall, AiTurn, AiUsage } from './types.js';

/**
 * Google Gemini.
 *
 * The odd one of the three: the model's turn is called `model` rather than
 * `assistant`, the system prompt is its own field, tool results are paired to
 * their call by NAME rather than by an id, and the key goes in a header of
 * Google's own (`x-goog-api-key`) — never a query string, where it would end up
 * in access logs and proxy caches.
 */

const LABEL = 'Gemini';

type GeminiPart = {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: { result: unknown } };
};

/**
 * The conversation, as Gemini reads one.
 *
 * The per-request context goes in the newest user turn as its own part, ahead
 * of the question — the same place every adapter puts it.
 */
function contentsFrom(turns: AiTurn[], context?: string) {
  const newest = turns.map((t) => t.role).lastIndexOf('user');
  return turns.map((turn, at) => {
    if (turn.role === 'user') {
      return {
        role: 'user',
        parts: at === newest && context ? [{ text: context }, { text: turn.text }] : [{ text: turn.text }],
      };
    }
    if (turn.role === 'tool') {
      /*
       * A tool result is a USER turn here, which reads oddly but is what the
       * API wants: the function's output is something being handed TO the
       * model, and Gemini has no third role for it.
       */
      const parts: GeminiPart[] = turn.results.map((r) => ({
        functionResponse: { name: r.name, response: { result: r.result } },
      }));
      if (turn.followUp) parts.push({ text: turn.followUp });
      return { role: 'user', parts };
    }
    const parts: GeminiPart[] = [];
    if (turn.text) parts.push({ text: turn.text });
    for (const call of turn.calls ?? []) parts.push({ functionCall: { name: call.name, args: call.args } });
    return { role: 'model', parts };
  });
}

const bodyFor = (req: AiRequest) => ({
  systemInstruction: { parts: [{ text: req.system }] },
  contents: contentsFrom(req.turns, req.context),
  ...(req.tools.length ? { tools: [{ functionDeclarations: req.tools }] } : {}),
  // The last round: the tools stay declared, but the model has to answer.
  ...(req.tools.length && req.toolChoice === 'none'
    ? { toolConfig: { functionCallingConfig: { mode: 'NONE' } } }
    : {}),
  generationConfig: { temperature: req.temperature, maxOutputTokens: req.maxOutputTokens },
});

const base = (req: AiRequest) => req.baseUrl || gemini.defaultBaseUrl;

const partsOf = (data: unknown): GeminiPart[] =>
  (data as { candidates?: { content?: { parts?: GeminiPart[] } }[] })?.candidates?.[0]?.content?.parts ?? [];

/**
 * Tokens, as Google counts them. The prompt count includes what came from the
 * cache, and thinking is billed as output, so both are moved to where the
 * other providers put them.
 */
type GeminiUsage = {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
  thoughtsTokenCount?: number;
};
const usageOf = (data: unknown): AiUsage | undefined => {
  const u = (data as { usageMetadata?: GeminiUsage })?.usageMetadata;
  if (!u) return undefined;
  const cached = u.cachedContentTokenCount ?? 0;
  return {
    input: Math.max(0, (u.promptTokenCount ?? 0) - cached),
    output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    cacheRead: cached,
    cacheCreation: 0,
  };
};

const callOf = (part: GeminiPart): AiToolCall => ({
  name: part.functionCall!.name,
  args: part.functionCall!.args ?? {},
});

export const gemini: AiProvider = {
  id: 'GEMINI',
  label: LABEL,
  defaultModel: 'gemini-2.5-flash',
  defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',

  async listModels(apiKey, baseUrl) {
    let res: Response;
    try {
      res = await fetch(`${baseUrl || gemini.defaultBaseUrl}/models`, {
        headers: { 'x-goog-api-key': apiKey },
        signal: AbortSignal.timeout(LIST_MS),
      });
    } catch (e) {
      throw fetchFailure(LABEL, e);
    }
    if (!res.ok) {
      throw httpFailure({
        label: LABEL,
        status: res.status,
        body: await res.text().catch(() => ''),
        model: '',
        organizationId: 'listing models',
      });
    }
    const data = (await res.json()) as {
      models?: { name?: string; supportedGenerationMethods?: string[] }[];
    };
    return (data.models ?? [])
      .filter((m) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
      .map((m) => (m.name ?? '').replace(/^models\//, ''))
      /*
       * Text models only, and only the families this is built for.
       *
       * `generateContent` is also offered by image, speech and music models,
       * and by research agents that take minutes to answer — all of which would
       * show up in a Settings dropdown as plausible choices that then do
       * nothing useful with a table of margins.
       */
      .filter((n) => /^(gemini|gemma)-/.test(n))
      .filter((n) => !/-(tts|image|transcribe|embedding|computer-use|robotics)/.test(n))
      .sort();
  },

  async complete(req): Promise<AiReply> {
    let res: Response;
    try {
      res = await fetch(`${base(req)}/models/${encodeURIComponent(req.model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': req.apiKey },
        body: JSON.stringify(bodyFor(req)),
        signal: AbortSignal.timeout(ANSWER_MS),
      });
    } catch (e) {
      throw fetchFailure(LABEL, e);
    }
    if (!res.ok) {
      throw httpFailure({
        label: LABEL,
        status: res.status,
        body: await res.text().catch(() => ''),
        model: req.model,
        organizationId: 'ask',
      });
    }
    const data = await res.json();
    const parts = partsOf(data);
    const usage = usageOf(data);
    return {
      text: parts.map((p) => p.text ?? '').join('').trim(),
      calls: parts.filter((p) => p.functionCall).map(callOf),
      ...(usage ? { usage } : {}),
    };
  },

  stream(req): AiStream {
    return (async function* () {
      let res: Response;
      try {
        res = await fetch(
          `${base(req)}/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': req.apiKey },
            body: JSON.stringify(bodyFor(req)),
            signal: AbortSignal.timeout(STREAM_MS),
          },
        );
      } catch (e) {
        throw fetchFailure(LABEL, e);
      }
      if (!res.ok || !res.body) {
        throw httpFailure({
          label: LABEL,
          status: res.status,
          body: await res.text().catch(() => ''),
          model: req.model,
          organizationId: 'stream',
        });
      }

      const calls: AiToolCall[] = [];
      let text = '';
      // Every chunk carries the running count; the last one is the total.
      let usage: AiUsage | undefined;
      for await (const payload of sseLines(res.body)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(payload);
        } catch {
          // A partial object at a chunk edge. `sseLines` should prevent it;
          // skipping beats failing the whole answer.
          continue;
        }
        usage = usageOf(parsed) ?? usage;
        for (const part of partsOf(parsed)) {
          if (part.functionCall) calls.push(callOf(part));
          else if (part.text) {
            text += part.text;
            yield { text: part.text };
          }
        }
      }
      return { text: text.trim(), calls, ...(usage ? { usage } : {}) };
    })();
  },
};
