// sse.js - dependency-free SSE parser + harness chunk shape helpers.
export function createSseParser() {
  let buffer = '';
  let dataLines = [];
  let eventType = '';

  const emitFrame = (events) => {
    if (!dataLines.length) {
      eventType = '';
      return;
    }
    const lines = dataLines.slice();
    const raw = lines.join('\n');
    const event = eventType || 'message';
    dataLines = [];
    eventType = '';
    if (raw === '[DONE]') { events.push({ event: 'done', data: raw }); return; }
    try { events.push({ event, data: JSON.parse(raw) }); return; } catch {}
    try { events.push({ event, data: JSON.parse(lines.join('')) }); return; } catch {}
    events.push({ event, data: null, raw });
  };

  return {
    push(chunk) {
      buffer += String(chunk ?? '');
      const events = [];
      for (;;) {
        let cut = -1;
        let sepLen = 0;
        const lf = buffer.indexOf('\n\n');
        const crlf = buffer.indexOf('\r\n\r\n');
        const cr = buffer.indexOf('\r\r');
        const candidates = [
          ...(lf >= 0 ? [{ at: lf, len: 2 }] : []),
          ...(crlf >= 0 ? [{ at: crlf, len: 4 }] : []),
          ...(cr >= 0 ? [{ at: cr, len: 2 }] : []),
        ].sort((a, b) => a.at - b.at);
        if (!candidates.length) break;
        cut = candidates[0].at;
        sepLen = candidates[0].len;
        const frame = buffer.slice(0, cut);
        buffer = buffer.slice(cut + sepLen);
        for (const line of frame.split(/\r\n|\n|\r/)) {
          if (!line || line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          let fieldValue = colon < 0 ? '' : line.slice(colon + 1);
          if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1);
          if (field === 'data') dataLines.push(fieldValue);
          else if (field === 'event') eventType = fieldValue;
        }
        emitFrame(events);
      }
      return events;
    },
    flush() {
      const events = [];
      if (buffer.trim()) {
        for (const line of buffer.split(/\r\n|\n|\r/)) {
          if (!line || line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          let fieldValue = colon < 0 ? '' : line.slice(colon + 1);
          if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1);
          if (field === 'data') dataLines.push(fieldValue);
          else if (field === 'event') eventType = fieldValue;
        }
        buffer = '';
        emitFrame(events);
      }
      return events;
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
