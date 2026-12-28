'use strict';
// 純前端 Google Drive 增量同步與跨裝置同筆接續（零付費、移除 Gmail 寄信授權）
const Drive = (() => {
  const api = 'https://www.googleapis.com/drive/v3/';
  const fields = 'id,size,name,modifiedTime,parents,appProperties';
  const folderMime = 'application/vnd.google-apps.folder';
  const qstr = x => "'" + String(x).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";

  let auth = '', expiry = 0, account = '', loader = null, busy = false;
  const folderCache = new Map();

  const valid = () => !!auth && Date.now() < expiry;

  function load() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    if (!loader) {
      loader = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://accounts.google.com/gsi/client';
        s.onload = resolve;
        s.onerror = () => { loader = null; reject(Error('無法載入 Google 登入模組，請檢查網路連線')); };
        document.head.append(s);
      });
    }
    return loader;
  }

  function logout() {
    if (busy) throw Error('雲端同步進行中，請稍候');
    auth = '';
    account = '';
    expiry = 0;
    folderCache.clear();
  }

  async function req(url, opt = {}, partial = false) {
    if (!valid()) throw Error('雲端授權已到期，請重新連結 Google Drive');
    if (!/^https:\/\/www\.googleapis\.com\//.test(url)) throw Error('雲端網址不符安全規範');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120000);
    let r;
    try {
      r = await fetch(url, {
        ...opt,
        headers: { ...opt.headers, Authorization: 'Bearer ' + auth },
        signal: ctrl.signal
      });
    } finally {
      clearTimeout(timer);
    }
    if (r.status === 401) expiry = 0;
    if (!r.ok && !(partial && r.status === 308)) {
      throw Object.assign(
        Error('Google Drive 回應 ' + r.status + (r.status === 401 ? '（授權過期，請重新登入）' : '')),
        { status: r.status }
      );
    }
    return r;
  }

  async function login(clientId) {
    logout();
    const info = await new Promise((resolve, reject) => {
      google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: 'https://www.googleapis.com/auth/drive.file',
        include_granted_scopes: false,
        callback: r => r.access_token ? resolve(r) : reject(Error('Google 未完成授權')),
        error_callback: () => reject(Error('登入視窗未完成，請檢查彈出視窗設定'))
      }).requestAccessToken({ prompt: 'select_account' });
    });
    auth = info.access_token;
    expiry = Date.now() + (Number(info.expires_in) - 60) * 1000;
    try {
      const { user } = await (await req(api + 'about?fields=user(emailAddress,permissionId)')).json();
      if (!user?.emailAddress || !confirm(
        '將本機會議資料同步至 ' + user.emailAddress + ' 的私人 Google Drive 資料夾（支援手機建檔、電腦接續）。\n請確認帳號正確？'
      )) {
        throw Error('已取消雲端連結');
      }
      account = user.emailAddress;
    } catch (e) {
      logout();
      throw e;
    }
  }

  async function list(q) {
    let token = '', out = [];
    do {
      const p = new URLSearchParams({
        q: 'trashed = false and ' + q,
        spaces: 'drive',
        fields: 'nextPageToken,files(' + fields + ')',
        pageSize: '500',
        orderBy: 'modifiedTime desc'
      });
      if (token) p.set('pageToken', token);
      const r = await (await req(api + 'files?' + p)).json();
      out.push(...(r.files || []));
      token = r.nextPageToken || '';
    } while (token);
    return out;
  }

  async function folder(name, parent = 'root', mid = '') {
    const cacheKey = mid ? ('mid:' + mid) : (parent + '/' + name);
    if (folderCache.has(cacheKey)) return folderCache.get(cacheKey);
    const q = mid
      ? `${qstr(parent)} in parents and mimeType = ${qstr(folderMime)} and appProperties has { key='ylMeeting' and value=${qstr(mid)} }`
      : `${qstr(parent)} in parents and mimeType = ${qstr(folderMime)} and name = ${qstr(name)}`;
    const existing = (await list(q))[0];
    if (existing) {
      folderCache.set(cacheKey, existing.id);
      return existing.id;
    }
    const data = { name, parents: [parent], mimeType: folderMime };
    if (mid) data.appProperties = { ylMeeting: mid };
    const r = await (await req(api + 'files?fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    })).json();
    if (!r.id) throw Error('雲端資料夾建立失敗');
    folderCache.set(cacheKey, r.id);
    return r.id;
  }

  async function upload(parent, name, blob, key, props = {}, progress = () => {}) {
    const q = `${qstr(parent)} in parents and appProperties has { key='ylItem' and value=${qstr(key)} }`;
    const found = (await list(q)).find(r => Number(r.size) === blob.size);
    if (found) return found.id;

    const type = blob.type || 'application/octet-stream';
    const meta = { name, parents: [parent], appProperties: { ylItem: key, ...props } };
    const init = await req('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,size', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Upload-Content-Type': type,
        'X-Upload-Content-Length': String(blob.size)
      },
      body: JSON.stringify(meta)
    });
    const url = init.headers.get('Location');
    if (!url) throw Error('無法取得雲端續傳位址');

    let pos = 0, check = false, tries = 0;
    do {
      const end = Math.min(pos + 4 * 1024 * 1024, blob.size);
      let res;
      try {
        res = await req(url, {
          method: 'PUT',
          headers: {
            'Content-Type': type,
            ...(blob.size ? { 'Content-Range': check ? 'bytes */' + blob.size : `bytes ${pos}-${end - 1}/${blob.size}` } : {})
          },
          body: check ? new Blob() : blob.slice(pos, end)
        }, true);
      } catch (e) {
        if (!navigator.onLine || ++tries > 2 || (e.status && e.status < 500 && e.status !== 429)) throw e;
        check = true;
        await new Promise(ok => setTimeout(ok, 1000 * tries));
        continue;
      }
      if (res.status === 308) {
        const range = /bytes=0-(\d+)/.exec(res.headers.get('Range') || '');
        const next = range ? Number(range[1]) + 1 : 0;
        if (next <= pos && ++tries > 2) throw Error('無法確認雲端分段上傳進度');
        if (next > pos) tries = 0;
        pos = next;
        check = pos >= blob.size;
        progress(pos, blob.size);
        continue;
      }
      const done = await res.json();
      if (!done.id || Number(done.size) !== blob.size) throw Error('雲端檔案完整性未通過驗證');
      return done.id;
    } while (true);
  }

  const asJson = obj => new Blob([JSON.stringify(obj)], { type: 'application/json' });
  const asText = s => new Blob([s], { type: 'text/plain;charset=utf-8' });

  // 增量同步單場會議（快取資料夾 ID，只上傳變動段落與新附件）
  async function syncMeeting(meeting, segments, opt, prevReceipt, getFile, progress = () => {}) {
    if (busy) throw Error('雲端正在同步中');
    busy = true;
    try {
      const root = await folder(opt.root || 'AI會議錄音與歸檔');
      const year = await folder((meeting.date || meeting.created || '').slice(0, 4) + '年', root);
      const safeTitle = (meeting.title || meeting.tempTitle || '未命名會議').slice(0, 60).replace(/[\\/:*?"<>|]/g, '_');
      const folderName = (meeting.date || '').replaceAll('-', '') + '_' + safeTitle;
      const dest = meeting.driveFolderId || await folder(folderName, year, meeting.id);
      folderCache.set('mid:' + meeting.id, dest);

      const dirs = {};
      const sub = async name => (dirs[name] ??= await folder(name, dest));

      const remoteAssets = { ...(prevReceipt?.remote || {}) };
      const remoteSegs = { ...(prevReceipt?.remoteSegs || {}) };
      const segHashes = { ...(prevReceipt?.segHashes || {}) };

      // 1. 增量上傳附件與匯出檔（尊重影音備份開關）
      let idx = 0;
      for (const a of (meeting.assets || [])) {
        idx++;
        if (!a.output && opt.backupMedia === false && /^(audio|video)\//.test(a.type || '')) continue;
        if (remoteAssets[a.id]) continue;
        progress(`正在同步附件 ${idx}/${meeting.assets.length}：${a.name}`);
        const blob = await getFile(a.id);
        if (!blob) throw Error('找不到本機檔案：' + a.name);
        remoteAssets[a.id] = await upload(
          await sub(a.output ? '正式文件' : '原始素材'),
          a.name, blob, a.id, {},
          (p, n) => progress(`${a.name}（${Math.floor(p * 100 / Math.max(1, n))}%）`)
        );
      }

      // 2. 增量上傳變動段落
      const segDir = await sub('分段逐字稿');
      let segUploaded = 0;
      for (const s of segments) {
        const sig = `${s.hash}:${s.order}:${s.deleted ? 1 : 0}:${s.included ? 1 : 0}`;
        if (remoteSegs[s.id] && segHashes[s.id] === sig) continue;
        segUploaded++;
        progress(`正在同步第 ${segUploaded} 筆變動段落…`);
        const segKey = `${s.id}-${s.updatedAt}`;
        remoteSegs[s.id] = await upload(segDir, `seg_${s.id.slice(0, 8)}_${s.updatedAt}.json`, asJson(s), segKey);
        segHashes[s.id] = sig;
      }

      // 3. 彙整可讀純文字備份（不含私人備註）
      const activeSegs = segments.filter(s => !s.deleted).sort((a, b) => a.order - b.order);
      if (activeSegs.length) {
        const combined = activeSegs.map((s, i) => `[S${String(i + 1).padStart(2, '0')}] ${s.label || s.kind}\n${s.text}`).join('\n\n---\n\n');
        await upload(await sub('完整逐字稿'), `逐字稿彙整_${meeting.rev.slice(0, 6)}.txt`, asText(combined), meeting.rev + '-segtxt');
      }

      // 4. 備份各模式內文
      for (const [mode, body] of Object.entries(meeting.docs || {})) {
        if (!body) continue;
        await upload(
          await sub(mode === '工作追蹤表' ? '工作追蹤表' : '歷史版本'),
          `${mode}_${meeting.rev.slice(0, 6)}.txt`, asText(body), meeting.rev + '-' + mode
        );
      }

      // 5. 上傳 V4 Alpha2 同步清單（manifest，供電腦端同筆接續）
      const meetingForCloud = {
        ...meeting,
        driveFolderId: dest,
        memo: opt.backupMemo === false ? '' : (meeting.memo || '')
      };
      const manifest = {
        format: 'yl-v4-a2',
        meeting: meetingForCloud,
        segmentsIndex: segments.map(s => ({
          id: s.id,
          remoteId: remoteSegs[s.id],
          order: s.order,
          hash: s.hash,
          updatedAt: s.updatedAt,
          deleted: !!s.deleted,
          included: s.included !== false
        })),
        remote: remoteAssets,
        terms: opt.terms || ''
      };
      progress('正在核對同步版本清單…');
      const snapshot = await upload(
        await sub('歷史版本'),
        `同步清單_v${meeting.version || 1}_${meeting.rev.slice(0, 6)}.json`,
        asJson(manifest),
        meeting.rev,
        {
          ylType: 'meeting4_v2',
          ylMeeting: meeting.id,
          label: `${meeting.date || ''} ${meeting.title || meeting.tempTitle || '未命名會議'}`.trim().slice(0, 36)
        }
      );

      return {
        dest,
        account,
        rev: meeting.rev,
        version: meeting.version || 1,
        snapshot,
        remote: remoteAssets,
        remoteSegs,
        segHashes,
        syncedAt: Date.now()
      };
    } finally {
      busy = false;
    }
  }

  async function listRemoteMeetings() {
    const [v2List, v1List] = await Promise.all([
      list("appProperties has { key='ylType' and value='meeting4_v2' }"),
      list("appProperties has { key='ylType' and value='meeting4' }")
    ]);
    // 同一 meetingId 僅保留最新版本
    const byId = new Map();
    for (const item of [...v2List, ...v1List]) {
      const mid = item.appProperties?.ylMeeting || item.appProperties?.meeting || item.id;
      const existing = byId.get(mid);
      if (!existing || new Date(item.modifiedTime) > new Date(existing.modifiedTime)) {
        byId.set(mid, { ...item, meetingId: mid, isV2: item.appProperties?.ylType === 'meeting4_v2' });
      }
    }
    return [...byId.values()].sort((a, b) => new Date(b.modifiedTime) - new Date(a.modifiedTime));
  }

  async function download(id) {
    if (!/^[\w-]+$/.test(id)) throw Error('雲端檔案識別碼無效');
    return (await req(api + 'files/' + id + '?alt=media')).blob();
  }

  // 純函式：合併本機與遠端段落，不同段落自動合併，同段不同內容並列衝突供人工選擇（絕不靜默覆蓋）
  function mergeSegments(localSegs, remoteSegs) {
    const localMap = new Map(localSegs.map(s => [s.id, s]));
    const remoteMap = new Map(remoteSegs.map(s => [s.id, s]));
    const merged = [];
    let conflicts = 0;

    for (const [id, rSeg] of remoteMap.entries()) {
      const lSeg = localMap.get(id);
      if (!lSeg) {
        merged.push({ ...rSeg, syncState: 'synced', conflict: null });
      } else if (lSeg.hash === rSeg.hash && !!lSeg.deleted === !!rSeg.deleted) {
        merged.push({ ...lSeg, order: Math.min(lSeg.order, rSeg.order), syncState: 'synced', conflict: null });
      } else if (lSeg.syncState === 'synced') {
        // 本機未改動，直接採用雲端較新版
        merged.push({ ...rSeg, syncState: 'synced', conflict: null });
      } else {
        // 兩端皆改動同一段：保留本機版並附上遠端衝突版供選擇
        conflicts++;
        merged.push({
          ...lSeg,
          syncState: 'conflict',
          conflict: {
            remoteText: rSeg.text,
            remoteUpdatedAt: rSeg.updatedAt,
            remoteDeleted: !!rSeg.deleted
          }
        });
      }
    }
    for (const [id, lSeg] of localMap.entries()) {
      if (!remoteMap.has(id)) {
        merged.push(lSeg);
      }
    }
    merged.sort((a, b) => (a.order - b.order) || (a.createdAt - b.createdAt));
    return { merged, conflicts };
  }

  return {
    valid, load, login, logout,
    syncMeeting, listRemoteMeetings, download, mergeSegments,
    get account() { return account; },
    get busy() { return busy; }
  };
})();
