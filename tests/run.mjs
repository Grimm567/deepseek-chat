import { renderMarkdown } from '../js/markdown.js';
import { exportArchive, readZip, importArchive } from '../js/backup.js';

let pass = 0;
let fail = 0;

function check(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('  ok   ' + name);
  } else {
    fail++;
    console.log('  FAIL ' + name + (extra ? ' :: ' + extra : ''));
  }
}

console.log('markdown:');
{
  const html = renderMarkdown('# 标题\n\n**粗体** 和 `代码`\n\n- a\n- b\n\n```js\nconst x = 1; // hi\n```');
  check('标题', html.includes('<h1>标题</h1>'));
  check('粗体', html.includes('<strong>粗体</strong>'));
  check('行内代码', html.includes('<code class="inline-code">代码</code>'), html);
  check('列表', html.includes('<ul>') && html.includes('<li>a</li>'));
  check('代码块', html.includes('class="code"') || html.includes('<pre>'), html.slice(0, 200));
  check('高亮关键字', html.includes('tk-k'), html);
}

{
  const html = renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |');
  check('表格', html.includes('<table>') && html.includes('<td>1</td>'), html);
}

{
  const html = renderMarkdown('<script>alert(1)</script>');
  check('转义脚本', !html.includes('<script>') && html.includes('&lt;script&gt;'), html);
}

console.log('zip:');
{
  const blob = new Blob(['hello']);
  const session = {
    id: 's1',
    title: '测试会话',
    createdAt: 1763400000000,
    updatedAt: 1763400600000,
    messages: [
      { id: 'm1', role: 'user', content: '你好 **世界**', ts: 1763400000000 },
      { id: 'm2', role: 'assistant', content: '你好呀', reasoning: '想一下', thinking: true, ts: 1763400009000 },
    ],
  };

  const { blob: zipBlob, name } = exportArchive([session]);
  check('导出文件名', /^deepseek_data-\d{8}\.zip$/.test(name), name);

  const buffer = await zipBlob.arrayBuffer();
  const files = await readZip(buffer);
  check('manifest', !!files['manifest.json']);
  check('会话文件', !!files['chat_sessions/s1.json']);
  check('索引', !!files['chat_session_index.json']);

  const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']));
  check('版本 3', manifest.export_format_version === 3);

  const archive = JSON.parse(new TextDecoder().decode(files['chat_sessions/s1.json']));
  check('消息数', archive.messages.length === 2);
  check('current_message_id', archive.current_message_id === 2);
  check('父指针', archive.messages[1].parent_id === 1);
  check('REQUEST 片段', archive.messages[0].fragments.some((f) => f.type === 'REQUEST'));
  check('THINK 片段', archive.messages[1].fragments.some((f) => f.type === 'THINK'));

  const file = new File([buffer], name, { type: 'application/zip' });
  const imported = await importArchive(file);
  check('导入会话数', imported.length === 1, String(imported.length));
  check('导入标题', imported[0].title === '测试会话', imported[0].title);
  check('导入消息数', imported[0].messages.length === 2);
  check('导入正文', imported[0].messages[0].content === '你好 **世界**');
  check('导入思考', imported[0].messages[1].reasoning === '想一下');
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail > 0) process.exit(1);
