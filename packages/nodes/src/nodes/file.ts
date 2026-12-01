import { z } from 'zod';
import type { Item } from '@widebed/shared';
import { defineNode, NodeError, requireService, type FileContent } from '../types.js';
import { downloadGmailAttachments } from './gmail.js';
import { setPath } from './transform.js';

/* Read a file: CSV / Excel rows, or the text of a PDF / Word / Excel / text file. */

const MAX_DOWNLOAD = 10 * 1024 * 1024;

function guessType(name: string, given?: string): string {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  const byExt: Record<string, string> = {
    pdf: 'application/pdf',
    csv: 'text/csv',
    tsv: 'text/tab-separated-values',
    txt: 'text/plain',
    json: 'application/json',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  };
  return byExt[ext] ?? (given && given !== 'application/octet-stream' ? given : 'application/octet-stream');
}

function fileNameFromUrl(url: string, contentDisposition?: string): string {
  const cd = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(contentDisposition ?? '');
  if (cd?.[1]) return decodeURIComponent(cd[1]);
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : 'download';
  } catch {
    return 'download';
  }
}

export const readFileNode = defineNode({
  descriptor: {
    type: 'data.readFile',
    version: 1,
    displayName: 'Read a File',
    description: 'Read a CSV or Excel file into rows, or the text of a PDF, Word or Excel file.',
    category: 'data',
    icon: 'file-text',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [{ id: 'main' }],
    itemByItem: true,
    fields: [
      {
        key: 'source',
        label: 'The file',
        type: 'select',
        default: 'gmail',
        options: [
          { label: 'Attached to a Gmail email', value: 'gmail' },
          { label: 'Download from a link', value: 'url' },
          { label: 'A file from an earlier step (webhook upload)', value: 'file' },
        ],
      },
      { key: 'googleConnection', label: 'Google account', type: 'credential', credentialProvider: 'google_oauth', showIf: { key: 'source', equals: ['gmail'] } },
      { key: 'messageId', label: 'Email ID', type: 'string', expressions: true, default: '{{ $json.id }}', help: 'From a “Gmail Read Email” step before this one.', showIf: { key: 'source', equals: ['gmail'] } },
      { key: 'nameContains', label: 'Only attachments whose name contains', type: 'string', expressions: true, placeholder: '.pdf', help: 'Empty: every attachment of the email (max 10).', showIf: { key: 'source', equals: ['gmail'] } },
      { key: 'url', label: 'Link', type: 'string', expressions: true, placeholder: 'https://…/report.csv', showIf: { key: 'source', equals: ['url'] } },
      { key: 'fileId', label: 'File ID', type: 'string', expressions: true, default: '{{ $json.body.files[0].fileId }}', help: 'Files sent to this workflow’s webhook are listed in body.files.', showIf: { key: 'source', equals: ['file'] } },
      {
        key: 'as',
        label: 'Read it as',
        type: 'select',
        default: 'text',
        options: [
          { label: 'Text (PDF, Word, Excel, text files)', value: 'text' },
          { label: 'Rows — one item per row (CSV, Excel)', value: 'rows' },
        ],
      },
      { key: 'saveAs', label: 'Save the text as field', type: 'string', default: 'text', showIf: { key: 'as', equals: ['text'] } },
      { key: 'sheet', label: 'Excel tab (optional)', type: 'string', expressions: true, placeholder: 'Sheet1', help: 'Empty: the first tab.', showIf: { key: 'as', equals: ['rows'] } },
      { key: 'headerRow', label: 'Row with the column names', type: 'number', default: 1, showIf: { key: 'as', equals: ['rows'] } },
      { key: 'maxRows', label: 'At most this many rows', type: 'number', default: 1000, showIf: { key: 'as', equals: ['rows'] } },
    ],
    inputSchema: { description: 'Items that point to a file (an email, a link or a file id).' },
    outputSchema: {
      description: 'Text: the same item plus the text and fileName. Rows: one item per row, with the column names as fields.',
      example: [{ json: { id: '18c…', subject: 'Your TNB bill', fileName: 'bill.pdf', text: 'Jumlah perlu dibayar RM 182.40 …' } }],
    },
    retryable: true,
    available: true,
    docs: [
      '### Read a File',
      'Reads files without code. Only the text is used; the file itself is not kept.',
      '',
      '- **TNB bill by email:** Gmail Read Email (`from:tnb subject:bil has:attachment`) → **Read a File** (Gmail, `.pdf`, as text) → AI Pull Out Details (amount, account, due date).',
      '- **A CSV / Excel report:** Read a File → as rows → each row is an item, e.g. for Sort or Group and Sum.',
      '',
      'Scanned PDFs (pictures of pages) have no text: use the AI Picture step instead. Old .xls / .doc files can’t be read — save them as .xlsx / .docx.',
    ].join('\n'),
  },
  configSchema: z.object({
    source: z.enum(['gmail', 'url', 'file']).default('gmail'),
    googleConnection: z.string().default(''),
    messageId: z.string().default('{{ $json.id }}'),
    nameContains: z.string().default(''),
    url: z.string().default(''),
    fileId: z.string().default(''),
    as: z.enum(['text', 'rows']).default('text'),
    saveAs: z.string().trim().default('text'),
    sheet: z.string().default(''),
    headerRow: z.coerce.number().int().min(1).max(1000).default(1),
    maxRows: z.coerce.number().int().min(1).max(5000).default(1000),
  }),
  async execute(ctx) {
    const reader = requireService(ctx.services, 'readFile', 'Reading files');
    const out: Item[] = [];
    for (let i = 0; i < ctx.items.length; i++) {
      const item = ctx.items[i]!;
      const c = ctx.resolve(ctx.config, item, i);
      let files: { name: string; mimeType: string; data: Uint8Array }[] = [];

      if (c.source === 'gmail') {
        if (!c.googleConnection.trim()) throw new NodeError('Choose the Google account', { code: 'NO_CREDENTIAL' });
        if (!String(c.messageId ?? '').trim()) throw new NodeError('The email ID is empty for this item', { code: 'NO_MESSAGE' });
        files = await downloadGmailAttachments(ctx, c.googleConnection, String(c.messageId), String(c.nameContains ?? ''));
        if (!files.length) throw new NodeError(c.nameContains ? `The email has no attachment whose name contains “${c.nameContains}”` : 'The email has no attachments', { code: 'NO_ATTACHMENT' });
      } else if (c.source === 'url') {
        const url = String(c.url ?? '').trim();
        if (!/^https?:\/\//i.test(url)) throw new NodeError(`“${url}” is not a web link`, { code: 'BAD_URL' });
        const res = await ctx.services.http.request({ method: 'GET', url, signal: ctx.signal, timeoutMs: 30000, responseType: 'base64' });
        if (res.status >= 400) throw new NodeError(`Download failed: HTTP ${res.status}`, { code: 'DOWNLOAD_FAILED', retryable: res.status === 429 || res.status >= 500 });
        const data = Buffer.from(res.body, 'base64');
        if (data.length > MAX_DOWNLOAD) throw new NodeError('The file is larger than 10 MB', { code: 'TOO_BIG' });
        const name = fileNameFromUrl(res.url || url, res.headers['content-disposition']);
        files = [{ name, mimeType: guessType(name, res.headers['content-type']?.split(';')[0]), data }];
      } else {
        const store = requireService(ctx.services, 'files', 'Files');
        const id = String(c.fileId ?? '').trim();
        if (!id) throw new NodeError('The file ID is empty for this item', { code: 'NO_FILE' });
        const f = await store.load(id);
        if (!f) throw new NodeError('That file was not found (files are kept for a few days, and only for this workflow)', { code: 'FILE_NOT_FOUND' });
        files = [{ name: f.name, mimeType: f.mimeType, data: f.data }];
      }

      for (const f of files) {
        let content: FileContent;
        try {
          content = await reader({ ...f, mimeType: guessType(f.name, f.mimeType) }, { as: c.as, sheet: String(c.sheet ?? '').trim(), headerRow: c.headerRow });
        } catch (err) {
          throw new NodeError(`${f.name}: ${(err as Error).message}`, { code: 'READ_FAILED' });
        }
        if (c.as === 'rows') {
          const rows = content.rows ?? [];
          for (const row of rows.slice(0, c.maxRows)) out.push({ json: { ...row, _fileName: f.name } });
        } else {
          const json = { ...item.json, fileName: f.name };
          if (!setPath(json, c.saveAs || 'text', content.text ?? '')) throw new NodeError('That field name can’t be used', { code: 'BAD_FIELD' });
          out.push({ json });
        }
      }
    }
    return { outputs: { main: out } };
  },
});
