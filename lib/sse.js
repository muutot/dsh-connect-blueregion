// sse.js - dependency-free SSE parser + harness chunk shape helpers.
export function createSseParser() {
  let buffer = '';
  return {
    push(chunk) {
      buffer += String(chunk ?? '');
      const events = [];
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 2);
        const dataLines = raw.split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''));
        if (!dataLines.length) continue;
        const data = dataLines.join('\n');
        if (data === '[DONE]') { events.push({ event: 'done', data }); continue; }
        try { events.push({ event: 'message', data: JSON.parse(data) }); }
        catch { events.push({ event: 'message', data: null, raw: data }); }
      }
      return events;
    },
    flush() {
      const rest = buffer.trim();
      buffer = '';
      if (!rest) return [];
      const line = rest.split('\n').find((l) => l.startsWith('data:'));
      if (!line) return [];
      try { return [{ event: 'message', data: JSON.parse(line.slice(5).replace(/^ /, '')) }]; }
      catch { return []; }
    },
  };
}

function firstNumber(source, keys) {
  for (const key of keys) {
    const v = source?.[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  }
  return 0;
}

export function toTokenUsage(usage) {
  const source = usage && typeof usage === 'object' ? (usage.usage ?? usage) : {};
  const prompt = firstNumber(source, ['prompt_tokens', 'promptTokens', 'input_tokens', 'inputTokens']);
  const completion = firstNumber(source, ['completion_tokens', 'completionTokens', 'output_tokens', 'outputTokens']);
  const details = source.prompt_tokens_details ?? {};
  const cacheRead = firstNumber(source, ['cache_read_input_tokens', 'cache_read_tokens', 'cached_tokens']) || firstNumber(details, ['cached_tokens']);
  const result = { inputTokens: Math.max(0, prompt - cacheRead), outputTokens: completion };
  const total = firstNumber(source, ['total_tokens', 'totalTokens']);
  if (total) result.totalTokens = total;
  if (cacheRead) result.cacheReadTokens = cacheRead;
  return result;
}

export function finishReasonFor(raw) {
  const reason = String(raw || 'stop').toLowerCase();
  if (reason === 'tool_calls' || reason === 'tool_call') return { kind: 'tool-calls' };
  if (reason === 'length' || reason === 'max_tokens' || reason === 'max_output_tokens') return { kind: 'max-tokens' };
  if (reason === 'content_filter') return { kind: 'error', failure: { code: 'CONTENT_FILTER', message: '内容被上游过滤' } };
  return { kind: 'stop' };
}
