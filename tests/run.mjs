// 可复跑的功能测试：直接加载真实模块，测行为而不是测"函数存在"。
// 运行：node tests/run.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
  } else {
    fail += 1;
    failures.push(name + (detail ? ` :: ${detail}` : ''));
    console.log(`  FAIL ${name}${detail ? ' :: ' + detail : ''}`);
  }
}

function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected),
    `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
}

/* ------------------------------ 1. api.js ------------------------------ */

console.log('api.js / normalizeBaseUrl');
{
  const { normalizeBaseUrl } = await import('../js/api.js');
  eq('裸域名', normalizeBaseUrl('https://api.deepseek.com'), 'https://api.deepseek.com');
  eq('尾部斜杠', normalizeBaseUrl('https://api.deepseek.com/'), 'https://api.deepseek.com');
  eq('/v1', normalizeBaseUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com');
  eq('/anthropic/v1', normalizeBaseUrl('https://api.deepseek.com/anthropic/v1'), 'https://api.deepseek.com');
  eq('/anthropic', normalizeBaseUrl('https://api.deepseek.com/anthropic'), 'https://api.deepseek.com');
  eq('空值', normalizeBaseUrl(''), 'https://api.deepseek.com');
  eq('自定义路径', normalizeBaseUrl('https://proxy.example.com/ds'), 'https://proxy.example.com/ds');
}

console.log('api.js / buildMessages 序列合法性');
{
  const { buildMessages } = await import('../js/api.js');

  // 三轮对话：user / assistant / user / assistant / user
  const history = [
    { role: 'user', content: '第一问', ts: Date.now() },
    { role: 'assistant', content: '第一答', ts: Date.now() },
    { role: 'user', content: '第二问', ts: Date.now() },
    { role: 'assistant', content: '第二答', ts: Date.now() },
    { role: 'user', content: '第三问', ts: Date.now() },
  ];
  const out = buildMessages(history);

  eq('条数', out.length, 5);
  eq('角色序列', out.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user']);
  ok('以 user 开头', out[0].role === 'user');
  ok('以 user 结尾（当前提问）', out[out.length - 1].role === 'user');
  ok('严格交替', out.every((m, i) => i === 0 || m.role !== out[i - 1].role));
  ok('全部非空 content', out.every((m) =>
    typeof m.content === 'string' ? m.content.length > 0 : m.content.length > 0));

  // 带工具块的 assistant 要整组回传
  const withTools = [
    { role: 'user', content: '搜一下', ts: Date.now() },
    {
      role: 'assistant',
      content: '',
      ts: Date.now(),
      blocks: [
        { type: 'thinking', text: '需要搜索', signature: 'sig1' },
        { type: 'tool', id: 'toolu_1', name: 'deepseek_web_search', input: { action: 'search' }, kind: 'search' },
        { type: 'search', tool_use_id: 'toolu_1', content: [{ type: 'web_search_result', title: 't', url: 'https://a.com' }], kind: 'search' },
        { type: 'text', text: '搜到了 A' },
      ],
    },
    { role: 'user', content: '继续', ts: Date.now() },
  ];
  const out2 = buildMessages(withTools);
  const assistant = out2.find((m) => m.role === 'assistant');
  ok('工具块整组回传', Array.isArray(assistant.content) && assistant.content.length >= 4,
    JSON.stringify(assistant && assistant.content));
  ok('含 server_tool_use', assistant.content.some((b) => b.type === 'server_tool_use'));
  ok('含 web_search_tool_result', assistant.content.some((b) => b.type === 'web_search_tool_result'));
  ok('含 thinking 与 signature', assistant.content.some((b) => b.type === 'thinking' && b.signature === 'sig1'));

  // 图片全部解析失败：不能出现空 content 数组
  const broken = [
    { role: 'user', content: '', images: [{ dataUrl: 'not-a-data-url' }], ts: Date.now() },
    { role: 'assistant', content: '答', ts: Date.now() },
    { role: 'user', content: '再问', ts: Date.now() },
  ];
  const out3 = buildMessages(broken);
  const first = out3[0];
  ok('图片全失败时有占位文本', Array.isArray(first.content) && first.content.length > 0,
    JSON.stringify(first.content));
}

/* ------------------------------ 2. sync.js ------------------------------ */

console.log('sync.js / mergeSessions');
{
  const { mergeSessions } = await import('../js/sync.js');
  const local = [
    { id: 'a', updatedAt: 200, messages: [{ id: 'm1', role: 'user', content: 'x', images: [{ id: 'img1', dataUrl: 'data:image/jpeg;base64,AAA' }] }] },
    { id: 'b', updatedAt: 100, messages: [] },
  ];
  const remote = [
    { id: 'a', updatedAt: 300, messages: [{ id: 'm1', role: 'user', content: 'x', images: [], imagesStripped: true }] },
    { id: 'c', updatedAt: 400, messages: [] },
  ];
  const merged = mergeSessions(local, remote);
  const map = new Map(merged.sessions.map((s) => [s.id, s]));
  ok('新增远端独有 c', !!map.get('c'));
  ok('a 用远端内容（updatedAt 更大）', map.get('a').updatedAt === 300);
  ok('a 的本地图片被保留', Array.isArray(map.get('a').messages[0].images)
    && map.get('a').messages[0].images.length === 1,
    JSON.stringify(map.get('a').messages[0].images));
  ok('剥图标记被清除', !map.get('a').messages[0].imagesStripped);
  eq('统计 added/updated', [merged.added, merged.updated], [1, 1]);
}

/* ------------------------------ 3. backup.js ------------------------------ */

console.log('backup.js / sniffImageMime');
{
  const { sniffImageMime } = await import('../js/backup.js');
  eq('jpeg', sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  eq('png', sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), 'image/png');
  eq('gif', sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38])), 'image/gif');
  eq('webp', sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), 'image/webp');
  eq('未知回退 jpeg', sniffImageMime(new Uint8Array([1, 2, 3, 4])), 'image/jpeg');
  eq('空字节不抛错', sniffImageMime(new Uint8Array([])), 'image/jpeg');
}

/* ------------------------------ 4. app.js 纯函数（从真实源码提取） ------------------------------ */

console.log('app.js / currentPath + migrateSessions');
{
  const src = readFileSync(join(ROOT, 'js/app.js'), 'utf8');
  const start = src.indexOf("const ROOT_KEY = 'root';");
  const end = src.indexOf('function renderAll()');
  ok('能定位到函数区段', start > 0 && end > start, `${start}..${end}`);

  const chunk = src.slice(start, end);
  const factory = new Function(
    'el', 'persist', 'renderMessages',
    chunk + '\nreturn { currentPath, migrateSessions, parentKeyOf };'
  );
  const stub = () => ({});
  const api = factory(stub, stub, stub);
  const { currentPath, migrateSessions } = api;

  // 600 层线性链：不应被截断
  {
    const messages = [];
    let parent = null;
    for (let i = 0; i < 600; i++) {
      const id = `m${i}`;
      messages.push({ id, role: i % 2 === 0 ? 'user' : 'assistant', content: '', parentId: parent });
      parent = id;
    }
    const session = { messages, choice: {} };
    eq('600 层完整返回', currentPath(session).length, 600);
  }

  // parentId 成环：不能死循环
  {
    const session = {
      messages: [
        { id: 'a', role: 'user', content: '', parentId: 'b' },
        { id: 'b', role: 'assistant', content: '', parentId: 'a' },
      ],
      choice: {},
    };
    const t0 = Date.now();
    const path = currentPath(session);
    ok('成环时快速返回', Date.now() - t0 < 1000, `${Date.now() - t0}ms`);
    ok('成环时路径有限', path.length <= 2);
  }

  // 分支选择：choice 指向哪个就走哪个
  {
    const session = {
      messages: [
        { id: 'u1', role: 'user', content: '问', parentId: null },
        { id: 'a1', role: 'assistant', content: '答1', parentId: 'u1' },
        { id: 'a2', role: 'assistant', content: '答2', parentId: 'u1' },
      ],
      choice: { u1: 'a1' },
    };
    eq('选中旧回答', currentPath(session).map((m) => m.id), ['u1', 'a1']);
    session.choice.u1 = 'a2';
    eq('切到新回答', currentPath(session).map((m) => m.id), ['u1', 'a2']);
  }

  // 老数据（完全没有 parentId 字段）要补链
  {
    const session = {
      messages: [
        { id: 'x1', role: 'user', content: '' },
        { id: 'x2', role: 'assistant', content: '' },
        { id: 'x3', role: 'user', content: '' },
      ],
      choice: {},
    };
    migrateSessions([session]);
    eq('老数据补成一条链', session.messages.map((m) => m.parentId), [undefined, 'x1', 'x2']);
  }

  // 新数据：显式 parentId:null 的第二个根不能被挂到前一条下面
  {
    const session = {
      messages: [
        { id: 'u1', role: 'user', content: '', parentId: null },
        { id: 'a1', role: 'assistant', content: '', parentId: 'u1' },
        { id: 'u2', role: 'user', content: '改问法', parentId: null },
        { id: 'a2', role: 'assistant', content: '', parentId: 'u2' },
      ],
      choice: { root: 'u2' },
    };
    migrateSessions([session]);
    migrateSessions([session]);
    ok('显式根保持为 null', session.messages[2].parentId === null,
      String(session.messages[2].parentId));
    eq('迁移幂等（两次结果一致）', session.messages.map((m) => m.parentId), [null, 'u1', null, 'u2']);
    eq('新根可被选中', currentPath(session).map((m) => m.id), ['u2', 'a2']);
  }
}

/* ------------------------------ 5. 真实请求体合法性（端到端数据流） ------------------------------ */

console.log('数据流 / 请求体 schema');
{
  const { buildMessages } = await import('../js/api.js');
  const history = [
    { role: 'user', content: '问1', ts: 1 },
    { role: 'assistant', content: '答1', ts: 2 },
    { role: 'user', content: '问2', ts: 3 },
  ];
  const messages = buildMessages(history);
  // 模拟服务端校验：user/assistant 交替、首条 user、content 非空
  let valid = true;
  let reason = '';
  if (!messages.length) { valid = false; reason = 'empty'; }
  if (valid && messages[0].role !== 'user') { valid = false; reason = 'first not user'; }
  for (let i = 1; i < messages.length; i++) {
    if (messages[i].role === messages[i - 1].role) { valid = false; reason = `repeat at ${i}`; }
  }
  const last = messages[messages.length - 1];
  if (valid && last.role !== 'user') { valid = false; reason = 'last not user'; }
  ok('请求体通过服务端基本校验', valid, reason);

  const body = {
    model: 'deepseek-flash',
    messages,
    stream: true,
    thinking: { type: 'enabled' },
    max_tokens: 384000,
  };
  ok('body 可 JSON 序列化', typeof JSON.stringify(body) === 'string');
  ok('无 undefined 字段', JSON.stringify(body).indexOf('undefined') === -1);
}

/* ------------------------------ 6. api.js 流式解析（mock fetch） ------------------------------ */

console.log('api.js / 流式收尾');
{
  const { streamMessage, ApiError } = await import('../js/api.js');
  const enc = new TextEncoder();

  const sseResponse = (frames) => new Response(
    new ReadableStream({
      start(controller) {
        for (const frame of frames) controller.enqueue(enc.encode(frame));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  );

  const normalFrames = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];

  // 正常结束
  globalThis.fetch = async () => sseResponse(normalFrames);
  let received = '';
  let okNormal = true;
  let errNormal = '';
  try {
    await streamMessage({
      apiKey: 'k',
      history: [{ role: 'user', content: 'hi' }],
      onBlockDelta: (i, d) => { if (d.type === 'text_delta') received += d.text; },
    });
  } catch (e) {
    okNormal = false;
    errNormal = String(e && e.message);
  }
  ok('正常流 resolve', okNormal, errNormal);
  eq('收到正文增量', received, '你好');

  // 没有 message_stop 就结束：必须报错，不能静默成功
  globalThis.fetch = async () => sseResponse(normalFrames.slice(0, 3));
  let threw = null;
  try {
    await streamMessage({ apiKey: 'k', history: [{ role: 'user', content: 'hi' }] });
  } catch (e) {
    threw = e;
  }
  ok('截断流必须抛错', !!threw, threw ? threw.message : 'resolved 正常返回了');
  ok('错误类型是 stream', threw instanceof ApiError && threw.kind === 'stream',
    threw ? `${threw.kind}` : 'no error');

  // message_stop 没有尾随换行也要认出来
  globalThis.fetch = async () => sseResponse([
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}',
  ]);
  let okTail = true;
  try {
    await streamMessage({ apiKey: 'k', history: [{ role: 'user', content: 'hi' }] });
  } catch (e) {
    okTail = false;
  }
  ok('无尾随换行的 message_stop 被识别', okTail);
}

/* ------------------------------ 7. sync.js 增量推送的清单合并（mock GitHub API） ------------------------------ */

console.log('sync.js / pushIncremental 清单并集');
{
  const { pushIncremental } = await import('../js/sync.js');

  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  const remoteIndex = { v: 2, updatedAt: 1, sessions: { remoteOnly: 200 } };
  const capturedBlobs = [];
  let capturedIndex = null;

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const method = (init && init.method) || 'GET';

    if (u.includes('/contents/sync/index.json')) {
      return new Response(JSON.stringify(remoteIndex), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.includes('/git/blobs') && method === 'POST') {
      const body = JSON.parse(init.body);
      const text = Buffer.from(body.content, 'base64').toString('utf8');
      capturedBlobs.push(text);
      return new Response(JSON.stringify({ sha: 'blob' + capturedBlobs.length }), { status: 200 });
    }
    if (u.includes('/git/ref/heads/main')) {
      return new Response(JSON.stringify({ object: { sha: 'headsha' } }), { status: 200 });
    }
    if (u.includes('/git/commits/headsha')) {
      return new Response(JSON.stringify({ tree: { sha: 'basetree' } }), { status: 200 });
    }
    if (u.includes('/git/trees') && method === 'POST') {
      return new Response(JSON.stringify({ sha: 'treesha' }), { status: 200 });
    }
    if (u.includes('/git/commits') && method === 'POST') {
      return new Response(JSON.stringify({ sha: 'commitsha' }), { status: 200 });
    }
    if (u.includes('/git/refs/heads/main') && method === 'PATCH') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  const sessions = [
    { id: 'localOnly', updatedAt: 300, messages: [{ id: 'm', role: 'user', content: 'x' }] },
  ];

  await pushIncremental({ token: 't', repo: 'u/r', sessions });

  for (const text of capturedBlobs) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.sessions) capturedIndex = parsed;
    } catch { /* 不是 JSON 清单 */ }
  }

  ok('上传了 index.json', !!capturedIndex, `blobs=${capturedBlobs.length}`);
  if (capturedIndex) {
    ok('清单保留远端独有会话', Object.prototype.hasOwnProperty.call(capturedIndex.sessions, 'remoteOnly'),
      JSON.stringify(capturedIndex.sessions));
    ok('清单包含本地会话', Object.prototype.hasOwnProperty.call(capturedIndex.sessions, 'localOnly'),
      JSON.stringify(capturedIndex.sessions));
    eq('远端会话时间戳未被覆盖', capturedIndex.sessions.remoteOnly, 200);
  }
}

/* ------------------------------ 8. 删除墓碑 ------------------------------ */

console.log('sync.js / 本地墓碑只增不减');
{
  const { addLocalTombstone } = await import('../js/sync.js');
  addLocalTombstone('u/r', 'x1');
  addLocalTombstone('u/r', 'x2');
  let raw = JSON.parse(localStorage.getItem('ds-sync-local-tombstones-v1'));
  ok('记录删除 id', !!raw.ids.x1 && !!raw.ids.x2);
  addLocalTombstone('u/r', 'x1'); // 重复记录
  raw = JSON.parse(localStorage.getItem('ds-sync-local-tombstones-v1'));
  ok('只增不减', Object.keys(raw.ids).length === 2, JSON.stringify(raw.ids));
  ok('时间戳存在', typeof raw.ids.x1 === 'number');
}

console.log('sync.js / 墓碑 id 不上传、不写回清单');
{
  const { pushIncremental, addLocalTombstone } = await import('../js/sync.js');
  const captured = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const method = (init && init.method) || 'GET';
    if (u.includes('/git/blobs') && method === 'POST') {
      const text = Buffer.from(JSON.parse(init.body).content, 'base64').toString('utf8');
      captured.push(text);
      return new Response(JSON.stringify({ sha: 'blob' + captured.length }), { status: 200 });
    }
    if (u.includes('/git/ref/heads/main')) return new Response(JSON.stringify({ object: { sha: 'head' } }), { status: 200 });
    if (u.includes('/git/commits/head')) return new Response(JSON.stringify({ tree: { sha: 'base' } }), { status: 200 });
    if (u.includes('/git/trees') && method === 'POST') return new Response(JSON.stringify({ sha: 'tree' }), { status: 200 });
    if (u.includes('/git/commits') && method === 'POST') return new Response(JSON.stringify({ sha: 'commit' }), { status: 200 });
    return new Response('{}', { status: 200 });
  };
  addLocalTombstone('u/r', 'dead');
  await pushIncremental({
    token: 't',
    repo: 'u/r',
    sessions: [
      { id: 'dead', updatedAt: 9, messages: [] },
      { id: 'live', updatedAt: 9, messages: [] },
    ],
  });
  let index = null;
  let tomb = null;
  for (const text of captured) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.sessions) index = parsed;
      if (parsed && parsed.ids && parsed.ids.dead) tomb = parsed;
    } catch { /* 不是 JSON */ }
  }
  ok('已删会话不写进清单', !!index && !Object.prototype.hasOwnProperty.call(index.sessions, 'dead'),
    JSON.stringify(index && index.sessions));
  ok('未删会话正常写进清单', !!index && Object.prototype.hasOwnProperty.call(index.sessions, 'live'));
  ok('墓碑文件包含删除 id', !!tomb);
}

console.log('');console.log(`${pass} passed, ${fail} failed`);
if (fail) {
  console.log('失败项：');
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
