import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// messages.js - DSH content blocks -> OpenAI-compatible chat messages.
function decodeDataUrl(url) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(url || ''));
  if (!m) return null;
  return { mediaType: m[1] || 'image/png', data: m[3] };
}

function attachmentDataUrl(ref) {
  if (!ref || !ref.attachmentId) return null;
  try {
    const id = String(ref.attachmentId).replace(/^sha256:/, '');
    if (!/^[a-f0-9]{64}$/i.test(id)) return null;
    const home = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.dsh');
    const file = join(home, 'attachments', 'v1', 'objects', id.slice(0, 2), id);
    const bytes = readFileSync(file);
    const mediaType = ref.mediaType || 'image/png';
    return 'data:' + mediaType + ';base64,' + bytes.toString('base64');
  } catch { return null; }
}

function imageSource(part) {
  // DSH/pi-ai: { type:'input_image', image_url:'data:...' }
  // OpenAI:    { type:'image_url', image_url:{url:'data:...'} | 'data:...' }
  // Other:     { type:'image', url | image_url | data | attachment.url }
  const fromAttachment = attachmentDataUrl(part.attachment || part.file || part.source?.attachment);
  if (fromAttachment) return { url: fromAttachment };
  const raw = part.image_url?.url ?? part.url ?? part.image_url ?? part.attachment?.url ?? part.source?.data ?? part.data;
  if (typeof raw === 'string') {
    const decoded = decodeDataUrl(raw);
    if (decoded) return decoded;
    return { url: raw };
  }
  if (part.data) return { data: String(part.data), mediaType: part.mediaType || part.source?.media_type || 'image/png' };
  return null;
}

function contentParts(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') { if (part) parts.push({ type: 'text', text: part }); continue; }
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' || part.type === 'input_text') {
      if (part.text) parts.push({ type: 'text', text: String(part.text) });
      continue;
    }
    if (part.type === 'image' || part.type === 'image_url' || part.type === 'input_image') {
      const src = imageSource(part);
      if (src && src.url && /^https?:\/\//i.test(src.url)) {
        parts.push({ type: 'image_url', image_url: { url: src.url, ...(part.detail ? { detail: part.detail } : {}) } });
      } else if (src && (src.data || src.url)) {
        const data = src.data || decodeDataUrl(src.url)?.data;
        const mediaType = src.mediaType || decodeDataUrl(src.url)?.mediaType || 'image/png';
        if (data) parts.push({ type: 'image_url', image_url: { url: 'data:' + mediaType + ';base64,' + data, ...(part.detail ? { detail: part.detail } : {}) } });
      }
      continue;
    }
    // reasoning / tool-call / tool-result are handled by the caller.
  }
  return parts;
}

export function toOpenAiMessages(messages, system) {
  const out = [];
  if (typeof system === 'string' && system.trim()) out.push({ role: 'system', content: system });
  else if (Array.isArray(system) && system.length) {
    const text = system.map((b) => (typeof b === 'string' ? b : b?.text || '')).filter(Boolean).join('\n');
    if (text) out.push({ role: 'system', content: text });
  }
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const parts = contentParts(msg.content);
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const calls = blocks.filter((b) => b?.type === 'tool-call');
    const results = blocks.filter((b) => b?.type === 'tool-result' || b?.type === 'tool_result');
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    if (role === 'assistant') {
      const oai = { role: 'assistant', content: parts.length ? parts.map((p) => p.text || '').join('') : '' };
      if (calls.length) {
        oai.tool_calls = calls.map((c) => ({
          id: c.id || ('call-' + Math.random().toString(36).slice(2, 10)),
          type: 'function',
          function: {
            name: c.name ?? c.function?.name ?? '',
            arguments: typeof (c.arguments ?? c.function?.arguments) === 'string' ? (c.arguments ?? c.function?.arguments) : JSON.stringify(c.arguments ?? c.function?.arguments ?? {}),
          },
        }));
      }
      out.push(oai);
    } else {
      if (parts.length) out.push({ role: 'user', content: parts });
    }
    for (const r of results) {
      const value = r.content ?? r.result ?? r.output ?? r.text ?? '';
      out.push({ role: 'tool', tool_call_id: r.toolCallId ?? r.tool_call_id ?? r.id ?? '', content: typeof value === 'string' ? value : JSON.stringify(value) });
    }
  }
  if (!out.length) out.push({ role: 'user', content: '' });
  return out;
}
