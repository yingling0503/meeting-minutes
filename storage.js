'use strict';
// IndexedDB v2 儲存層：分段獨立寫入、輸入草稿防呆、Alpha1 無損遷移與回復。
const Storage = (() => {
  const DB_NAME = 'yl.minutes.4';
  const DB_VERSION = 2;
  let db = null;

  const uid = () => (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);

  function textHash(str) {
    const norm = String(str || '').replace(/\s+/g, ' ').trim();
    let h = 2166136261;
    for (let i = 0; i < norm.length; i++) {
      h ^= norm.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0') + '-' + norm.length;
  }

  function localTz() {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const off = -new Date().getTimezoneOffset();
      const sign = off >= 0 ? '+' : '-';
      const abs = Math.abs(off);
      const hh = String(Math.floor(abs / 60)).padStart(2, '0');
      const mm = abs % 60 ? ':' + String(abs % 60).padStart(2, '0') : '';
      return tz ? `${tz} (UTC${sign}${hh}${mm})` : `UTC${sign}${hh}${mm}`;
    } catch {
      return 'UTC+08';
    }
  }

  function localToday() {
    const d = new Date(Date.now() - new Date().getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 10);
  }

  function localDateFromTs(ts) {
    if (!ts) return '';
    const d = new Date(Number(ts) - new Date().getTimezoneOffset() * 60000);
    return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : '';
  }

  function localTimeLabel() {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${localToday()} ${hh}:${mm}`;
  }

  function createMeeting(overrides = {}) {
    const now = Date.now();
    return {
      schemaVersion: 2,
      id: uid(),
      created: new Date(now).toISOString(),
      title: '',
      tempTitle: '會議 ' + localTimeLabel(),
      date: localToday(),
      timezone: localTz(),
      location: '',
      chair: '',
      attendees: '',
      recorder: '',
      memo: '', // 私人備註：嚴格隔離，不進入整理包或正式文件
      mode: '正式會議紀錄',
      outputLangs: ['zh'],
      outputLayout: 'interleaved', // interleaved（逐段對照）| sectioned（分區呈現）
      docs: {},
      langDocs: {}, // { [mode]: { zh: '...', en: '...', th: '...' } }
      assistantNotes: {}, // AI 校對提醒：留在介面，不進入正式文件
      versions: [],
      review: {},
      assets: [],
      bundleHistory: [], // 產出整理包的快照紀錄
      segmentCount: 0,
      segmentChars: 0,
      audioCount: 0,
      driveFolderId: '',
      version: 1,
      rev: uid(),
      updated: now,
      ...overrides
    };
  }

  async function open() {
    if (db) return db;
    db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        for (const s of ['meetings', 'files', 'config', 'receipts', 'chunks']) {
          if (!d.objectStoreNames.contains(s)) d.createObjectStore(s);
        }
        if (!d.objectStoreNames.contains('segments')) {
          const segStore = d.createObjectStore('segments', { keyPath: 'id' });
          segStore.createIndex('by_meeting', 'meetingId', { unique: false });
        }
        if (!d.objectStoreNames.contains('drafts')) {
          d.createObjectStore('drafts', { keyPath: 'meetingId' });
        }
        if (!d.objectStoreNames.contains('backups')) {
          d.createObjectStore('backups');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || Error('本機資料庫開啟失敗'));
    });
    return db;
  }

  function runTx(stores, mode, fn) {
    return new Promise((resolve, reject) => {
      if (!db) return reject(Error('本機資料庫未初始化，請勿關閉頁面'));
      const tr = db.transaction(stores, mode);
      let result;
      try {
        result = fn(tr);
      } catch (err) {
        try { tr.abort(); } catch {}
        return reject(err);
      }
      tr.oncomplete = () => resolve(result && 'result' in result ? result.result : result);
      tr.onabort = () => reject(tr.error || Error('本機寫入中斷，請檢查儲存空間'));
      tr.onerror = () => reject(tr.error || Error('本機寫入失敗'));
    });
  }

  const get = (store, key) => runTx(store, 'readonly', tr => tr.objectStore(store).get(key));
  const getAll = (store) => runTx(store, 'readonly', tr => tr.objectStore(store).getAll());
  const getAllKeys = (store) => runTx(store, 'readonly', tr => tr.objectStore(store).getAllKeys());
  const put = (store, key, val) => runTx(store, 'readwrite', tr =>
    key === undefined ? tr.objectStore(store).put(val) : tr.objectStore(store).put(val, key)
  );
  const del = (store, key) => runTx(store, 'readwrite', tr => tr.objectStore(store).delete(key));

  async function getSegments(meetingId, includeDeleted = false) {
    const list = await new Promise((resolve, reject) => {
      if (!db) return reject(Error('本機資料庫未初始化'));
      const tr = db.transaction('segments', 'readonly');
      const idx = tr.objectStore('segments').index('by_meeting');
      const req = idx.getAll(meetingId);
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    list.sort((a, b) => (a.order - b.order) || (a.createdAt - b.createdAt));
    return includeDeleted ? list : list.filter(s => !s.deleted);
  }

  // 原子寫入單段並清空輸入草稿、同步更新會議統計（不複製整份 docs/versions 以外的不必要資料）
  async function commitSegmentAtomic(meeting, segInput) {
    const now = Date.now();
    const seg = {
      id: segInput.id || uid(),
      meetingId: meeting.id,
      kind: segInput.kind || 'transcript', // transcript | note | legacy | audio_transcript
      label: segInput.label || '',
      sourceAssetId: segInput.sourceAssetId || '',
      chunkIndex: segInput.chunkIndex || 0,
      chunkTotal: segInput.chunkTotal || 0,
      order: segInput.order,
      rawText: segInput.rawText ?? segInput.text,
      text: segInput.text,
      hash: textHash(segInput.text),
      included: segInput.included !== false,
      deleted: false,
      syncState: 'pending',
      conflict: null,
      createdAt: segInput.createdAt || now,
      updatedAt: now
    };
    const nextMeeting = {
      ...meeting,
      schemaVersion: 2,
      segmentCount: (meeting.segmentCount || 0) + 1,
      segmentChars: (meeting.segmentChars || 0) + seg.text.length,
      version: (meeting.version || 1) + 1,
      rev: uid(),
      updated: now
    };
    await runTx(['segments', 'drafts', 'meetings', 'config'], 'readwrite', tr => {
      tr.objectStore('segments').put(seg);
      tr.objectStore('drafts').delete(meeting.id);
      tr.objectStore('meetings').put(nextMeeting, nextMeeting.id);
      tr.objectStore('config').put(nextMeeting.id, 'last');
    });
    return { seg, meeting: nextMeeting };
  }

  async function updateSegmentAtomic(meeting, seg, allActiveSegments) {
    const now = Date.now();
    const updatedSeg = { ...seg, hash: textHash(seg.text), syncState: 'pending', updatedAt: now };
    const active = allActiveSegments.map(s => s.id === updatedSeg.id ? updatedSeg : s).filter(s => !s.deleted);
    const nextMeeting = {
      ...meeting,
      segmentCount: active.length,
      segmentChars: active.reduce((sum, s) => sum + (s.text ? s.text.length : 0), 0),
      version: (meeting.version || 1) + 1,
      rev: uid(),
      updated: now
    };
    await runTx(['segments', 'meetings'], 'readwrite', tr => {
      tr.objectStore('segments').put(updatedSeg);
      tr.objectStore('meetings').put(nextMeeting, nextMeeting.id);
    });
    return { seg: updatedSeg, meeting: nextMeeting };
  }

  async function reorderSegmentsAtomic(meeting, orderedSegments) {
    const now = Date.now();
    const updated = orderedSegments.map((s, idx) => ({ ...s, order: idx, syncState: 'pending', updatedAt: now }));
    const active = updated.filter(s => !s.deleted);
    const nextMeeting = {
      ...meeting,
      segmentCount: active.length,
      segmentChars: active.reduce((sum, s) => sum + (s.text ? s.text.length : 0), 0),
      version: (meeting.version || 1) + 1,
      rev: uid(),
      updated: now
    };
    await runTx(['segments', 'meetings'], 'readwrite', tr => {
      const store = tr.objectStore('segments');
      for (const s of updated) store.put(s);
      tr.objectStore('meetings').put(nextMeeting, nextMeeting.id);
    });
    return { segments: updated, meeting: nextMeeting };
  }

  async function saveDraft(meetingId, text, kind = 'transcript') {
    if (!text) {
      await del('drafts', meetingId);
      return null;
    }
    const draft = { meetingId, text, kind, updatedAt: Date.now() };
    await put('drafts', undefined, draft);
    return draft;
  }

  const getDraft = (meetingId) => get('drafts', meetingId);

  async function saveMeeting(meeting) {
    const copy = { ...meeting, schemaVersion: 2 };
    await runTx(['meetings', 'config'], 'readwrite', tr => {
      tr.objectStore('meetings').put(copy, copy.id);
      tr.objectStore('config').put(copy.id, 'last');
    });
    return copy;
  }

  // Alpha1 (v1) -> Alpha2 (v2) 無損升級：先建立完整快照備份，再將舊 notes 整塊保留為「舊版逐字稿與筆記」
  async function migrateV1IfNeeded() {
    const allMeetings = await getAll('meetings');
    const legacyList = allMeetings.filter(x => x && (!x.schemaVersion || x.schemaVersion < 2));
    if (!legacyList.length) return { migrated: 0, backupKey: null };

    const backupKey = 'v1-snapshot-' + Date.now();
    const snapshot = {
      createdAt: new Date().toISOString(),
      count: legacyList.length,
      meetings: structuredClone(legacyList)
    };
    await put('backups', backupKey, snapshot);
    await put('config', 'latestV1Backup', backupKey);

    let migrated = 0;
    for (const old of legacyList) {
      const existingSegs = await getSegments(old.id, true);
      const segsToAdd = [];
      const legacyNotes = typeof old.notes === 'string' ? old.notes : '';
      const legacyTranscript = typeof old.transcript === 'string' ? old.transcript : '';

      if (legacyNotes.trim() && !existingSegs.some(s => s.kind === 'legacy')) {
        segsToAdd.push({
          id: uid(),
          meetingId: old.id,
          kind: 'legacy',
          label: '舊版逐字稿與筆記',
          order: existingSegs.length,
          rawText: legacyNotes,
          text: legacyNotes,
          hash: textHash(legacyNotes),
          included: true,
          deleted: false,
          syncState: 'pending',
          conflict: null,
          createdAt: old.updated || Date.now(),
          updatedAt: old.updated || Date.now()
        });
      }
      if (legacyTranscript.trim() && !existingSegs.some(s => s.kind === 'audio_transcript')) {
        segsToAdd.push({
          id: uid(),
          meetingId: old.id,
          kind: 'audio_transcript',
          label: '舊版轉錄文字',
          order: existingSegs.length + segsToAdd.length,
          rawText: legacyTranscript,
          text: legacyTranscript,
          hash: textHash(legacyTranscript),
          included: true,
          deleted: false,
          syncState: 'pending',
          conflict: null,
          createdAt: old.updated || Date.now(),
          updatedAt: old.updated || Date.now()
        });
      }

      const activeTotal = existingSegs.filter(s => !s.deleted).concat(segsToAdd);
      const audioCount = (old.assets || []).filter(a => !a.output && /^(audio|video)\//.test(a.type || '')).length;
      const upgraded = {
        ...createMeeting({ id: old.id }),
        ...old,
        schemaVersion: 2,
        tempTitle: old.title || ('舊版會議 ' + (old.date || localToday())),
        timezone: old.timezone || localTz(),
        assistantNotes: old.assistantNotes || {},
        bundleHistory: old.bundleHistory || [],
        segmentCount: activeTotal.length,
        segmentChars: activeTotal.reduce((sum, s) => sum + (s.text ? s.text.length : 0), 0),
        audioCount,
        driveFolderId: old.driveFolderId || '',
        version: old.version || 1,
        legacyNotesPreserved: !!legacyNotes.trim()
      };

      await runTx(['meetings', 'segments'], 'readwrite', tr => {
        for (const s of segsToAdd) tr.objectStore('segments').put(s);
        tr.objectStore('meetings').put(upgraded, upgraded.id);
      });
      migrated++;
    }
    return { migrated, backupKey };
  }

  async function restoreLatestV1Backup() {
    const key = await get('config', 'latestV1Backup');
    if (!key) throw Error('找不到舊版升級備份快照');
    const snap = await get('backups', key);
    if (!snap || !Array.isArray(snap.meetings)) throw Error('舊版備份快照資料損毀');
    for (const old of snap.meetings) {
      const segs = await getSegments(old.id, true);
      await runTx(['meetings', 'segments'], 'readwrite', tr => {
        for (const s of segs) {
          if (s.kind === 'legacy' || s.kind === 'audio_transcript') {
            tr.objectStore('segments').delete(s.id);
          }
        }
        tr.objectStore('meetings').put(old, old.id);
      });
    }
    return snap.meetings.length;
  }

  // 安全鎖：嚴格驗證會議是否已完整歸檔至 Google Drive（完全不刪未歸檔、未同步、有衝突或尚在草稿中的會議）
  function isSafelyArchived(meeting, receipt, segs = [], opts = {}) {
    if (!meeting || !receipt || !receipt.dest || !receipt.snapshot) return false;
    if (!meeting.rev || receipt.rev !== meeting.rev) return false;

    const assets = Array.isArray(meeting.assets) ? meeting.assets : [];
    const hasOutput = assets.some(a => a && a.output);
    const hasDoc = Object.values(meeting.docs || {}).some(v => String(v || '').trim());
    if (!hasOutput && !hasDoc) return false;

    const activeSegs = (segs || []).filter(s => s && !s.deleted);
    if (activeSegs.some(s => s.syncState === 'conflict')) return false;
    const remoteSegs = receipt.remoteSegs || {};
    for (const s of activeSegs) {
      if (!remoteSegs[s.id]) return false;
    }

    const remoteAssets = receipt.remote || {};
    const requireMedia = opts.backupMedia !== false;
    for (const a of assets) {
      if (!a || !a.id) continue;
      const isMedia = !a.output && /^(audio|video)\//.test(a.type || '');
      if (isMedia && !requireMedia) continue;
      if (!remoteAssets[a.id]) return false;
    }
    return true;
  }

  // 判斷啟動時是否應自動從本機清理該場已雲端歸檔會議（絕不動 Google Drive 雲端檔案）
  function shouldAutoPurge(meeting, receipt, segs = [], policy = 'on_restart', opts = {}, todayStr = localToday()) {
    if (policy === 'manual') return false;
    if (!isSafelyArchived(meeting, receipt, segs, opts)) return false;
    if (policy === 'on_restart') return true;
    if (policy === 'next_day') {
      const syncedDay = localDateFromTs(receipt.syncedAt || meeting.updated);
      return !!syncedDay && syncedDay < todayStr;
    }
    return false;
  }

  // 徹底清空單場會議之本機儲存（含會議主檔、所有分段、所有錄音與匯出檔案、草稿與收據），不影響 Google Drive 雲端
  async function deleteMeetingLocal(meetingId) {
    const meeting = await get('meetings', meetingId);
    const segs = await getSegments(meetingId, true);
    const assets = Array.isArray(meeting?.assets) ? meeting.assets : [];
    const freedBytes = assets.reduce((sum, a) => sum + (Number(a?.size) || 0), 0);

    await runTx(['meetings', 'segments', 'files', 'drafts', 'receipts'], 'readwrite', tr => {
      tr.objectStore('meetings').delete(meetingId);
      tr.objectStore('drafts').delete(meetingId);
      tr.objectStore('receipts').delete(meetingId);
      const segStore = tr.objectStore('segments');
      for (const s of segs) segStore.delete(s.id);
      const fileStore = tr.objectStore('files');
      for (const a of assets) {
        if (a?.id) fileStore.delete(a.id);
      }
    });

    return { deleted: true, freedBytes, segCount: segs.length, assetCount: assets.length };
  }

  return {
    open, uid, textHash, localTz, localToday, localDateFromTs, localTimeLabel, createMeeting,
    get, getAll, getAllKeys, put, del, runTx,
    getSegments, commitSegmentAtomic, updateSegmentAtomic, reorderSegmentsAtomic,
    saveDraft, getDraft, saveMeeting,
    isSafelyArchived, shouldAutoPurge, deleteMeetingLocal,
    migrateV1IfNeeded, restoreLatestV1Backup,
    get rawDb() { return db; }
  };
})();
