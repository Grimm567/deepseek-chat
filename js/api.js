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
  // 必须把 /anthropic/v1 当成整体去掉：如果先去掉尾部 /v1，
  // https://api.deepseek.com/anthropic/v1 会变成 .../anthropic，再拼 /anthropic/v1/messages
  // 就成了 /anthropic/anthropic/v1/messages（404）。这里合并成一个正则一步去掉。
  // 同时兼容只填到 /anthropic 的写法。
  return base.replace(/\/(?:anthropic(?:\/v1)?|v1|beta)$/, '');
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

/** 本地消息 -> Messages API 的 messages */
export function buildMessages(history) {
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
        // 图片全部解析失败且没有可发送文字时 content 会是空数组，
        // Messages API 不接受空 content（必 400），补一条文本占位兜底
        if (!content.length) content.push({ type: 'text', text: '[图片无法解析]' });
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
  // 不做本地裁剪：deepseek-flash 的上下文是 1M token，正常对话远远用不完。
  // 之前按 10 万字符从头部删消息，既会破坏 user/assistant 交替（服务端 400），
  // 又会打断前缀缓存导致费用上升。真超限时由服务端返回 400，客户端如实提示。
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
    messages: buildMessages(history),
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
  let gotStop = false;

  // 解析单行 SSE。返回 true 表示收到了 message_stop（正常收尾信号）。
  const handleLine = (raw) => {
    if (!raw) {
      eventName = '';
      return false;
    }
    if (raw.startsWith(':')) return false;               // keep-alive
    if (raw.startsWith('event:')) {
      eventName = raw.slice(6).trim();
      return false;
    }
    if (!raw.startsWith('data:')) return false;

    const data = raw.slice(5).trim();
    if (!data) return false;

    let evt;
    try {
      evt = JSON.parse(data);
    } catch {
      return false;
    }

    const kind = evt.type || eventName;

    if (kind === 'error') {
      const message = (evt.error && evt.error.message) || '服务端返回错误';
      throw new ApiError(message, 0, 'stream');
    }
    if (kind === 'message_start') {
      if (evt.message && evt.message.usage && onUsage) onUsage(evt.message.usage);
      return false;
    }
    if (kind === 'content_block_start') {
      if (onBlockStart) onBlockStart(evt.index, evt.content_block || {});
      return false;
    }
    if (kind === 'content_block_delta') {
      if (!firstTokenAt) firstTokenAt = performance.now();
      if (onBlockDelta) onBlockDelta(evt.index, evt.delta || {});
      return false;
    }
    if (kind === 'content_block_stop') {
      if (onBlockStop) onBlockStop(evt.index);
      return false;
    }
    if (kind === 'message_delta') {
      if (evt.usage && onUsage) onUsage(evt.usage);
      if (evt.delta && evt.delta.stop_reason && onStop) onStop(evt.delta.stop_reason);
      if (evt.delta && evt.delta.title && onTitle) onTitle(evt.delta.title);
      return false;
    }
    if (kind === 'message_stop') {
      gotStop = true;
      return true;
    }
    return false;
  };

  // 处理 buffer 里所有「以换行结尾」的完整帧，返回 true 表示遇到 message_stop。
  const drainBuffer = () => {
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const raw = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (handleLine(raw)) return true;
    }
    return false;
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        // 收尾：flush decoder 中残余的多字节字符，再解析 buffer 里最后残留的一帧。
        // 服务端最后一帧（例如 message_stop）可能没有尾随换行，不处理就会丢失。
        buffer += decoder.decode();
        if (drainBuffer()) return timing();
        if (buffer) {
          const tail = buffer.replace(/\r$/, '');
          buffer = '';
          if (handleLine(tail)) return timing();
        }
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      if (drainBuffer()) return timing();
    }
    // 循环因 done 退出却没收到 message_stop：半截回答不能当作正常完成
    if (!gotStop) {
      throw new ApiError('流式响应在完成前中断（未收到 message_stop），回答可能不完整', 0, 'stream');
    }
  } finally {
    // 先 cancel 底层 body 再 releaseLock：异常/中断退出时若只 releaseLock，
    // 未消费的响应体会占住连接（iOS Safari 尤其明显），反复失败后后续请求排队。
    // 正常结束时流已关闭，cancel 是 no-op。
    try { await reader.cancel(); } catch { /* 已结束或已中止，忽略 */ }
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
