// Tencent Weiyun share links (share.weiyun.com/<key>), without an account. A share with a
// password asks the user for it (`zoo.ask`, remembered for the download) unless the link carries
// it: `?pwd=<password>`, which Weiyun's own page reads too.
//
// API, as the share page calls it (recorded 2026-12-27, tests/cassettes/): POST
// /webapp/json/weiyunShareNoLogin/<name>?g_tk=<n> with a JSON body of two JSON strings. `g_tk`
// must equal the `wyctoken` cookie, whatever its value (403 otherwise).
//   WeiyunShareView 12002          the share: dir_list, file_list; need_pwd 1 and nothing else
//                                  when the password is missing or wrong
//   WeiyunShareDirList 12031       one folder of it, at most 100 entries a page
//   WeiyunSharePartDownload 12023  a download link for one file
// The page's download button wants a login; these answer without one. The download servers take
// ranges and any User-Agent. Measured on one 395 MB file: 0.3 MiB/s on one connection, 24 on
// eight; sixteen got a 403. How long a link lives is not known: the app resolves again on a 403.
//
// A share can hold many files: `list` returns each with the share URL plus
// `#file=<file id>&dir=<folder key>&name=<name>`, which `resolve` needs one request for.

import { defineModule, type Listed, type Zoo } from 'zoo-module';

const SITE = 'https://share.weiyun.com';
/** What the API returns per page at most (more is refused). */
const PAGE = 100;
/** The app takes at most this many files from one link. */
const MAX_FILES = 1000;
const OK = 0;
const WRONG_PASSWORD = 114303;
const PASSWORD = {
  en: 'Password (密码) of this Weiyun share',
  'zh-TW': '這個微雲分享的密碼',
  'zh-CN': '这个微云分享的密码',
  ja: 'この微雲（Weiyun）共有のパスワード（密码）',
};
const TRY_AGAIN = { en: 'Wrong password', 'zh-TW': '密碼不正確', 'zh-CN': '密码不正确', ja: 'パスワードが違います' };

interface Folder {
  dir_key: string;
  dir_name: string;
}

interface File {
  file_id: string;
  filename: string;
  file_size: number;
}

interface Entries {
  dir_list?: Folder[];
  file_list?: File[];
  finish_flag?: boolean;
}

interface View extends Entries {
  need_pwd?: number;
  share_key?: string | null;
  pdir_key?: string | null;
  note_list?: unknown[];
  server_page_context?: string | null;
}

interface Link {
  download_url?: string;
  https_download_url?: string;
  cookie_name?: string;
  cookie_value?: string;
  file_size?: number;
}

/** One file of a share, and where it is. */
interface Found {
  id: string;
  dir: string;
  name: string;
  size?: number;
  folder?: string;
}

interface Reply<T> {
  code: number;
  message: string;
  body: T;
}

async function call<T>(name: string, cmd: number, data: Record<string, unknown>, zoo: Zoo): Promise<Reply<T>> {
  const response = await fetch(`${SITE}/webapp/json/weiyunShareNoLogin/${name}?g_tk=5381`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: 'wyctoken=5381', Referer: `${SITE}/` },
    body: JSON.stringify({
      req_header: JSON.stringify({ cmd, appid: 30013, major_version: 3, minor_version: 3, fix_version: 3 }),
      req_body: JSON.stringify({ ReqMsg_body: { [`.weiyun.${name}MsgReq_body`]: data } }),
    }),
  });
  const reply = (await response.json().catch(() => undefined)) as
    | { ret?: number; msg?: string; data?: { rsp_header?: { retcode: number; retmsg?: string }; rsp_body?: { RspMsg_body?: T } } }
    | undefined;
  const header = reply?.data?.rsp_header;
  if (!header && reply?.ret === undefined) {
    throw zoo.fail(`Weiyun answered HTTP ${response.status} without data`, { hint: 'the site may be down or have changed; try again later' });
  }
  return {
    code: header?.retcode ?? reply?.ret ?? -1,
    message: header?.retmsg ?? reply?.msg ?? '',
    body: reply?.data?.rsp_body?.RspMsg_body ?? ({} as T),
  };
}

/** What a refused request means (codes seen live, or named in the page's own script). */
function failure({ code, message }: Reply<unknown>, zoo: Zoo): Error {
  switch (code) {
    case 114200:
      return zoo.fail('the share was deleted or never existed', { hint: 'check the link, or ask the sharer for a new one' });
    case WRONG_PASSWORD:
      return zoo.fail('the share needs its password (密码)', { hint: 'ask the sharer for it' });
    case 1020:
      return zoo.fail('the file is no longer in the share', { hint: 'the sharer may have removed or replaced it; add the link again' });
    case 22203:
    case 114510:
      return zoo.fail('Weiyun does not give out a file this large on the web', { hint: "it can only be downloaded with Weiyun's own app" });
    case -3000:
      return zoo.fail('Weiyun wants a login for this share', { hint: 'this module works without an account; the site may have changed' });
    default:
      return zoo.fail(`Weiyun refused: ${message || code}`);
  }
}

function shareOf(url: string, zoo: Zoo) {
  const u = new URL(url);
  const key = /^\/([0-9A-Za-z]{6,})\/?$/.exec(u.pathname)?.[1];
  if (!key) throw zoo.fail('this is not a Weiyun share link', { hint: 'copy the whole link, like https://share.weiyun.com/AbCd1234' });
  const password = u.searchParams.get('pwd')?.trim() || undefined;
  const at = new URLSearchParams(u.hash.slice(1));
  const id = at.get('file');
  const dir = at.get('dir');
  const file: Found | undefined = id && dir ? { id, dir, name: at.get('name') ?? '' } : undefined;
  return { key, password, file };
}

/** The share with the password that opens it, asking the user while there is none that does. */
async function open(key: string, given: string | undefined, zoo: Zoo): Promise<{ view: View; password: string }> {
  let password = given ?? '';
  for (let asked = 0; ; asked++) {
    const reply = await call<View>('WeiyunShareView', 12002, { share_key: key, share_pwd: password }, zoo);
    if (reply.code !== OK && reply.code !== WRONG_PASSWORD) throw failure(reply, zoo);
    if (reply.code === OK && (!reply.body.need_pwd || reply.body.share_key)) return { view: reply.body, password };
    if (asked === 3) throw zoo.fail('wrong password (密码)', { hint: 'check it with the sharer' });
    try {
      password = (await zoo.ask({ id: 'pwd', message: PASSWORD, remember: true, error: password ? TRY_AGAIN : undefined })).trim();
    } catch {
      throw failure({ code: WRONG_PASSWORD, message: '', body: undefined }, zoo);
    }
  }
}

/** Every file of the share, the top ones first, folder by folder. */
async function* files(key: string, password: string, view: View, zoo: Zoo): AsyncGenerator<Found> {
  const folders: { key: string; name: string; path: string }[] = [];
  const take = function* (page: Entries, dir: string, path: string): Generator<Found> {
    for (const f of page.dir_list ?? []) folders.push({ key: f.dir_key, name: f.dir_name, path: path ? `${path}/${f.dir_name}` : f.dir_name });
    for (const f of page.file_list ?? []) yield { id: f.file_id, dir, name: f.filename, size: Number(f.file_size), folder: path || undefined };
  };
  const more = (page: Entries) => page.finish_flag === false && !!((page.dir_list?.length ?? 0) + (page.file_list?.length ?? 0));

  const top = view.pdir_key ?? '';
  yield* take(view, top, '');
  for (let page = view; more(page); ) {
    const next = await call<View>('WeiyunShareView', 12002, { share_key: key, share_pwd: password, local_page_context: page.server_page_context }, zoo);
    if (next.code !== OK) throw failure(next, zoo);
    page = next.body;
    yield* take(page, top, '');
  }
  for (let folder = folders.shift(); folder; folder = folders.shift()) {
    for (let start = 0; ; start += PAGE) {
      const next = await call<Entries>(
        'WeiyunShareDirList',
        12031,
        { share_key: key, share_pwd: password, dir_key: folder.key, dir_name: folder.name, get_type: 0, start, count: PAGE },
        zoo,
      );
      if (next.code !== OK) throw failure(next, zoo);
      yield* take(next.body, folder.key, folder.path);
      if (!more(next.body)) break;
    }
  }
}

const NOTHING = (view: View, zoo: Zoo) =>
  view.note_list?.length
    ? zoo.fail('this share is a note, not a file', { hint: 'open it in a browser to read it' })
    : zoo.fail('this share holds no files');

export default defineModule({
  async list(url, zoo) {
    const { key, password: given, file } = shareOf(url, zoo);
    // Already the link of one file (copied from a download, or an exported list).
    if (file?.name) return [{ url, filename: file.name }];
    const { view, password } = await open(key, given, zoo);
    // The password goes in only when the link had it; one the user typed is remembered by the app.
    const base = `${SITE}/${key}${given && given === password ? `?pwd=${encodeURIComponent(given)}` : ''}`;
    const found: Listed[] = [];
    for await (const f of files(key, password, view, zoo)) {
      if (found.length === MAX_FILES) {
        throw zoo.fail(`this share holds more than ${MAX_FILES} files`, { hint: 'ask the sharer for smaller shares' });
      }
      found.push({
        url: `${base}#file=${encodeURIComponent(f.id)}&dir=${encodeURIComponent(f.dir)}&name=${encodeURIComponent(f.name)}`,
        filename: f.name,
        size: f.size,
        folder: f.folder,
      });
    }
    if (!found.length) throw NOTHING(view, zoo);
    return found;
  },

  async resolve(url, zoo) {
    const share = shareOf(url, zoo);
    let { password = '', file } = share;
    if (!file) {
      const opened = await open(share.key, share.password, zoo);
      password = opened.password;
      for await (const f of files(share.key, password, opened.view, zoo)) {
        if (file) throw zoo.fail('this share holds several files', { hint: 'add the link in the add-download window to pick its files' });
        file = f;
      }
      if (!file) throw NOTHING(opened.view, zoo);
    }

    const link = (at: Found) =>
      call<Link>(
        'WeiyunSharePartDownload',
        12023,
        { share_key: share.key, pwd: password, download_type: 0, pack_name: at.name, pdir_key: at.dir, dir_list: [], file_list: [{ file_id: at.id, pdir_key: at.dir }] },
        zoo,
      );
    let reply = await link(file);
    if (reply.code === WRONG_PASSWORD) {
      password = (await open(share.key, share.password, zoo)).password;
      reply = await link(file);
    }
    if (reply.code !== OK) throw failure(reply, zoo);
    const { https_download_url, download_url, cookie_name, cookie_value, file_size } = reply.body;
    const direct = https_download_url || download_url;
    if (!direct) throw zoo.fail('Weiyun gave no download link', { hint: 'try again later' });
    return {
      url: direct,
      filename: file.name || undefined,
      size: file_size ? Number(file_size) : undefined,
      // The page sets it before downloading; the server of the recorded file did not ask for it.
      headers: cookie_value ? { Cookie: `${cookie_name || 'FTN5K'}=${cookie_value}` } : undefined,
      maxConnections: 8,
    };
  },
});
