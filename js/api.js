// DeepSeek Messages API（Anthropic 兼容，/anthropic/v1/messages）
// 只有这个协议会把「思考 / 搜索调用 / 搜索结果 / 正文」作为内容块随流下发，
// 才能还原官方客户端那种边思考边搜索的穿插效果。

export class ApiError extends Error {
  constructor(message, status, kind = 'http') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.kind = kind;
  }
}

export const DEFAULT_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_MODEL = 'deepseek-flash';

export function normalizeBaseUrl(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return DEFAULT_BASE_URL;
  return base.replace(/\/(v1|beta)$/, '').replace(/\/anthropic\/v1$/, '');
}

function friendlyHttpError(status, detail) {
  if (status === 401) return 'API Key 无效或已过期（401）';
  if (status === 402) return '账户余额不足（402）';
  if (status === 413) return '请求内容太大（413）';
  if (status === 429) return '请求过于频繁（429），稍后再试';
  if (status === 400 && detail) return `请求被拒绝：${detail.slice(0, 220)}`;
  if (status >= 500) return `服务端错误（${status}），稍后再试`;
  return detail ? `HTTP ${status}：${detail.slice(0, 220)}` : `HTTP ${status}`;
}

function splitDataUrl(dataUrl) {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl || '');
  if (!match) return null;
  return { mediaType: match[1] || 'image/jpeg', base64: match[3] || '' };
}

/** 消息时间戳 -> "MM-DD HH:mm"（本地时区） */
function formatStamp(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 粗估一条消息占多少「字符量」（图片按固定值），用于上下文预算裁剪 */
function msgWeight(m) {
  try {
    if (typeof m.content === 'string') return m.content.length;
    if (Array.isArray(m.content)) {
      return m.content.reduce((n, part) => {
        if (part && part.type === 'text') return n + (part.text || '').length;
        if (part && part.type === 'image') return n + 8000;
        return n + 200;
      }, 0);
    }
  } catch { /* 忽略异常结构 */ }
  return 0;
}

/** 超出预算就从最旧的消息开始丢；至少保留最近两条（当前提问 + 上一条上下文） */
function trimToBudget(messages, maxChars) {
  let total = messages.reduce((n, m) => n + msgWeight(m), 0);
  while (total > maxChars && messages.length > 2) {
    total -= msgWeight(messages[0]);
    messages.shift();
  }
  return messages;
}

/** 本地消息 -> Messages API 的 messages */
export function buildMessages(history, options = {}) {
  const out = [];
  for (const msg of history) {
    if (msg.role === 'user') {
      // 时间前缀：让模型知道这条消息是什么时候发的（能理解"今天/昨天"这类相对时间）
      const stamp = msg.ts ? formatStamp(msg.ts) : '';
      const prefix = stamp ? `[${stamp}] ` : '';
      // txt 附件：文件名打标签 + 全文，拼在用户文字前面
      let text = msg.content || '';
      if (msg.files && msg.files.length) {
        const fileText = msg.files
          .map((f) => `【文件：${f.name}】\n${f.text || ''}`)
          .join('\n\n');
        text = fileText + (text ? '\n\n' + text : '');
      }
      text = prefix + text;
      if (msg.images && msg.images.length) {
        const content = [];
        if (text) content.push({ type: 'text', text });
        for (const img of msg.images) {
          const parsed = splitDataUrl(img.dataUrl);
          if (!parsed) continue;
          content.push({
            type: 'image',
            source: { type: 'base64', media_type: parsed.mediaType, data: parsed.base64 },
          });
        }
        out.push({ role: 'user', content });
      } else if (text) {
        out.push({ role: 'user', content: text });
      }
    } else if (msg.role === 'assistant') {
      const blocks = Array.isArray(msg.blocks) ? msg.blocks.filter(Boolean) : [];
      // 只有真正调用过服务端工具的回答才需要整组回传（思考 + 工具调用 + 结果）。
      // 普通回答保持纯文本，避免把大段思考内容每轮都重复发送。
      const hasToolBlocks = blocks.some((b) => b.type === 'tool' || b.type === 'search' || b.type === 'open');
      if (!hasToolBlocks) {
        if (msg.content) out.push({ role: 'assistant', content: msg.content });
        continue;
      }

      const content = [];
      for (const b of blocks) {
        if (b.type === 'thinking') {
          if (!b.text) continue;
          const part = { type: 'thinking', thinking: b.text };
          if (b.signature) part.signature = b.signature;
          content.push(part);
        } else if (b.type === 'text') {
          if (!b.text) continue;
          content.push({ type: 'text', text: b.text });
        } else if (b.type === 'tool') {
          if (!b.id) continue; // 旧数据没有 id，无法回传
          content.push(Object.assign(
            {
              type: 'server_tool_use',
              id: b.id,
              name: b.name || '',
              input: b.input || {},
              caller: b.caller || { type: 'direct' },
            },
            b.kind ? { kind: b.kind } : {}
          ));
        } else if (b.type === 'search') {
          if (!b.tool_use_id) continue;
          content.push(Object.assign(
            {
              type: 'web_search_tool_result',
              tool_use_id: b.tool_use_id,
              content: b.content || [],
            },
            b.kind ? { kind: b.kind } : {}
          ));
        } else if (b.type === 'open') {
          if (!b.tool_use_id) continue;
          content.push(Object.assign(
            {
              type: 'web_fetch_tool_result',
              tool_use_id: b.tool_use_id,
              content: b.content || null,
            },
            b.kind ? { kind: b.kind } : {}
          ));
        }
      }
      if (content.length) out.push({ role: 'assistant', content });
      else if (msg.content) out.push({ role: 'assistant', content: msg.content });
    }
  }
  // 上下文预算：联网搜索/读网页会占掉大量上下文，历史太长会把输出空间挤没，
  // 官方文档说的 max_tokens 结束原因之一就是「搜索之后上下文已用尽」。
  const maxChars = Number(options.maxChars) || 0;
  if (maxChars > 0) trimToBudget(out, maxChars);
  return out;
}

/**
 * 发起流式对话。事件通过回调逐条抛出，由调用方维护内容块。
 * @param {object} opts
 * @param {(index:number, block:object)=>void} [opts.onBlockStart]
 * @param {(index:number, delta:object)=>void} [opts.onBlockDelta]
 * @param {(index:number)=>void} [opts.onBlockStop]
 * @param {(title:string)=>void} [opts.onTitle]
 * @param {(usage:object)=>void} [opts.onUsage]
 */
export async function streamMessage(opts) {
  const {
    apiKey, baseUrl, model, history, systemPrompt, thinking, search, wantTitle,
    temperature, signal, onBlockStart, onBlockDelta, onBlockStop, onTitle, onUsage, onStop,
  } = opts;

  if (!apiKey) throw new ApiError('还没有填写 API Key', 0, 'auth');

  const url = `${normalizeBaseUrl(baseUrl)}/anthropic/v1/messages`;
  const payload = {
    model: model || DEFAULT_MODEL,
    // 搜索时把历史压到更紧：给工具返回的网页内容留出上下文空间，
    // 否则很容易「搜完了却没正文」或正文被截断
    messages: buildMessages(history, { maxChars: search ? 100000 : 200000 }),
    stream: true,
    thinking: { type: thinking ? 'enabled' : 'disabled' },
    // 输出不设小上限：不传会用服务端的默认值，深度思考 + 联网搜索很容易把默认额度
    // 耗光，表现为「搜完了却没有正文」或被截断。这里直接给到模型的最大输出量级。
    // 声明联网工具时服务端可能忽略它，但普通对话仍生效，传了无害。
    max_tokens: 384000,
  };
  if (Number.isFinite(Number(temperature))) payload.temperature = Number(temperature);
  if (systemPrompt) payload.system = systemPrompt;
  if (wantTitle) payload.title = { enabled: true };
  if (search) {
    payload.tools = [
      { type: 'deepseek_web_search', name: 'deepseek_web_search' },
      { type: 'deepseek_read_url', name: 'deepseek_read_url' },
    ];
  }

  // 请求计时：首 token 延迟 / 总耗时，用来区分「服务端排队」与「模型慢」
  const requestAt = performance.now();
  let firstTokenAt = 0;
  const timing = () => ({
    ttftMs: firstTokenAt ? Math.round(firstTokenAt - requestAt) : null,
    totalMs: Math.round(performance.now() - requestAt),
  });

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new ApiError('网络请求失败。检查网络、接口地址，或该地址是否允许浏览器跨域访问', 0, 'network');
  }

  if (!response.ok) {
    let detail = '';
    try {
      detail = await response.text();
    } catch { /* 忽略 */ }
    let message = friendlyHttpError(response.status, '');
    try {
      const parsed = JSON.parse(detail);
      if (parsed && parsed.error && parsed.error.message) {
        message = friendlyHttpError(response.status, parsed.error.message);
      }
    } catch { /* 非 JSON */ }
    throw new ApiError(message, response.status, 'http');
  }

  const contentType = response.headers.get('content-type') || '';
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw new ApiError('服务端没有返回流式响应（可能不是 DeepSeek 兼容接口）', 0, 'protocol');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName = '';

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const raw = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');

        if (!raw) {
          eventName = '';
          continue;
        }
        if (raw.startsWith(':')) continue;               // keep-alive
        if (raw.startsWith('event:')) {
          eventName = raw.slice(6).trim();
          continue;
        }
        if (!raw.startsWith('data:')) continue;

        const data = raw.slice(5).trim();
        if (!data) continue;

        let evt;
        try {
          evt = JSON.parse(data);
        } catch {
          continue;
        }

        const kind = evt.type || eventName;

        if (kind === 'error') {
          const message = (evt.error && evt.error.message) || '服务端返回错误';
          throw new ApiError(message, 0, 'stream');
        }
        if (kind === 'message_start') {
          if (evt.message && evt.message.usage && onUsage) onUsage(evt.message.usage);
          continue;
        }
        if (kind === 'content_block_start') {
          if (onBlockStart) onBlockStart(evt.index, evt.content_block || {});
          continue;
        }
        if (kind === 'content_block_delta') {
          if (!firstTokenAt) firstTokenAt = performance.now();
          if (onBlockDelta) onBlockDelta(evt.index, evt.delta || {});
          continue;
        }
        if (kind === 'content_block_stop') {
          if (onBlockStop) onBlockStop(evt.index);
          continue;
        }
        if (kind === 'message_delta') {
          if (evt.usage && onUsage) onUsage(evt.usage);
          if (evt.delta && evt.delta.stop_reason && onStop) onStop(evt.delta.stop_reason);
          if (evt.delta && evt.delta.title && onTitle) onTitle(evt.delta.title);
          continue;
        }
        if (kind === 'message_stop') return timing();
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* 忽略 */ }
  }
  return timing();
}

/** 用 GET /models 校验 Key，不产生费用 */
export async function verifyKey(apiKey, baseUrl) {
  const res = await fetch(`${normalizeBaseUrl(baseUrl)}/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) throw new ApiError(friendlyHttpError(res.status, ''), res.status, 'http');
  const data = await res.json();
  return (data.data || []).map((m) => m.id);
}
