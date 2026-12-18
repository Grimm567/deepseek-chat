// 轻量 S3 客户端（AWS SigV4 签名），用于阿里云 OSS 的 S3 兼容接口。
// 只用路径风格（path-style）+ 单次 PUT/GET/DELETE，不处理分片与元数据。
// 依赖 WebCrypto（crypto.subtle），PWA 的 https 环境可用。

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toHex(buf) {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(data) {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return toHex(await crypto.subtle.digest('SHA-256', bytes));
}

async function hmacSha256(keyBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(data)));
}

function amzDate(date) {
  const d = date || new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const y = d.getUTCFullYear();
  const mo = pad(d.getUTCMonth() + 1);
  const da = pad(d.getUTCDate());
  const h = pad(d.getUTCHours());
  const mi = pad(d.getUTCMinutes());
  const s = pad(d.getUTCSeconds());
  return { long: `${y}${mo}${da}T${h}${mi}${s}Z`, short: `${y}${mo}${da}` };
}

function encodeKeyPath(key) {
  return String(key).split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

/**
 * 发起一次 S3 兼容请求。
 * config: { endpoint, region, bucket, accessKey, secretKey }
 * 返回 Response（调用方自己看 ok/status）。
 */
async function s3Fetch(config, method, key, body) {
  const endpoint = String(config.endpoint || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const { bucket, region, accessKey, secretKey } = config;
  // 阿里云 OSS 拒绝 path-style（会返回 SecondLevelDomainForbidden），
  // 必须用 bucket 子域名（virtual-hosted style）：<bucket>.<endpoint>/<key>
  const host = `${bucket}.${endpoint}`;
  const url = `https://${host}/${encodeKeyPath(key)}`;
  const payloadHash = await sha256Hex(body == null ? '' : body);

  const { long, short } = amzDate();
  const headers = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': long,
  };
  const signedHeaderNames = ['host', 'x-amz-content-sha256', 'x-amz-date'];
  const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${headers[h]}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalRequest = [
    method,
    `/${encodeKeyPath(key)}`,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${short}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    long,
    scope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  let keyBytes = encoder.encode(`AWS4${secretKey}`);
  keyBytes = await hmacSha256(keyBytes, short);
  keyBytes = await hmacSha256(keyBytes, region);
  keyBytes = await hmacSha256(keyBytes, 's3');
  keyBytes = await hmacSha256(keyBytes, 'aws4_request');
  const signature = toHex(await hmacSha256(keyBytes, stringToSign));

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const init = {
    method,
    // 会话文件 URL 固定、OSS 响应没有 Cache-Control：浏览器会启发式缓存 GET，
    // 导致「云端文件已更新但拿到旧缓存」→ 反复判定需要下载却合并不进去。
    cache: 'no-store',
    headers: {
      Authorization: authorization,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': long,
    },
  };
  if (body != null) init.body = body;

  // 加超时：网络一慢，fetch 会无限挂起（界面看起来“没有反应”）。
  // 上传大文件时给更长的窗口，由调用方按 body 大小传入。
  const waitMs = body ? Math.max(60000, Math.min(300000, body.length / 20)) : 30000;
  if (typeof AbortController === 'function') {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), waitMs);
    try {
      return await fetch(url, Object.assign({ signal: ctrl.signal }, init));
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error(`请求超时（${Math.round(waitMs / 1000)} 秒）`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  return fetch(url, init);
}

export async function putObject(config, key, text) {
  return s3Fetch(config, 'PUT', key, text);
}

export async function getObject(config, key) {
  return s3Fetch(config, 'GET', key, null);
}

export async function deleteObject(config, key) {
  return s3Fetch(config, 'DELETE', key, null);
}
