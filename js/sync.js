// 消息同步：把全部会话推送到 GitHub 私有仓库，或从那里拉取合并。
// 数据可用密码做端到端加密（AES-GCM + PBKDF2），仓库里只存密文。
// 只用 GitHub REST API，不依赖任何自建服务。

const API = 'https://api.github.com';
const ITERATIONS = 150000;

class SyncError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'SyncError';
    this.status = status || 0;
  }
}

/* ------------------------------ 编解码 ------------------------------ */

function bytesToB64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    out += String.fromCharCode.apply(null, arr.subarray(i, Math.min(i + chunk, arr.length)));
  }
  return btoa(out);
}

function b64ToBytes(b64) {
  const clean = String(b64).replace(/\s+/g, '');
  const raw = atob(clean);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/* ------------------------------ 加解密 ------------------------------ */

async function deriveKey(password, salt) {
  const base = await crypto.subtle.importKey('raw', textEncoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptText(plain, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, textEncoder.encode(plain));
  return {
    v: 1,
    encrypted: true,
    alg: 'AES-GCM-PBKDF2',
    salt: bytesToB64(salt),
    iv: bytesToB64(iv),
    data: bytesToB64(cipher),
  };
}

async function decryptText(payload, password) {
  if (payload.alg !== 'AES-GCM-PBKDF2') throw new SyncError('无法识别的加密格式');
  const salt = b64ToBytes(payload.salt);
  const iv = b64ToBytes(payload.iv);
  const key = await deriveKey(password, salt);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, b64ToBytes(payload.data));
  } catch {
    throw new SyncError('解密失败：密码不对或数据已损坏');
  }
  return textDecoder.decode(plain);
}

/* ------------------------------ GitHub API ------------------------------ */

async function ghFetch(path, token, init) {
  const res = await fetch(API + path, Object.assign({
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  }, init || {}));
  return res;
}

function ghError(res, action) {
  if (res.status === 401) return new SyncError('Token 无效或已过期', 401);
  if (res.status === 403) return new SyncError('没有权限或触发限流（检查 Token 权限）', 403);
  if (res.status === 404) return new SyncError(`${action}：仓库或文件不存在（检查仓库名）`, 404);
  return new SyncError(`${action}失败：HTTP ${res.status}`, res.status);
}

/* ------------------------------ 上传 ------------------------------ */

export async function pushSync({ token, repo, path, password, sessions }) {
  if (!token) throw new SyncError('还没有填写 Token');
  if (!repo) throw new SyncError('还没有填写仓库名称');
  const file = path || 'sync.json';

  const plain = JSON.stringify({ v: 1, exportedAt: Date.now(), sessions });
  const payload = password ? await encryptText(plain, password) : { v: 1, encrypted: false, data: plain };
  const content = bytesToB64(textEncoder.encode(JSON.stringify(payload)));

  // 已存在就带 sha 覆盖，否则新建
  let sha = null;
  const getRes = await ghFetch(`/repos/${repo}/contents/${encodeURIComponent(file)}`, token);
  if (getRes.ok) {
    const info = await getRes.json();
    sha = info.sha;
  } else if (getRes.status !== 404) {
    throw ghError(getRes, '读取现有文件');
  }

  const putRes = await ghFetch(`/repos/${repo}/contents/${encodeURIComponent(file)}`, token, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(Object.assign(
      { message: `sync ${new Date().toISOString()}`, content },
      sha ? { sha } : {}
    )),
  });
  if (!putRes.ok) throw ghError(putRes, '上传');
  return { sessions: sessions.length, encrypted: !!password };
}

/* ------------------------------ 拉取 ------------------------------ */

export async function pullSync({ token, repo, path, password }) {
  if (!token) throw new SyncError('还没有填写 Token');
  if (!repo) throw new SyncError('还没有填写仓库名称');
  const file = path || 'sync.json';

  const res = await ghFetch(`/repos/${repo}/contents/${encodeURIComponent(file)}`, token);
  if (!res.ok) throw ghError(res, '拉取');

  const info = await res.json();
  let payload;
  try {
    payload = JSON.parse(textDecoder.decode(b64ToBytes(info.content)));
  } catch {
    throw new SyncError('仓库里的文件不是有效的同步数据');
  }

  let plain;
  if (payload.encrypted) {
    if (!password) throw new SyncError('这份数据是加密的，需要填写加密密码');
    plain = await decryptText(payload, password);
  } else {
    plain = payload.data;
  }

  let parsed;
  try {
    parsed = JSON.parse(plain);
  } catch {
    throw new SyncError('数据解析失败');
  }
  const sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
  return { sessions, exportedAt: parsed.exportedAt || 0 };
}

/* ------------------------------ 合并 ------------------------------ */

/** 按会话 id 合并：同 id 取 updatedAt 更新的，其余各自保留 */
export function mergeSessions(local, remote) {
  const map = new Map();
  for (const s of local || []) map.set(s.id, s);
  let added = 0;
  let updated = 0;
  for (const s of remote || []) {
    if (!s || !s.id) continue;
    const cur = map.get(s.id);
    if (!cur) {
      map.set(s.id, s);
      added += 1;
    } else if ((s.updatedAt || 0) > (cur.updatedAt || 0)) {
      map.set(s.id, s);
      updated += 1;
    }
  }
  const sessions = [...map.values()].sort((a, b) => {
    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
  return { sessions, added, updated };
}
