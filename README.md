# DeepSeek Chat（PWA）

照 DeepSeek 官方 iOS 客户端做的网页版客户端。纯静态，无后端，**API Key 和对话只存在你自己的设备里**。

能跑到 iOS 15.8 的 Safari 上（官方 demo 要求 Safari 16+，这也是它在你备用机上"上传失败"的原因）。

## 功能

- 流式对话、深度思考（`thinking` + 折叠思考过程）、停止生成
- 联网搜索（`deepseek_web_search` / `deepseek_read_url` 服务端工具）
- 图片输入（拍照 / 相册，本地压缩后以 base64 发送）
- 会话列表：分组（今天 / 昨天 / 7 天内 / 30 天内 / 更早）、置顶、重命名、搜索
- 消息操作：复制、重新生成、编辑重发、删除
- 浅色 / 深色 / 跟随系统
- 导入导出**官方 `export_format_version: 3` 的 ZIP**，可直接和 DeepSeek 官方客户端互换历史

## 目录

```
index.html              界面结构
css/app.css             样式（浅色 + 深色）
js/app.js               界面逻辑、会话、附件
js/api.js               Chat Completions 流式客户端
js/db.js                IndexedDB 会话存储
js/markdown.js          Markdown 渲染 + 代码高亮（无依赖）
js/backup.js            官方 ZIP 格式的导入导出
manifest.webmanifest    PWA 清单
sw.js                   离线缓存
icons/                  图标
tests/                  Node 下跑的单元测试
```

## 本地运行

```bash
cd deepseek-chat
python -m http.server 8765
```

打开 `http://127.0.0.1:8765`，首次进入会弹出设置，填 API Key 即可。

> 直接双击 `index.html` 用 `file://` 打开不行：浏览器会拦截跨域请求，也拿不到 IndexedDB 的完整权限。

## 部署（手机用这个）

**GitHub Pages**

1. 新建仓库，把整个 `deepseek-chat` 目录推上去
2. Settings → Pages → Source 选 `main` 分支根目录
3. 访问 `https://<用户名>.github.io/<仓库名>/`

**Cloudflare Pages**：直接把目录拖进去上传，或连 Git 仓库，构建命令留空、输出目录填 `/`。

部署后手机上：

1. Safari 打开这个地址
2. 点分享 → **添加到主屏幕**
3. 从主屏幕启动，全屏、无地址栏

## 数据与隐私

- API Key：存在 `localStorage`（键名 `ds.settings`）
- 对话：存在 `IndexedDB`（库名 `deepseek-chat`）
- 除了发消息时把内容发给 `api.deepseek.com`，没有任何其他外传
- **换浏览器、清网站数据、换站点地址 = 数据丢失**。定期在设置里导出 ZIP 备份

## 和官方格式的兼容性

导出结构与 `deepseek-ai/chat-demo` 的 `history/README.md` 一致：

```
manifest.json                                        {"export_format_version": 3}
chat_sessions/{session_id}.json                      会话与消息树
chat_session_index.json                              会话索引
chat_sessions/{session_id}_files/{file_id}_{name}     图片原件
```

消息用 `id` / `parent_id` 还原线性对话，内容按 `fragments` 拆成 `REQUEST`、`RESPONSE`、`THINK`、`FILE`。

导入时沿 `current_message_id` 回溯当前分支。工具调用、引用角标、思考签名等字段不保留（导出时会被丢弃），也不影响阅读。

ZIP 导出用 STORE（不压缩），任何解压工具都能打开。导入支持 STORE 和 DEFLATE，但 iOS 15 的 Safari 没有 `DecompressionStream`，遇到 DEFLATE 压缩的归档会提示"请升级系统或在电脑上解压"。

## 已知限制

- **语音输入 / 朗读**没做：需要接 ASR / TTS 接口，且 iOS 上的录音权限和音频格式处理会增加不少代码
- **文件解析**（PDF / Word / PPT）没做：官方用的是 `rich_layout_recognition` 的 Files API，这里只支持图片
- **智能搜索**由服务端决定是否触发，模型判断不需要搜就不会搜
- 长对话会把历史图片一起回传，token 消耗比纯文本高

## 测试

```bash
node tests/run.mjs      # Markdown 渲染 + ZIP 往返
node tests/exports.mjs  # 模块导出完整性
```
