'use strict';
// YL 專業會議紀錄 V4 Alpha2 主控制器
// 純前端 PWA：IndexedDB v2 極速分段收件 ＋ 一鍵直連 Gemini API 全自動詳盡整理 ＋ 自動產出 Word／PDF 並歸檔 Google Drive
const $ = id => document.getElementById(id);
const MODES = PromptEngine.MODES;
const META_KEYS = ['title', 'date', 'timezone', 'location', 'chair', 'attendees', 'recorder', 'memo'];

const esc = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = name => `<i data-i="${name}"></i>`;
const renderIcons = () => document.querySelectorAll('[data-i]').forEach(e => { e.outerHTML = art[e.dataset.i] || ''; });
const fmtSize = n => n < 1048576 ? Math.ceil(n / 1024) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const fmtDur = sec => {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (!s) return '';
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return hh > 0
    ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}（${s} 秒）`
    : `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}（${s} 秒）`;
};
const fmtTime = ts => ts ? new Date(ts).toLocaleString('zh-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '';

function on(id, fn) {
  const el = $(id);
  if (!el) return;
  el.onclick = async e => { try { await fn(e); } catch (err) { fail(err); } };
}

let toastTimer = null;
function say(msg, duration = 4500) {
  clearTimeout(toastTimer);
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  toastTimer = setTimeout(() => { el.hidden = true; }, duration);
}
function fail(err) {
  console.error(err);
  say(err?.message || String(err), 6500);
}
function modal(title, html) {
  $('modalTitle').textContent = title;
  $('inside').innerHTML = html;
  $('modal').showModal();
  renderIcons();
}
const closeModal = () => $('modal').close();
on('close', closeModal);

// 核心狀態
let m = Storage.createMeeting();
let segments = [];
let opt = {
  geminiKey: '',
  geminiModel: GeminiEngine.DEFAULT_MODEL,
  transcribeModel: GeminiEngine.DEFAULT_TRANSCRIBE_MODEL,
  root: 'AI會議錄音與歸檔',
  client: '',
  terms: '',
  auto: true,
  autoArchive: true,
  backupMedia: true,
  backupMemo: true
};
let currentPage = 'home';
let segKind = 'transcript';
let storageOK = false;
let savingSeg = false;
let busyIO = false;
let backupRunning = false;
let backupTimer = null;
let draftTimer = null;
let saveChain = Promise.resolve();
let showDeletedSegs = false;
let expandedSegIds = new Set();
let editingSegId = null;
let mediaUrls = [];
let mediaUrlByAssetId = new Map();
let mediaRenderId = 0;

// 背景全自動整理與錄音轉錄狀態（依 meetingId 隔離，支援送出 A 立刻開 B）
let activeAutoJob = null; // { meetingId, controller, startedAt, timer }
let activeTranscribeJob = null; // { meetingId, assetId, controller, startedAt, timer }
let activeLangTab = 'combined'; // combined | zh | en | th
let langSyncBaseline = {}; // { [mode]: { zh, en, th } }
let langSyncTimer = null;
let langSyncing = false;

const activeSegments = () => segments.filter(s => !s.deleted).sort((a, b) => (a.order - b.order) || (a.createdAt - b.createdAt));
const includedSegments = () => activeSegments().filter(s => s.included !== false && String(s.text || '').trim());
const currentBody = () => m.docs[m.mode] || '';
const displayTitle = x => (x?.title || '').trim() || x?.tempTitle || '未命名會議';

// ===== 初始化與舊版設定／資料無損接手 =====
async function init() {
  await Storage.open();
  const mig = await Storage.migrateV1IfNeeded();

  let legacyOpt = {};
  try { legacyOpt = JSON.parse(localStorage.getItem('enterprise_meeting_v2_settings') || '{}'); } catch {}
  const savedOpt = await Storage.get('config', 'options');
  opt = {
    ...opt,
    geminiKey: legacyOpt.geminiApiKey || legacyOpt.apiKey || '',
    geminiModel: legacyOpt.geminiModel || opt.geminiModel,
    client: legacyOpt.googleClientId || '',
    root: legacyOpt.driveRootFolderName || opt.root,
    discoveredModels: [],
    ...(savedOpt || {})
  };
  // 自動將舊版已停用模型（2.x）或先前誤選的實驗代號模型更新為穩定標準模型
  let upgradedModels = false;
  if (!opt.geminiModel || GeminiEngine.DEPRECATED_MODELS.has(opt.geminiModel) || /argon/i.test(opt.geminiModel)) {
    const picked = (opt.discoveredModels || []).length
      ? GeminiEngine.pickBestModel(opt.discoveredModels, 'minutes')
      : '';
    opt.geminiModel = picked || GeminiEngine.DEFAULT_MODEL;
    upgradedModels = true;
  }
  if (!opt.transcribeModel || GeminiEngine.DEPRECATED_MODELS.has(opt.transcribeModel) || /argon/i.test(opt.transcribeModel)) {
    const picked = (opt.discoveredModels || []).length
      ? GeminiEngine.pickBestModel(opt.discoveredModels, 'transcribe')
      : '';
    opt.transcribeModel = picked || GeminiEngine.DEFAULT_TRANSCRIBE_MODEL;
    upgradedModels = true;
  }
  if (upgradedModels) await Storage.put('config', 'options', opt).catch(() => {});

  const lastId = await Storage.get('config', 'last');
  const existing = lastId ? await Storage.get('meetings', lastId) : null;
  if (existing) {
    m = existing;
  } else {
    const allM = await Storage.getAll('meetings');
    if (allM.length) {
      allM.sort((a, b) => (b.updated || 0) - (a.updated || 0));
      m = allM[0];
    } else {
      await Storage.saveMeeting(m);
    }
  }
  storageOK = true;
  $('local').textContent = '已存本機';

  await loadCurrentMeetingData();
  await recoverRecordingChunks();
  await renderHome();
  page('home');

  if (mig.migrated > 0) {
    say(`已自動完成 ${mig.migrated} 場舊版會議無損升級（已保留升級前快照）`, 6000);
  }

  if (location.protocol === 'https:' || location.hostname === 'localhost') {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }
}

async function loadCurrentMeetingData() {
  segments = await Storage.getSegments(m.id, true);
  expandedSegIds.clear();
  editingSegId = null;

  const draft = await Storage.getDraft(m.id);
  $('segInput').value = draft?.text || '';
  setSegKind(draft?.kind || 'transcript');
  $('draftStatus').textContent = draft?.text ? '已復原未提交草稿' : '輸入自動暫存';

  META_KEYS.forEach(k => { if ($(k)) $(k).value = m[k] || ''; });
  $('revisionNote').value = '';
  $('find').value = '';
  $('segFeedback').hidden = true;
  $('autoResultBanner').hidden = true;
  $('generated').replaceChildren();

  updateMeetingHeader();
  renderSegments();
  renderModes();
  renderAutoSummary();
  renderAiNotes();
  await renderMedia();
  await refreshCloudStatus();
}

function saveMeta(bumpRev = true, clearReview = false) {
  if (bumpRev) {
    m.rev = Storage.uid();
    m.version = (m.version || 1) + 1;
    m.updated = Date.now();
    if (clearReview) {
      m.review = {};
      $('generated').replaceChildren();
      $('manual').querySelectorAll('input').forEach(x => { x.checked = false; });
    }
  }
  const snap = {
    ...m,
    docs: { ...m.docs },
    langDocs: structuredClone(m.langDocs || {}),
    review: { ...m.review },
    assistantNotes: { ...(m.assistantNotes || {}) }
  };
  $('local').textContent = '儲存中';
  saveChain = saveChain.catch(() => {}).then(async () => {
    await Storage.saveMeeting(snap);
    storageOK = true;
    if (snap.rev === m.rev) {
      $('local').textContent = '已存本機';
      await refreshCloudStatus();
    }
  }).catch(e => {
    storageOK = false;
    $('local').textContent = '儲存失敗';
    say('本機寫入失敗，請檢查空間，暫勿關閉頁面');
    console.error(e);
  });
  if (bumpRev) scheduleSync();
  return saveChain;
}

function scheduleSync() {
  clearTimeout(backupTimer);
  if (opt.auto && Drive.valid()) {
    backupTimer = setTimeout(() => syncAll(false).catch(fail), 4500);
  }
}

// ===== 頁面導覽與跨會議快速切換 =====
async function flushDraftNow() {
  clearTimeout(draftTimer);
  const txt = $('segInput')?.value || '';
  await Storage.saveDraft(m.id, txt, segKind).catch(console.error);
}

function page(id) {
  if (currentPage === 'source' && id !== 'source') flushDraftNow();
  currentPage = id;
  document.querySelectorAll('main > section').forEach(s => { s.hidden = s.id !== id; });
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('active', b.dataset.page === id));

  if (id === 'home') renderHome().catch(fail);
  if (id === 'source') { updateMeetingHeader(); renderSegments(); }
  if (id === 'compose') {
    renderModes();
    renderAutoSummary();
    runChecks();
    runSearch();
    renderAiNotes();
  }
  if (id === 'output') renderPreview();
  window.scrollTo(0, 0);
}
document.querySelectorAll('nav button').forEach(b => { b.onclick = () => page(b.dataset.page); });
on('preview', () => page('output'));
on('back', () => page('compose'));

async function switchToMeeting(target, destPage = 'source') {
  if (isRecording()) throw Error('請先結束錄音再切換會議');
  await flushDraftNow();
  await saveChain;
  m = target;
  await Storage.put('config', 'last', m.id);
  await loadCurrentMeetingData();
  page(destPage);
}

async function createAndOpenNewMeeting() {
  const next = Storage.createMeeting({ recorder: m.recorder || '' });
  await Storage.saveMeeting(next);
  await switchToMeeting(next, 'source');
  $('segInput').focus();
  say('已建立新會議，可直接貼上逐字稿');
}

on('homeNewBtn', createAndOpenNewMeeting);
on('quickNewMeeting', createAndOpenNewMeeting);
on('homeResumeBtn', () => page('source'));

// ===== 1. 會議首頁 =====
async function computeMeetingProgress(x, receipt) {
  const hasOutput = (x.assets || []).some(a => a.output);
  const hasDoc = Object.values(x.docs || {}).some(v => String(v || '').trim());
  const synced = receipt && receipt.rev === x.rev && (!Drive.valid() || receipt.account === Drive.account);
  const segs = await Storage.getSegments(x.id, false);
  const hasConflict = segs.some(s => s.syncState === 'conflict');
  const isRunningHere = activeAutoJob && activeAutoJob.meetingId === x.id;

  let syncBadge = { text: '本機已存，雲端待同步', cls: 'neutral' };
  if (hasConflict) syncBadge = { text: '需處理（版本衝突）', cls: 'danger-pill' };
  else if (synced) syncBadge = { text: '雲端已歸檔', cls: 'ok' };

  let stageBadge = { text: '草稿收件中', cls: 'neutral' };
  if (isRunningHere) stageBadge = { text: 'AI 整理中…', cls: 'warn-pill' };
  else if (hasOutput && synced) stageBadge = { text: '已歸檔', cls: 'ok' };
  else if (hasDoc) stageBadge = { text: '待校對', cls: 'warn-pill' };

  return { segCount: segs.length, segChars: segs.reduce((s, i) => s + (i.text?.length || 0), 0), syncBadge, stageBadge };
}

async function renderHome() {
  const allMeetings = (await Storage.getAll('meetings')).sort((a, b) => (b.updated || 0) - (a.updated || 0));
  const q = ($('homeFilter')?.value || '').trim().toLowerCase();
  $('homeCount').textContent = `共 ${allMeetings.length} 場會議`;
  $('homeResumeMeta').textContent = `上次草稿：${displayTitle(m)}（${activeSegments().length} 段 · 更新於 ${fmtTime(m.updated)}）`;

  const host = $('homeList');
  host.replaceChildren();
  let shown = 0;

  for (const x of allMeetings) {
    const searchable = [x.title, x.tempTitle, x.date, x.attendees, x.location].join(' ').toLowerCase();
    if (q && !searchable.includes(q)) continue;
    shown++;
    const receipt = await Storage.get('receipts', x.id);
    const info = await computeMeetingProgress(x, receipt);
    const audioCnt = (x.assets || []).filter(a => !a.output && /^(audio|video)\//.test(a.type || '')).length;
    const isCurrent = x.id === m.id;

    const card = document.createElement('div');
    card.className = 'meeting-card' + (isCurrent ? ' current' : '');
    card.innerHTML =
      `<div class="meeting-card-main">
        <div class="meeting-card-title">${esc(displayTitle(x))}${isCurrent ? '<span class="badge ok">目前開啟</span>' : ''}</div>
        <div class="meeting-card-meta">
          <span>${esc(x.date || '')}${x.timezone ? ' · ' + esc(x.timezone.split(' ')[0]) : ''}</span>
          <span>${info.segCount} 段文字（${info.segChars.toLocaleString()} 字）</span>
          ${audioCnt ? `<span>${audioCnt} 份錄音</span>` : ''}
          <span>更新 ${esc(fmtTime(x.updated))}</span>
        </div>
        <div class="meeting-card-badges">
          <span class="badge ${info.stageBadge.cls}">${esc(info.stageBadge.text)}</span>
          <span class="badge ${info.syncBadge.cls}">${esc(info.syncBadge.text)}</span>
        </div>
      </div>
      <div class="buttons">
        <button class="${isCurrent ? 'secondary' : 'primary'} sm">${isCurrent ? '繼續編輯' : '開啟'}</button>
      </div>`;
    card.querySelector('button').onclick = () => switchToMeeting(x, 'source').catch(fail);
    host.append(card);
  }

  if (!shown) {
    host.innerHTML = '<p class="hint">尚無符合條件的會議。點擊上方「新增會議」立即開始。</p>';
  }
}
$('homeFilter').oninput = () => renderHome().catch(fail);

// ===== 2. 極速分段收件 =====
function setSegKind(kind) {
  segKind = kind === 'note' ? 'note' : 'transcript';
  document.querySelectorAll('.kind-pill').forEach(b => b.classList.toggle('selected', b.dataset.kind === segKind));
}
document.querySelectorAll('.kind-pill').forEach(b => {
  b.onclick = () => { setSegKind(b.dataset.kind); scheduleDraftSave(); };
});

function scheduleDraftSave() {
  clearTimeout(draftTimer);
  const txt = $('segInput').value;
  $('draftStatus').textContent = txt ? '暫存草稿中…' : '輸入自動暫存';
  draftTimer = setTimeout(async () => {
    try {
      await Storage.saveDraft(m.id, $('segInput').value, segKind);
      $('draftStatus').textContent = $('segInput').value ? '草稿已存本機' : '輸入自動暫存';
    } catch {
      $('draftStatus').textContent = '草稿暫存失敗';
    }
  }, 150);
}
$('segInput').addEventListener('input', scheduleDraftSave);
$('segInput').addEventListener('blur', () => flushDraftNow());

function updateMeetingHeader() {
  const act = activeSegments();
  const totalChars = act.reduce((s, i) => s + (i.text?.length || 0), 0);
  $('activeMeetingName').textContent = displayTitle(m);
  $('activeMeetingStats').textContent = `${act.length} 段 · ${totalChars.toLocaleString()} 字`;
  $('segSummary').textContent = act.length
    ? `共 ${act.length} 段（已納入 ${includedSegments().length} 段 · ${totalChars.toLocaleString()} 字）`
    : '尚無段落';
}

async function addSegmentFromInput({ autoFromFinish = false } = {}) {
  if (savingSeg) return false;
  const trimmed = $('segInput').value.trim();
  if (!trimmed) {
    if (!autoFromFinish) say('輸入區為空白，無法加入空白段落');
    return false;
  }

  const hash = Storage.textHash(trimmed);
  const act = activeSegments();
  const dupIdx = act.findIndex(s => s.hash === hash);
  if (dupIdx !== -1) {
    const keepIt = confirm(`這段文字與第 ${dupIdx + 1} 段（[S${String(dupIdx + 1).padStart(2, '0')}]）內容完全相同，仍要保留為新段落嗎？`);
    if (!keepIt) return false;
  }

  savingSeg = true;
  const t0 = performance.now();
  try {
    clearTimeout(draftTimer);
    const nextOrder = segments.length ? Math.max(...segments.map(s => s.order)) + 1 : 0;
    const { seg, meeting: nextM } = await Storage.commitSegmentAtomic(m, {
      kind: segKind,
      order: nextOrder,
      rawText: trimmed,
      text: trimmed
    });
    m = nextM;
    segments.push(seg);
    storageOK = true;

    $('segInput').value = '';
    $('draftStatus').textContent = '輸入自動暫存';
    if (!autoFromFinish) $('segInput').focus();

    const actAfter = activeSegments();
    const totalChars = actAfter.reduce((s, i) => s + (i.text?.length || 0), 0);
    const syncHint = Drive.valid() ? '雲端待同步' : '本機已存';
    const ms = Math.round(performance.now() - t0);
    $('segFeedback').textContent = `已存第 ${actAfter.length} 段，共 ${totalChars.toLocaleString()} 字｜手機已存（${ms}ms），${syncHint}`;
    $('segFeedback').hidden = false;
    $('local').textContent = '已存本機';

    updateMeetingHeader();
    renderSegments();
    scheduleSync();
    return true;
  } catch (err) {
    storageOK = false;
    $('local').textContent = '儲存失敗';
    $('segFeedback').textContent = '本機寫入失敗！文字已保留在輸入區，請先複製備份。';
    $('segFeedback').hidden = false;
    throw err;
  } finally {
    savingSeg = false;
  }
}

// 車上單手一鍵流程：
// 1. 若輸入區有字先存成末段
// 2. 若有未轉錄完的錄音檔 → 自動逐段呼叫 Gemini 2.5 Flash 轉錄並即時存本機 → 全部轉完後自動接續 Gemini 2.5 Pro 整理並歸檔 Drive
// 3. 若皆為純文字或錄音皆已轉完 → 直接呼叫 Gemini 2.5 Pro 整理並歸檔 Drive
async function finishAndRunAuto() {
  if ($('segInput').value.trim()) {
    const added = await addSegmentFromInput({ autoFromFinish: true });
    if (!added && $('segInput').value.trim()) return;
  }
  const pendingAudios = getPendingAudioAssets();
  if (pendingAudios.length) {
    await transcribeMultipleAssets(pendingAudios, { autoOrganizeAfter: true });
    return;
  }
  const inc = includedSegments();
  if (!inc.length) {
    say('尚無會議素材，請先貼上逐字稿或上傳錄音檔 (MP3)');
    $('segInput').focus();
    return;
  }
  page('compose');
  await runAutoOrganize();
}

on('saveSegBtn', () => addSegmentFromInput());
on('saveSegInline', () => addSegmentFromInput());
on('finishAutoBtn', finishAndRunAuto);
on('finishAutoInline', finishAndRunAuto);

function renderSegments() {
  const act = activeSegments();
  const deleted = segments.filter(s => s.deleted);
  const host = $('segmentList');
  const delHost = $('deletedSegmentList');
  host.replaceChildren();
  delHost.replaceChildren();

  $('toggleDeletedBtn').hidden = !deleted.length;
  $('toggleDeletedBtn').textContent = showDeletedSegs ? `隱藏已刪除（${deleted.length}）` : `已刪除可復原（${deleted.length}）`;

  const conflicts = act.filter(s => s.syncState === 'conflict' && s.conflict);
  $('conflictBanner').hidden = !conflicts.length;
  if (conflicts.length) {
    $('conflictBanner').textContent = `偵測到 ${conflicts.length} 個段落有跨裝置版本衝突，請在下方選擇保留版本（不會靜默覆蓋）。`;
  }

  if (!act.length) {
    host.innerHTML = '<p class="hint">尚未加入任何段落。在上方貼上文字後點「儲存並貼下一段」，或點「匯入 TXT 文字檔」。</p>';
  }

  act.forEach((s, idx) => {
    const code = 'S' + String(idx + 1).padStart(2, '0');
    const kindName = s.label || PromptEngine.KIND_LABELS[s.kind] || '會議素材';
    const isExpanded = expandedSegIds.has(s.id);
    const isEditing = editingSegId === s.id;
    const isModified = s.rawText && s.rawText !== s.text;

    const card = document.createElement('div');
    card.className = 'seg-item' + (s.included === false ? ' excluded' : '') + (s.conflict ? ' has-conflict' : '');
    card.dataset.segId = s.id;

    card.innerHTML =
      `<div class="seg-head">
        <div class="row-compact">
          <span class="seg-id">${code}</span>
          <span class="badge neutral">${esc(kindName)}</span>
          <small>${s.text.length.toLocaleString()} 字 · ${esc(fmtTime(s.updatedAt))}</small>
          ${isModified ? '<span class="badge warn-pill">已編修（留有初稿）</span>' : ''}
        </div>
        <label class="check" style="margin:0"><input type="checkbox" class="seg-inc" ${s.included !== false ? 'checked' : ''}><span>納入</span></label>
      </div>`;

    if (isEditing) {
      const ta = document.createElement('textarea');
      ta.rows = 6;
      ta.value = s.text;
      card.append(ta);
      const bar = document.createElement('div');
      bar.className = 'seg-actions';
      bar.innerHTML =
        `<button class="primary sm save-edit">儲存修改</button>
         <button class="sm cancel-edit">取消</button>
         ${isModified ? '<button class="sm restore-raw">還原初稿</button>' : ''}`;
      bar.querySelector('.save-edit').onclick = async () => {
        const nextTxt = ta.value.trim();
        if (!nextTxt) return say('段落不可為空，若不要此段請按刪除');
        const res = await Storage.updateSegmentAtomic(m, { ...s, text: nextTxt }, segments);
        m = res.meeting;
        segments = segments.map(x => x.id === s.id ? res.seg : x);
        editingSegId = null;
        updateMeetingHeader();
        renderSegments();
        scheduleSync();
        say(`已更新 ${code}（初稿已保留）`);
      };
      bar.querySelector('.cancel-edit').onclick = () => { editingSegId = null; renderSegments(); };
      const restoreBtn = bar.querySelector('.restore-raw');
      if (restoreBtn) {
        restoreBtn.onclick = () => { ta.value = s.rawText; say('已載入初稿內容，點「儲存修改」套用'); };
      }
      card.append(bar);
    } else {
      const prev = document.createElement('div');
      prev.className = 'seg-preview' + (isExpanded ? '' : ' clamped');
      prev.textContent = s.text;
      prev.onclick = () => {
        if (isExpanded) expandedSegIds.delete(s.id); else expandedSegIds.add(s.id);
        renderSegments();
      };
      card.append(prev);

      if (s.conflict) {
        const cbox = document.createElement('div');
        cbox.className = 'conflict-box';
        cbox.innerHTML =
          `<strong>跨裝置同段衝突（請選擇處理方式）</strong>
           <div class="conflict-grid">
             <div><small>本機版本（${esc(fmtTime(s.updatedAt))}）</small><div class="conflict-col">${esc(s.text)}</div></div>
             <div><small>雲端版本（${esc(fmtTime(s.conflict.remoteUpdatedAt))}）</small><div class="conflict-col">${esc(s.conflict.remoteText)}</div></div>
           </div>
           <div class="seg-actions">
             <button class="primary sm keep-local">保留本機版</button>
             <button class="secondary sm use-remote">採用雲端版</button>
             <button class="sm keep-both">兩版皆保留（另增一段）</button>
           </div>`;
        cbox.querySelector('.keep-local').onclick = async () => {
          const res = await Storage.updateSegmentAtomic(m, { ...s, conflict: null, syncState: 'pending' }, segments);
          m = res.meeting; segments = segments.map(x => x.id === s.id ? res.seg : x);
          renderSegments(); scheduleSync(); say(`${code} 已保留本機版`);
        };
        cbox.querySelector('.use-remote').onclick = async () => {
          const res = await Storage.updateSegmentAtomic(m, { ...s, text: s.conflict.remoteText, conflict: null, syncState: 'synced' }, segments);
          m = res.meeting; segments = segments.map(x => x.id === s.id ? res.seg : x);
          updateMeetingHeader(); renderSegments(); say(`${code} 已採用雲端版`);
        };
        cbox.querySelector('.keep-both').onclick = async () => {
          const remoteCopyText = s.conflict.remoteText;
          const res1 = await Storage.updateSegmentAtomic(m, { ...s, conflict: null, syncState: 'pending' }, segments);
          m = res1.meeting; segments = segments.map(x => x.id === s.id ? res1.seg : x);
          const res2 = await Storage.commitSegmentAtomic(m, {
            kind: s.kind, label: (s.label || '') + '（雲端衝突保留版）',
            order: s.order + 0.5, rawText: remoteCopyText, text: remoteCopyText
          });
          m = res2.meeting; segments.push(res2.seg);
          const re = await Storage.reorderSegmentsAtomic(m, segments.sort((a, b) => a.order - b.order));
          m = re.meeting; segments = re.segments;
          updateMeetingHeader(); renderSegments(); scheduleSync(); say('已同時保留本機版與雲端版');
        };
        card.append(cbox);
      }

      const bar = document.createElement('div');
      bar.className = 'seg-actions';
      bar.innerHTML =
        `<button class="sm toggle-exp">${isExpanded ? '收合' : '展開全文'}</button>
         <button class="sm edit-seg">編輯</button>
         ${isModified ? '<button class="sm view-raw">看初稿</button>' : ''}
         <button class="sm move-up" ${idx === 0 ? 'disabled' : ''}>上移</button>
         <button class="sm move-down" ${idx === act.length - 1 ? 'disabled' : ''}>下移</button>
         <button class="sm danger del-seg">刪除</button>`;

      bar.querySelector('.toggle-exp').onclick = () => {
        if (isExpanded) expandedSegIds.delete(s.id); else expandedSegIds.add(s.id);
        renderSegments();
      };
      bar.querySelector('.edit-seg').onclick = () => { editingSegId = s.id; renderSegments(); };
      const rawBtn = bar.querySelector('.view-raw');
      if (rawBtn) rawBtn.onclick = () => modal(`${code} 原始初稿`, `<pre>${esc(s.rawText)}</pre>`);
      bar.querySelector('.move-up').onclick = () => moveSegment(idx, -1).catch(fail);
      bar.querySelector('.move-down').onclick = () => moveSegment(idx, 1).catch(fail);
      bar.querySelector('.del-seg').onclick = () => softDeleteSegment(s).catch(fail);
      card.append(bar);
    }

    card.querySelector('.seg-inc').onchange = async e => {
      const res = await Storage.updateSegmentAtomic(m, { ...s, included: e.target.checked }, segments);
      m = res.meeting;
      segments = segments.map(x => x.id === s.id ? res.seg : x);
      updateMeetingHeader();
      renderSegments();
      scheduleSync();
    };
    host.append(card);
  });

  delHost.hidden = !showDeletedSegs || !deleted.length;
  if (!delHost.hidden) {
    for (const ds of deleted) {
      const row = document.createElement('div');
      row.className = 'entry';
      row.innerHTML = `<div><strong>已刪除段落</strong>（${ds.text.length} 字）<br><small>${esc(ds.text.slice(0, 70))}</small></div><button class="secondary sm">復原</button>`;
      row.querySelector('button').onclick = async () => {
        const res = await Storage.updateSegmentAtomic(m, { ...ds, deleted: false }, segments);
        m = res.meeting;
        segments = segments.map(x => x.id === ds.id ? res.seg : x);
        updateMeetingHeader();
        renderSegments();
        scheduleSync();
        say('已復原段落');
      };
      delHost.append(row);
    }
  }
}

on('toggleDeletedBtn', () => { showDeletedSegs = !showDeletedSegs; renderSegments(); });

async function moveSegment(activeIdx, delta) {
  const act = activeSegments();
  const targetIdx = activeIdx + delta;
  if (targetIdx < 0 || targetIdx >= act.length) return;
  [act[activeIdx], act[targetIdx]] = [act[targetIdx], act[activeIdx]];
  const deleted = segments.filter(s => s.deleted);
  const re = await Storage.reorderSegmentsAtomic(m, [...act, ...deleted]);
  m = re.meeting;
  segments = re.segments;
  renderSegments();
  scheduleSync();
}

async function softDeleteSegment(seg) {
  const res = await Storage.updateSegmentAtomic(m, { ...seg, deleted: true }, segments);
  m = res.meeting;
  segments = segments.map(x => x.id === seg.id ? res.seg : x);
  updateMeetingHeader();
  renderSegments();
  scheduleSync();
  say('已移至「已刪除可復原」，隨時可還原');
}

for (const k of META_KEYS) {
  const el = $(k);
  if (!el) continue;
  el.oninput = () => {
    m[k] = el.value;
    if (k === 'title') updateMeetingHeader();
    saveMeta(true, false);
  };
}

// ===== 2.5 大錄音檔記憶體安全切割與自動逐段轉錄（支援斷線續轉＋串接會議紀錄） =====
function isAudioAsset(a) {
  if (!a || a.output) return false;
  return /^(audio\/)/.test(a.type || '') || /\.(mp3|wav|m4a|aac|ogg|flac|webm)$/i.test(a.name || '');
}

function getCompletedChunkMap(asset) {
  const saved = asset?.transcription?.completedChunks || {};
  const validSegIds = new Set(activeSegments().map(s => s.id));
  const clean = {};
  for (const [k, segId] of Object.entries(saved)) {
    if (validSegIds.has(segId)) clean[k] = segId;
  }
  return clean;
}

function getPendingAudioAssets() {
  return (m.assets || []).filter(a => {
    if (!isAudioAsset(a)) return false;
    const total = a.transcription?.totalChunks || 0;
    const done = Object.keys(getCompletedChunkMap(a)).length;
    return !(total > 0 && done >= total && a.transcription?.status === 'done');
  });
}

function renderAudioAutoPanel() {
  const audios = (m.assets || []).filter(isAudioAsset);
  const panel = $('audioAutoPanel');
  const listEl = $('audioAutoList');
  if (!panel || !listEl) return;

  panel.hidden = !audios.length;
  listEl.replaceChildren();
  if (!audios.length) return;

  const isBusy = !!activeTranscribeJob;
  for (const a of audios) {
    const completedMap = getCompletedChunkMap(a);
    const doneCount = Object.keys(completedMap).length;
    const estChunks = a.transcription?.totalChunks || Math.max(1, Math.ceil(a.size / AudioSplitter.DEFAULT_TARGET_BYTES));
    const isDone = a.transcription?.totalChunks > 0 && doneCount >= a.transcription.totalChunks && a.transcription?.status === 'done';
    const isPartial = !isDone && doneCount > 0;
    const remain = Math.max(1, estChunks - doneCount);

    const statusBadge = isDone
      ? `<span class="badge ok">✓ 已全部轉完（${doneCount}/${a.transcription.totalChunks} 段）</span>`
      : isPartial
        ? `<span class="badge warn-pill">已完成 ${doneCount}/${estChunks} 段（可從第 ${doneCount + 1} 段續轉）</span>`
        : `<span class="badge neutral">待轉錄（預估自動切 ${estChunks} 段，每段 ≤ 6.5 MB）</span>`;

    const primaryLabel = isDone
      ? '重新整理詳盡會議紀錄'
      : isPartial
        ? `繼續轉錄剩餘 ${remain} 段並整理會議紀錄`
        : '一鍵自動轉逐字稿（並接續整理會議紀錄）';

    const item = document.createElement('div');
    item.className = 'audio-job-item';
    const durText = a.durationSec ? `時長：${fmtDur(a.durationSec)} · ` : '';
    const mimeText = AudioSplitter.normalizeAudioMime(a, a.name);
    item.innerHTML =
      `<div class="audio-job-head">
         <strong>${esc(a.name)}</strong>
         ${statusBadge}
       </div>
       <div class="audio-job-meta">${esc(durText)}大小：${esc(fmtSize(a.size))} · 格式：${esc(mimeText)} · 轉錄：${esc(opt.transcribeModel || GeminiEngine.DEFAULT_TRANSCRIBE_MODEL)} → 整理：${esc(opt.geminiModel || GeminiEngine.DEFAULT_MODEL)}</div>
       <div class="audio-player-slot"></div>
       <div class="buttons">
         <button type="button" class="primary sm run-full" ${isBusy ? 'disabled' : ''}>${icon('Sparkles')}${isBusy ? '轉錄進行中…' : esc(primaryLabel)}</button>
         ${!isDone ? `<button type="button" class="secondary sm run-only" ${isBusy ? 'disabled' : ''}>${isPartial ? `僅續轉剩餘 ${remain} 段` : '僅轉逐字稿'}</button>` : ''}
         ${isDone ? `<button type="button" class="sm rerun-all" ${isBusy ? 'disabled' : ''}>重新轉錄</button>` : ''}
       </div>`;

    // 直接在轉錄卡片內嵌播放試聽器，讓使用者錄完立刻試聽並核對實際秒數（確認無截斷）
    const blobUrl = mediaUrlByAssetId.get(a.id);
    if (blobUrl) {
      const player = document.createElement('audio');
      player.className = 'audio-inline-player';
      player.src = blobUrl;
      player.controls = true;
      player.preload = a.size > 20 * 1024 * 1024 ? 'none' : 'metadata';
      player.onloadedmetadata = () => {
        if (Number.isFinite(player.duration) && player.duration > 0 && !a.durationSec) {
          a.durationSec = Math.round(player.duration);
          const metaEl = item.querySelector('.audio-job-meta');
          if (metaEl && !metaEl.textContent.includes('時長：')) {
            metaEl.textContent = `時長：${fmtDur(a.durationSec)} · ` + metaEl.textContent;
          }
        }
      };
      item.querySelector('.audio-player-slot').append(player);
    }

    item.querySelector('.run-full').onclick = async () => {
      try {
        if (isDone) {
          page('compose');
          await runAutoOrganize();
        } else {
          await transcribeMultipleAssets([a], { autoOrganizeAfter: true });
        }
      } catch (err) {
        showTranscribeError(err?.message || String(err));
        fail(err);
      }
    };
    const onlyBtn = item.querySelector('.run-only');
    if (onlyBtn) {
      onlyBtn.onclick = async () => {
        try {
          await transcribeMultipleAssets([a], { autoOrganizeAfter: false });
        } catch (err) {
          showTranscribeError(err?.message || String(err));
          fail(err);
        }
      };
    }
    const rerunBtn = item.querySelector('.rerun-all');
    if (rerunBtn) {
      rerunBtn.onclick = async () => {
        try {
          if (!confirm('確定重新從第 1 段轉錄此錄音檔？既有段落不會被自動刪除。')) return;
          a.transcription = null;
          await saveMeta(true, false);
          await transcribeMultipleAssets([a], { autoOrganizeAfter: true });
        } catch (err) {
          showTranscribeError(err?.message || String(err));
          fail(err);
        }
      };
    }
    listEl.append(item);
  }
  renderIcons();
}

function appendTranscribeLog(msg) {
  const wrap = $('transcribeLogWrap');
  const el = $('transcribeLog');
  if (!wrap || !el) return;
  wrap.hidden = false;
  const now = new Date().toLocaleTimeString('zh-TW', { hour12: false });
  el.textContent += (el.textContent ? '\n' : '') + `[${now}] ${msg}`;
  el.scrollTop = el.scrollHeight;
}

function showTranscribeError(msg) {
  const box = $('transcribeErrorBox');
  if (!box) return;
  box.textContent = msg ? `⚠ 轉錄未能完成：${msg}` : '';
  box.hidden = !msg;
}

function setTranscribeProgress(percent, text) {
  const box = $('transcribeProgressBox');
  if (!box) return;
  box.hidden = false;
  $('transcribeProgressText').textContent = text;
  $('transcribeProgressBar').style.width = Math.max(5, Math.min(100, percent)) + '%';
}

// 當 400/403/404 觸發模型自動切換時，立即更新本機設定並通知使用者
async function handleModelFallback({ role, oldModel, newModel, reason, discovered }) {
  if (Array.isArray(discovered) && discovered.length) opt.discoveredModels = discovered;
  if (role === 'transcribe') opt.transcribeModel = newModel;
  else opt.geminiModel = newModel;
  await Storage.put('config', 'options', opt).catch(() => {});
  renderAutoSummary();
  renderAudioAutoPanel();
  appendTranscribeLog(`模型 ${oldModel} 無法使用（${String(reason || '404').slice(0, 90)}），已自動切換為 ${newModel} 繼續執行`);
  say(`已自動切換為穩定模型 ${newModel} 繼續執行！`, 5500);
}

async function transcribeMultipleAssets(audioAssets, { autoOrganizeAfter = true } = {}) {
  if (activeTranscribeJob) return say('目前已有錄音正在轉錄中，請稍候或先暫停');
  if (!String(opt.geminiKey || '').trim()) {
    say('請先填入您原有的 Gemini API Key 即可自動轉錄長錄音');
    await openSettings(true);
    return;
  }

  const controller = new AbortController();
  const startedAt = Date.now();
  const jobMeetingId = m.id;
  let transcribeModel = opt.transcribeModel || GeminiEngine.DEFAULT_TRANSCRIBE_MODEL;
  const timer = setInterval(() => {
    const sec = Math.floor((Date.now() - startedAt) / 1000);
    if ($('transcribeElapsed')) $('transcribeElapsed').textContent = `${sec} 秒`;
  }, 500);

  // 清除前次錯誤、開啟即時執行日誌與螢幕常亮防休眠
  showTranscribeError('');
  if ($('transcribeLog')) $('transcribeLog').textContent = '';
  appendTranscribeLog(`啟動全自動轉錄（模型：${transcribeModel}，完成後${autoOrganizeAfter ? '自動整理會議紀錄並歸檔 Drive' : '存為逐字稿段落'}）`);
  keepScreenOn();

  activeTranscribeJob = { meetingId: jobMeetingId, controller, startedAt, timer };
  renderAudioAutoPanel();
  setTranscribeProgress(5, '正在讀取本機錄音檔並計算切段邊界…');

  let allSucceeded = true;
  let totalNewlyTranscribed = 0;

  try {
    for (const asset of audioAssets) {
      appendTranscribeLog(`讀取本機音檔「${asset.name}」（${fmtSize(asset.size)}）…`);
      setTranscribeProgress(6, `正在分析「${asset.name}」（${fmtSize(asset.size)}）並計算記憶體安全切割邊界…`);
      const blob = await Storage.get('files', asset.id);
      if (!blob) throw Error(`找不到本機錄音檔：${asset.name}（請重新選擇該音檔）`);

      const plan = await AudioSplitter.planSplit(blob, asset.name);
      const totalChunks = plan.chunks.length;
      appendTranscribeLog(`切割完成：採 ${plan.method} 模式，共 ${totalChunks} 段（每段 ≤ ${fmtSize(Math.max(...plan.chunks.map(c => c.size)))}）`);

      const completedMap = getCompletedChunkMap(asset);
      const alreadyDone = Object.keys(completedMap).length;
      if (alreadyDone > 0) appendTranscribeLog(`偵測到已完成 ${alreadyDone}/${totalChunks} 段，將自動跳過並接續剩餘段落`);

      asset.transcription = {
        totalChunks,
        method: plan.method,
        completedChunks: completedMap,
        status: 'running',
        updatedAt: Date.now()
      };
      await saveMeta(true, false);

      let prevTailContext = '';
      for (const ch of plan.chunks) {
        if (controller.signal.aborted) throw Object.assign(Error('已暫停轉錄'), { name: 'AbortError' });

        const existingSegId = asset.transcription.completedChunks[String(ch.index)];
        if (existingSegId) {
          const existingSeg = segments.find(s => s.id === existingSegId && !s.deleted);
          if (existingSeg) {
            prevTailContext = existingSeg.text.slice(-260);
            continue;
          }
        }

        const pct = Math.round(10 + ((ch.index - 1) / totalChunks) * 85);
        setTranscribeProgress(
          pct,
          `正在轉錄第 ${ch.index} / ${totalChunks} 段（${fmtSize(ch.size)} · ${transcribeModel}）…`
        );
        appendTranscribeLog(`送出第 ${ch.index}/${totalChunks} 段（${fmtSize(ch.size)}）至 ${transcribeModel}，等待回應…`);

        const chunkBlob = AudioSplitter.extractChunkBlob(blob, ch);
        const tChunk0 = Date.now();
        const res = await GeminiEngine.transcribeAudioChunk({
          apiKey: opt.geminiKey,
          model: transcribeModel,
          chunkBlob,
          mimeType: ch.mimeType,
          chunkIndex: ch.index,
          chunkTotal: totalChunks,
          durationSec: totalChunks === 1 ? (asset.durationSec || 0) : 0,
          terms: opt.terms,
          prevTailContext,
          useFilesApi: !!ch.useFilesApi,
          displayName: `${asset.name}_part${ch.index}`,
          signal: controller.signal,
          onStatus: msg => {
            setTranscribeProgress(pct, `第 ${ch.index}/${totalChunks} 段：${msg}`);
            appendTranscribeLog(`第 ${ch.index}/${totalChunks} 段：${msg}`);
          },
          onModelFallback: async info => {
            transcribeModel = info.newModel;
            await handleModelFallback(info);
          }
        });
        if (res.usedModel) transcribeModel = res.usedModel;
        const chunkSec = Math.max(1, Math.round((Date.now() - tChunk0) / 1000));

        const label = audioAssets.length > 1
          ? `錄音轉錄 第${ch.index}段（${asset.name.slice(0, 14)}）`
          : `錄音轉錄 第${ch.index}段`;
        const nextOrder = segments.length ? Math.max(...segments.map(s => s.order)) + 1 : 0;
        const committed = await Storage.commitSegmentAtomic(m, {
          kind: 'audio_transcript',
          label,
          sourceAssetId: asset.id,
          chunkIndex: ch.index,
          chunkTotal: totalChunks,
          order: nextOrder,
          rawText: res.text,
          text: res.text
        });
        m = committed.meeting;
        segments.push(committed.seg);

        const liveAsset = (m.assets || []).find(x => x.id === asset.id) || asset;
        liveAsset.transcription = {
          ...asset.transcription,
          completedChunks: { ...asset.transcription.completedChunks, [String(ch.index)]: committed.seg.id },
          updatedAt: Date.now()
        };
        asset.transcription = liveAsset.transcription;
        await Storage.saveMeeting(m);

        prevTailContext = res.text.slice(-260);
        totalNewlyTranscribed++;
        updateMeetingHeader();
        renderSegments();
        renderAudioAutoPanel();

        const doneNow = Object.keys(asset.transcription.completedChunks).length;
        appendTranscribeLog(`✓ 第 ${ch.index}/${totalChunks} 段完成（耗時 ${chunkSec} 秒，產出 ${res.text.length.toLocaleString()} 字，已寫入本機）`);
        setTranscribeProgress(
          Math.round(10 + (doneNow / totalChunks) * 85),
          `已完成第 ${doneNow} / ${totalChunks} 段並存入本機（累計 ${activeSegments().reduce((s, x) => s + x.text.length, 0).toLocaleString()} 字）`
        );

        // 段落之間間隔 1.2 秒，避免瞬間連發觸發 Gemini RPM 頻率限制
        if (doneNow < totalChunks && !controller.signal.aborted) {
          await new Promise(ok => setTimeout(ok, 1200));
        }
      }

      const liveAsset = (m.assets || []).find(x => x.id === asset.id) || asset;
      liveAsset.transcription = { ...asset.transcription, status: 'done', updatedAt: Date.now() };
      await saveMeta(true, false);
    }

    const totalSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    appendTranscribeLog(`✓ 全部錄音轉錄完成！共耗時 ${totalSec} 秒`);
    setTranscribeProgress(100, '全部錄音段轉錄完成！');
    say(autoOrganizeAfter
      ? `錄音轉錄完成（新增 ${totalNewlyTranscribed} 段），立即接續整理詳盡會議紀錄！`
      : `錄音轉錄完成，已全部存為本機正式段落（共 ${activeSegments().length} 段）`, 5500);
  } catch (err) {
    allSucceeded = false;
    if (err?.name === 'AbortError') {
      appendTranscribeLog('使用者已暫停轉錄（所有已完成段落已保留於本機）');
      say('已暫停轉錄，所有已完成段落均已安全存入本機，隨時可點「繼續轉錄」接續！', 6000);
    } else {
      const errText = err?.message || String(err);
      appendTranscribeLog(`✗ 中斷錯誤：${errText}`);
      showTranscribeError(`${errText}\n（已完成段落皆已安全保留於本機，修復後點「繼續轉錄」不會重跑已完成段）`);
      fail(Error(`轉錄中斷：${errText}`));
    }
  } finally {
    clearInterval(timer);
    if (!isRecording()) { wake?.release?.(); wake = null; }
    activeTranscribeJob = null;
    if ($('transcribeProgressBox')) $('transcribeProgressBox').hidden = true;
    renderAudioAutoPanel();
  }

  if (allSucceeded && autoOrganizeAfter && m.id === jobMeetingId) {
    page('compose');
    await runAutoOrganize();
  }
}

on('cancelTranscribeBtn', () => { activeTranscribeJob?.controller?.abort(); });

// ===== 3. 一鍵全自動整理（支援單語／雙語／中英泰三語對照＋單語修改自動連動其他語言） =====
const selectedOutputLangs = () => PromptEngine.normalizeLangs(m.outputLangs || ['zh']);
const selectedOutputLayout = () => (m.outputLayout === 'sectioned' ? 'sectioned' : 'interleaved');

function ensureModeLangDocs(mode = m.mode) {
  m.langDocs = m.langDocs || {};
  m.langDocs[mode] = m.langDocs[mode] || {};
  const ld = m.langDocs[mode];
  // 相容既有的純繁中成稿：若尚未建立 langDocs，先視為繁中初稿以支援一鍵直譯多語
  if (!Object.values(ld).some(v => String(v || '').trim()) && String(m.docs?.[mode] || '').trim()) {
    const raw = m.docs[mode];
    if (!/^\[(?:繁中|EN|TH)\]/m.test(raw) && !/^【(?:繁體中文版|English Version|ฉบับภาษาไทย)】/m.test(raw)) {
      ld.zh = raw;
    }
  }
  return ld;
}

function captureLangBaseline(mode = m.mode) {
  const ld = ensureModeLangDocs(mode);
  langSyncBaseline[mode] = { zh: ld.zh || '', en: ld.en || '', th: ld.th || '' };
}

function refreshEditorValue() {
  const ld = ensureModeLangDocs();
  const langs = selectedOutputLangs();
  if (activeLangTab !== 'combined' && langs.includes(activeLangTab) && ld[activeLangTab] !== undefined) {
    $('body').value = ld[activeLangTab] || '';
  } else {
    activeLangTab = 'combined';
    $('body').value = currentBody();
  }
}

function reassembleFromLangDocs(mode = m.mode) {
  const ld = ensureModeLangDocs(mode);
  const langs = selectedOutputLangs();
  const available = langs.filter(c => String(ld[c] || '').trim());
  if (!available.length) return;
  m.docs[mode] = PromptEngine.assembleMultilingualDoc(ld, langs, selectedOutputLayout());
}

function renderLangPicker() {
  const langs = selectedOutputLangs();
  const layout = selectedOutputLayout();
  const keyStr = langs.join(',');

  document.querySelectorAll('.lang-opt').forEach(cb => {
    cb.checked = langs.includes(cb.value);
    cb.onchange = () => {
      const checked = [...document.querySelectorAll('.lang-opt')].filter(x => x.checked).map(x => x.value);
      if (!checked.length) {
        cb.checked = true;
        return say('請至少保留一種輸出語言');
      }
      setSelectedLangs(checked);
    };
  });

  document.querySelectorAll('.lang-preset').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.langs === keyStr);
    btn.onclick = () => setSelectedLangs(btn.dataset.langs.split(','));
  });

  const layoutRow = $('langLayoutRow');
  if (layoutRow) {
    layoutRow.hidden = langs.length < 2;
    layoutRow.querySelectorAll('[data-layout]').forEach(btn => {
      btn.classList.toggle('selected', btn.dataset.layout === layout);
      btn.onclick = () => {
        if (m.outputLayout === btn.dataset.layout) return;
        m.outputLayout = btn.dataset.layout;
        reassembleFromLangDocs();
        saveMeta(true, false);
        renderLangPicker();
        renderLangEditPanel();
        refreshEditorValue();
        say(`已切換為「${m.outputLayout === 'sectioned' ? '分區呈現' : '逐段對照'}」（免重跑 AI）`);
      };
    });
  }

  // 若本模式已有某一語言的內文，但尚未補齊其他勾選語言，顯示「以現有內文直譯補齊多語」快捷鍵
  const ld = ensureModeLangDocs();
  const hasAnyExisting = Object.values(ld).some(v => String(v || '').trim());
  const missingLangs = langs.filter(c => !String(ld[c] || '').trim());
  const transBtn = $('translateExistingBtn');
  if (transBtn) {
    transBtn.hidden = !(hasAnyExisting && missingLangs.length > 0);
    transBtn.disabled = !!activeAutoJob || langSyncing;
    if (!transBtn.hidden) {
      const missingNames = missingLangs.map(c => PromptEngine.LANGS[c].short).join('＋');
      transBtn.innerHTML = `${icon('RefreshCw')}直接翻譯現有內文補齊 ${esc(missingNames)}`;
      renderIcons();
    }
  }
}

function setSelectedLangs(nextArr) {
  const langs = PromptEngine.normalizeLangs(nextArr);
  m.outputLangs = langs;
  const ld = ensureModeLangDocs();
  if (langs.every(c => String(ld[c] || '').trim())) {
    reassembleFromLangDocs();
  }
  if (activeLangTab !== 'combined' && !langs.includes(activeLangTab)) {
    activeLangTab = 'combined';
  }
  saveMeta(true, false);
  renderLangPicker();
  renderLangEditPanel();
  refreshEditorValue();
  renderAutoSummary();
}

function setLangSyncStatus(text, cls = 'ok') {
  const el = $('langSyncStatus');
  if (!el) return;
  el.textContent = text;
  el.className = 'badge ' + cls;
}

function renderLangEditPanel() {
  const panel = $('langEditPanel');
  const tabsEl = $('langEditTabs');
  if (!panel || !tabsEl) return;

  const langs = selectedOutputLangs();
  const ld = ensureModeLangDocs();
  const readyLangs = langs.filter(c => String(ld[c] || '').trim());
  const showPanel = langs.length >= 2 && readyLangs.length >= 1;
  panel.hidden = !showPanel;
  if (!showPanel) {
    activeLangTab = 'combined';
    return;
  }

  const tabs = [
    { id: 'combined', label: '組合對照檢視（匯出格式）' },
    ...langs.map(c => ({
      id: c,
      label: `編輯${PromptEngine.LANGS[c].label}${ld[c] ? '' : '（待翻譯）'}`
    }))
  ];

  tabsEl.innerHTML = tabs.map(t =>
    `<button type="button" class="lang-tab ${activeLangTab === t.id ? 'selected' : ''}" data-tab="${t.id}">${esc(t.label)}</button>`
  ).join('');

  tabsEl.querySelectorAll('.lang-tab').forEach(btn => {
    btn.onclick = () => {
      const nextTab = btn.dataset.tab;
      if (nextTab === activeLangTab) return;
      activeLangTab = nextTab;
      renderLangEditPanel();
      refreshEditorValue();
      updateReplacePreview();
    };
  });

  if ($('syncLangsNowBtn')) {
    $('syncLangsNowBtn').disabled = langSyncing || !!activeAutoJob;
  }
}

async function syncOtherLanguagesFrom(sourceLang, { silentIfUnchanged = false } = {}) {
  if (langSyncing || activeAutoJob) return;
  clearTimeout(langSyncTimer);
  const langs = selectedOutputLangs();
  const targets = langs.filter(c => c !== sourceLang);
  if (!targets.length) return;

  if (!String(opt.geminiKey || '').trim()) {
    setLangSyncStatus('尚未設定 Gemini Key，無法自動同步其他語言', 'danger-pill');
    return;
  }

  const mode = m.mode;
  const ld = ensureModeLangDocs(mode);
  const nextText = String(ld[sourceLang] || '').trim();
  if (!nextText) return;
  const prevText = langSyncBaseline[mode]?.[sourceLang] ?? '';
  const targetMissing = targets.some(t => !String(ld[t] || '').trim());

  if (!targetMissing && prevText === nextText) {
    if (!silentIfUnchanged) say('目前無待同步的新修改');
    return;
  }

  langSyncing = true;
  renderLangEditPanel();
  const srcLabel = PromptEngine.LANGS[sourceLang]?.short || sourceLang;
  const dstLabels = targets.map(c => PromptEngine.LANGS[c].short).join('、');
  setLangSyncStatus(`正在將「${srcLabel}」修改自動同步至 ${dstLabels}…`, 'warn-pill');

  try {
    const res = await GeminiEngine.syncLanguageChanges({
      apiKey: opt.geminiKey,
      model: opt.transcribeModel || GeminiEngine.DEFAULT_TRANSCRIBE_MODEL,
      sourceLang,
      prevSourceText: targetMissing ? '' : prevText,
      nextSourceText: nextText,
      currentLangDocs: ld,
      targetLangs: langs,
      terms: opt.terms,
      onModelFallback: handleModelFallback,
      onProgress: p => setLangSyncStatus(p.message, 'warn-pill')
    });

    m.langDocs[mode] = res.langDocs;
    reassembleFromLangDocs(mode);
    captureLangBaseline(mode);
    await saveMeta(true, true);
    renderLangPicker();
    renderLangEditPanel();
    refreshEditorValue();
    runChecks();

    const okMsg = `✓ 已自動將「${srcLabel}」的 ${res.syncedCount} 處修改同步至 ${dstLabels}！`;
    setLangSyncStatus(okMsg, 'ok');
    say(okMsg, 5000);
  } catch (err) {
    setLangSyncStatus('跨語言同步失敗：' + (err?.message || err), 'danger-pill');
    fail(err);
  } finally {
    langSyncing = false;
    renderLangEditPanel();
  }
}

function scheduleCrossLangSync(sourceLang) {
  clearTimeout(langSyncTimer);
  const langs = selectedOutputLangs();
  if (langs.length < 2) return;
  const targets = langs.filter(c => c !== sourceLang);
  if (!targets.length) return;
  const srcLabel = PromptEngine.LANGS[sourceLang]?.short || sourceLang;
  const dstLabels = targets.map(c => PromptEngine.LANGS[c].short).join('、');
  const autoOn = $('autoSyncLangsCheck')?.checked !== false;

  if (!autoOn) {
    setLangSyncStatus(`「${srcLabel}」已修改（請點「立即同步其他語言」更新 ${dstLabels}）`, 'warn-pill');
    return;
  }
  setLangSyncStatus(`「${srcLabel}」已修改，停止輸入 2 秒後將自動同步 ${dstLabels}…`, 'warn-pill');
  langSyncTimer = setTimeout(() => {
    syncOtherLanguagesFrom(sourceLang, { silentIfUnchanged: true }).catch(fail);
  }, 2200);
}

on('syncLangsNowBtn', async () => {
  const langs = selectedOutputLangs();
  const ld = ensureModeLangDocs();
  const sourceLang = activeLangTab !== 'combined'
    ? activeLangTab
    : (langs.find(c => String(ld[c] || '').trim()) || 'zh');
  await syncOtherLanguagesFrom(sourceLang, { silentIfUnchanged: false });
});

on('translateExistingBtn', async () => {
  const langs = selectedOutputLangs();
  const ld = ensureModeLangDocs();
  const sourceLang = langs.find(c => String(ld[c] || '').trim()) || Object.keys(ld).find(c => String(ld[c] || '').trim());
  if (!sourceLang) return say('目前沒有可翻譯的現有內文');
  if (!String(opt.geminiKey || '').trim()) {
    say('請先填入 Gemini API Key');
    await openSettings(true);
    return;
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setInterval(() => {
    const sec = Math.floor((Date.now() - startedAt) / 1000);
    if ($('autoElapsed')) $('autoElapsed').textContent = `${sec} 秒`;
  }, 500);
  activeAutoJob = { meetingId: m.id, controller, startedAt, timer };
  $('autoResultBanner').hidden = true;
  if ($('autoErrorBox')) $('autoErrorBox').hidden = true;
  renderAutoSummary();
  renderLangPicker();
  keepScreenOn();

  try {
    const targets = langs.filter(c => c !== sourceLang && !String(ld[c] || '').trim());
    for (let i = 0; i < targets.length; i++) {
      const dst = targets[i];
      const basePct = 10 + (i / Math.max(1, targets.length)) * 80;
      const spanPct = 80 / Math.max(1, targets.length);
      setAutoProgress(Math.round(basePct), `正在以現有【${PromptEngine.LANGS[sourceLang].short}】為基準直譯【${PromptEngine.LANGS[dst].label}】…`);
      ld[dst] = await GeminiEngine.translateDocumentAligned({
        apiKey: opt.geminiKey,
        model: opt.transcribeModel || GeminiEngine.DEFAULT_TRANSCRIBE_MODEL,
        sourceText: ld[sourceLang],
        sourceLang,
        targetLang: dst,
        terms: opt.terms,
        signal: controller.signal,
        onModelFallback: handleModelFallback,
        onProgress: p => {
          const frac = p.totalBatches ? ((p.batch - 0.5) / p.totalBatches) : 0.5;
          setAutoProgress(Math.round(basePct + frac * spanPct), p.message);
        }
      });
      // 每完成一種語言立即寫入本機 IndexedDB，斷線或重整絕不白費已完成語系
      m.langDocs[m.mode] = ld;
      reassembleFromLangDocs();
      captureLangBaseline();
      await Storage.saveMeeting(m);
      renderLangPicker();
      renderLangEditPanel();
      refreshEditorValue();
    }
    activeLangTab = 'combined';
    await saveMeta(true, true);

    const totalSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    renderLangPicker();
    renderLangEditPanel();
    refreshEditorValue();
    runChecks();
    const names = langs.map(c => PromptEngine.LANGS[c].short).join('＋');
    $('autoResultBanner').textContent = `✓ 已依您校對後的現有內文完成【${names}】對照版（耗時 ${totalSec} 秒）！現在切換至任一語言分頁修改，系統皆會自動連動修正其他語言。`;
    $('autoResultBanner').hidden = false;
    say(`已完成 ${names} 對照版！`, 5500);
  } catch (err) {
    if (err?.name === 'AbortError') say('已停止翻譯');
    else {
      fail(err);
      if ($('autoErrorBox')) {
        $('autoErrorBox').textContent = '⚠ 翻譯失敗：' + (err?.message || err);
        $('autoErrorBox').hidden = false;
      }
    }
  } finally {
    clearInterval(timer);
    if (!isRecording()) { wake?.release?.(); wake = null; }
    activeAutoJob = null;
    $('autoProgressBox').hidden = true;
    renderAutoSummary();
    renderLangPicker();
    renderLangEditPanel();
  }
});

function renderModes() {
  captureLangBaseline();
  renderLangPicker();
  renderLangEditPanel();
  refreshEditorValue();
  $('modes').innerHTML = MODES.map(mode =>
    `<button type="button" class="${m.mode === mode ? 'selected' : ''}">${esc(mode)}</button>`
  ).join('');
  [...$('modes').children].forEach(btn => {
    btn.onclick = () => {
      if (m.mode === btn.textContent) return;
      keepVersion();
      m.mode = btn.textContent;
      activeLangTab = 'combined';
      saveMeta(true, false);
      renderModes();
      renderAutoSummary();
      renderAiNotes();
      runChecks();
    };
  });

  $('manual').innerHTML = [
    '人名、職稱及公司已核對',
    '金額、單位、條件與異議已核對',
    '主管指示與決議均有原文依據',
    '口述資訊已註明，私人備註未混入'
  ].map((s, i) => `<label class="check"><input type="checkbox" ${m.review[i] ? 'checked' : ''}><span>${s}</span></label>`).join('');
  [...$('manual').querySelectorAll('input')].forEach((c, i) => {
    c.onchange = () => { m.review[i] = c.checked; saveMeta(true, false); };
  });
}

function renderAutoSummary() {
  const inc = includedSegments();
  const totalChars = inc.reduce((s, i) => s + (i.text?.length || 0), 0);
  const isLong = totalChars > GeminiEngine.LONG_TEXT_THRESHOLD;
  const strategy = m.mode === '逐字稿整理' && totalChars > 12000
    ? '長文逐字稿分段無損校對'
    : (isLong ? '超長文兩階段無損抽取＋串流統整' : '單次全篇即時串流深度整理');
  const keyOk = !!String(opt.geminiKey || '').trim();
  const driveOk = Drive.valid();
  const langs = selectedOutputLangs();
  const langLabel = langs.map(c => PromptEngine.LANGS[c].short).join('＋');

  $('autoSummary').innerHTML =
    `<span class="badge ${inc.length ? 'ok' : 'warn-pill'}">已納入 ${inc.length} 段（${totalChars.toLocaleString()} 字）</span>
     <span class="badge ok">輸出：${esc(langLabel)}${langs.length > 1 ? '（' + (selectedOutputLayout() === 'sectioned' ? '分區' : '逐段對照') + '）' : ''}</span>
     <span class="badge neutral">模型：${esc(opt.geminiModel || GeminiEngine.DEFAULT_MODEL)}</span>
     <span class="badge neutral">${esc(strategy)}</span>
     <span class="badge ${keyOk ? 'ok' : 'danger-pill'}">${keyOk ? '✓ Gemini Key 已就緒' : '⚠ 請先設定 Gemini API Key'}</span>
     <span class="badge ${driveOk ? 'ok' : 'neutral'}">${driveOk ? '✓ 完成後自動歸檔 Drive' : 'Drive 未連結（整理後存本機）'}</span>
     <span class="badge ok">✓ 私人備註已隔離</span>`;

  const running = !!activeAutoJob;
  $('autoRunBtn').disabled = running;
  $('cancelAutoBtn').hidden = !running;
}

function setAutoProgress(percent, text) {
  $('autoProgressBox').hidden = false;
  $('autoProgressText').textContent = text;
  $('autoProgressBar').style.width = Math.max(8, Math.min(100, percent)) + '%';
}

async function autoArchiveOutputsToMeeting(targetMeeting, targetSegs, modeUsed) {
  const snap = { ...targetMeeting, mode: modeUsed, body: targetMeeting.docs[modeUsed] || '' };
  const rows = await rowsWithPhotos(snap);
  const generatedNames = [];
  let pdfWarn = '';

  // 自動產生 Word (.docx)
  try {
    const docxBlob = await wordFile(rows);
    const docxName = buildExportFilename(snap, '.docx');
    const aWord = { id: Storage.uid(), name: docxName, type: docxBlob.type || 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: docxBlob.size, output: true };
    await Storage.put('files', aWord.id, docxBlob);
    targetMeeting.assets.push(aWord);
    generatedNames.push(docxName);
  } catch (e) {
    console.error('Auto Word failed:', e);
  }

  // 自動產生 PDF (.pdf)
  try {
    const pdfBlob = await pdfFile(rows);
    const pdfName = buildExportFilename(snap, '.pdf');
    const aPdf = { id: Storage.uid(), name: pdfName, type: 'application/pdf', size: pdfBlob.size, output: true };
    await Storage.put('files', aPdf.id, pdfBlob);
    targetMeeting.assets.push(aPdf);
    generatedNames.push(pdfName);
  } catch (e) {
    pdfWarn = e.message || 'PDF 遇缺字已略過';
  }

  targetMeeting.rev = Storage.uid();
  targetMeeting.version = (targetMeeting.version || 1) + 1;
  targetMeeting.updated = Date.now();
  await Storage.saveMeeting(targetMeeting);

  // 若已連結 Google Drive 且在線上，立即增量歸檔原稿＋成稿＋Word＋PDF 到該場會議資料夾
  let driveArchived = false;
  let driveMsg = '尚未連結 Google Drive（檔案已安全存於本機）';
  if (Drive.valid() && navigator.onLine) {
    const prevReceipt = await Storage.get('receipts', targetMeeting.id);
    const receipt = await Drive.syncMeeting(
      targetMeeting, targetSegs, opt, prevReceipt,
      id => Storage.get('files', id),
      txt => { if (activeAutoJob) setAutoProgress(92, '自動歸檔 Drive：' + txt); }
    );
    await Storage.put('receipts', targetMeeting.id, receipt);
    if (receipt.dest && targetMeeting.driveFolderId !== receipt.dest) {
      targetMeeting.driveFolderId = receipt.dest;
      await Storage.saveMeeting(targetMeeting);
    }
    driveArchived = true;
    driveMsg = `已自動歸檔至 Google Drive（${receipt.account}）`;
  } else if (Drive.valid() && !navigator.onLine) {
    driveMsg = '目前離線，恢復連線後將自動補歸檔至 Google Drive';
  }

  return { generatedNames, pdfWarn, driveArchived, driveMsg };
}

async function runAutoOrganize() {
  if (activeAutoJob) return say('目前已有自動整理任務進行中，請稍候或先取消');

  if (!String(opt.geminiKey || '').trim()) {
    say('請先填入您原有的 Gemini API Key 即可一鍵全自動整理');
    await openSettings(true);
    return;
  }

  const inc = includedSegments();
  if (!inc.length) {
    say('目前沒有已納入的文字段落，請先貼上逐字稿');
    page('source');
    return;
  }

  // 鎖定本次任務快照（之後即使切換去開 B 會議也不互相干擾）
  const jobMeetingId = m.id;
  const jobMode = m.mode;
  const jobRev = m.rev;
  const jobTitle = displayTitle(m);
  const jobMeetingSnap = structuredClone(m);
  const jobSegsSnap = structuredClone(segments);
  const revisionNote = ($('revisionNote')?.value || '').trim();

  const controller = new AbortController();
  const startedAt = Date.now();
  $('autoResultBanner').hidden = true;
  if ($('autoErrorBox')) $('autoErrorBox').hidden = true;
  keepScreenOn();
  setAutoProgress(10, `正在連線 ${opt.geminiModel}，啟動詳盡會議整理…`);

  const timer = setInterval(() => {
    const sec = Math.floor((Date.now() - startedAt) / 1000);
    if ($('autoElapsed')) $('autoElapsed').textContent = `${sec} 秒`;
  }, 500);

  activeAutoJob = { meetingId: jobMeetingId, controller, startedAt, timer };
  renderAutoSummary();

  try {
    const result = await GeminiEngine.generateMinutes({
      apiKey: opt.geminiKey,
      model: opt.geminiModel || GeminiEngine.DEFAULT_MODEL,
      meeting: jobMeetingSnap,
      segments: jobSegsSnap,
      mode: jobMode,
      languages: selectedOutputLangs(),
      layout: selectedOutputLayout(),
      terms: opt.terms,
      revisionNote,
      signal: controller.signal,
      onModelFallback: handleModelFallback,
      onProgress: p => {
        const pct = typeof p.percent === 'number'
          ? p.percent
          : (p.stage === 'single' ? 45 : Math.round(12 + (p.current / Math.max(1, p.total)) * 68));
        setAutoProgress(pct, p.message);
      }
    });

    setAutoProgress(84, 'Gemini 整理完成，正在保存版本並準備歸檔…');

    // 重新讀取該會議最新狀態（防止背景處理期間本機已有修改造成靜默覆蓋）
    const latestTarget = (await Storage.get('meetings', jobMeetingId)) || jobMeetingSnap;
    const prevText = latestTarget.docs?.[jobMode] || '';
    const userEditedWhileRunning = latestTarget.rev !== jobRev && prevText.trim() && prevText !== (jobMeetingSnap.docs?.[jobMode] || '');

    latestTarget.versions = latestTarget.versions || [];
    if (prevText.trim() && prevText !== result.text) {
      latestTarget.versions.push({ mode: jobMode, text: prevText, time: new Date().toLocaleString('zh-TW') });
    }
    if (userEditedWhileRunning) {
      latestTarget.versions.push({ mode: jobMode, text: result.text, time: new Date().toLocaleString('zh-TW') + '（AI 背景完成）' });
    } else {
      latestTarget.docs = latestTarget.docs || {};
      latestTarget.docs[jobMode] = result.text;
      latestTarget.langDocs = latestTarget.langDocs || {};
      latestTarget.langDocs[jobMode] = result.langDocs || { [selectedOutputLangs()[0]]: result.text };
    }
    if (result.assistantNotes) {
      latestTarget.assistantNotes = latestTarget.assistantNotes || {};
      latestTarget.assistantNotes[jobMode] = result.assistantNotes;
    }
    latestTarget.rev = Storage.uid();
    latestTarget.version = (latestTarget.version || 1) + 1;
    latestTarget.updated = Date.now();
    await Storage.saveMeeting(latestTarget);

    // 自動產出 Word／PDF 並歸檔至 Google Drive
    let archiveInfo = { generatedNames: [], pdfWarn: '', driveArchived: false, driveMsg: '' };
    if (opt.autoArchive !== false && !userEditedWhileRunning) {
      setAutoProgress(88, '正在自動產生 Word／PDF 並歸檔至 Google Drive…');
      archiveInfo = await autoArchiveOutputsToMeeting(latestTarget, jobSegsSnap, jobMode);
    }

    const totalSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    setAutoProgress(100, `全部完成（耗時 ${totalSec} 秒）`);

    // 若目前仍停留在同一場會議，立即刷新編輯區與校對
    if (m.id === jobMeetingId) {
      m = latestTarget;
      activeLangTab = 'combined';
      captureLangBaseline(jobMode);
      renderModes();
      renderAiNotes();
      runChecks();
      await renderMedia();
      await refreshCloudStatus();

      const summaryParts = [
        `✓ 整理完成（${result.strategy}｜耗時 ${totalSec} 秒｜共 ${result.text.length.toLocaleString()} 字）`
      ];
      if (archiveInfo.generatedNames.length) summaryParts.push(`已產出 ${archiveInfo.generatedNames.join('、')}`);
      if (archiveInfo.driveMsg) summaryParts.push(archiveInfo.driveMsg);
      if (archiveInfo.pdfWarn) summaryParts.push(`提示：${archiveInfo.pdfWarn}`);
      if (userEditedWhileRunning) summaryParts.push('因整理期間您有手動編輯，新結果已安全存於「歷史版本」');

      $('autoResultBanner').textContent = summaryParts.join('｜');
      $('autoResultBanner').hidden = false;
      say(archiveInfo.driveArchived ? '整理完成並已自動歸檔 Google Drive！' : 'Gemini 自動整理完成！', 6000);
    } else {
      say(`背景會議「${jobTitle}」已完成整理${archiveInfo.driveArchived ? '並歸檔 Drive' : ''}`, 6000);
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      say('已停止本次自動整理');
    } else {
      fail(err);
      if (m.id === jobMeetingId && $('autoErrorBox')) {
        $('autoErrorBox').textContent = '⚠ 自動整理未完成：' + (err?.message || String(err));
        $('autoErrorBox').hidden = false;
      }
    }
  } finally {
    clearInterval(timer);
    if (!isRecording()) { wake?.release?.(); wake = null; }
    activeAutoJob = null;
    $('autoProgressBox').hidden = true;
    renderAutoSummary();
    if (currentPage === 'home') renderHome().catch(console.error);
  }
}

on('autoRunBtn', runAutoOrganize);
on('cancelAutoBtn', () => { activeAutoJob?.controller?.abort(); });
on('openKeySettingsBtn', () => openSettings(true));

on('cleanNowBtn', () => {
  const raw = $('body').value;
  if (!raw.trim()) return say('目前沒有可清理的內文');
  const res = PromptEngine.cleanAIOutput(raw);
  keepVersion();
  const langs = selectedOutputLangs();
  const ld = ensureModeLangDocs();
  if (activeLangTab !== 'combined' && langs.includes(activeLangTab)) {
    ld[activeLangTab] = res.text;
    reassembleFromLangDocs();
  } else {
    m.docs[m.mode] = res.text;
    if (langs.length === 1) ld[langs[0]] = res.text;
  }
  refreshEditorValue();
  if (res.assistantNotes) {
    m.assistantNotes = m.assistantNotes || {};
    m.assistantNotes[m.mode] = res.assistantNotes;
  }
  saveMeta(true, true);
  renderAiNotes();
  runChecks();
  say('已清理殘留 Markdown、段號標記與「來源段號」欄位');
});

// ===== 一鍵批次置換錯字（同步修正內文、逐字稿段落與專有名詞庫） =====
function countOccurrences(text, needle) {
  if (!text || !needle) return 0;
  return String(text).split(needle).length - 1;
}

function updateReplacePreview() {
  const findVal = $('repFind')?.value || '';
  const infoEl = $('repMatchInfo');
  if (!infoEl) return;
  if (!findVal) {
    infoEl.textContent = '輸入欲修正的字詞即時統計筆數';
    return;
  }
  const bodyHits = countOccurrences(currentBody(), findVal);
  const segHits = activeSegments().reduce((sum, s) => sum + countOccurrences(s.text, findVal), 0);
  infoEl.textContent = `正式內文找到 ${bodyHits} 處 · 逐字稿找到 ${segHits} 處`;
}
$('repFind')?.addEventListener('input', updateReplacePreview);

async function runBatchReplacePairs(pairs, { alsoSegs = true, saveTerm = false } = {}) {
  const validPairs = pairs.filter(p => p.wrong && p.wrong !== p.right);
  if (!validPairs.length) return say('請輸入要尋找的錯字與正確字');

  keepVersion();
  let docHits = 0;
  let affectedLangForSync = '';
  for (const modeKey of Object.keys(m.docs || {})) {
    let txt = m.docs[modeKey] || '';
    let changed = false;
    for (const { wrong, right } of validPairs) {
      const cnt = countOccurrences(txt, wrong);
      if (cnt > 0) {
        txt = txt.split(wrong).join(right);
        docHits += cnt;
        changed = true;
      }
    }
    if (changed) m.docs[modeKey] = txt;
  }
  // 同步置換多語分頁內文，並記錄是否有單一語言需要觸發跨語言自動同步
  const ldCur = ensureModeLangDocs();
  for (const code of selectedOutputLangs()) {
    let txt = ldCur[code] || '';
    let changed = false;
    for (const { wrong, right } of validPairs) {
      const cnt = countOccurrences(txt, wrong);
      if (cnt > 0) {
        txt = txt.split(wrong).join(right);
        changed = true;
      }
    }
    if (changed) {
      ldCur[code] = txt;
      if (!affectedLangForSync) affectedLangForSync = code;
    }
  }
  if (affectedLangForSync && selectedOutputLangs().length > 1) {
    reassembleFromLangDocs();
  }
  refreshEditorValue();

  let segHits = 0;
  if (alsoSegs) {
    for (const s of activeSegments()) {
      let txt = s.text || '';
      let changed = false;
      for (const { wrong, right } of validPairs) {
        const cnt = countOccurrences(txt, wrong);
        if (cnt > 0) {
          txt = txt.split(wrong).join(right);
          segHits += cnt;
          changed = true;
        }
      }
      if (changed) {
        const res = await Storage.updateSegmentAtomic(m, { ...s, text: txt }, segments);
        m = res.meeting;
        segments = segments.map(x => x.id === s.id ? res.seg : x);
      }
    }
  }

  let savedTermCount = 0;
  if (saveTerm) {
    const existingLines = String(opt.terms || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const existingSet = new Set(existingLines);
    for (const { wrong, right } of validPairs) {
      if (!right) continue;
      const entry = `${right}（誤辨：${wrong}）`;
      if (!existingSet.has(entry)) {
        existingLines.push(entry);
        existingSet.add(entry);
        savedTermCount++;
      }
    }
    if (savedTermCount > 0) {
      opt.terms = existingLines.join('\n');
      await Storage.put('config', 'options', opt);
    }
  }

  if (docHits === 0 && segHits === 0 && savedTermCount === 0) {
    return say('本場會議內文與逐字稿皆未找到相符字詞');
  }

  await saveMeta(true, docHits > 0);
  updateMeetingHeader();
  renderSegments();
  runChecks();
  runSearch();
  updateReplacePreview();

  const summary = [`已完成一鍵置換：正式內文 ${docHits} 處`];
  if (alsoSegs) summary.push(`逐字稿 ${segHits} 處`);
  if (savedTermCount > 0) summary.push(`已新增 ${savedTermCount} 筆至專有名詞庫（以後將自動優先辨識正確字）`);
  say(summary.join('、'), 5500);

  // 若為雙語／三語模式且開啟自動同步，置換完自動連動更新其他語言對應段落
  if (affectedLangForSync && selectedOutputLangs().length > 1 && $('autoSyncLangsCheck')?.checked !== false) {
    syncOtherLanguagesFrom(affectedLangForSync, { silentIfUnchanged: true }).catch(fail);
  }
}

on('repRunBtn', async () => {
  const wrong = $('repFind').value;
  const right = $('repWith').value;
  if (!wrong) return say('請先輸入要尋找的錯字（例如：福泰）');
  if (wrong === right) return say('尋找與取代字詞相同');
  await runBatchReplacePairs([{ wrong, right }], {
    alsoSegs: $('repAlsoSegs').checked,
    saveTerm: $('repSaveTerm').checked
  });
});

on('repApplyGlossaryBtn', async () => {
  const rules = PromptEngine.parseGlossaryCorrections(opt.terms);
  if (!rules.length) {
    return say('專有名詞庫尚無錯字對照規則（可用「富泰（誤辨：福泰）」或「福泰->富泰」格式）');
  }
  await runBatchReplacePairs(rules, {
    alsoSegs: $('repAlsoSegs').checked,
    saveTerm: false
  });
});

function renderAiNotes() {
  const note = m.assistantNotes?.[m.mode] || '';
  $('aiNotesCard').hidden = !note;
  $('aiNotesContent').textContent = note;
}
on('clearAiNotes', () => {
  if (m.assistantNotes) delete m.assistantNotes[m.mode];
  renderAiNotes();
  saveMeta(true, false);
});

// 內文編輯、版本與表格
function keepVersion() {
  const last = (m.versions || []).filter(v => v.mode === m.mode).at(-1);
  if (currentBody().trim() && last?.text !== currentBody()) {
    m.versions.push({ mode: m.mode, text: currentBody(), time: new Date().toLocaleString('zh-TW') });
  }
}
$('body').oninput = () => {
  const val = $('body').value;
  const langs = selectedOutputLangs();
  const ld = ensureModeLangDocs();
  if (activeLangTab !== 'combined' && langs.includes(activeLangTab)) {
    ld[activeLangTab] = val;
    reassembleFromLangDocs();
    saveMeta(true, true);
    runChecks();
    scheduleCrossLangSync(activeLangTab);
  } else {
    m.docs[m.mode] = val;
    if (langs.length === 1) {
      ld[langs[0]] = val;
      captureLangBaseline();
    }
    saveMeta(true, true);
    runChecks();
  }
};
$('body').onfocus = () => { keepVersion(); };

on('saveVersion', () => {
  if (!currentBody().trim()) throw Error('請先填入內文');
  keepVersion();
  saveMeta(true, false);
  say('已保留目前版本');
});

on('versions', () => {
  const items = (m.versions || []).filter(v => v.mode === m.mode).reverse();
  modal('歷史版本', items.length ? '' : '<p class="hint">此模式還沒有儲存過歷史版本。</p>');
  for (const v of items) {
    const d = document.createElement('div');
    d.className = 'entry';
    d.innerHTML = `<div><strong>${esc(v.time)}</strong><br><small>${esc(v.text.slice(0, 72))}</small></div><button class="sm">還原</button>`;
    d.querySelector('button').onclick = () => {
      keepVersion();
      m.docs[m.mode] = v.text;
      saveMeta(true, true);
      renderModes();
      closeModal();
      say('已還原所選版本');
    };
    $('inside').append(d);
  }
});

on('compare', () => {
  const old = (m.versions || []).filter(v => v.mode === m.mode && v.text !== currentBody()).at(-1);
  if (!old) return say('尚無可比較的歷史版本');
  const delta = (a, b) => a.split('\n').filter(x => x && !b.split('\n').includes(x)).join('\n');
  modal('修改前後對照',
    `<strong>上版獨有的段落</strong><pre>${esc(delta(old.text, currentBody()) || '（無）')}</pre>
     <strong>本版新增或修改的段落</strong><pre>${esc(delta(currentBody(), old.text) || '（無）')}</pre>`);
});

function setBodyWithUndo(text) { keepVersion(); $('body').value = text; $('body').oninput(); }
on('table', () => setBodyWithUndo(currentBody() + '\n| 執行項目 | 負責人 | 期限 | 狀態／備註 |\n|  |  |  |  |'));

let cursorPos = 0;
for (const evt of ['blur', 'click', 'keyup', 'select']) {
  $('body').addEventListener(evt, () => { cursorPos = $('body').selectionStart; });
}
[...$('editTable').children].forEach((b, cmd) => {
  b.onclick = () => {
    const rows = currentBody().split('\n');
    const before = currentBody().slice(0, cursorPos).split('\n');
    const i = before.length - 1;
    const c = before.at(-1).split('|').length - 2;
    const valid = n => /^\s*\|.*\|\s*$/.test(rows[n] || '');
    if (!valid(i)) return say('請先將游標點在表格列內');
    let start = i, end = i;
    while (valid(start - 1)) start--;
    while (valid(end + 1)) end++;
    const n = rows[i].split('|').length - 2;
    if (cmd === 0) rows.splice(i + 1, 0, '|' + '  |'.repeat(n));
    else if (cmd === 1) rows.splice(i, 1);
    else if (cmd === 2) {
      if (c < 0 || c >= n || n < 2) return say('請先點選要刪除的欄位');
      for (let j = start; j <= end; j++) {
        const cols = rows[j].split('|');
        cols.splice(c + 1, 1);
        rows[j] = cols.join('|');
      }
    } else if (confirm('確定移除整個表格？')) rows.splice(start, end - start + 1);
    else return;
    setBodyWithUndo(rows.join('\n'));
  };
});

// ===== 數字與來源 [Sxx] 校對引擎 =====
function findPrivateMemoLeak(text) {
  const memoLines = String(m.memo || '').split(/\r?\n/).map(s => s.trim()).filter(s => s.length >= 4);
  if (!memoLines.length || !text) return [];
  return memoLines.filter(line => text.includes(line));
}

function runChecks() {
  const text = currentBody();
  const inc = includedSegments();
  const rawAll = [
    ...inc.map(s => s.text),
    m.date, m.location, m.attendees, m.chair, m.title, m.recorder
  ].join('\n');

  const extractNums = t => new Set(
    (String(t || '').match(/[+-]?\d[\d,]*(?:\.\d+)*(?:[%％])?/g) || [])
      .map(v => v.replaceAll(',', '').replace('％', '%'))
  );

  const srcNums = extractNums(rawAll);
  const bodyNums = extractNums(text);
  const host = $('checks');
  host.replaceChildren();

  if (!text.trim()) {
    host.textContent = '自動整理完成後，系統將即時比對內文與來源段落的所有數字。';
    return;
  }

  const leaks = findPrivateMemoLeak(text);
  if (leaks.length) {
    const warn = document.createElement('div');
    warn.className = 'warn-box';
    warn.textContent = `⚠ 偵測到正式內文含私人備註字樣（「${leaks[0].slice(0, 20)}」），匯出前請移除！`;
    host.append(warn);
  }

  function addFlag(label, setA, setB) {
    const diff = [...setA].filter(n => !setB.has(n));
    if (!diff.length) return;
    const d = document.createElement('div');
    d.style.marginTop = '6px';
    d.innerHTML = `<strong>${esc(label)}（${diff.length}）</strong><br>`;
    for (const n of diff.slice(0, 40)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = n;
      btn.onclick = () => {
        $('find').value = n;
        runSearch();
        $('find').scrollIntoView({ block: 'center', behavior: 'smooth' });
      };
      d.append(btn);
    }
    host.append(d);
  }

  addFlag('內文新增數字，請核對來源段', bodyNums, srcNums);
  addFlag('來源有、內文未見的數字', srcNums, bodyNums);

  const hints = [
    [/我建議|身為AI|以下為您|根據您提供|策略建議|希望這份/, '疑含 AI 寒暄或助理建議，可點「清理殘留符號」'],
    [/[#]{2,}\s|\*\*[^*]+\*\*/, '內文仍殘留 Markdown 符號，請點「清理殘留符號」'],
    [/依簽到表|對方那邊|那幾個人/, '請核對人物姓名與職稱是否明確'],
    [/決議|確定執行|核准/, '請逐項核對決議、核准與否定條件之原文依據'],
    [/法規|證照|營收|銷量/, '請確認口述未驗證資訊是否已標註「會中提及／對方表示」']
  ];
  for (const [re, msg] of hints) {
    if (re.test(text)) {
      const note = document.createElement('div');
      note.textContent = '• ' + msg;
      host.append(note);
    }
  }
  if (!host.children.length) {
    host.innerHTML = '<span class="badge ok">初篩無異常提醒，仍請完成下方 4 項人工核對</span>';
  }
}

function runSearch() {
  const q = ($('find').value || '').trim();
  const qNorm = q.replaceAll(',', '');
  const inc = activeSegments();
  const host = $('matches');
  host.replaceChildren();

  if (!inc.length) {
    host.innerHTML = '<p class="hint">尚未輸入任何逐字稿段落。</p>';
    return;
  }

  let matchedCount = 0;
  inc.forEach((s, idx) => {
    const code = 'S' + String(idx + 1).padStart(2, '0');
    const lines = s.text.split(/\r?\n/);
    const hits = q
      ? lines.filter(l => l.includes(q) || l.replaceAll(',', '').includes(qNorm))
      : lines.slice(0, 3);
    if (!hits.length) return;
    matchedCount++;
    const item = document.createElement('div');
    item.className = 'match-item';
    const highlighted = hits.slice(0, 8).map(l => {
      const safe = esc(l);
      if (!q) return safe;
      return safe.replaceAll(esc(q), `<mark>${esc(q)}</mark>`);
    }).join('\n');
    item.innerHTML = `<span class="seg-id">${code}</span> <small>${esc(s.label || PromptEngine.KIND_LABELS[s.kind] || '')}</small>\n${highlighted}`;
    host.append(item);
  });

  if (!matchedCount) {
    host.innerHTML = `<p class="hint">所有段落均未找到「${esc(q)}」。</p>`;
  }
}
$('find').oninput = runSearch;

// ===== 4. 預覽與 Word / PDF 匯出 =====
const recordForExport = () => ({ ...m, body: currentBody() });

function renderPaper() {
  const rows = paragraphs(recordForExport());
  $('paper').innerHTML = rows.map(r => {
    if (r.table) {
      return '<table>' + r.table.map((cells, i) =>
        '<tr>' + cells.map(c => i ? `<td>${esc(c)}</td>` : `<th>${esc(c)}</th>`).join('') + '</tr>'
      ).join('') + '</table>';
    }
    const cls = r.level === 2 ? 'lvl2' : (r.level === 3 ? 'lvl3' : (r.heading ? 'head' : ''));
    return `<p class="${cls}" style="text-align:${r.center ? 'center' : 'left'}">${esc(r.text)}</p>`;
  }).join('');

  const pics = (m.assets || []).filter(a => a.type.startsWith('image/'));
  [...$('photos').querySelectorAll('img')].forEach((img, i) => {
    if (pics[i]?.include) {
      const cap = document.createElement('p');
      cap.style.textAlign = 'center';
      cap.textContent = pics[i].caption || pics[i].name;
      $('paper').append(img.cloneNode(), cap);
    }
  });
}

function renderPreview() {
  renderPaper();
  const bodyTxt = currentBody().trim();
  const checkedCnt = Object.values(m.review || {}).filter(Boolean).length;
  $('warning').textContent = !bodyTxt
    ? '尚無正式內文，請先於「自動整理」執行一鍵整理。'
    : `人工核對進度：${checkedCnt} / 4 項（AI 校對提醒與私人備註均不會匯出）。`;

  const leaks = findPrivateMemoLeak(bodyTxt);
  $('privacyAlert').hidden = !leaks.length;
  if (leaks.length) {
    $('privacyAlert').textContent = `⚠ 安全警示：正式內文中出現私人備註字串「${leaks[0].slice(0, 24)}」，請先返回刪除再匯出！`;
  }
}

async function rowsWithPhotos(snap) {
  const rows = paragraphs(snap);
  for (const a of (snap.assets || []).filter(x => x.include && x.type.startsWith('image/'))) {
    const blob = await Storage.get('files', a.id);
    if (!blob) continue;
    const u = URL.createObjectURL(blob);
    const img = new Image();
    img.src = u;
    try {
      await img.decode();
      const ratio = Math.min(1, 1400 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * ratio);
      c.height = Math.round(img.height * ratio);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      const scale = Math.min(460 / c.width, 410 / c.height);
      const jpegBlob = await new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.88));
      rows.push(
        { img: new Uint8Array(await jpegBlob.arrayBuffer()), w: Math.round(c.width * scale), h: Math.round(c.height * scale), iw: c.width, ih: c.height },
        { text: a.caption || a.name, center: true, heading: false, level: 0, indent: 0 }
      );
    } finally {
      URL.revokeObjectURL(u);
    }
  }
  return rows;
}

function buildExportFilename(snap, ext) {
  const base = [
    (snap.date || Storage.localToday()).replaceAll('-', ''),
    (snap.title || snap.tempTitle || snap.mode).trim(),
    snap.title && snap.mode !== MODES[0] ? snap.mode : ''
  ].filter(Boolean).join('_').replace(/[\\/:*?"<>|]/g, '_');

  const existingNames = new Set((snap.assets || []).filter(a => a.output).map(a => a.name));
  let name = base + ext;
  let ver = 2;
  while (existingNames.has(name)) {
    name = `${base}_v${ver++}${ext}`;
  }
  return name;
}

function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 90000);
}

async function copyTextSafe(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.append(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
}

// (A) LINE 分享（文字重點／Google Drive 雲端歸檔連結）— 直接喚起 iPhone / Android 原生 LINE App
async function shareToLine(exportedFileName = '') {
  const receipt = await Storage.get('receipts', m.id);
  const titleLine = `【${displayTitle(m)}】${m.date ? ' (' + m.date + ')' : ''}`;
  const rawBody = currentBody().trim();
  const excerpt = rawBody.length > 520 ? rawBody.slice(0, 520).trimEnd() + '…\n（完整詳盡內容請見檔案或雲端連結）' : rawBody;
  const parts = [titleLine];
  if (exportedFileName) parts.push(`檔案：${exportedFileName}`);
  if (excerpt) parts.push('', excerpt);
  if (receipt?.dest) {
    parts.push('', `Google Drive 歸檔資料夾：https://drive.google.com/drive/folders/${encodeURIComponent(receipt.dest)}`);
  }
  const msg = parts.join('\n').trim();
  if (!msg) return say('尚無會議內容可分享至 LINE');
  const lineUrl = 'https://line.me/R/share?text=' + encodeURIComponent(msg);
  // iOS 桌面 PWA standalone 模式下使用 location.href 最能穩定喚起原生 LINE App
  if (window.navigator?.standalone) {
    window.location.href = lineUrl;
  } else {
    window.open(lineUrl, '_blank', 'noopener');
  }
}

// (B) 匯出／系統分享檔案 — 嚴格僅傳 { files: [f] }，絕不混入 text 或 title（符合 iOS Safari Web Share 規範）
async function shareAsset(a) {
  const data = await Storage.get('files', a.id);
  if (!data) throw Error('找不到本機檔案');
  const lower = String(a.name || '').toLowerCase();
  const safeMime = lower.endsWith('.pdf')
    ? 'application/pdf'
    : lower.endsWith('.docx')
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : (data.type || a.type || 'application/octet-stream');
  const f = new File([data], a.name, { type: safeMime });
  if (navigator.canShare?.({ files: [f] })) {
    try {
      await navigator.share({ files: [f] });
    } catch (err) {
      if (err?.name !== 'AbortError') throw err;
    }
  } else {
    downloadBlob(data, a.name);
    say('此環境不支援系統分享檔案，已直接下載至本機');
  }
}

async function exportDoc(isWord) {
  if (!currentBody().trim()) throw Error('請先完成整理或填入內文再匯出');
  const leaks = findPrivateMemoLeak(currentBody());
  if (leaks.length && !confirm(`偵測到內文含私人備註字樣「${leaks[0].slice(0, 20)}」，確定仍要匯出嗎？（建議取消並先刪除）`)) return;
  if (busyIO) throw Error('正在產生檔案，請稍候');

  busyIO = true;
  $('word').disabled = $('pdf').disabled = true;
  try {
    const snap = structuredClone(recordForExport());
    const rows = await rowsWithPhotos(snap);
    const blob = await (isWord ? wordFile(rows) : pdfFile(rows));
    if (snap.rev !== m.rev) throw Error('匯出期間內文已變更，請重新點擊匯出');
    const name = buildExportFilename(snap, isWord ? '.docx' : '.pdf');
    keepVersion();
    const asset = await attachFile(blob, name, true);
    downloadBlob(blob, name);
    $('generated').innerHTML =
      `<div class="feedback-bar">已匯出：${esc(name)}</div>
       <div class="buttons">
         <button id="sendLine" class="line-btn sm">LINE 分享（文字／雲端連結）</button>
         <button id="sendFile" class="secondary sm">匯出／系統分享檔案</button>
         <button id="again" class="sm">再次下載</button>
       </div>
       <p class="hint" style="margin-top:6px">iOS 傳送 PDF／Word 至 LINE：點「匯出／系統分享檔案」→ 選「儲存到檔案」後即可從 LINE 傳送。</p>`;
    on('sendLine', () => shareToLine(name));
    on('sendFile', () => shareAsset(asset));
    on('again', () => downloadBlob(blob, name));
    say(`已產生 ${name}`);
  } finally {
    busyIO = false;
    $('word').disabled = $('pdf').disabled = false;
  }
}

on('word', () => exportDoc(true));
on('pdf', () => exportDoc(false));
on('shareLineBtn', () => shareToLine());
on('print', () => window.print());
on('copy', async () => { await copyTextSafe($('paper').innerText); say('已複製正式文件純文字'); });

// ===== 附件、匯入 TXT 與現場錄音 =====
async function attachFile(blob, name, isOutput = false, extra = {}) {
  const a = { id: Storage.uid(), name, type: blob.type || 'application/octet-stream', size: blob.size, output: isOutput, ...extra };
  await Storage.put('files', a.id, blob);
  m.assets.push(a);
  m.audioCount = m.assets.filter(x => !x.output && /^(audio|video)\//.test(x.type || '')).length;
  await saveMeta(true, !isOutput);
  await renderMedia();
  return a;
}

async function handleIncomingFiles(files, asTextOnly = false) {
  if (busyIO) return say('請等前一批檔案處理完成');
  busyIO = true;
  let addedAudioName = '';
  try {
    for (const f of files) {
      if (!f.size) throw Error(`空白檔案「${f.name}」未加入`);
      const isTxt = asTextOnly || /\.(txt|srt|md|vtt|csv)$/i.test(f.name);
      if (isTxt) {
        const txt = (await f.text()).trim();
        if (txt) {
          const nextOrder = segments.length ? Math.max(...segments.map(s => s.order)) + 1 : 0;
          const res = await Storage.commitSegmentAtomic(m, {
            kind: 'transcript',
            label: `匯入：${f.name}`,
            order: nextOrder,
            rawText: txt,
            text: txt
          });
          m = res.meeting;
          segments.push(res.seg);
          updateMeetingHeader();
          renderSegments();
          say(`已將「${f.name}」（${txt.length.toLocaleString()} 字）匯入為第 ${activeSegments().length} 段`);
        }
      }
      const isAudio = /^(audio\/)/.test(f.type || '') || /\.(mp3|wav|m4a|aac|ogg|flac|webm)$/i.test(f.name);
      const normType = isAudio ? AudioSplitter.normalizeAudioMime(f, f.name) : (f.type || 'application/octet-stream');
      const typedBlob = f.type === normType ? f : new Blob([f], { type: normType });
      await attachFile(typedBlob, f.name, false);
      if (isAudio) addedAudioName = f.name;
    }
    if (addedAudioName) {
      say(`已加入錄音檔「${addedAudioName}」，點「一鍵自動轉逐字稿」即可自動切割轉錄並整理會議紀錄！`, 6000);
    }
  } finally {
    busyIO = false;
  }
}

for (const [btnId, inputId] of [['files', 'choose'], ['uploadAudioQuick', 'audioPick'], ['camera', 'snap'], ['importText', 'txt']]) {
  on(btnId, () => $(inputId).click());
  $(inputId).onchange = e => {
    handleIncomingFiles([...e.target.files], inputId === 'txt').catch(fail);
    e.target.value = '';
  };
}
$('drop').ondragover = e => { e.preventDefault(); $('drop').classList.add('over'); };
$('drop').ondragleave = () => $('drop').classList.remove('over');
$('drop').ondrop = e => { e.preventDefault(); $('drop').classList.remove('over'); handleIncomingFiles([...e.dataTransfer.files]).catch(fail); };

async function renderMedia() {
  const id = ++mediaRenderId;
  for (const u of mediaUrls) URL.revokeObjectURL(u);
  mediaUrls = [];
  mediaUrlByAssetId.clear();
  for (const k of ['attachments', 'playback', 'photos']) $(k).replaceChildren();

  const srcAssets = (m.assets || []).filter(a => !a.output);
  $('amount').textContent = `${srcAssets.length} 個`;

  for (const a of (m.assets || [])) {
    const row = document.createElement('div');
    row.className = 'item';
    const durBadge = a.durationSec ? ` · ${fmtDur(a.durationSec)}` : '';
    row.innerHTML = `<strong>${esc(a.name)}</strong><br><small>${a.output ? '匯出存檔 · ' : ''}${fmtSize(a.size)}${esc(durBadge)}</small><div class="buttons"><button class="sm">下載</button><button class="sm">系統分享</button><button class="sm">移出</button></div>`;
    const [dl, sh, rm] = row.querySelectorAll('button');
    dl.onclick = async () => downloadBlob(await Storage.get('files', a.id), a.name);
    sh.onclick = () => shareAsset(a).catch(fail);
    rm.onclick = () => {
      if (!confirm('從本場會議移出此檔案？（不刪除既有雲端備份）')) return;
      m.assets = m.assets.filter(z => z.id !== a.id);
      m.audioCount = m.assets.filter(x => !x.output && /^(audio|video)\//.test(x.type || '')).length;
      saveMeta(true, false);
      renderMedia();
    };
    $('attachments').append(row);

    if (!/^(audio|video|image)\//.test(a.type || '')) continue;
    const blob = await Storage.get('files', a.id);
    if (id !== mediaRenderId) return;
    if (!blob) continue;
    const u = URL.createObjectURL(blob);
    mediaUrls.push(u);
    mediaUrlByAssetId.set(a.id, u);

    if (a.type.startsWith('image/')) {
      const img = new Image();
      img.src = u;
      img.alt = a.name;
      row.prepend(img);

      const box = document.createElement('div');
      box.className = 'item';
      box.innerHTML = `<label class="check"><input type="checkbox"><span>附上 ${esc(a.name)}</span></label><input placeholder="照片圖說（選填）">`;
      box.prepend(img.cloneNode());
      const [c, t] = box.querySelectorAll('input');
      c.checked = !!a.include;
      t.value = a.caption || '';
      c.onchange = () => { a.include = c.checked; saveMeta(true, false); if (currentPage === 'output') renderPaper(); };
      t.oninput = () => { a.caption = t.value; saveMeta(true, false); if (currentPage === 'output') renderPaper(); };
      $('photos').append(box);
    } else {
      const mediaEl = document.createElement(a.type.split('/')[0]);
      mediaEl.src = u;
      mediaEl.controls = true;
      // 大於 20 MB 的音檔設 preload="none"，避免手機瀏覽器預載整檔造成記憶體暴增
      mediaEl.preload = a.size > 20 * 1024 * 1024 ? 'none' : 'metadata';
      row.prepend(mediaEl);
      const box = document.createElement('div');
      box.className = 'item';
      box.textContent = a.name;
      box.append(mediaEl.cloneNode());
      $('playback').append(box);
    }
  }
  if (!$('photos').children.length) $('photos').innerHTML = '<p class="hint">尚未加入照片。</p>';
  renderAudioAutoPanel();
}

// 現場錄音（保留原有 5 秒暫存與中斷復原能力）
let rec = null, stream = null, display = null, ac = null, meter = null, started = 0, elapsed = 0, recSession = '', seq = 0, recQueue = Promise.resolve(), wake = null;
const isRecording = () => !!rec;

function paintWave() {
  const canvas = $('wave');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const samples = new Uint8Array(128);
  if (meter) meter.getByteTimeDomainData(samples);
  ctx.clearRect(0, 0, 600, 78);
  ctx.fillStyle = '#a0d6b2';
  for (let i = 0; i < 75; i++) {
    const h = meter ? 4 + Math.min(70, Math.abs(samples[i] - 128) * 3) : 3;
    ctx.fillRect(i * 8, 39 - h / 2, 4, h);
  }
  if (rec) {
    const s = Math.floor((elapsed + (rec.state === 'recording' ? performance.now() - started : 0)) / 1000);
    $('time').textContent = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':');
    requestAnimationFrame(paintWave);
  }
}

function releaseRec() {
  [stream, display].forEach(s => s?.getTracks().forEach(t => t.stop()));
  stream = display = null; meter = null; ac?.close(); ac = null; wake?.release(); wake = null;
}
async function keepScreenOn() { try { wake = await navigator.wakeLock.request('screen'); } catch {} }
function stopRecording() {
  if (rec && rec.state !== 'inactive') {
    if (rec.state === 'recording') {
      elapsed += performance.now() - started;
      try { rec.requestData(); } catch {}
    }
    rec.stop();
    $('record').disabled = true;
    $('recstate').textContent = '封存完整音檔中…';
  }
}

function pickRecordingFormat() {
  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|Edg|CriOS|FxiOS/i.test(ua);
  // iOS / Safari 優先原生 audio/mp4，避免誤選 WebM 或空 MIME 造成容器損毀
  const candidates = (isIOS || isSafari)
    ? ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/aac', 'audio/webm;codecs=opus', 'audio/webm']
    : ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm'];
  let mime = '';
  for (const t of candidates) {
    try { if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(t)) { mime = t; break; } } catch {}
  }
  const isMp4 = isIOS || isSafari || mime.includes('mp4') || mime.includes('aac');
  return { mime, isMp4, isIOS };
}

async function recoverRecordingChunks() {
  const keys = await Storage.getAllKeys('chunks');
  for (const prefix of new Set(keys.map(k => String(k).split(':')[0]))) {
    if (!confirm('偵測到上次未封存的錄音片段，是否嘗試復原至原會議？')) continue;
    const parts = keys.filter(k => String(k).startsWith(prefix + ':')).sort();
    const head = await Storage.get('chunks', parts[0]);
    const target = head ? await Storage.get('meetings', head.mid) : null;
    if (!target) continue;
    await switchToMeeting(target, 'source');
    const blobs = [];
    for (const key of parts) blobs.push((await Storage.get('chunks', key)).blob);
    await attachFile(new Blob(blobs, { type: head.type }), `復原錄音_${prefix.slice(0, 6)}${head.type.includes('mp4') ? '.m4a' : '.webm'}`);
    if (storageOK) for (const key of parts) await Storage.del('chunks', key);
  }
}

on('record', async () => {
  if (rec) return stopRecording();
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw Error('此瀏覽器不支援網頁錄音，請改用手機內建錄音後匯入');
  $('record').disabled = true;
  try {
    if ($('system').checked) {
      display = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
      if (!display.getAudioTracks().length) throw Error('未分享系統聲音，請勾選分享音訊');
    }
    stream = await navigator.mediaDevices.getUserMedia({ audio: $('mic').value ? { deviceId: { exact: $('mic').value } } : true });
    ac = new AudioContext(); await ac.resume();
    meter = ac.createAnalyser(); meter.fftSize = 256;
    const src = ac.createMediaStreamSource(stream); src.connect(meter);
    let audio = stream;
    if (display) {
      const mix = ac.createMediaStreamDestination();
      src.connect(mix); ac.createMediaStreamSource(display).connect(mix);
      audio = mix.stream; display.getVideoTracks()[0].onended = stopRecording;
    }

    const fmt = pickRecordingFormat();
    const recOpts = fmt.mime ? { mimeType: fmt.mime } : {};
    // 僅對非 MP4（WebM）指定 bitrate；iOS/Safari MP4 沿用系統原生 AAC 設定避免掉幀
    if (!fmt.isMp4) recOpts.audioBitsPerSecond = 48000;
    rec = new MediaRecorder(audio, recOpts);

    recSession = Storage.uid(); seq = 0; recQueue = Promise.resolve(); elapsed = 0;
    const blobs = [], ids = [];
    const useChunkedStorage = !fmt.isMp4;

    rec.ondataavailable = e => {
      if (!e.data || !e.data.size) return;
      blobs.push(e.data);
      if (useChunkedStorage) {
        const key = recSession + ':' + String(seq++).padStart(8, '0');
        ids.push(key);
        const rawType = (rec?.mimeType || e.data.type || fmt.mime || 'audio/webm').split(';')[0];
        const info = { blob: e.data, type: rawType, mid: m.id };
        recQueue = recQueue.then(() => Storage.put('chunks', key, info)).catch(() => {
          $('recstate').textContent = '暫存失敗，請停止並下載'; stopRecording();
        });
      }
    };

    rec.onstop = async () => {
      // 先等所有暫存與最終 ondataavailable 寫入完成，再釋放麥克風音軌，確保尾端不截斷
      await recQueue;
      const recordedSec = Math.max(1, Math.round(elapsed / 1000));
      const rawType = String(rec?.mimeType || blobs[0]?.type || fmt.mime || '').split(';')[0].trim().toLowerCase();
      const finalIsMp4 = fmt.isMp4 || rawType.includes('mp4') || rawType.includes('aac') || rawType.includes('m4a');
      const finalMime = finalIsMp4 ? 'audio/mp4' : (rawType.startsWith('audio/') ? rawType : 'audio/webm');
      const blob = new Blob(blobs, { type: finalMime });
      const name = `現場錄音_${Storage.localToday()}_${recSession.slice(0, 6)}${finalIsMp4 ? '.m4a' : '.webm'}`;
      releaseRec();
      try {
        if (!blob.size) throw Error('錄音無內容，請檢查麥克風權限');
        await attachFile(blob, name, false, { durationSec: recordedSec });
        for (const key of ids) await Storage.del('chunks', key);
        $('recstate').textContent = `已封存（${fmtDur(recordedSec)} · ${fmtSize(blob.size)}），可直接試聽`;
        say(`錄音已完成（${fmtDur(recordedSec)} · ${fmtSize(blob.size)}），請於上方播放試聽或點轉逐字稿！`, 5500);
      } catch (e) {
        if (blob.size) downloadBlob(blob, name);
        $('recstate').textContent = '請確認已下載音檔'; fail(e);
      } finally {
        rec = null; $('record').disabled = false; $('record').classList.remove('live');
        $('record').innerHTML = icon('Mic') + '開始錄音'; $('pause').hidden = true; renderIcons(); paintWave();
      }
    };
    rec.onerror = () => { say('錄音裝置異常'); stopRecording(); };
    stream.getAudioTracks()[0].onended = stopRecording;

    // 關鍵修復：iOS/Safari MP4 不可使用 5000ms timeslice（避免拼接多個 moov 造成只解碼前 5 秒），改單一完整封裝；WebM 維持 5 秒防中斷暫存
    if (useChunkedStorage) rec.start(5000);
    else rec.start();

    started = performance.now(); keepScreenOn(); paintWave();
    $('pause').hidden = false; $('pause').textContent = '暫停';
    $('record').textContent = '結束錄音'; $('record').classList.add('live');
    $('recstate').textContent = fmt.isMp4 ? '錄音中（iOS 完整封裝模式）' : '錄音中';
  } catch (e) {
    releaseRec(); rec = null; throw e;
  } finally {
    $('record').disabled = false;
  }
});

on('pause', () => {
  if (rec?.state === 'recording') {
    elapsed += performance.now() - started; rec.pause(); $('pause').textContent = '繼續'; $('recstate').textContent = '已暫停';
  } else if (rec?.state === 'paused') {
    started = performance.now(); rec.resume(); $('pause').textContent = '暫停'; $('recstate').textContent = '錄音中';
  }
});
navigator.mediaDevices?.enumerateDevices?.().then(devs => {
  devs.filter(d => d.kind === 'audioinput' && d.deviceId).forEach((d, i) => $('mic').add(new Option(d.label || `麥克風 ${i + 1}`, d.deviceId)));
}).catch(() => {});
paintWave();

// ===== 5. Google Drive 自動歸檔、跨裝置接續與設定頁（含 Gemini API Key ＋ Google Client ID） =====
async function refreshCloudStatus() {
  const receipt = await Storage.get('receipts', m.id);
  $('cloud').innerHTML = icon(Drive.valid() ? 'CloudCheck' : 'Cloud') + '<span>' + (Drive.valid() ? '已連結 Drive' : '連結雲端硬碟') + '</span>';
  renderIcons();
  $('folder').hidden = !receipt?.dest;
  if (receipt?.dest) $('folder').href = 'https://drive.google.com/drive/folders/' + encodeURIComponent(receipt.dest);

  if (!backupRunning) {
    const synced = receipt && receipt.rev === m.rev && (!Drive.valid() || receipt.account === Drive.account);
    const line1 = synced ? `已自動歸檔至 Drive（${receipt.account}）` : '本機已存，雲端待歸檔';
    const line2 = !navigator.onLine
      ? '目前離線，恢復連線後將自動補傳'
      : (!Drive.valid() ? '連結 Google Drive 後可自動歸檔與跨裝置接續' : `${Drive.account} · ${opt.auto ? '自動增量歸檔開啟' : '手動歸檔'}`);
    $('backup').textContent = line1 + '\n' + line2;
  }
  if (currentPage === 'compose') renderAutoSummary();
}

async function syncAll(force = true) {
  if (!Drive.valid()) {
    if (force) openSettings();
    else await refreshCloudStatus();
    return;
  }
  if (backupRunning) {
    if (force) say('雲端歸檔進行中…');
    else scheduleSync();
    return;
  }
  await saveChain;
  backupRunning = true;
  let syncedCount = 0;
  const failed = [];
  try {
    const allM = (await Storage.getAll('meetings')).sort((a, b) => (b.updated || 0) - (a.updated || 0));
    for (const x of allM) {
      const segs = await Storage.getSegments(x.id, true);
      const hasContent = x.title || segs.length || (x.assets || []).length || Object.values(x.docs || {}).some(Boolean);
      if (!hasContent) continue;
      const oldReceipt = await Storage.get('receipts', x.id);
      if (oldReceipt?.rev === x.rev && oldReceipt.account === Drive.account && !force) continue;
      try {
        const receipt = await Drive.syncMeeting(
          x, segs, opt, oldReceipt,
          id => Storage.get('files', id),
          txt => { $('backup').textContent = `${displayTitle(x)}\n${txt}`; }
        );
        await Storage.put('receipts', x.id, receipt);
        if (receipt.dest && x.driveFolderId !== receipt.dest) {
          x.driveFolderId = receipt.dest;
          await Storage.put('meetings', x.id, x);
          if (x.id === m.id) m.driveFolderId = receipt.dest;
        }
        syncedCount++;
      } catch (e) {
        failed.push(`${displayTitle(x)}：${e.message}`);
        if (!Drive.valid() || !navigator.onLine) break;
      }
    }
  } finally {
    backupRunning = false;
    await refreshCloudStatus();
    if (currentPage === 'home') renderHome().catch(console.error);
  }
  if (failed.length) {
    $('backup').textContent = '部分歸檔未完成\n' + failed.join('\n');
    say('部分歸檔未完成，可稍後補傳');
  } else if (force) {
    say(syncedCount ? `已完成 ${syncedCount} 場會議自動歸檔` : '所有會議皆已為最新歸檔狀態');
  }
}
on('sync', () => syncAll(true));
window.addEventListener('online', () => { refreshCloudStatus(); scheduleSync(); });
window.addEventListener('offline', () => refreshCloudStatus());

on('homeFetchCloud', async () => {
  if (!Drive.valid()) return openSettings();
  const panel = $('remotePanel');
  const listEl = $('remoteList');
  panel.hidden = false;
  listEl.textContent = '正在讀取 Google Drive 雲端會議清單…';

  const items = await Drive.listRemoteMeetings();
  listEl.replaceChildren();
  if (!items.length) {
    listEl.innerHTML = '<p class="hint">雲端尚無已同步的 V4 會議。</p>';
    return;
  }

  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'entry';
    row.innerHTML =
      `<div><strong>${esc(item.appProperties?.label || item.name)}</strong> <span class="badge neutral">${item.isV2 ? 'V4.1' : 'Alpha1 舊備份'}</span><br>
       <small>最後更新：${esc(new Date(item.modifiedTime).toLocaleString('zh-TW'))}</small></div>
       <div class="buttons">
         <button class="primary sm pull-same">接續此會議</button>
         <button class="sm pull-copy">另存副本</button>
       </div>`;
    row.querySelector('.pull-same').onclick = () => pullRemoteMeeting(item, false).catch(fail);
    row.querySelector('.pull-copy').onclick = () => pullRemoteMeeting(item, true).catch(fail);
    listEl.append(row);
  }
});
on('closeRemote', () => { $('remotePanel').hidden = true; });

async function pullRemoteMeeting(item, asCopy) {
  if (isRecording() || busyIO) throw Error('請稍候再讀取雲端資料');
  busyIO = true;
  try {
    say('正在下載雲端會議資料…');
    const pack = JSON.parse(await (await Drive.download(item.id)).text());
    const isV2 = pack.format === 'yl-v4-a2';
    if (!isV2 && pack.format !== 'yl-v4') throw Error('無法辨識的雲端備份格式');

    let remoteMeeting = { ...Storage.createMeeting({ id: pack.meeting.id }), ...pack.meeting, schemaVersion: 2 };
    let remoteSegs = [];

    if (isV2) {
      for (const idxItem of (pack.segmentsIndex || [])) {
        if (!idxItem.remoteId) continue;
        const seg = JSON.parse(await (await Drive.download(idxItem.remoteId)).text());
        remoteSegs.push(seg);
      }
    } else if (pack.meeting.notes && pack.meeting.notes.trim()) {
      remoteSegs.push({
        id: Storage.uid(),
        meetingId: remoteMeeting.id,
        kind: 'legacy',
        label: '舊版逐字稿與筆記',
        order: 0,
        rawText: pack.meeting.notes,
        text: pack.meeting.notes,
        hash: Storage.textHash(pack.meeting.notes),
        included: true,
        deleted: false,
        syncState: 'synced',
        conflict: null,
        createdAt: remoteMeeting.updated || Date.now(),
        updatedAt: remoteMeeting.updated || Date.now()
      });
    }

    for (const a of (remoteMeeting.assets || [])) {
      const localFile = await Storage.get('files', a.id);
      if (!localFile && pack.remote?.[a.id]) {
        const blob = await Drive.download(pack.remote[a.id]);
        await Storage.put('files', a.id, blob);
      }
    }

    if (pack.terms && opt.terms !== pack.terms && confirm('是否一併更新本機專有名詞庫？')) {
      opt.terms = String(pack.terms);
      await Storage.put('config', 'options', opt);
    }

    if (asCopy) {
      const newId = Storage.uid();
      remoteMeeting.id = newId;
      remoteMeeting.driveFolderId = '';
      remoteMeeting.rev = Storage.uid();
      remoteMeeting.updated = Date.now();
      remoteSegs = remoteSegs.map(s => ({ ...s, id: Storage.uid(), meetingId: newId, syncState: 'pending', conflict: null }));
      await Storage.saveMeeting(remoteMeeting);
      for (const s of remoteSegs) await Storage.put('segments', undefined, s);
      await switchToMeeting(remoteMeeting, 'source');
      say('已還原為本機新副本');
      return;
    }

    const localExisting = await Storage.get('meetings', remoteMeeting.id);
    if (!localExisting) {
      await Storage.saveMeeting(remoteMeeting);
      for (const s of remoteSegs) await Storage.put('segments', undefined, { ...s, syncState: 'synced', conflict: null });
      await switchToMeeting(remoteMeeting, 'source');
      say(`已從雲端接續「${displayTitle(remoteMeeting)}」（共 ${remoteSegs.filter(s => !s.deleted).length} 段）`);
    } else {
      const localSegs = await Storage.getSegments(remoteMeeting.id, true);
      const { merged, conflicts } = Drive.mergeSegments(localSegs, remoteSegs);
      const mergedMeeting = {
        ...remoteMeeting,
        ...localExisting,
        driveFolderId: remoteMeeting.driveFolderId || localExisting.driveFolderId || '',
        docs: { ...(remoteMeeting.docs || {}), ...(localExisting.docs || {}) },
        segmentCount: merged.filter(s => !s.deleted).length,
        segmentChars: merged.filter(s => !s.deleted).reduce((sum, s) => sum + (s.text?.length || 0), 0),
        updated: Date.now()
      };
      await Storage.saveMeeting(mergedMeeting);
      for (const s of merged) await Storage.put('segments', undefined, s);
      await switchToMeeting(mergedMeeting, 'source');
      say(conflicts
        ? `已合併雲端更新，其中 ${conflicts} 段有版本衝突，請在下方選擇保留版`
        : '已與雲端版本無縫合併');
    }
  } finally {
    busyIO = false;
  }
}

function buildModelOptionsHtml(selectedId) {
  const merged = [];
  const seen = new Set();
  for (const list of [opt.discoveredModels || [], GeminiEngine.AVAILABLE_MODELS]) {
    for (const item of list) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  }
  if (selectedId && !seen.has(selectedId)) {
    merged.unshift({ id: selectedId, label: selectedId });
  }
  return merged.map(x => `<option value="${esc(x.id)}">${esc(x.label)}</option>`).join('');
}

async function openSettings(focusKey = false) {
  const online = location.protocol === 'https:' || location.hostname === 'localhost';
  const v1Key = await Storage.get('config', 'latestV1Backup');

  modal('設定｜Gemini API、Google Drive 與專有名詞',
    `<p class="hint">沿用您既有的 Gemini API Key 與 Google OAuth Client ID，純前端瀏覽器直接呼叫（不需任何付費雲端後端）。API Key 僅保存在本機瀏覽器，絕不備份至雲端或寫入文件。</p>
     <label>Gemini API Key
       <div class="key-input-row">
         <input id="optGeminiKey" type="password" autocomplete="off" placeholder="貼上您原有的 AIza... 金鑰">
         <button type="button" id="toggleKeyVis" class="sm">顯示</button>
         <button type="button" id="detectModelsBtn" class="secondary sm">偵測可用模型</button>
       </div>
     </label>
     <p id="modelDetectMsg" class="hint"></p>
     <label>錄音轉逐字稿模型（預設 Gemini 3.5 Flash-Lite：極速且支援中／英／泰混語）
       <select id="optTranscribeModel">${buildModelOptionsHtml(opt.transcribeModel)}</select>
     </label>
     <label>會議紀錄整理模型（預設 Gemini 3.5 Pro；遇 404 會自動偵測可用模型接手）
       <select id="optGeminiModel">${buildModelOptionsHtml(opt.geminiModel)}</select>
     </label>
     <label>專有名詞庫（每行一項，自動套用於轉錄與整理）
       <textarea rows="4" id="optTerms" placeholder="例如：&#10;設備型號｜AD3&#10;泰國廠｜Rayong Plant&#10;林總｜林志明總經理"></textarea>
     </label>
     <hr style="border:none;border-top:1px solid var(--edge);margin:6px 0">
     <label>Google OAuth 用戶端 ID（Google Drive 自動歸檔用）<input id="optClient" placeholder="xxxx.apps.googleusercontent.com"></label>
     <label>Google Drive 根資料夾名稱<input id="optRoot"></label>
     <label class="check"><input type="checkbox" id="optAutoArchive"><span>整理完成後自動產出 Word／PDF 並歸檔至該場 Drive 資料夾</span></label>
     <label class="check"><input type="checkbox" id="optAuto"><span>連結後自動增量同步本機會議</span></label>
     <label class="check"><input type="checkbox" id="optMedia"><span>同步原始錄音與影音附件至私人 Drive</span></label>
     <label class="check"><input type="checkbox" id="optMemo"><span>同步私人備註至私人 Drive（仍嚴格排除於 Gemini 與正式檔）</span></label>
     <div class="buttons" style="margin-top:10px">
       <button id="applyOpt" class="secondary">儲存設定</button>
       <button id="loginDrive" class="primary" disabled>連結 Google Drive</button>
     </div>
     ${v1Key ? '<div style="margin-top:8px"><button id="restoreV1Btn" class="link">回復 Alpha1 舊版資料快照</button></div>' : ''}
     <p id="configMsg" class="hint"></p>`);

  $('optGeminiKey').value = opt.geminiKey || '';
  $('optTranscribeModel').value = opt.transcribeModel || GeminiEngine.DEFAULT_TRANSCRIBE_MODEL;
  $('optGeminiModel').value = opt.geminiModel || GeminiEngine.DEFAULT_MODEL;
  $('optTerms').value = opt.terms || '';
  $('optClient').value = opt.client || '';
  $('optRoot').value = opt.root || 'AI會議錄音與歸檔';
  $('optAutoArchive').checked = opt.autoArchive !== false;
  $('optAuto').checked = opt.auto !== false;
  $('optMedia').checked = opt.backupMedia !== false;
  $('optMemo').checked = opt.backupMemo !== false;

  on('toggleKeyVis', () => {
    const inp = $('optGeminiKey');
    const showing = inp.type === 'text';
    inp.type = showing ? 'password' : 'text';
    $('toggleKeyVis').textContent = showing ? '顯示' : '隱藏';
  });

  on('detectModelsBtn', async () => {
    const key = $('optGeminiKey').value.trim();
    if (!key) { $('modelDetectMsg').textContent = '請先填入 Gemini API Key'; return; }
    $('detectModelsBtn').disabled = true;
    $('modelDetectMsg').textContent = '正在向 Google 查詢您這把金鑰可用的真實模型清單…';
    try {
      const list = await GeminiEngine.listAvailableModels(key);
      if (!list.length) throw Error('未偵測到支援 generateContent 的 Gemini 模型');
      opt.discoveredModels = list;
      const bestTr = GeminiEngine.pickBestModel(list, 'transcribe') || GeminiEngine.DEFAULT_TRANSCRIBE_MODEL;
      const bestMin = GeminiEngine.pickBestModel(list, 'minutes') || bestTr;
      $('optTranscribeModel').innerHTML = buildModelOptionsHtml(bestTr);
      $('optGeminiModel').innerHTML = buildModelOptionsHtml(bestMin);
      $('optTranscribeModel').value = bestTr;
      $('optGeminiModel').value = bestMin;
      $('modelDetectMsg').textContent = `✓ 偵測成功！共找到 ${list.length} 個可用模型，已自動選定：轉錄 ${bestTr}、整理 ${bestMin}（請點「儲存設定」生效）`;
    } catch (e) {
      $('modelDetectMsg').textContent = '偵測失敗：' + (e.message || e);
    } finally {
      if ($('detectModelsBtn')) $('detectModelsBtn').disabled = false;
    }
  });

  if (focusKey) setTimeout(() => $('optGeminiKey')?.focus(), 80);

  const persistOpt = async () => {
    const old = opt;
    if (Drive.busy) throw Error('請等同步完成再修改設定');
    opt = {
      geminiKey: $('optGeminiKey').value.trim(),
      transcribeModel: $('optTranscribeModel').value || GeminiEngine.DEFAULT_TRANSCRIBE_MODEL,
      geminiModel: $('optGeminiModel').value || GeminiEngine.DEFAULT_MODEL,
      discoveredModels: opt.discoveredModels || [],
      client: $('optClient').value.trim(),
      root: $('optRoot').value.trim() || 'AI會議錄音與歸檔',
      terms: $('optTerms').value,
      autoArchive: $('optAutoArchive').checked,
      auto: $('optAuto').checked,
      backupMedia: $('optMedia').checked,
      backupMemo: $('optMemo').checked
    };
    if (Drive.valid() && (old.client !== opt.client || old.root !== opt.root)) Drive.logout();
    await Storage.put('config', 'options', opt);
    renderAutoSummary();
    renderAudioAutoPanel();
  };

  on('applyOpt', async () => { await persistOpt(); closeModal(); say('設定已存本機'); });

  if (v1Key) {
    on('restoreV1Btn', async () => {
      if (!confirm('確定回復至升級前的 Alpha1 舊版資料快照？')) return;
      const cnt = await Storage.restoreLatestV1Backup();
      closeModal();
      say(`已回復 ${cnt} 場 Alpha1 舊版資料，請重新整理頁面`);
    });
  }

  if (Drive.valid()) {
    $('loginDrive').disabled = false;
    $('loginDrive').textContent = '中斷 Drive 連結';
    $('configMsg').textContent = '目前已登入：' + Drive.account;
    on('loginDrive', () => { Drive.logout(); closeModal(); refreshCloudStatus(); say('已中斷雲端連結'); });
  } else if (online) {
    Drive.load().then(() => { if ($('loginDrive')) $('loginDrive').disabled = false; }).catch(e => { if ($('configMsg')) $('configMsg').textContent = e.message; });
    on('loginDrive', async () => {
      const cid = $('optClient').value.trim();
      if (!cid.endsWith('.apps.googleusercontent.com')) {
        $('configMsg').textContent = '請輸入有效的 Google OAuth 網頁用戶端 ID';
        return;
      }
      try {
        const conn = Drive.login(cid);
        await persistOpt();
        await conn;
        closeModal();
        await refreshCloudStatus();
        if (opt.auto) await syncAll(false);
        say('已連結 Google Drive，之後整理完成將自動歸檔');
      } catch (e) {
        if ($('configMsg')) $('configMsg').textContent = e.message;
        else fail(e);
      }
    });
  } else {
    $('configMsg').textContent = '目前為本機檔案模式，Google Drive 登入需透過 localhost 或 HTTPS 網址開啟。';
  }
}

on('cloud', () => openSettings(false));
on('settings', () => openSettings(false));

document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushDraftNow();
  else scheduleSync();
});
window.addEventListener('beforeunload', e => {
  flushDraftNow();
  if (isRecording() || busyIO || activeAutoJob || activeTranscribeJob || !storageOK) {
    e.preventDefault();
    e.returnValue = '';
  }
});

renderIcons();
window.addEventListener('DOMContentLoaded', () => {
  init().catch(e => { $('local').textContent = '儲存未啟用'; fail(e); });
});
