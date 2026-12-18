// 消息同步：把全部会话推送到 GitHub 私有仓库，或从那里拉取合并。
// 数据可用密码做端到端加密（AES-GCM + PBKDF2），仓库里只存密文。
// 只用 GitHub REST API，不依赖任何自建服务。

import { putObject, getObject, deleteObject } from './oss.js';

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

/**
 * 上传端不再压缩：直接返回原字节。
 * 旧版会把数据 gzip 后再上传，而 iOS 15 Safari 没有 DecompressionStream，
 * 压缩数据在 iPhone 上永远解不开，且自动拉取会静默吞掉错误（用户只看到「不同步」）。
 * 统一上传明文 JSON（内容加密仍由 encryptText 做端到端加密），换取所有设备都能读；
 * 体积会变大，但同步的正确性优先。
 */
async function gzipBytes(bytes) {
  return bytes;
}

/**
 * 若数据是 gzip 就解压，否则原样返回。
 * 保留这段只为兼容旧版本已经上传的 gzip 数据；新上传的数据不再是 gzip。
 */
async function maybeGunzip(bytes) {
  const isGzip = bytes.length > 2 && bytes[0] === GZIP_MAGIC[0] && bytes[1] === GZIP_MAGIC[1];
  if (!isGzip) return bytes;
  if (typeof DecompressionStream !== 'function') {
    // 给出可操作的出路，而不是一句「不支持」
    const err = new SyncError(
      '云端数据是旧版 gzip 压缩格式，当前浏览器不支持解压（iOS 15 Safari 等老系统没有 DecompressionStream）。' +
      '处理办法：1) 换用 Chrome / Edge / Safari 16.4+ 打开同一仓库并「拉取」一次，新版会以明文重新上传；' +
      '2) 或先在能解压的设备上导出备份，再用新版「按本地覆盖上传」。'
    );
    err.code = 'GZIP_UNSUPPORTED';
    throw err;
  }
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (err) {
    if (err instanceof SyncError) throw err;
    const wrapped = new SyncError(
      '云端数据解压失败：文件可能不完整或已损坏。' +
      '可先在能正常同步的设备上导出备份，然后再重新上传一次同步数据。'
    );
    wrapped.code = 'GZIP_CORRUPT';
    throw wrapped;
  }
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
  // 不再 gzip：旧版压缩后的数据在 iOS 15 Safari 上永远拉不开（没有 DecompressionStream），
  // 这里统一写明文 JSON（端到端加密仍在 encryptText 里做），用体积换全平台可读。
  const rawBytes = textEncoder.encode(JSON.stringify(payload));
  const contentB64 = bytesToB64(rawBytes);
  const packedNote = `${(rawBytes.length / 1024 / 1024).toFixed(1)} MB`;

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

/**
 * 远端是「剥图版」而本地还有原图时，把本地图片补回来。
 * 剥图版的特征：消息带 imagesStripped: true 且 images 被清空（见 app.js 的 stripSessionImages）。
 * 关闭「同步图片」的设备上传后 updatedAt 可能更新，若不处理，含图设备 pull 一次图片就永久丢失。
 */
function keepLocalImages(remoteSession, localSession) {
  if (!remoteSession || !localSession) return remoteSession;
  const remoteMsgs = Array.isArray(remoteSession.messages) ? remoteSession.messages : null;
  const localMsgs = Array.isArray(localSession.messages) ? localSession.messages : null;
  if (!remoteMsgs || !localMsgs || !remoteMsgs.length) return remoteSession;
  const localById = new Map();
  localMsgs.forEach((m, i) => {
    if (!m) return;
    // 消息 id 对不上（旧数据）时按位置兜底
    localById.set(m.id != null ? String(m.id) : '#' + i, m);
  });
  let restored = 0;
  const messages = remoteMsgs.map((m, i) => {
    if (!m || !m.imagesStripped) return m;
    if (Array.isArray(m.images) && m.images.length) return m;
    const localMsg = localById.get(m.id != null ? String(m.id) : '#' + i);
    if (!localMsg || !Array.isArray(localMsg.images) || !localMsg.images.length) return m;
    restored += 1;
    const copy = Object.assign({}, m, { images: localMsg.images });
    delete copy.imagesStripped;
    return copy;
  });
  if (!restored) return remoteSession;
  return Object.assign({}, remoteSession, { messages });
}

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
      // 远端更新，但可能是剥图版：本地有原图就把图留住，否则图片永久丢失
      map.set(s.id, keepLocalImages(s, cur));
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
const TOMBSTONE_PATH = 'sync/tombstones.json';
const LOCAL_TOMBSTONE_KEY = 'ds-sync-local-tombstones-v1';

/**
 * 本地墓碑：本机删除过的会话 id（{ id: 删除时间 }），只增不减，不与云端同步。
 * 它的唯一用途：同步时把「云端墓碑里还没有的 id」追加进云端墓碑。
 * 注意：删除动作只依据云端墓碑（见 fetchRemoteTombstones），本地墓碑不参与删本地。
 */
function loadLocalTombstones(repo) {
  try {
    const raw = localStorage.getItem(LOCAL_TOMBSTONE_KEY);
    const data = raw ? JSON.parse(raw) : null;
    if (data && data.repo === repo && data.ids && typeof data.ids === 'object' && !Array.isArray(data.ids)) {
      return data.ids;
    }
  } catch { /* 损坏就当没有 */ }
  return {};
}

/** 本地删除了一个会话：记进本地墓碑（只增不减），等下次同步追加到云端墓碑 */
export function addLocalTombstone(repo, id) {
  if (!repo || !id) return;
  try {
    const raw = localStorage.getItem(LOCAL_TOMBSTONE_KEY);
    const data = raw ? JSON.parse(raw) : null;
    const ids = (data && data.repo === repo && data.ids && typeof data.ids === 'object') ? data.ids : {};
    ids[id] = Date.now();
    localStorage.setItem(LOCAL_TOMBSTONE_KEY, JSON.stringify({ repo, ids }));
  } catch { /* 存不下也不影响主流程 */ }
}

/** 读云端墓碑：{ [id]: 时间 }；没有文件返回 {} */
async function readRemoteTombstones(token, repo) {
  // 轻量查询用短超时（15 秒）：10 秒轮询万一网络卡住，不能挂 120 秒把自动同步拖死
  const res = await ghFetch(`/repos/${repo}/contents/${TOMBSTONE_PATH}`, token, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.raw',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  }, 15000);
  if (res.status === 404) return {};
  if (!res.ok) throw ghError(res, '读取云端墓碑');
  try {
    const data = JSON.parse(await res.text());
    const ids = data && data.ids;
    if (ids && typeof ids === 'object' && !Array.isArray(ids)) return ids;
    if (Array.isArray(ids)) {
      const map = {};
      for (const id of ids) if (id) map[id] = 1;
      return map;
    }
  } catch { /* 损坏就当空 */ }
  return {};
}

/** 云端墓碑（只读）：自动拉取只按它判断「哪些会话已被删除」 */
export async function fetchRemoteTombstones({ token, repo }) {
  if (!token) throw new SyncError('还没有填写 Token');
  if (!repo) throw new SyncError('还没有填写仓库名称');
  return readRemoteTombstones(token, repo);
}

/**
 * 上次成功同步的清单：
 * { repo, files: { [id]: updatedAt }, config: { key, includeImages } }
 * files 的语义是「本机确认自己在云端拥有的会话」：push 成功后 = 本次上传的会话，
 * pull 成功后 = 云端清单。removed 靠它判断「本地删除了哪些云端会话」。
 */
function loadManifest(repo) {
  try {
    const raw = localStorage.getItem(MANIFEST_KEY);
    const data = raw ? JSON.parse(raw) : null;
    if (data && data.repo === repo && data.files) return data;
  } catch { /* 清单损坏就当没有 */ }
  return { repo, files: {} };
}

/** 覆盖写入清单；config 传 undefined 时保留旧指纹（pull 拿不到 includeImages，不能把它冲掉） */
function saveManifest(repo, files, config) {
  try {
    const prev = loadManifest(repo);
    const data = { repo, files: files || {} };
    if (config) data.config = config;
    else if (prev && prev.config) data.config = prev.config;
    localStorage.setItem(MANIFEST_KEY, JSON.stringify(data));
  } catch { /* 存不下也不影响主流程 */ }
}

/** 从会话内容推断这次上传是否带图：只要有一条消息带剥图标记，就说明上传时关掉了图片 */
function inferIncludeImages(sessions) {
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const messages = Array.isArray(session && session.messages) ? session.messages : [];
    for (const m of messages) {
      if (m && m.imagesStripped) return false;
    }
  }
  return true;
}

/**
 * 同步配置指纹：密码 SHA-256 的十六进制前 16 位 + 「同步图片」开关。
 * 改同步密码 / 切换「同步图片」都不会改会话的 updatedAt，push 会被判成「没变化」而跳过，
 * 云端就永远停在旧密码 / 旧内容；指纹不一致时把全部会话视为已变化（等价 force）。
 */
async function configFingerprint(password, includeImages, previous, sessions) {
  let hash = '';
  if (password) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(String(password)));
      hash = Array.from(new Uint8Array(digest).slice(0, 8))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      // 非安全上下文拿不到 subtle 时的退化：只用于本机比对，绝不上传
      hash = 'plain-' + String(password);
    }
  }
  // 自动同步调用时没有 includeImages 参数：优先沿用上次记录的开关，
  // 其次从会话的剥图标记推断，避免把「没传参数」误判成「切换了开关」。
  let images = includeImages;
  if (images === undefined) {
    if (previous && typeof previous.includeImages === 'boolean') images = previous.includeImages;
    else images = inferIncludeImages(sessions);
  }
  return { key: `${hash}:${images ? 1 : 0}`, includeImages: !!images };
}

/** 读取云端 index.json 清单：{ [id]: updatedAt }；没有清单返回 null（不能返回 {}，要区分「不存在」） */
async function readRemoteIndex(token, repo) {
  // 轻量查询用短超时（15 秒），避免轮询被慢请求长时间挂住
  const res = await ghFetch(`/repos/${repo}/contents/${INDEX_PATH}`, token, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.raw',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  }, 15000);
  if (res.status === 404) return null;
  if (!res.ok) throw ghError(res, '读取云端清单');
  try {
    const data = JSON.parse(await res.text());
    const files = data && data.sessions;
    // 只接受「对象形式」的清单；数组/字符串等异常结构按「没有清单」处理，避免污染并集
    if (!files || typeof files !== 'object' || Array.isArray(files)) return null;
    return files;
  } catch {
    return null;
  }
}

function sessionPath(id) {
  return `sync/${encodeURIComponent(id)}.json`;
}

/** 会话 → 文件内容（JSON 信封；不压缩，见 gzipBytes 的说明） */
// 同一密码只派生一次密钥：之前每个会话都跑 15 万次 PBKDF2，iOS 上每个文件要好几秒。
// 同一个 salt/key + 每个文件独立随机 iv 是 AES-GCM 的标准用法，解密端按文件里的 salt 派生即可。
let packKeyCache = null;
async function packSession(session, password) {
  const bytes = textEncoder.encode(JSON.stringify(session));
  if (!password) {
    return JSON.stringify({ v: 1, encrypted: false, data: bytesToB64(bytes) });
  }
  if (!packKeyCache || packKeyCache.password !== password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveKey(password, salt);
    packKeyCache = { password, salt, key };
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, packKeyCache.key, bytes);
  return JSON.stringify({
    v: 1,
    encrypted: true,
    alg: 'AES-GCM-PBKDF2',
    salt: bytesToB64(packKeyCache.salt),
    iv: bytesToB64(iv),
    data: bytesToB64(cipher),
  });
}

/** 文件内容 → 会话对象（兼容明文/加密，gzip 与非 gzip） */
let unpackKeyCache = null;
async function unpackSession(text, password) {
  const payload = JSON.parse(text);
  let bytes;
  if (payload.encrypted) {
    if (!password) throw new SyncError('这份数据是加密的，需要填写加密密码');
    const saltB64 = payload.salt;
    if (!unpackKeyCache || unpackKeyCache.password !== password || unpackKeyCache.salt !== saltB64) {
      const salt = b64ToBytes(payload.salt);
      const key = await deriveKey(password, salt);
      unpackKeyCache = { password, salt: saltB64, key };
    }
    const iv = b64ToBytes(payload.iv);
    try {
      bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, unpackKeyCache.key, b64ToBytes(payload.data)));
    } catch {
      throw new SyncError('解密失败：密码不对或数据已损坏');
    }
  } else {
    bytes = b64ToBytes(payload.data);
  }
  return JSON.parse(textDecoder.decode(await maybeGunzip(bytes)));
}

/**
 * 增量上传：只写变化的会话文件 + 清单；删除的会话从树里移除。
 * 清单（index.json）写成「云端 ∪ 本地」的并集，绝不直接用本地全集覆盖云端，
 * 否则另一台设备独有、本机还没拉下来的会话会从清单里消失，那台设备 pull 时会误删。
 */
export async function pushIncremental({ token, repo, password, sessions, force = false, includeImages, onStep }) {
  if (!token) throw new SyncError('还没有填写 Token');
  if (!repo) throw new SyncError('还没有填写仓库名称');
  const step = (m) => { if (typeof onStep === 'function') onStep(m); };
  const branch = 'main';
  const list = Array.isArray(sessions) ? sessions : [];

  const manifest = loadManifest(repo);
  // prev：本机上次成功同步、确认在云端的会话（id -> updatedAt），用来判断「本地删除了什么」
  const prev = manifest.files || {};
  // updatedAt 快照：打包文件与写 index 必须用同一个值，否则上传期间的并发修改会造成不一致
  const snap = new Map();
  const current = {};
  for (const s of list) {
    if (!s || s.id == null) continue; // 数据损坏时不要把 null 也写成会话文件
    const at = s.updatedAt || 0;
    snap.set(s.id, at);
    current[s.id] = at;
  }

  // 1) 先读云端清单：增量同步必须以云端为基准。远端独有的 id 必须原样写回清单，
  //    它们的分片文件也还在 base_tree 里，不需要重新上传。
  step('读取云端清单…');
  const remoteFiles = await readRemoteIndex(token, repo);
  const remoteKnown = remoteFiles || {};
  const remoteHas = (id) => Object.prototype.hasOwnProperty.call(remoteKnown, id);

  // 墓碑：云端只增不减（但超过 3 个月的旧条目在 push 时清理）；本地墓碑里
  // 「云端还没有的 id」追加进去。本地墓碑本身只增不减，只是超过 3 个月的
  // 不再参与「追加到云端」和「过滤上传」，避免把刚剪掉的旧 id 又加回去。
  step('读取云端墓碑…');
  const remoteTomb = await readRemoteTombstones(token, repo);
  const localTomb = loadLocalTombstones(repo);
  const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
  const nowMs = Date.now();
  const fresh = (ts) => nowMs - Number(ts || 0) < TOMBSTONE_TTL_MS;
  const keptRemoteTomb = {};
  let prunedTomb = 0;
  for (const [id, ts] of Object.entries(remoteTomb)) {
    if (fresh(ts)) keptRemoteTomb[id] = ts;
    else prunedTomb += 1;
  }
  const recentLocalTomb = {};
  for (const [id, ts] of Object.entries(localTomb)) {
    if (fresh(ts)) recentLocalTomb[id] = ts;
  }
  const newTombIds = Object.keys(recentLocalTomb).filter((id) => !(id in keptRemoteTomb));

  // 墓碑里的 id = 已删除：本机残留也不能再上传、再写进清单。
  // 否则带着旧数据的设备一推送就把已删会话写回云端，另一台设备就会
  // 「下载 → 墓碑删除 → 再下载」无限循环。
  const tombAll = Object.assign({}, keptRemoteTomb, recentLocalTomb);
  const inTomb = (id) => Object.prototype.hasOwnProperty.call(tombAll, id);
  const liveList = list.filter((s) => s && s.id != null && !inTomb(s.id));
  for (const id of Object.keys(current)) if (inTomb(id)) delete current[id];

  // 2) 配置指纹：改同步密码 / 切换「同步图片」后会话的 updatedAt 不变，
  //    不比对指纹的话 push 会被 skipped，云端永远停在旧密码 / 旧内容。
  const config = await configFingerprint(password, includeImages, manifest.config || null, list);
  const configChanged = !!(manifest.config && manifest.config.key && manifest.config.key !== config.key);

  step('对比变化…');
  const changed = liveList.filter((s) => {
    if (!s || s.id == null) return false;
    if (force || configChanged) return true;
    if (!remoteHas(s.id)) return true; // 云端还没有：需要上传
    return (s.updatedAt || 0) > (remoteKnown[s.id] || 0);
  });
  const changedIds = new Set(changed.map((s) => s.id));
  // 云端删除只由「本地墓碑」驱动（用户显式删除了会话）。
  // 不能用「prev 有、current 没有」的差集推断：导入换新 id、本地数据丢失、
  // 状态短暂为空都会让差集非空，结果把云端还存在的会话文件删掉（乱删）。
  const removed = Object.keys(recentLocalTomb).filter((id) => remoteHas(id));
  if (!force && !configChanged && !changed.length && !removed.length && !newTombIds.length && !prunedTomb) {
    // 旧版清单没有指纹时顺手补记一次，否则以后改密码 / 切开关永远检测不到
    if (!manifest.config || manifest.config.key !== config.key) saveManifest(repo, prev, config);
    return { skipped: true, changed: 0, removed: 0, tombstones: 0, bytes: 0 };
  }

  step(`打包变化会话（${changed.length} 个）…`);
  const files = [];
  for (const s of changed) {
    // 文件内容用快照时间，保证和稍后写入 index 的时间一致
    files.push({ path: sessionPath(s.id), content: await packSession(Object.assign({}, s, { updatedAt: snap.get(s.id) || 0 }), password) });
  }
  // 云端清单 = 云端旧清单 ∪ 本次会话（保留远端独有 id），再删掉本次确认要删的条目。
  // 上传过的条目写本地版本，没上传的条目保留云端记录的版本。
  const indexFiles = Object.assign({}, remoteKnown);
  for (const s of liveList) {
    if (!s || s.id == null) continue;
    const id = s.id;
    indexFiles[id] = changedIds.has(id) ? (snap.get(id) || 0) : (remoteKnown[id] || 0);
  }
  for (const id of removed) delete indexFiles[id];
  // 双保险：墓碑里的 id 绝不留在清单里（本机残留 / 远端旧清单都可能带着它）
  for (const id of Object.keys(tombAll)) delete indexFiles[id];
  // 清单只放 id 和更新时间，不含聊天内容，便于拉取时直接比对
  files.push({ path: INDEX_PATH, content: JSON.stringify({ v: 2, updatedAt: Date.now(), sessions: indexFiles }) });

  // 云端墓碑：只增不减（旧条目按 3 个月清理），只有新增或剪枝时才写
  if (newTombIds.length || prunedTomb) {
    const mergedTomb = Object.assign({}, keptRemoteTomb, recentLocalTomb);
    files.push({
      path: TOMBSTONE_PATH,
      content: JSON.stringify({ v: 1, updatedAt: Date.now(), ids: mergedTomb }),
    });
  }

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

  // 本机确认拥有的会话 = 本次上传的会话（云端并集里远端独有的 id 不在本机，不能记进 manifest，
  // 否则下次 push 会把它们当成「本地已删除」而从云端删掉）
  saveManifest(repo, current, config);
  return { skipped: false, changed: changed.length, removed: removed.length, tombstones: newTombIds.length, bytes };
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
    // 旧版单文件没有分片清单：把这批会话记进 manifest，后续 push 才能算出「本地删除了什么」
    const legacyFiles = {};
    for (const s of sessions) if (s && s.id) legacyFiles[s.id] = s.updatedAt || 0;
    saveManifest(repo, legacyFiles);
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
  // 云端墓碑（只增不减）：墓碑里的会话已删除，不再下载（否则会「下载→删除→再下载」循环）
  let tomb = {};
  try {
    tomb = await readRemoteTombstones(token, repo);
  } catch { /* 墓碑读不到不影响本次拉取 */ }
  // 本地墓碑也合并进来：本地刚删除、云端墓碑还没来得及更新（5 秒推送防抖）时，
  // 拉取不能把刚删掉的会话又下载回来
  for (const id of Object.keys(loadLocalTombstones(repo))) {
    if (!(id in tomb)) tomb[id] = Date.now();
  }
  const localMap = new Map(local.map((s) => [s.id, s]));
  const need = Object.keys(remoteFiles).filter((id) => {
    if (Object.prototype.hasOwnProperty.call(tomb, id)) return false;
    const item = localMap.get(id);
    return !item || (item.updatedAt || 0) < (remoteFiles[id] || 0);
  });

  step(`下载变化会话（${need.length} 个）…`);
  const downloaded = [];
  for (const id of need) {
    const text = await getFileText(sessionPath(id));
    if (!text) continue;
    try {
      const s = await unpackSession(text, password);
      // 兜底：旧版推送可能让 index 时间比文件内时间新（上传期间会话被并发更新）；
      // 采用 index 的时间，否则会永远「需要下载 → 合并又不覆盖 → 再下载」。
      const idxAt = remoteFiles[id] || 0;
      if ((s.updatedAt || 0) < idxAt) s.updatedAt = idxAt;
      downloaded.push(s);
    } catch (err) {
      if (err instanceof SyncError) throw err;
      throw new SyncError(`会话 ${id} 的数据损坏`);
    }
  }

  const merged = mergeSessions(local, downloaded);
  // 关键：拉取成功后把「云端清单」写回本机 manifest（config 指纹由 saveManifest 保留）。
  // 不写的话 prev 与云端不同构：本地删除不会再传播到云端（removed 算不出来），
  // 云端已删除 / 未上传的条目会被反复判定，产生幽灵条目和重复全量上传。
  saveManifest(repo, remoteFiles);
  // 云端墓碑（只增不减）一并带回：调用方据此删除本地匹配的会话
  return {
    sessions: merged.sessions,
    added: merged.added,
    updated: merged.updated,
    downloaded: downloaded.length,
    legacy: false,
    tombstones: Object.keys(tomb),
  };
}

/* ------------------------------ 轻量读取（自动下载用） ------------------------------ */

/** 只读清单（几 KB）：{ [id]: updatedAt }；没有清单返回 null */
export async function fetchRemoteIndex({ token, repo }) {
  if (!token) throw new SyncError('还没有填写 Token');
  if (!repo) throw new SyncError('还没有填写仓库名称');
  // 和 push/pull 共用同一个读取实现，避免两处解析口径不一致（例如清单损坏时的返回值）
  return readRemoteIndex(token, repo);
}

/** 本机上次成功同步的清单：用来区分「云端已删除」和「本地还没上传」 */
export function getSyncedFiles(repo) {
  return loadManifest(repo).files || {};
}

/** 本地墓碑里的 id（只读）：拉取时连同云端墓碑一起过滤，避免刚删的会话被下载回来 */
export function getLocalTombstoneIds(repo) {
  return Object.keys(loadLocalTombstones(repo));
}

/* ------------------------------ OSS 同步（S3 兼容接口） ------------------------------ */

/** 读取 OSS 对象文本；404 返回 null */
async function ossGetText(config, key) {
  const res = await getObject(config, key);
  if (res.status === 404) return null;
  if (!res.ok) throw new SyncError(`读取云端 ${key} 失败：HTTP ${res.status}`, res.status);
  return await res.text();
}

/** 写入 OSS 对象 */
async function ossPutText(config, key, text) {
  const res = await putObject(config, key, text);
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 300); } catch { /* ignore */ }
    throw new SyncError(`写入云端 ${key} 失败：HTTP ${res.status}${detail ? '（' + detail + '）' : ''}`, res.status);
  }
}

async function ossDeleteKey(config, key) {
  const res = await deleteObject(config, key);
  if (!res.ok && res.status !== 404) throw new SyncError(`删除云端 ${key} 失败：HTTP ${res.status}`, res.status);
}

async function ossReadJson(config, key) {
  const text = await ossGetText(config, key);
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export async function fetchOssIndex({ config }) {
  const data = await ossReadJson(config, INDEX_PATH);
  const files = data && data.sessions;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return null;
  return files;
}

export async function fetchOssTombstones({ config }) {
  const data = await ossReadJson(config, TOMBSTONE_PATH);
  const ids = data && data.ids;
  if (ids && typeof ids === 'object' && !Array.isArray(ids)) return ids;
  return {};
}

export async function pushOss({ config, password, sessions, force = false, includeImages, onStep }) {
  if (!config || !config.bucket || !config.accessKey) throw new SyncError('OSS 配置不完整');
  const step = (m) => { if (typeof onStep === 'function') onStep(m); };
  const list = Array.isArray(sessions) ? sessions : [];
  const repo = 'oss:' + config.bucket;

  const manifest = loadManifest(repo);
  const prev = manifest.files || {};
  // 整个推送都用开始时的 updatedAt 快照：上传文件要等网络，期间会话可能被更新（生成中 persist），
  // 若 index 在 await 之后再读 s.updatedAt，就会出现「文件 T2、index T3」不一致，拉取端永远追不上。
  const snap = new Map();
  const current = {};
  for (const s of list) {
    if (s && s.id != null) {
      const at = s.updatedAt || 0;
      snap.set(s.id, at);
      current[s.id] = at;
    }
  }

  step('读取云端清单…');
  const remoteFiles = await fetchOssIndex({ config });
  const remoteKnown = remoteFiles || {};
  const remoteHas = (id) => Object.prototype.hasOwnProperty.call(remoteKnown, id);

  step('读取云端墓碑…');
  const remoteTomb = await fetchOssTombstones({ config });
  const localTomb = loadLocalTombstones(repo);
  const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
  const nowMs = Date.now();
  const fresh = (ts) => nowMs - Number(ts || 0) < TOMBSTONE_TTL_MS;
  const keptRemoteTomb = {};
  let prunedTomb = 0;
  for (const [id, ts] of Object.entries(remoteTomb)) {
    if (fresh(ts)) keptRemoteTomb[id] = ts; else prunedTomb += 1;
  }
  const recentLocalTomb = {};
  for (const [id, ts] of Object.entries(localTomb)) if (fresh(ts)) recentLocalTomb[id] = ts;
  const newTombIds = Object.keys(recentLocalTomb).filter((id) => !(id in keptRemoteTomb));

  const tombAll = Object.assign({}, keptRemoteTomb, recentLocalTomb);
  const inTomb = (id) => Object.prototype.hasOwnProperty.call(tombAll, id);
  const liveList = list.filter((s) => s && s.id != null && !inTomb(s.id));
  for (const id of Object.keys(current)) if (inTomb(id)) delete current[id];

  const configInfo = await configFingerprint(password, includeImages, manifest.config || null, list);
  const configChanged = !!(manifest.config && manifest.config.key && manifest.config.key !== configInfo.key);

  step('对比变化…');
  const changed = liveList.filter((s) => {
    if (!s || s.id == null) return false;
    if (force || configChanged) return true;
    if (!remoteHas(s.id)) return true;
    return (s.updatedAt || 0) > (remoteKnown[s.id] || 0);
  });
  const changedIds = new Set(changed.map((s) => s.id));
  // 删除云端对象只由本地墓碑驱动（与 GitHub 后端一致）
  const removed = Object.keys(recentLocalTomb).filter((id) => remoteHas(id));
  if (!force && !configChanged && !changed.length && !removed.length && !newTombIds.length && !prunedTomb) {
    if (!manifest.config || manifest.config.key !== configInfo.key) saveManifest(repo, prev, configInfo);
    return { skipped: true, changed: 0, removed: 0, tombstones: 0, bytes: 0 };
  }

  step(`上传文件（${changed.length} 个）…`);
  let bytes = 0;
  let uploadedCount = 0;
  // 每批 3 个并发上传；每完成一个就刷新提示，避免看起来“没有反应”
  const OSS_BATCH = 3;
  for (let i = 0; i < changed.length; i += OSS_BATCH) {
    const batch = changed.slice(i, i + OSS_BATCH);
    await Promise.all(batch.map(async (s) => {
      // 文件内容用快照时间，保证和稍后写入 index 的时间一致
      const text = await packSession(Object.assign({}, s, { updatedAt: snap.get(s.id) || 0 }), password);
      bytes += text.length;
      await ossPutText(config, sessionPath(s.id), text);
      uploadedCount += 1;
      step(`上传 ${uploadedCount}/${changed.length}…`);
    }));
  }
  const indexFiles = Object.assign({}, remoteKnown);
  for (const s of liveList) {
    const id = s.id;
    indexFiles[id] = changedIds.has(id) ? (snap.get(id) || 0) : (remoteKnown[id] || 0);
  }
  for (const id of removed) delete indexFiles[id];
  for (const id of Object.keys(tombAll)) delete indexFiles[id];
  const indexText = JSON.stringify({ v: 2, updatedAt: Date.now(), sessions: indexFiles });
  bytes += indexText.length;
  await ossPutText(config, INDEX_PATH, indexText);

  if (newTombIds.length || prunedTomb) {
    step(`上传墓碑（新增 ${newTombIds.length} 条，清理 ${prunedTomb} 条）…`);
    const mergedTomb = Object.assign({}, keptRemoteTomb, recentLocalTomb);
    await ossPutText(config, TOMBSTONE_PATH, JSON.stringify({ v: 1, updatedAt: Date.now(), ids: mergedTomb }));
  }
  for (const id of removed) await ossDeleteKey(config, sessionPath(id));

  saveManifest(repo, current, configInfo);
  return { skipped: false, changed: changed.length, removed: removed.length, tombstones: newTombIds.length, bytes };
}

export async function pullOss({ config, password, localSessions, onStep }) {
  if (!config || !config.bucket || !config.accessKey) throw new SyncError('OSS 配置不完整');
  const step = (m) => { if (typeof onStep === 'function') onStep(m); };
  const local = Array.isArray(localSessions) ? localSessions : [];
  const repo = 'oss:' + config.bucket;

  step('读取清单…');
  const remoteFiles = await fetchOssIndex({ config });
  if (!remoteFiles) throw new SyncError('云端还没有同步数据');

  const tomb = await fetchOssTombstones({ config });
  for (const id of Object.keys(loadLocalTombstones(repo))) if (!(id in tomb)) tomb[id] = Date.now();
  const tombSet = new Set(Object.keys(tomb));

  const localMap = new Map(local.map((s) => [s.id, s]));
  const need = Object.keys(remoteFiles).filter((id) => {
    if (tombSet.has(id)) return false;
    const item = localMap.get(id);
    return !item || (item.updatedAt || 0) < (remoteFiles[id] || 0);
  });
  // 诊断：每次拉取时把需要下载的会话及两端时间打出来，方便定位「明明同步过还反复下载」
  if (need.length) console.log('[pullOss] 需要下载的会话：', need.map((id) => ({ id, local: (localMap.get(id) || {}).updatedAt || 0, remote: remoteFiles[id] || 0, title: (localMap.get(id) || {}).title || '' })));

  step(`下载变化会话（${need.length} 个）…`);
  const downloaded = [];
  for (const id of need) {
    const text = await ossGetText(config, sessionPath(id));
    if (!text) continue;
    try {
      const s = await unpackSession(text, password);
      // 兜底：旧版推送可能把 index 时间写成「上传完成后」的值，比文件内时间新；
      // 文件时间旧于 index 时采用 index 的时间，否则会永远「需要下载 → 合并又不覆盖 → 再下载」。
      const idxAt = remoteFiles[id] || 0;
      if ((s.updatedAt || 0) < idxAt) {
        console.log('[pullOss] 文件时间旧于 index，采用 index 时间', id, s.updatedAt, '->', idxAt);
        s.updatedAt = idxAt;
      }
      downloaded.push(s);
      // 诊断：云端文件内的 updatedAt 是否与 index 记录一致
      console.log('[pullOss] 下载内容', id, 'fileUpdatedAt=', s.updatedAt, 'index=', remoteFiles[id]);
    } catch (err) { if (err instanceof SyncError) throw err; throw new SyncError(`会话 ${id} 的数据损坏`); }
  }
  const merged = mergeSessions(local, downloaded);
  // 诊断：merge 后该会话的时间有没有被更新
  console.log('[pullOss] merge 后', need.map((id) => {
    const after = merged.sessions.find((x) => x.id === id);
    return { id, before: (localMap.get(id) || {}).updatedAt || 0, after: (after || {}).updatedAt || 0, index: remoteFiles[id] || 0 };
  }));
  saveManifest(repo, remoteFiles);
  return {
    sessions: merged.sessions,
    added: merged.added,
    updated: merged.updated,
    downloaded: downloaded.length,
    legacy: false,
    tombstones: [...tombSet],
  };
}
