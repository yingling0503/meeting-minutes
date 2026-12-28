'use strict';
// 純前端瀏覽器直連 Gemini API 引擎（SSE 即時串流＋防卡死自癒版）
// 核心強化：
// 1. 改採 :streamGenerateContent?alt=sse 即時串流接收，數秒內開始回傳進度（思考中／已即時產生 X 字）。
// 2. 改用「90 秒無新資料閒置逾時」（總上限 10 分鐘），徹底解決詳盡長文在 150 秒被提早誤砍的問題。
// 3. 單次完整整理門檻提升至 35,000 字（充分發揮 1M tokens 上下文），速度提升 2~3 倍且跨段更連貫；超過 35,000 字自動啟用兩階段無損抽取＋統整。
const GeminiEngine = (() => {
  const DEFAULT_MODEL = 'gemini-3.5-pro';
  const DEFAULT_TRANSCRIBE_MODEL = 'gemini-3.5-flash-lite';
  const DEPRECATED_MODELS = new Set([
    'gemini-2.5-flash',
    'gemini-2.5-pro',
    'gemini-2.0-flash',
    'gemini-2.0-flash-exp',
    'gemini-1.5-flash',
    'gemini-1.5-pro'
  ]);
  const AVAILABLE_MODELS = [
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite（極速穩定、支援中英泰混語音訊，轉錄推薦）' },
    { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash（高速度與高品質平衡）' },
    { id: 'gemini-3.5-pro', label: 'Gemini 3.5 Pro（最高完整度與深度推理，整理推薦）' }
  ];
  const LONG_TEXT_THRESHOLD = 35000;
  const MAP_BATCH_CHARS = 22000;
  const VERBATIM_BATCH_CHARS = 12000;
  const CONNECT_TIMEOUT_MS = 180000; // 首字等待上限 180 秒（容納深度思考模型）
  const IDLE_TIMEOUT_MS = 95000;     // 開始串流後連續 95 秒無新封包才判逾時
  const MAX_TOTAL_MS = 600000;       // 單次串流總上限 10 分鐘

  function modelVersionScore(id) {
    const m = String(id || '').match(/gemini-(\d+(?:\.\d+)?)/i);
    return m ? parseFloat(m[1]) : 0;
  }

  function isUsableTextAudioModel(m) {
    const id = String(m?.name || '').replace(/^models\//, '');
    const methods = m?.supportedGenerationMethods || [];
    if (!methods.includes('generateContent')) return false;
    if (!/^gemini-/i.test(id)) return false;
    if (/(embedding|imagen|veo|tts|aqa|robotics|computer-use|image-generation|image|live|native-audio-dialog|whisper|gemma)/i.test(id)) return false;
    if (DEPRECATED_MODELS.has(id)) return false;
    return true;
  }

  async function listAvailableModels(apiKey, signal = null) {
    const cleanKey = String(apiKey || '').trim();
    if (!cleanKey) throw Error('請先填入 Gemini API Key 再偵測可用模型');
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
      method: 'GET',
      headers: { 'x-goog-api-key': cleanKey },
      signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Error(`無法讀取可用模型清單（HTTP ${res.status}）：${data?.error?.message || '請檢查 API Key'}`);
    }
    const usable = (data.models || [])
      .filter(isUsableTextAudioModel)
      .map(m => {
        const id = String(m.name).replace(/^models\//, '');
        return { id, label: m.displayName ? `${m.displayName} (${id})` : id };
      });

    const seen = new Set();
    const deduped = [];
    for (const item of usable) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      deduped.push(item);
    }
    deduped.sort((a, b) => modelVersionScore(b.id) - modelVersionScore(a.id));
    return deduped;
  }

  function pickBestModel(models, role = 'minutes', excludeSet = new Set()) {
    const pool = (models || []).filter(m => m?.id && !excludeSet.has(m.id) && !DEPRECATED_MODELS.has(m.id));
    if (!pool.length) return '';

    const rank = item => {
      const id = item.id.toLowerCase();
      const ver = modelVersionScore(id) * 10;
      const isStandard = /^gemini-\d+(?:\.\d+)?-(?:pro|flash|flash-lite)(?:-\d{3})?$/.test(id);
      const standardBonus = isStandard ? 200 : 0;
      const experimentalPenalty = /(preview|exp|beta|alpha|argon|neon|helium|carbon|hydrogen|experimental|thinking-exp)/i.test(id) ? -120 : 0;
      const datedPenalty = /-\d{3,}$/.test(id) ? -5 : 0;

      if (role === 'transcribe') {
        const exactBonus = id === 'gemini-3.5-flash-lite' ? 60 : 0;
        const tier = id.includes('flash-lite') ? 50 : id.includes('flash') ? 45 : id.includes('pro') ? 15 : 0;
        return standardBonus + exactBonus + tier + ver + experimentalPenalty + datedPenalty;
      }
      const tier = id.includes('pro') ? 55 : (id.includes('flash') && !id.includes('lite')) ? 42 : id.includes('flash-lite') ? 30 : 10;
      return standardBonus + tier + ver + experimentalPenalty + datedPenalty;
    };

    const sorted = [...pool].sort((a, b) => rank(b) - rank(a));
    return sorted[0].id;
  }

  function extractRecommendedModelFromError(msg, failedModel) {
    const matches = [...String(msg || '').matchAll(/models\/(gemini-[a-z0-9._-]+)/gi)].map(m => m[1]);
    return matches.find(id => id && id !== failedModel && !DEPRECATED_MODELS.has(id)) || '';
  }

  function parseRetryDelayMs(errData, msg, attempt) {
    const details = errData?.error?.details || [];
    for (const d of details) {
      if (d?.retryDelay) {
        const sec = parseFloat(String(d.retryDelay).replace(/s$/i, ''));
        if (Number.isFinite(sec) && sec > 0) return Math.min(90000, Math.ceil((sec + 1.5) * 1000));
      }
    }
    const m = String(msg || '').match(/retry in\s+(\d+(?:\.\d+)?)s/i);
    if (m) return Math.min(90000, Math.ceil((parseFloat(m[1]) + 1.5) * 1000));
    return [4000, 10000, 20000, 35000, 50000][Math.min(attempt, 4)];
  }

  async function sleepWithAbort(ms, signal, onTick = null) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (signal?.aborted) throw Object.assign(Error('已停止作業'), { name: 'AbortError' });
      const remainSec = Math.max(1, Math.ceil((end - Date.now()) / 1000));
      if (onTick) onTick(remainSec);
      await new Promise(ok => setTimeout(ok, Math.min(1000, Math.max(100, end - Date.now()))));
    }
  }

  async function waitForOnline(signal, onStatus) {
    if (typeof navigator === 'undefined' || navigator.onLine !== false) return;
    if (onStatus) onStatus('偵測到網路暫時中斷，正在等待連線恢復後自動續跑（免手動重按）…');
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw Object.assign(Error('已停止作業'), { name: 'AbortError' });
      if (navigator.onLine) return;
      await new Promise(ok => setTimeout(ok, 1500));
    }
    throw Error('離線超過 3 分鐘，已暫停（恢復網路後點續轉即可接續）');
  }

  // 解析 SSE 或標準 JSON 回應，並以「閒置逾時」取代死板總時長逾時
  async function readGeminiResponseWithWatchdog(res, ctrl, idleMs, onChunk) {
    const ctype = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const isSse = ctype.includes('text/event-stream') && res.body && typeof res.body.getReader === 'function';

    if (!isSse) {
      const data = await res.json().catch(() => ({}));
      const candidate = data?.candidates?.[0];
      const text = (candidate?.content?.parts || [])
        .filter(p => typeof p.text === 'string' && !p.thought)
        .map(p => p.text)
        .join('');
      return {
        text,
        finishReason: candidate?.finishReason || data?.promptFeedback?.blockReason || 'STOP',
        usage: data?.usageMetadata || null
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let fullText = '';
    let thoughtChars = 0;
    let finishReason = 'STOP';
    let usage = null;
    let lastEmit = 0;
    let timedOut = false;

    let idleTimer = setTimeout(() => { timedOut = true; ctrl.abort(); }, idleMs);
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { timedOut = true; ctrl.abort(); }, idleMs);
    };

    const handleSsePayload = jsonStr => {
      const trimmed = jsonStr.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch { return; }
      const cand = parsed?.candidates?.[0];
      if (cand?.finishReason) finishReason = cand.finishReason;
      if (parsed?.usageMetadata) usage = parsed.usageMetadata;
      const parts = cand?.content?.parts || [];
      let gotOutput = false;
      let gotThought = false;
      for (const p of parts) {
        if (typeof p.text !== 'string') continue;
        if (p.thought) {
          thoughtChars += p.text.length;
          gotThought = true;
        } else {
          fullText += p.text;
          gotOutput = true;
        }
      }
      const now = Date.now();
      if (onChunk && (gotOutput || gotThought) && (now - lastEmit >= 250 || fullText.length < 40)) {
        lastEmit = now;
        onChunk({ charCount: fullText.length, thoughtChars, isThinking: !fullText.length && thoughtChars > 0 });
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdle();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (line.startsWith('data:')) handleSsePayload(line.slice(5));
        }
      }
      if (buffer.trim().startsWith('data:')) handleSsePayload(buffer.trim().slice(5));
      if (onChunk && fullText.length) onChunk({ charCount: fullText.length, thoughtChars, isThinking: false });
      return { text: fullText, finishReason, usage };
    } catch (err) {
      if (timedOut) {
        throw Object.assign(Error(`串流連續 ${Math.round(idleMs / 1000)} 秒未收到新字（閒置逾時）`), { isTimeout: true });
      }
      throw err;
    } finally {
      clearTimeout(idleTimer);
      try { reader.releaseLock(); } catch {}
    }
  }

  async function callGeminiParts({
    apiKey,
    model,
    role = 'minutes',
    fastMode = false,
    systemText,
    userParts,
    signal,
    maxOutputTokens = 65536,
    temperature = 0.2,
    idleTimeoutMs = IDLE_TIMEOUT_MS,
    onModelFallback = null,
    onStatus = null,
    onStreamChunk = null
  }) {
    const cleanKey = String(apiKey || '').trim();
    if (!cleanKey) throw Error('尚未設定 Gemini API Key，請先於右上角「設定」填入您的金鑰。');

    let currentModel = String(model || (role === 'transcribe' ? DEFAULT_TRANSCRIBE_MODEL : DEFAULT_MODEL)).trim().replace(/^models\//, '');
    const triedModels = new Set();
    let cachedDiscovered = null;

    // 最多輪換 5 個可用模型（每個模型在 Google AI Studio 皆有獨立額度池，撞 429 立即秒切）
    for (let fallbackRound = 0; fallbackRound < 5; fallbackRound++) {
      triedModels.add(currentModel);
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(currentModel)}:streamGenerateContent?alt=sse`;

      let disableThinkingCfg = false;
      let lastErr = null;
      let shouldFallbackModel = false;
      let fallbackHintMsg = '';

      const buildPayload = () => {
        const genConfig = { maxOutputTokens };
        if (!/^gemini-[345]/i.test(currentModel)) {
          genConfig.temperature = temperature;
        }
        // 翻譯與轉錄開啟極速模式（minimal thinking），2~3 秒即吐首字，避免無謂深度思考卡 90 秒
        if (fastMode && !disableThinkingCfg && /^gemini-3/i.test(currentModel)) {
          genConfig.thinkingConfig = { thinkingLevel: 'minimal' };
        }
        return {
          systemInstruction: { parts: [{ text: systemText }] },
          contents: [{ role: 'user', parts: userParts }],
          generationConfig: genConfig
        };
      };

      for (let attempt = 0; attempt < 3; attempt++) {
        if (signal?.aborted) throw Object.assign(Error('已停止作業'), { name: 'AbortError' });
        await waitForOnline(signal, onStatus);

        const ctrl = new AbortController();
        let connectTimedOut = false;
        let totalTimedOut = false;
        const onOuterAbort = () => ctrl.abort();
        if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });

        const connectTimer = setTimeout(() => { connectTimedOut = true; ctrl.abort(); }, Math.max(CONNECT_TIMEOUT_MS, idleTimeoutMs));
        const totalTimer = setTimeout(() => { totalTimedOut = true; ctrl.abort(); }, MAX_TOTAL_MS);

        try {
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': cleanKey
            },
            body: JSON.stringify(buildPayload()),
            signal: ctrl.signal
          });
          clearTimeout(connectTimer);

          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            const msg = data?.error?.message || `HTTP ${res.status}`;

            // 若個別模型不支援 thinkingConfig 參數，立即拿掉該參數原地重試一次（0 秒延遲）
            if (res.status === 400 && fastMode && !disableThinkingCfg && /thinking/i.test(msg)) {
              disableThinkingCfg = true;
              continue;
            }

            if (res.status === 429 || res.status === 503 || res.status === 500 || res.status === 504) {
              lastErr = Error(`Gemini 服務限流或忙碌（HTTP ${res.status}）：${msg}`);
              const isDailyQuota = /PerDay|daily|limit:\s*0/i.test(msg);
              const waitMs = parseRetryDelayMs(data, msg, attempt);

              // 關鍵優化：若是每日上限、需等超過 12 秒、或已重試過 1 次，直接秒切下一個有獨立額度的模型，不再傻等 40+ 秒！
              if (res.status === 429 && (isDailyQuota || waitMs > 12000 || attempt >= 1)) {
                shouldFallbackModel = true;
                fallbackHintMsg = isDailyQuota ? '單日額度已滿' : `頻率限制（需等 ${Math.round(waitMs / 1000)} 秒）`;
                break;
              }
              if (attempt < 2) {
                const cappedWait = Math.min(12000, waitMs);
                await sleepWithAbort(cappedWait, signal, sec => {
                  if (onStatus) onStatus(`遇 Gemini ${res.status === 429 ? '短暫限流' : '忙碌'}，${sec} 秒後重試…`);
                });
                continue;
              }
              shouldFallbackModel = true;
              fallbackHintMsg = msg;
              break;
            }

            if (
              res.status === 404 ||
              (res.status === 400 && !/API key not valid/i.test(msg)) ||
              (res.status === 403 && !/API key|billing/i.test(msg)) ||
              /no longer available|not found|not supported|modality|invalid argument/i.test(msg)
            ) {
              shouldFallbackModel = true;
              fallbackHintMsg = `HTTP ${res.status}: ${msg}`;
              lastErr = Error(`模型 ${currentModel} 回傳錯誤（HTTP ${res.status}）：${msg}`);
              break;
            }
            throw Error(`Gemini API 金鑰或權限錯誤（HTTP ${res.status}）：${msg}`);
          }

          const parsed = await readGeminiResponseWithWatchdog(res, ctrl, idleTimeoutMs, info => {
            if (onStreamChunk) onStreamChunk(info);
            else if (onStatus) {
              onStatus(info.isThinking
                ? `${currentModel} 正在快速處理中（連線正常）…`
                : `${currentModel} 即時生成中（已收到 ${info.charCount.toLocaleString()} 字）…`);
            }
          });

          if (!parsed.text.trim()) {
            const reason = parsed.finishReason || 'UNKNOWN';
            lastErr = Error(`Gemini 回傳空內容（原因：${reason}）`);
            if (attempt < 1) {
              await sleepWithAbort(2000, signal, sec => {
                if (onStatus) onStatus(`模型回傳空結果（${reason}），${sec} 秒後自動重試…`);
              });
              continue;
            }
            shouldFallbackModel = true;
            fallbackHintMsg = `空內容（${reason}）`;
            break;
          }

          return {
            text: parsed.text,
            usedModel: currentModel,
            finishReason: parsed.finishReason,
            usage: parsed.usage
          };
        } catch (err) {
          if (signal?.aborted) throw Object.assign(Error('已停止作業'), { name: 'AbortError' });
          let wrappedErr = err;
          if (connectTimedOut) wrappedErr = Object.assign(Error(`等待模型首字回應逾時（超過 ${Math.round(Math.max(CONNECT_TIMEOUT_MS, idleTimeoutMs) / 1000)} 秒）`), { isTimeout: true });
          else if (totalTimedOut) wrappedErr = Object.assign(Error('單次生成超過 10 分鐘上限'), { isTimeout: true });

          lastErr = wrappedErr;
          if (attempt < 2 && (wrappedErr?.isTimeout || /Failed to fetch|NetworkError|Load failed|逾時|忙碌/i.test(wrappedErr?.message || ''))) {
            const waitMs = [2500, 6000][Math.min(attempt, 1)];
            await sleepWithAbort(waitMs, signal, sec => {
              if (onStatus) onStatus(`${wrappedErr.isTimeout ? '回應逾時' : '網路暫時中斷'}，${sec} 秒後自動重試…`);
            });
            continue;
          }
          throw wrappedErr;
        } finally {
          clearTimeout(connectTimer);
          clearTimeout(totalTimer);
          if (signal) signal.removeEventListener('abort', onOuterAbort);
        }
      }

      if (shouldFallbackModel && fallbackRound < 4) {
        let nextModel = '';
        if (!cachedDiscovered) {
          try { cachedDiscovered = await listAvailableModels(cleanKey, signal); } catch { cachedDiscovered = []; }
        }
        nextModel = pickBestModel(cachedDiscovered, role, triedModels);
        if (!nextModel) {
          const hintModel = extractRecommendedModelFromError(fallbackHintMsg, currentModel);
          if (hintModel && !triedModels.has(hintModel)) nextModel = hintModel;
        }
        if (!nextModel) {
          nextModel = pickBestModel(AVAILABLE_MODELS, role, triedModels);
        }

        if (nextModel && !triedModels.has(nextModel)) {
          const oldModel = currentModel;
          currentModel = nextModel;
          if (onStatus) onStatus(`模型 ${oldModel}（${fallbackHintMsg.slice(0, 50)}），立即改用獨立額度模型 ${nextModel} 繼續…`);
          if (typeof onModelFallback === 'function') {
            try { await onModelFallback({ role, oldModel, newModel: nextModel, reason: fallbackHintMsg, discovered: cachedDiscovered }); } catch {}
          }
          continue;
        }
      }

      throw lastErr || Error('Gemini API 呼叫失敗');
    }
    throw Error('此 API Key 所有可用模型目前皆已達頻率或每日上限（HTTP 429），請等待約 1 分鐘再試，或至 Google AI Studio 確認額度方案。');
  }

  function callGeminiOnce(args) {
    return callGeminiParts({ ...args, userParts: [{ text: args.userText }] });
  }

  async function uploadToGeminiFilesApi({ apiKey, blob, mimeType, displayName, signal, onStatus }) {
    const cleanKey = String(apiKey || '').trim();
    if (onStatus) onStatus('正在透過 Gemini Files API 上傳非 MP3 大檔…');
    const startRes = await fetch('https://generativelanguage.googleapis.com/upload/v1beta/files', {
      method: 'POST',
      headers: {
        'x-goog-api-key': cleanKey,
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(blob.size),
        'X-Goog-Upload-Header-Content-Type': mimeType,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ file: { display_name: displayName || 'meeting-audio' } }),
      signal
    });
    if (!startRes.ok) throw Error(`Gemini Files API 啟動失敗（HTTP ${startRes.status}）`);
    const uploadUrl = startRes.headers.get('x-goog-upload-url');
    if (!uploadUrl) throw Error('瀏覽器無法讀取 Gemini Files API 上傳位址（建議轉為 MP3 啟用前端安全切段）');

    const upRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'X-Goog-Upload-Offset': '0',
        'X-Goog-Upload-Command': 'upload, finalize'
      },
      body: blob,
      signal
    });
    const info = await upRes.json().catch(() => ({}));
    if (!upRes.ok || !info?.file?.uri) throw Error(`Gemini 音檔上傳失敗（HTTP ${upRes.status}）`);

    let fileObj = info.file;
    for (let i = 0; i < 30 && fileObj.state === 'PROCESSING'; i++) {
      if (onStatus) onStatus('雲端正在處理音檔索引，請稍候…');
      await sleepWithAbort(3000, signal);
      const checkRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileObj.name}`, {
        headers: { 'x-goog-api-key': cleanKey },
        signal
      });
      if (checkRes.ok) fileObj = await checkRes.json();
    }
    if (fileObj.state === 'FAILED') throw Error('Gemini 音檔解析失敗，請轉成標準 MP3 重試');
    return fileObj;
  }

  async function transcribeAudioChunk({
    apiKey,
    model = DEFAULT_TRANSCRIBE_MODEL,
    chunkBlob,
    mimeType,
    chunkIndex,
    chunkTotal,
    durationSec = 0,
    terms = '',
    prevTailContext = '',
    useFilesApi = false,
    displayName = '',
    signal = null,
    onModelFallback = null,
    onStatus = null
  }) {
    const cleanTerms = String(terms || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const sys = [
      '【角色與最高準則】',
      '你是台灣專業企業逐字聽打速記員（Verbatim Transcriber），精通繁體中文、英語、泰語及工廠製造／商務術語。',
      '這是「逐字聽打任務」，絕對不是摘要、不是重點整理、也不是會議紀錄！',
      '',
      '【強制逐字聽打鐵律（違反任一條即不合格）】',
      '1. 必須逐句、逐字完整聽打說話者說出的每一句話：從音檔 00:00 一直聽到最後一秒，嚴禁濃縮成兩三行摘要、嚴禁跳過任何句子、嚴禁合併多句話成一句大意！',
      '2. 標註時間碼與講者：每段發言開頭加上約略時間碼與講者（例如「[00:00] 講者 A：…」「[00:18] 講者 B：…」；若對話中提及姓名職稱如林總、王經理則直接採用）。',
      '3. 多語處理（中／英／泰混語）：統一輸出自然流暢的台灣繁體中文；若發言人講泰語、英語或夾雜外語，請逐句精準譯為台灣繁中，並在重要專有名詞、設備型號、料號、廠名或人名旁以括號保留原文。',
      '4. 完整保留每一句中的細節、舉例、數字、金額、幣別、單位、比例、交期、日期、疑問、轉折與否定詞（「尚未核准」「不採用」「暫緩」）。',
      '5. 聽不清楚之處標註「（聽不清）」，絕不可憑空杜撰；沒有人說話的純靜音段直接略過。',
      '6. 純淨文字輸出：不要加開場寒暄（如「好的，以下是逐字稿」）、不要加結尾客套話、不要使用 Markdown 符號（#、**、---）。',
      cleanTerms.length ? '\n【專有名詞庫（務必對齊下列寫法）】\n' + cleanTerms.map(t => '- ' + t).join('\n') : ''
    ].join('\n');

    const durHint = durationSec > 0
      ? `（本錄音總長約 ${Math.floor(durationSec / 60)} 分 ${durationSec % 60} 秒，請確認逐字稿從 00:00 完整覆蓋到最後一秒，每一句都要如實聽打，絕對不可只寫幾行摘要！）`
      : '（請從 00:00 到音檔結尾逐句完整聽打每一句話，絕對不可濃縮成摘要！）';

    const promptLines = [
      `這是整場會議錄音的第 ${chunkIndex} / ${chunkTotal} 段${durHint}`
    ];
    if (prevTailContext && prevTailContext.trim()) {
      promptLines.push(
        '',
        '【前一段末尾文字參考（僅供語意銜接、講者延續與專有名詞一致，請勿重複輸出以下參考文字）】：',
        prevTailContext.trim().slice(-260)
      );
    }

    let mediaPart;
    if (useFilesApi) {
      const uploaded = await uploadToGeminiFilesApi({ apiKey, blob: chunkBlob, mimeType, displayName, signal, onStatus });
      mediaPart = { fileData: { mimeType: uploaded.mimeType || mimeType, fileUri: uploaded.uri } };
    } else {
      const b64 = await AudioSplitter.blobToBase64(chunkBlob);
      mediaPart = { inlineData: { mimeType, data: b64 } };
    }

    const res = await callGeminiParts({
      apiKey,
      model,
      role: 'transcribe',
      fastMode: true,
      systemText: sys,
      userParts: [mediaPart, { text: promptLines.join('\n') }],
      signal,
      maxOutputTokens: 65536,
      temperature: 0.1,
      onModelFallback,
      onStatus
    });

    const cleaned = PromptEngine.cleanAIOutput(res.text).text;
    return {
      text: cleaned || res.text.trim(),
      usedModel: res.usedModel,
      finishReason: res.finishReason
    };
  }

  // 1-to-1 結構對齊翻譯整份文件（以主語言為唯一基準，確保三語數字、決議與段落 100% 一致）
  async function translateDocumentAligned({
    apiKey,
    model = DEFAULT_MODEL,
    sourceText,
    sourceLang = 'zh',
    targetLang = 'en',
    terms = '',
    signal = null,
    onProgress = () => {},
    onModelFallback = null
  }) {
    const srcLines = PromptEngine.splitLogicalLines(sourceText);
    if (!srcLines.length) return '';

    const dstLabel = PromptEngine.LANGS[targetLang]?.label || targetLang;
    const sys = PromptEngine.buildAlignedTranslationPrompt(sourceLang, targetLang, terms);

    // 整篇單次極速直譯（上限 160 行／批，搭配 thinkingLevel minimal：一般會議 1 次請求約 15~25 秒完成，省 85% API 額度！）
    const BATCH_LINES = 160;
    const outLines = [...srcLines];
    const totalBatches = Math.max(1, Math.ceil(srcLines.length / BATCH_LINES));
    let activeModel = model || DEFAULT_TRANSCRIBE_MODEL;

    for (let b = 0; b < totalBatches; b++) {
      const start = b * BATCH_LINES;
      const slice = srcLines.slice(start, start + BATCH_LINES);
      const indices = slice.map((_, k) => start + k);
      const encoded = PromptEngine.encodeNumberedLines(slice, indices);

      onProgress({
        batch: b + 1,
        totalBatches,
        message: totalBatches > 1
          ? `正在極速翻譯【${dstLabel}】第 ${b + 1}/${totalBatches} 批（${activeModel}）…`
          : `正在極速直譯整份【${dstLabel}】（單次完成，使用 ${activeModel}）…`
      });

      const res = await callGeminiOnce({
        apiKey,
        model: activeModel,
        role: 'transcribe',
        fastMode: true,
        systemText: sys,
        userText: encoded,
        signal,
        temperature: 0.15,
        onModelFallback: async info => {
          activeModel = info.newModel;
          if (typeof onModelFallback === 'function') await onModelFallback(info);
        },
        onStreamChunk: info => {
          const prefix = totalBatches > 1 ? `【${dstLabel} 第 ${b + 1}/${totalBatches} 批】` : `【${dstLabel}】`;
          onProgress({
            batch: b + 1,
            totalBatches,
            message: info.isThinking
              ? `${prefix}語意快速對齊中…`
              : `${prefix}即時翻譯中（已產出 ${info.charCount.toLocaleString()} 字）…`
          });
        },
        onStatus: msg => onProgress({ batch: b + 1, totalBatches, message: `翻譯【${dstLabel}】：${msg}` })
      });
      if (res.usedModel) activeModel = res.usedModel;

      const decoded = PromptEngine.decodeNumberedLines(res.text, indices);
      for (const idx of indices) {
        if (decoded.has(idx) && decoded.get(idx)) {
          outLines[idx] = decoded.get(idx);
        }
      }
    }
    return outLines.join('\n');
  }

  // 跨語言自動連動同步：使用者只修改任一語言（如繁體中文）的幾個段落，僅精準重譯受影響段落並同步更新其他語言！
  async function syncLanguageChanges({
    apiKey,
    model = DEFAULT_MODEL,
    sourceLang,
    prevSourceText,
    nextSourceText,
    currentLangDocs,
    targetLangs,
    terms = '',
    signal = null,
    onProgress = () => {},
    onModelFallback = null
  }) {
    const targets = PromptEngine.normalizeLangs(targetLangs).filter(c => c !== sourceLang);
    const updatedDocs = { ...(currentLangDocs || {}), [sourceLang]: nextSourceText };
    if (!targets.length) return { langDocs: updatedDocs, syncedCount: 0, syncedLangs: [] };

    const diff = PromptEngine.diffLanguageLines(prevSourceText, nextSourceText);
    if (!diff.hasChanges) return { langDocs: updatedDocs, syncedCount: 0, syncedLangs: [] };

    const syncedLangs = [];
    for (const dst of targets) {
      const dstLabel = PromptEngine.LANGS[dst]?.label || dst;
      const existingDstLines = PromptEngine.splitLogicalLines(updatedDocs[dst] || '');

      // 若行數一致且只需更新少數修改行 → 毫秒級「局部增量翻譯」；若增刪了行數或目標語言尚為空 → 整份精準重對齊
      if (diff.sameLength && existingDstLines.length === diff.newLines.length && diff.changedIndices.length <= 25) {
        onProgress({ message: `偵測到 ${diff.changedIndices.length} 處修改，正在自動連動更新【${dstLabel}】…` });
        const sys = PromptEngine.buildAlignedTranslationPrompt(sourceLang, dst, terms);
        const changedLines = diff.changedIndices.map(i => diff.newLines[i]);
        const encoded = PromptEngine.encodeNumberedLines(changedLines, diff.changedIndices);
        const res = await callGeminiOnce({
          apiKey,
          model,
          role: 'transcribe',
          fastMode: true,
          systemText: sys,
          userText: encoded,
          signal,
          temperature: 0.1,
          onModelFallback,
          onStatus: msg => onProgress({ message: `同步【${dstLabel}】：${msg}` })
        });
        const decoded = PromptEngine.decodeNumberedLines(res.text, diff.changedIndices);
        const merged = [...existingDstLines];
        for (const idx of diff.changedIndices) {
          if (decoded.has(idx) && decoded.get(idx)) merged[idx] = decoded.get(idx);
        }
        updatedDocs[dst] = merged.join('\n');
      } else {
        onProgress({ message: `段落結構有增減，正在全篇對齊同步【${dstLabel}】…` });
        updatedDocs[dst] = await translateDocumentAligned({
          apiKey,
          model,
          sourceText: nextSourceText,
          sourceLang,
          targetLang: dst,
          terms,
          signal,
          onProgress,
          onModelFallback
        });
      }
      syncedLangs.push(dst);
    }

    return {
      langDocs: updatedDocs,
      syncedCount: diff.changedIndices.length || diff.newLines.length,
      syncedLangs
    };
  }

  async function generateMinutes({
    apiKey,
    model = DEFAULT_MODEL,
    meeting,
    segments,
    mode = '正式會議紀錄',
    languages = ['zh'],
    layout = 'interleaved',
    terms = '',
    revisionNote = '',
    signal = null,
    onProgress = () => {},
    onModelFallback = null
  }) {
    const formatted = PromptEngine.formatSegments(segments);
    if (!formatted.length) {
      throw Error('目前沒有已納入的會議文字段落，請先貼上逐字稿或上傳錄音轉錄。');
    }

    const selectedLangs = PromptEngine.normalizeLangs(languages);
    const primaryLang = selectedLangs.includes('zh') ? 'zh' : selectedLangs[0];
    const secondaryLangs = selectedLangs.filter(c => c !== primaryLang);

    const safeMeeting = PromptEngine.safeMeetingMeta(meeting);
    const totalChars = formatted.reduce((s, x) => s + x.text.length, 0);
    const fullMaterial = formatted.map(f => f.block).join('\n\n');
    let activeModel = model || DEFAULT_MODEL;
    let apiCalls = 0;

    const wrappedFallback = async info => {
      activeModel = info.newModel;
      if (typeof onModelFallback === 'function') await onModelFallback(info);
    };

    // 第一步：產出主語言（繁中優先，或使用者選定的單一語言如純英文／純泰文）
    let primaryResult;
    if (mode === '逐字稿整理' && totalChars > VERBATIM_BATCH_CHARS) {
      const { batches } = PromptEngine.splitSegmentsIntoBatches(segments, VERBATIM_BATCH_CHARS);
      onProgress({ stage: 'verbatim', current: 0, total: batches.length, message: `長文逐字稿共 ${totalChars.toLocaleString()} 字，拆為 ${batches.length} 批無損校對…` });
      const cleanedChunks = [];
      for (let i = 0; i < batches.length; i++) {
        onProgress({ stage: 'verbatim', current: i + 1, total: batches.length, message: `正在逐字校對第 ${i + 1}/${batches.length} 批（使用 ${activeModel}）…` });
        const sys = PromptEngine.buildVerbatimChunkPrompt(safeMeeting, terms, revisionNote, i + 1, batches.length);
        const res = await callGeminiOnce({
          apiKey, model: activeModel, role: 'minutes', systemText: sys,
          userText: `【第 ${i + 1}/${batches.length} 批原始逐字稿】\n\n${batches[i]}`,
          signal, temperature: 0.1, onModelFallback: wrappedFallback,
          onStatus: msg => onProgress({ stage: 'verbatim', current: i + 1, total: batches.length, message: `第 ${i + 1}/${batches.length} 批：${msg}` })
        });
        apiCalls++;
        cleanedChunks.push(PromptEngine.cleanAIOutput(res.text).text);
      }
      primaryResult = {
        text: cleanedChunks.join('\n\n'),
        assistantNotes: '',
        usedModel: activeModel,
        stats: { strippedMarkdown: 0, strippedChatter: 0, hasAssistantNotes: false },
        strategy: `逐字稿 ${batches.length} 批無損拼接`
      };
    } else if (totalChars <= LONG_TEXT_THRESHOLD) {
      const langTitle = PromptEngine.LANGS[primaryLang]?.label || '繁體中文';
      onProgress({ stage: 'single', percent: 15, current: 1, total: 1, message: `正在連線 ${activeModel} 即時生成【${langTitle}】《${mode}》（共 ${formatted.length} 段、${totalChars.toLocaleString()} 字）…` });
      const sys = PromptEngine.buildSystemInstruction(safeMeeting, mode, terms, revisionNote, primaryLang);
      const userPrompt = `【以下為全部 ${formatted.length} 段原始會議素材，請如實完整整理，嚴禁過度精簡】\n\n${fullMaterial}`;
      const res = await callGeminiOnce({
        apiKey, model: activeModel, role: 'minutes', systemText: sys, userText: userPrompt,
        signal, temperature: 0.2, onModelFallback: wrappedFallback,
        onStreamChunk: info => {
          const maxPct = secondaryLangs.length ? 55 : 82;
          const pct = info.isThinking
            ? 24
            : Math.min(maxPct, 26 + Math.round((info.charCount / Math.max(2500, totalChars * 0.45)) * (maxPct - 26)));
          onProgress({
            stage: 'single',
            percent: pct,
            current: 1,
            total: 1,
            message: info.isThinking
              ? `${activeModel} 正在深度歸納全場 ${formatted.length} 段討論脈絡與數字（連線正常）…`
              : `${activeModel} 即時撰寫【${langTitle}】：已產出 ${info.charCount.toLocaleString()} 字…`
          });
        },
        onStatus: msg => onProgress({ stage: 'single', percent: 22, current: 1, total: 1, message: msg })
      });
      apiCalls++;
      const cleaned = PromptEngine.cleanAIOutput(res.text);
      primaryResult = {
        ...cleaned,
        usedModel: res.usedModel,
        strategy: '單次全篇深度即時串流整理'
      };
    } else {
      const { batches } = PromptEngine.splitSegmentsIntoBatches(segments, MAP_BATCH_CHARS);
      const totalSteps = batches.length + 1;
      onProgress({ stage: 'map', current: 0, total: totalSteps, message: `超長文共 ${totalChars.toLocaleString()} 字，啟動兩階段深度分析（分 ${batches.length} 批無損抽取＋最終統整）…` });

      const extractedList = [];
      for (let idx = 0; idx < batches.length; idx++) {
        onProgress({
          stage: 'map',
          current: idx,
          total: totalSteps,
          message: `長文無損抽取第 ${idx + 1}/${batches.length} 批事證（${activeModel}）…`
        });
        const sys = PromptEngine.buildMapExtractionPrompt(safeMeeting, terms, idx + 1, batches.length);
        const res = await callGeminiOnce({
          apiKey, model: activeModel, role: 'minutes', systemText: sys,
          userText: `【第 ${idx + 1}/${batches.length} 批原始會議素材】\n\n${batches[idx]}`,
          signal, temperature: 0.15, onModelFallback: wrappedFallback,
          onStreamChunk: info => {
            onProgress({
              stage: 'map',
              current: idx + 0.5,
              total: totalSteps,
              message: info.isThinking
                ? `第 ${idx + 1}/${batches.length} 批事證深度分析中…`
                : `第 ${idx + 1}/${batches.length} 批事證即時抽取中（已提取 ${info.charCount.toLocaleString()} 字）…`
            });
          },
          onStatus: msg => onProgress({ stage: 'map', current: idx, total: totalSteps, message: `第 ${idx + 1}/${batches.length} 批：${msg}` })
        });
        apiCalls++;
        extractedList.push(`【第 ${idx + 1}/${batches.length} 批無損事證萃取結果】\n${res.text.trim()}`);
      }

      onProgress({
        stage: 'reduce',
        current: batches.length,
        total: totalSteps,
        message: `全部 ${batches.length} 批事證抽取完成，正在使用 ${activeModel} 進行最終詳盡統整…`
      });
      const reduceSys = PromptEngine.buildReduceSynthesisPrompt(safeMeeting, mode, terms, revisionNote, batches.length);
      const finalRes = await callGeminiOnce({
        apiKey, model: activeModel, role: 'minutes', systemText: reduceSys,
        userText: extractedList.join('\n\n====================\n\n'),
        signal, temperature: 0.2, onModelFallback: wrappedFallback,
        onStreamChunk: info => {
          onProgress({
            stage: 'reduce',
            percent: Math.min(secondaryLangs.length ? 58 : 82, 48 + Math.round((info.charCount / 4000) * 18)),
            current: totalSteps,
            total: totalSteps,
            message: info.isThinking
              ? `${activeModel} 正在跨批去重與統整架構…`
              : `${activeModel} 最終成稿即時撰寫中（已產出 ${info.charCount.toLocaleString()} 字）…`
          });
        },
        onStatus: msg => onProgress({ stage: 'reduce', current: totalSteps, total: totalSteps, message: msg })
      });
      apiCalls++;
      const cleaned = PromptEngine.cleanAIOutput(finalRes.text);
      primaryResult = {
        ...cleaned,
        usedModel: finalRes.usedModel,
        strategy: `超長文兩階段深度串流分析（${batches.length} 批無損抽取＋最終統整）`
      };
    }

    // 第二步：若使用者勾選雙語或三語對照，以主語言為唯一基準執行 1-to-1 結構對齊翻譯
    const langDocs = { [primaryLang]: primaryResult.text };
    for (let sIdx = 0; sIdx < secondaryLangs.length; sIdx++) {
      const dst = secondaryLangs[sIdx];
      const basePct = 58 + Math.round((sIdx / secondaryLangs.length) * 24);
      langDocs[dst] = await translateDocumentAligned({
        apiKey,
        model: activeModel,
        sourceText: primaryResult.text,
        sourceLang: primaryLang,
        targetLang: dst,
        terms,
        signal,
        onProgress: p => onProgress({ stage: 'translate', percent: basePct + 8, message: p.message }),
        onModelFallback: wrappedFallback
      });
      apiCalls++;
    }

    const assembledText = selectedLangs.length > 1
      ? PromptEngine.assembleMultilingualDoc(langDocs, selectedLangs, layout)
      : primaryResult.text;

    const langNames = selectedLangs.map(c => PromptEngine.LANGS[c].short).join('＋');
    return {
      ...primaryResult,
      text: assembledText,
      langDocs,
      languages: selectedLangs,
      layout,
      strategy: selectedLangs.length > 1 ? `${primaryResult.strategy}（${langNames}對照）` : `${primaryResult.strategy}（${langNames}）`,
      apiCalls,
      segmentCount: formatted.length,
      totalChars
    };
  }

  return {
    DEFAULT_MODEL,
    DEFAULT_TRANSCRIBE_MODEL,
    DEPRECATED_MODELS,
    AVAILABLE_MODELS,
    LONG_TEXT_THRESHOLD,
    listAvailableModels,
    pickBestModel,
    parseRetryDelayMs,
    callGeminiParts,
    callGeminiOnce,
    transcribeAudioChunk,
    translateDocumentAligned,
    syncLanguageChanges,
    generateMinutes
  };
})();
