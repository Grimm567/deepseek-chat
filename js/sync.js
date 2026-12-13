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
  const chunk = 0x8000;
  const parts = [];
  // 用 parts.join 一次性拼：逐块 "+=" 在大数据下是 O(n²) 复制，
  // 浏览器里会卡死甚至抛错，产出空串（表现为上传成功但解密失败）
  for (let i = 0; i < arr.length; i += chunk) {
    parts.push(String.fromCharCode.apply(null, arr.subarray(i, Math.min(i + chunk, arr.length))));
  }
  return btoa(parts.join(''));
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
  const data = bytesToB64(cipher);
  if (!data) throw new SyncError('加密失败：密文为空（数据可能过大，可先导出备份再清理会话）');
  return {
    v: 1,
    encrypted: true,
    alg: 'AES-GCM-PBKDF2',
    salt: bytesToB64(salt),
    iv: bytesToB64(iv),
    data,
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

/* ------------------------------ 压缩（减小上传体积） ------------------------------ */

const GZIP_MAGIC = [0x1f, 0x8b];

/** gzip 压缩字节；环境不支持时原样返回 */
async function gzipBytes(bytes) {
  if (typeof CompressionStream !== 'function') return bytes;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return bytes;
  }
}

/** 若数据是 gzip 就解压，否则原样返回（兼容旧版本上传的明文 JSON） */
async function maybeGunzip(bytes) {
  const isGzip = bytes.length > 2 && bytes[0] === GZIP_MAGIC[0] && bytes[1] === GZIP_MAGIC[1];
  if (!isGzip) return bytes;
  if (typeof DecompressionStream !== 'function') {
    throw new SyncError('数据是压缩包，但当前浏览器不支持解压（请升级系统或换浏览器）');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/* ------------------------------ GitHub API ------------------------------ */

async function ghFetch(path, token, init, timeoutMs = 120000) {
  // 大文件上传有时会拖到很久：加超时，避免界面永远卡在「正在上传」
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : 0;
  try {
    const res = await fetch(API + path, Object.assign({
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }, ctrl ? { signal: ctrl.signal } : {}, init || {}));
    return res;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new SyncError('请求超时：网络太慢或数据太大（可先清理旧会话再试）');
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function ghError(res, action) {
  if (res.status === 401) return new SyncError('Token 无效或已过期', 401);
  if (res.status === 403) return new SyncError('没有权限或触发限流（检查 Token 权限）', 403);
  if (res.status === 404) return new SyncError(`${action}：仓库或文件不存在（检查仓库名）`, 404);
  return new SyncError(`${action}失败：HTTP ${res.status}`, res.status);
}

async function ghJson(path, token, init) {
  const res = await ghFetch(path, token, init);
  if (!res.ok) {
    // 把 GitHub 返回的具体原因带出来，便于定位（例如 "Update is not a fast forward"）
    let detail = '';
    try {
      const body = await res.json();
      detail = (body && body.message) || '';
    } catch { /* 非 JSON 响应 */ }
    throw new SyncError(
      `请求 ${path.split('/').pop()} 失败：HTTP ${res.status}${detail ? '（' + detail + '）' : ''}`,
      res.status
    );
  }
  return res.json();
}

/* ------------------------------ 上传 ------------------------------ */

const HEADERS_JSON = (token) => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'Content-Type': 'application/json',
});

export async function pushSync({ token, repo, path, password, sessions, onStep }) {
  if (!token) throw new SyncError('还没有填写 Token');
  if (!repo) throw new SyncError('还没有填写仓库名称');
  const file = path || 'sync.json';
  const branch = 'main';
  const step = (msg) => { if (typeof onStep === 'function') onStep(msg); };

  step('打包数据…');
  const plain = JSON.stringify({ v: 1, exportedAt: Date.now(), sessions });
  const payload = password ? await encryptText(plain, password) : { v: 1, encrypted: false, data: plain };
  const rawBytes = textEncoder.encode(JSON.stringify(payload));
  // 先 gzip 再 base64：图片 dataUrl 是 ASCII，压缩率很高，上传体积能降 60-70%，
  // 这是「上传数据块」卡住的主要原因
  const packed = await gzipBytes(rawBytes);
  const contentB64 = bytesToB64(packed);
  const packedNote = packed.length < rawBytes.length
    ? `压缩后 ${(packed.length / 1024 / 1024).toFixed(1)} MB`
    : `${(rawBytes.length / 1024 / 1024).toFixed(1)} MB`;

  const api = (p, init) => ghJson(p, token, Object.assign({ headers: HEADERS_JSON(token) }, init || {}));

  // GitHub 的 contents API 对超过 1MB 的文件不支持（会写不进/报错），
  // 数据带图片很容易超限，所以改走 Git Data API：blob -> tree -> commit -> 移动分支。
  step(`上传数据块（${packedNote}）…`);
  const blob = await api(`/repos/${repo}/git/blobs`, {
    method: 'POST',
    body: JSON.stringify({ content: contentB64, encoding: 'base64' }),
  });

  step('读取分支…');
  // 空仓库还没有分支时是 404
  let headSha = null;
  let baseTree = null;
  try {
    const ref = await api(`/repos/${repo}/git/ref/heads/${branch}`);
    headSha = ref.object.sha;
    const commit = await api(`/repos/${repo}/git/commits/${headSha}`);
    baseTree = commit.tree.sha;
  } catch (err) {
    if (err.status !== 404) throw err;
  }

  step('生成目录…');
  const treeBody = { tree: [{ path: file, mode: '100644', type: 'blob', sha: blob.sha }] };
  if (baseTree) treeBody.base_tree = baseTree;
  const tree = await api(`/repos/${repo}/git/trees`, { method: 'POST', body: JSON.stringify(treeBody) });

  step('写入提交…');
  const commit = await api(`/repos/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({
      message: `sync ${new Date().toISOString()}`,
      tree: tree.sha,
      parents: headSha ? [headSha] : [],
    }),
  });

  step('更新分支…');
  if (headSha) {
    await api(`/repos/${repo}/git/refs/heads/${branch}`, {
      method: 'PATCH',
      // force：两台设备时间错开上传时，新的提交不一定是当前 head 的快进，
      // 不加这个会 422（Update is not a fast forward）。同步文件以最后一次上传为准。
      body: JSON.stringify({ sha: commit.sha, force: true }),
    });
  } else {
    await api(`/repos/${repo}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }),
    });
  }

  return { sessions: sessions.length, encrypted: !!password, bytes: contentB64.length };
}

/* ------------------------------ 拉取 ------------------------------ */

export async function pullSync({ token, repo, path, password }) {
  if (!token) throw new SyncError('还没有填写 Token');
  if (!repo) throw new SyncError('还没有填写仓库名称');
  const file = path || 'sync.json';
  const branch = 'main';

  // 同样走 Git Data API：contents API 对 >1MB 的文件拿不到内容
  const ref = await ghJson(`/repos/${repo}/git/ref/heads/${branch}`, token);
  const commit = await ghJson(`/repos/${repo}/git/commits/${ref.object.sha}`, token);
  const tree = await ghJson(`/repos/${repo}/git/trees/${commit.tree.sha}?recursive=1`, token);
  const entry = Array.isArray(tree.tree) ? tree.tree.find((t) => t.path === file) : null;
  if (!entry) throw new SyncError(`仓库里没有找到 ${file}`);

  // GitHub 的 GET blob 对超过 1MB 的内容不返回（content 为空、encoding 为 "none"），
  // 所以这里用 raw 媒体类型直接下载文件本体，大小不受 1MB 限制。
  const rawRes = await ghFetch(`/repos/${repo}/git/blobs/${entry.sha}`, token, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.raw',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!rawRes.ok) throw ghError(rawRes, '下载同步数据');
  let payload;
  try {
    // 新版本上传的是 gzip 包；旧版本是明文 JSON，这里自动识别
    const buf = new Uint8Array(await rawRes.arrayBuffer());
    const plainBytes = await maybeGunzip(buf);
    payload = JSON.parse(textDecoder.decode(plainBytes));
  } catch (err) {
    if (err instanceof SyncError) throw err;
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

/* ------------------------------ 增量同步（v2 结构） ------------------------------ */

const MANIFEST_KEY = 'ds-sync-manifest-v1';
const INDEX_PATH = 'sync/index.json';

/** 上次成功同步的清单：{ repo, files: { [id]: updatedAt } } */
function loadManifest(repo) {
  try {
    const raw = localStorage.getItem(MANIFEST_KEY);
    const data = raw ? JSON.parse(raw) : null;
    if (data && data.repo === repo && data.files) return data;
  } catch { /* 清单损坏就当没有 */ }
  return { repo, files: {} };
}

function saveManifest(repo, files) {
  try {
    localStorage.setItem(MANIFEST_KEY, JSON.stringify({ repo, files }));
  } catch { /* 存不下也不影响主流程 */ }
}

function sessionPath(id) {
  return `sync/${encodeURIComponent(id)}.json`;
}

/** 会话 → 文件内容（JSON 信封；先 gzip 再加密，压缩率保留） */
async function packSession(session, password) {
  const packed = await gzipBytes(textEncoder.encode(JSON.stringify(session)));
  if (!password) {
    return JSON.stringify({ v: 1, encrypted: false, data: bytesToB64(packed) });
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, packed);
  return JSON.stringify({
    v: 1,
    encrypted: true,
    alg: 'AES-GCM-PBKDF2',
    salt: bytesToB64(salt),
    iv: bytesToB64(iv),
    data: bytesToB64(cipher),
  });
}

/** 文件内容 → 会话对象（兼容明文/加密，gzip 与非 gzip） */
async function unpackSession(text, password) {
  const payload = JSON.parse(text);
  let bytes;
  if (payload.encrypted) {
    if (!password) throw new SyncError('这份数据是加密的，需要填写加密密码');
    const salt = b64ToBytes(payload.salt);
    const iv = b64ToBytes(payload.iv);
    const key = await deriveKey(password, salt);
    try {
      bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, b64ToBytes(payload.data)));
    } catch {
      throw new SyncError('解密失败：密码不对或数据已损坏');
    }
  } else {
    bytes = b64ToBytes(payload.data);
  }
  return JSON.parse(textDecoder.decode(await maybeGunzip(bytes)));
}

/** 增量上传：只写变化的会话文件 + 清单；删除的会话从树里移除 */
export async function pushIncremental({ token, repo, password, sessions, force = false, onStep }) {
  if (!token) throw new SyncError('还没有填写 Token');
  if (!repo) throw new SyncError('还没有填写仓库名称');
  const step = (m) => { if (typeof onStep === 'function') onStep(m); };
  const branch = 'main';

  const manifest = loadManifest(repo);
  const prev = manifest.files || {};
  const current = {};
  for (const s of sessions) current[s.id] = s.updatedAt || 0;

  const changed = sessions.filter((s) => force || !prev[s.id] || prev[s.id] < (s.updatedAt || 0));
  const removed = Object.keys(prev).filter((id) => !(id in current));
  if (!force && !changed.length && !removed.length) {
    return { skipped: true, changed: 0, removed: 0, bytes: 0 };
  }

  step(`打包变化会话（${changed.length} 个）…`);
  const files = [];
  for (const s of changed) {
    files.push({ path: sessionPath(s.id), content: await packSession(s, password) });
  }
  // 清单只放 id 和更新时间，不含聊天内容，便于拉取时直接比对
  files.push({ path: INDEX_PATH, content: JSON.stringify({ v: 2, updatedAt: Date.now(), sessions: current }) });

  const api = (p, init) => ghJson(p, token, Object.assign({ headers: HEADERS_JSON(token) }, init || {}));

  step(`上传文件（${files.length} 个）…`);
  // 先把内容都编码好，再分批并发上传（每批 5 个）。
  // 串行在慢网络下是 N 次往返；并发后接近 1 次往返，但并发过高会触发 GitHub 限流。
  let bytes = 0;
  const prepared = files.map((f) => {
    const b64 = bytesToB64(textEncoder.encode(f.content));
    bytes += b64.length;
    return { path: f.path, b64 };
  });
  const entries = [];
  const BATCH = 5;
  for (let i = 0; i < prepared.length; i += BATCH) {
    const batch = prepared.slice(i, i + BATCH);
    const uploaded = await Promise.all(batch.map(async (item) => {
      const blob = await api(`/repos/${repo}/git/blobs`, {
        method: 'POST',
        body: JSON.stringify({ content: item.b64, encoding: 'base64' }),
      });
      return { path: item.path, mode: '100644', type: 'blob', sha: blob.sha };
    }));
    entries.push(...uploaded);
  }
  for (const id of removed) {
    entries.push({ path: sessionPath(id), mode: '100644', type: 'blob', sha: null });
  }

  step('读取分支…');
  let headSha = null;
  let baseTree = null;
  try {
    const ref = await api(`/repos/${repo}/git/ref/heads/${branch}`);
    headSha = ref.object.sha;
    const commit = await api(`/repos/${repo}/git/commits/${headSha}`);
    baseTree = commit.tree.sha;
  } catch (err) {
    if (err.status !== 404) throw err;
  }

  step('生成目录…');
  const treeBody = { tree: entries };
  if (baseTree) treeBody.base_tree = baseTree;
  const tree = await api(`/repos/${repo}/git/trees`, { method: 'POST', body: JSON.stringify(treeBody) });

  step('写入提交…');
  const commit = await api(`/repos/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({
      message: `sync ${new Date().toISOString()}`,
      tree: tree.sha,
      parents: headSha ? [headSha] : [],
    }),
  });

  step('更新分支…');
  if (headSha) {
    await api(`/repos/${repo}/git/refs/heads/${branch}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: true }),
    });
  } else {
    await api(`/repos/${repo}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }),
    });
  }

  saveManifest(repo, current);
  return { skipped: false, changed: changed.length, removed: removed.length, bytes };
}

/** 增量拉取：先读清单，只下载本地缺的或更新的会话 */
export async function pullIncremental({ token, repo, password, localSessions, onStep }) {
  if (!token) throw new SyncError('还没有填写 Token');
  if (!repo) throw new SyncError('还没有填写仓库名称');
  const step = (m) => { if (typeof onStep === 'function') onStep(m); };
  const local = Array.isArray(localSessions) ? localSessions : [];

  const getFileText = async (path) => {
    const res = await ghFetch(`/repos/${repo}/contents/${path}`, token, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github.raw',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw ghError(res, '读取文件');
    return await res.text();
  };

  step('读取清单…');
  const indexText = await getFileText(INDEX_PATH);
  if (!indexText) {
    // 兼容旧版单文件 sync.json（全量结构）
    const legacyText = await getFileText('sync.json');
    if (!legacyText) throw new SyncError('仓库里还没有同步数据');
    step('读取旧版数据…');
    let legacy;
    try {
      legacy = JSON.parse(legacyText);
    } catch {
      throw new SyncError('仓库里的文件不是有效的同步数据');
    }
    let sessions;
    if (legacy.encrypted) {
      if (!password) throw new SyncError('这份数据是加密的，需要填写加密密码');
      sessions = JSON.parse(await decryptText(legacy, password)).sessions || [];
    } else {
      sessions = JSON.parse(legacy.data).sessions || [];
    }
    const merged = mergeSessions(local, sessions);
    return {
      sessions: merged.sessions,
      added: merged.added,
      updated: merged.updated,
      downloaded: sessions.length,
      legacy: true,
    };
  }

  let index;
  try {
    index = JSON.parse(indexText);
  } catch {
    throw new SyncError('仓库里的清单不是有效数据');
  }
  const remoteFiles = (index && index.sessions) || {};
  const localMap = new Map(local.map((s) => [s.id, s]));
  const need = Object.keys(remoteFiles).filter((id) => {
    const item = localMap.get(id);
    return !item || (item.updatedAt || 0) < (remoteFiles[id] || 0);
  });

  step(`下载变化会话（${need.length} 个）…`);
  const downloaded = [];
  for (const id of need) {
    const text = await getFileText(sessionPath(id));
    if (!text) continue;
    try {
      downloaded.push(await unpackSession(text, password));
    } catch (err) {
      if (err instanceof SyncError) throw err;
      throw new SyncError(`会话 ${id} 的数据损坏`);
    }
  }

  const merged = mergeSessions(local, downloaded);
  return {
    sessions: merged.sessions,
    added: merged.added,
    updated: merged.updated,
    downloaded: downloaded.length,
    legacy: false,
  };
}

/* ------------------------------ 轻量读取（自动下载用） ------------------------------ */

/** 只读清单（几 KB）：{ [id]: updatedAt }；没有清单返回 null */
export async function fetchRemoteIndex({ token, repo }) {
  if (!token) throw new SyncError('还没有填写 Token');
  if (!repo) throw new SyncError('还没有填写仓库名称');
  const res = await ghFetch(`/repos/${repo}/contents/${INDEX_PATH}`, token, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.raw',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw ghError(res, '读取清单');
  try {
    const data = JSON.parse(await res.text());
    return (data && data.sessions) || {};
  } catch {
    return null;
  }
}

/** 本机上次成功同步的清单：用来区分「云端已删除」和「本地还没上传」 */
export function getSyncedFiles(repo) {
  return loadManifest(repo).files || {};
}
