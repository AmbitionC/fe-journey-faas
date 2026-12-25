import fetch from 'node-fetch';
import { DEEPSEEK_FLASH } from '../../config/llmModel';
import { check, ResumeError } from './input';
import { Selection, systemPrompt, Unit, validateSelection } from './prompt';

const ENDPOINT = 'https://api.deepseek.com/chat/completions';
export const MODEL = DEEPSEEK_FLASH;
export const TIMEOUT_MS = 12000;

export interface ModelResult {
  selection: Selection;
  meta: {
    model: string;
    fingerprint: string | null;
    inputTokens: number | null;
    outputTokens: number | null;
    durationMs: number;
  };
}

export type Analyze = (
  input: string,
  units: Unit[],
  signal: AbortSignal
) => Promise<ModelResult>;

function count(n: unknown) {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** Dedicated transport. No proxy logger, retries, debug body, SDK telemetry or tool definitions. */
export function deepSeek(
  apiKey: string,
  send = fetch,
  timeoutMs = TIMEOUT_MS
): Analyze {
  return async (input, units, signal) => {
    check(apiKey && !signal.aborted, 'UNAVAILABLE');
    const started = Date.now();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, timeoutMs);
    try {
      const response = await send(ENDPOINT, {
        method: 'POST',
        redirect: 'error',
        size: 65536,
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + apiKey,
        },
        body: JSON.stringify({
          model: MODEL,
          stream: false,
          temperature: 0,
          max_tokens: 1600,
          thinking: { type: 'disabled' },
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: input },
          ],
        }),
      });
      if (!response.ok) {
        controller.abort();
        throw new ResumeError('UPSTREAM');
      }
      const data = await response.json().catch(() => null);
      check(!controller.signal.aborted, 'TIMEOUT');
      const choice = data?.choices?.[0];
      check(
        Array.isArray(data?.choices) &&
          data.choices.length === 1 &&
          choice?.finish_reason === 'stop' &&
          !choice.message?.tool_calls &&
          !choice.message?.function_call,
        'OUTPUT'
      );
      const content = choice.message?.content;
      check(
        typeof content === 'string' &&
          content.length <= 16000 &&
          content.trim(),
        'OUTPUT'
      );
      check(
        typeof data.model === 'string' &&
          /^deepseek-(?:v4(?:\.1)?-)?flash(?:-\d{4})?$/i.test(data.model),
        'OUTPUT'
      );
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch {
        throw new ResumeError('OUTPUT');
      }
      return {
        selection: validateSelection(parsed, units),
        meta: {
          model: data.model,
          fingerprint:
            typeof data.system_fingerprint === 'string' &&
            /^[\w.-]{1,80}$/.test(data.system_fingerprint)
              ? data.system_fingerprint
              : null,
          inputTokens: count(data.usage?.prompt_tokens),
          outputTokens: count(data.usage?.completion_tokens),
          durationMs: Date.now() - started,
        },
      };
    } catch (e) {
      if (e instanceof ResumeError) throw e;
      throw new ResumeError(controller.signal.aborted ? 'TIMEOUT' : 'UPSTREAM');
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
    }
  };
}

export function configuredKey(env: NodeJS.ProcessEnv): string | null {
  // Never forward a third-party gateway credential to the official endpoint.
  if (env.RESUME_DEEPSEEK_API_KEY) return env.RESUME_DEEPSEEK_API_KEY;
  if (
    (env.LLM_PROVIDER || 'deepseek') !== 'deepseek' ||
    env.LLM_BASE_URL ||
    env.DEEPSEEK_BASE_URL ||
    env.OPENAI_BASE_URL
  )
    return null;
  return env.LLM_API_KEY || null;
}
