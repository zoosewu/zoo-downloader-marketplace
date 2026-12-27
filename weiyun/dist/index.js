// src/index.ts
import { defineModule } from "zoo-module";
var SITE = "https://share.weiyun.com";
var PAGE = 100;
var MAX_FILES = 1e3;
var OK = 0;
var WRONG_PASSWORD = 114303;
var PASSWORD = {
  en: "Password (\u5BC6\u7801) of this Weiyun share",
  "zh-TW": "\u9019\u500B\u5FAE\u96F2\u5206\u4EAB\u7684\u5BC6\u78BC",
  "zh-CN": "\u8FD9\u4E2A\u5FAE\u4E91\u5206\u4EAB\u7684\u5BC6\u7801",
  ja: "\u3053\u306E\u5FAE\u96F2\uFF08Weiyun\uFF09\u5171\u6709\u306E\u30D1\u30B9\u30EF\u30FC\u30C9\uFF08\u5BC6\u7801\uFF09"
};
var TRY_AGAIN = { en: "Wrong password", "zh-TW": "\u5BC6\u78BC\u4E0D\u6B63\u78BA", "zh-CN": "\u5BC6\u7801\u4E0D\u6B63\u786E", ja: "\u30D1\u30B9\u30EF\u30FC\u30C9\u304C\u9055\u3044\u307E\u3059" };
async function call(name, cmd, data, zoo) {
  const response = await fetch(`${SITE}/webapp/json/weiyunShareNoLogin/${name}?g_tk=5381`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: "wyctoken=5381", Referer: `${SITE}/` },
    body: JSON.stringify({
      req_header: JSON.stringify({ cmd, appid: 30013, major_version: 3, minor_version: 3, fix_version: 3 }),
      req_body: JSON.stringify({ ReqMsg_body: { [`.weiyun.${name}MsgReq_body`]: data } })
    })
  });
  const reply = await response.json().catch(() => void 0);
  const header = reply?.data?.rsp_header;
  if (!header && reply?.ret === void 0) {
    throw zoo.fail(`Weiyun answered HTTP ${response.status} without data`, { hint: "the site may be down or have changed; try again later" });
  }
  return {
    code: header?.retcode ?? reply?.ret ?? -1,
    message: header?.retmsg ?? reply?.msg ?? "",
    body: reply?.data?.rsp_body?.RspMsg_body ?? {}
  };
}
function failure({ code, message }, zoo) {
  switch (code) {
    case 114200:
      return zoo.fail("the share was deleted or never existed", { hint: "check the link, or ask the sharer for a new one" });
    case WRONG_PASSWORD:
      return zoo.fail("the share needs its password (\u5BC6\u7801)", { hint: "ask the sharer for it" });
    case 1020:
      return zoo.fail("the file is no longer in the share", { hint: "the sharer may have removed or replaced it; add the link again" });
    case 22203:
    case 114510:
      return zoo.fail("Weiyun does not give out a file this large on the web", { hint: "it can only be downloaded with Weiyun's own app" });
    case -3e3:
      return zoo.fail("Weiyun wants a login for this share", { hint: "this module works without an account; the site may have changed" });
    default:
      return zoo.fail(`Weiyun refused: ${message || code}`);
  }
}
function shareOf(url, zoo) {
  const u = new URL(url);
  const key = /^\/([0-9A-Za-z]{6,})\/?$/.exec(u.pathname)?.[1];
  if (!key) throw zoo.fail("this is not a Weiyun share link", { hint: "copy the whole link, like https://share.weiyun.com/AbCd1234" });
  const password = u.searchParams.get("pwd")?.trim() || void 0;
  const at = new URLSearchParams(u.hash.slice(1));
  const id = at.get("file");
  const dir = at.get("dir");
  const file = id && dir ? { id, dir, name: at.get("name") ?? "" } : void 0;
  return { key, password, file };
}
async function open(key, given, zoo) {
  let password = given ?? "";
  for (let asked = 0; ; asked++) {
    const reply = await call("WeiyunShareView", 12002, { share_key: key, share_pwd: password }, zoo);
    if (reply.code !== OK && reply.code !== WRONG_PASSWORD) throw failure(reply, zoo);
    if (reply.code === OK && (!reply.body.need_pwd || reply.body.share_key)) return { view: reply.body, password };
    if (asked === 3) throw zoo.fail("wrong password (\u5BC6\u7801)", { hint: "check it with the sharer" });
    try {
      password = (await zoo.ask({ id: "pwd", message: PASSWORD, remember: true, error: password ? TRY_AGAIN : void 0 })).trim();
    } catch {
      throw failure({ code: WRONG_PASSWORD, message: "", body: void 0 }, zoo);
    }
  }
}
async function* files(key, password, view, zoo) {
  const folders = [];
  const take = function* (page, dir, path) {
    for (const f of page.dir_list ?? []) folders.push({ key: f.dir_key, name: f.dir_name, path: path ? `${path}/${f.dir_name}` : f.dir_name });
    for (const f of page.file_list ?? []) yield { id: f.file_id, dir, name: f.filename, size: Number(f.file_size), folder: path || void 0 };
  };
  const more = (page) => page.finish_flag === false && !!((page.dir_list?.length ?? 0) + (page.file_list?.length ?? 0));
  const top = view.pdir_key ?? "";
  yield* take(view, top, "");
  for (let page = view; more(page); ) {
    const next = await call("WeiyunShareView", 12002, { share_key: key, share_pwd: password, local_page_context: page.server_page_context }, zoo);
    if (next.code !== OK) throw failure(next, zoo);
    page = next.body;
    yield* take(page, top, "");
  }
  for (let folder = folders.shift(); folder; folder = folders.shift()) {
    for (let start = 0; ; start += PAGE) {
      const next = await call(
        "WeiyunShareDirList",
        12031,
        { share_key: key, share_pwd: password, dir_key: folder.key, dir_name: folder.name, get_type: 0, start, count: PAGE },
        zoo
      );
      if (next.code !== OK) throw failure(next, zoo);
      yield* take(next.body, folder.key, folder.path);
      if (!more(next.body)) break;
    }
  }
}
var NOTHING = (view, zoo) => view.note_list?.length ? zoo.fail("this share is a note, not a file", { hint: "open it in a browser to read it" }) : zoo.fail("this share holds no files");
var index_default = defineModule({
  async list(url, zoo) {
    const { key, password: given, file } = shareOf(url, zoo);
    if (file?.name) return [{ url, filename: file.name }];
    const { view, password } = await open(key, given, zoo);
    const base = `${SITE}/${key}${given && given === password ? `?pwd=${encodeURIComponent(given)}` : ""}`;
    const found = [];
    for await (const f of files(key, password, view, zoo)) {
      if (found.length === MAX_FILES) {
        throw zoo.fail(`this share holds more than ${MAX_FILES} files`, { hint: "ask the sharer for smaller shares" });
      }
      found.push({
        url: `${base}#file=${encodeURIComponent(f.id)}&dir=${encodeURIComponent(f.dir)}&name=${encodeURIComponent(f.name)}`,
        filename: f.name,
        size: f.size,
        folder: f.folder
      });
    }
    if (!found.length) throw NOTHING(view, zoo);
    return found;
  },
  async resolve(url, zoo) {
    const share = shareOf(url, zoo);
    let { password = "", file } = share;
    if (!file) {
      const opened = await open(share.key, share.password, zoo);
      password = opened.password;
      for await (const f of files(share.key, password, opened.view, zoo)) {
        if (file) throw zoo.fail("this share holds several files", { hint: "add the link in the add-download window to pick its files" });
        file = f;
      }
      if (!file) throw NOTHING(opened.view, zoo);
    }
    const link = (at) => call(
      "WeiyunSharePartDownload",
      12023,
      { share_key: share.key, pwd: password, download_type: 0, pack_name: at.name, pdir_key: at.dir, dir_list: [], file_list: [{ file_id: at.id, pdir_key: at.dir }] },
      zoo
    );
    let reply = await link(file);
    if (reply.code === WRONG_PASSWORD) {
      password = (await open(share.key, share.password, zoo)).password;
      reply = await link(file);
    }
    if (reply.code !== OK) throw failure(reply, zoo);
    const { https_download_url, download_url, cookie_name, cookie_value, file_size } = reply.body;
    const direct = https_download_url || download_url;
    if (!direct) throw zoo.fail("Weiyun gave no download link", { hint: "try again later" });
    return {
      url: direct,
      filename: file.name || void 0,
      size: file_size ? Number(file_size) : void 0,
      // The page sets it before downloading; the server of the recorded file did not ask for it.
      headers: cookie_value ? { Cookie: `${cookie_name || "FTN5K"}=${cookie_value}` } : void 0,
      maxConnections: 8
    };
  }
});
export {
  index_default as default
};
