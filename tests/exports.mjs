import * as md from '../js/markdown.js';
import * as api from '../js/api.js';
import * as backup from '../js/backup.js';
import * as db from '../js/db.js';

const need = {
  markdown: ['renderMarkdown', 'highlightCode', 'escapeHtml'],
  api: ['streamMessage', 'verifyKey', 'ApiError', 'DEFAULT_BASE_URL', 'DEFAULT_MODEL', 'normalizeBaseUrl'],
  backup: ['exportArchive', 'importArchive', 'readZip', 'makeZip', 'EXPORT_FORMAT_VERSION'],
  db: ['listSessions', 'getSession', 'putSession', 'deleteSession', 'clearSessions', 'newId'],
};

const mods = { markdown: md, api, backup, db };
let bad = 0;
for (const [name, keys] of Object.entries(need)) {
  for (const k of keys) {
    if (mods[name][k] === undefined) {
      console.log('MISSING ' + name + '.' + k);
      bad++;
    }
  }
}
console.log(bad ? bad + ' missing exports' : 'all exports present');
if (bad) process.exit(1);
