'use strict';
// 高品質會議紀錄提示詞引擎（核心最高標準：完整、如實、詳盡，嚴禁過度精簡與跳過細節）
// 支援單次深度整理、長文兩階段抽取＋統整（Map-Reduce）、逐字稿分段無損校對，以及回貼清理引擎。
const PromptEngine = (() => {
  const MODES = ['正式會議紀錄', '會議重點', '老闆版摘要', '逐字稿整理', '工作追蹤表'];
  const LANGS = {
    zh: { code: 'zh', label: '繁體中文', short: '繁中', tag: '[繁中]', docName: '繁體中文版' },
    en: { code: 'en', label: '英文 (English)', short: 'EN', tag: '[EN]', docName: 'English Version' },
    th: { code: 'th', label: '泰文 (ภาษาไทย)', short: 'TH', tag: '[TH]', docName: 'ฉบับภาษาไทย' }
  };
  const LANG_ORDER = ['zh', 'en', 'th'];
  const REMINDER_HEADER = '=== 給整理者的校對提醒（勿入正式檔） ===';

  const KIND_LABELS = {
    transcript: '文字逐字稿',
    note: '會議筆記',
    audio_transcript: '錄音轉錄',
    legacy: '舊版逐字稿與筆記'
  };

  const MODE_SPECS = {
    '正式會議紀錄': [
      '目標：產出可直接對外寄送與公司正式歸檔的《正式會議紀錄》，完整度與思考深度必須追平並超越資深高階幕僚人工撰寫水準。',
      '【實際輸出章節標題（僅保留有實際內容的章節，標題請照下列純淨文字使用，嚴禁在標題後方加任何括號說明）】',
      '一、核心摘要',
      '二、主要議題與討論脈絡',
      '三、決議與共識事項',
      '四、待確認與風險事項',
      '五、後續行動與工作追蹤',
      '',
      '【各章節寫作要求（以下僅為給你的寫作指引，絕對不可複製進最終輸出文字或標題中）】',
      '1. 嚴禁過度精簡，不可把複雜討論壓縮成空洞結論，也不可跳過中後段次要議題。',
      '2. 「一、核心摘要」：用 4～6 句完整交代本次會議目的、核心決議、關鍵條件與整體進展。',
      '3. 「二、主要議題與討論脈絡」：依議題重組邏輯，每個議題用「1 議題名稱」開頭，底下用「1-1」「1-2」詳實展開背景前因、各方正反立場與異議理由、具體數據／金額／交期／前提條件，以及該議題結論或待確認狀態。',
      '4. 「三、決議與共識事項」：逐條寫明已拍板事項、適用對象、生效前提與執行標準。',
      '5. 「四、待確認與風險事項」：列出未定案構想、待查證事項與風險；對口頭提及但尚未查證之說法，直接用「會中提及」「對方表示」自然敘述，嚴禁貼上任何分類標籤。',
      '6. 「五、後續行動與工作追蹤」：使用純文字管線表格 | 執行項目 | 負責人 | 期限 | 狀態／備註 |，未明確交代者填「待確認」，絕不自行指派。',
      '7. 完整保留主管指示的前因、例外條件、否定限制（如「尚未核准」「不可超過」「暫不採用」）與具名發言重點。'
    ].join('\n'),

    '會議重點': [
      '目標：產出高資訊密度、兼顧速度與細節完整的《會議重點》，讓未與會主管 3 分鐘內掌握所有關鍵脈絡與數字，絕不空泛。',
      '【實際輸出章節標題（標題請照下列純淨文字使用，嚴禁在標題後方加任何括號說明）】',
      '一、核心結論與決議',
      '二、各議題討論重點',
      '三、待確認事項與後續行動',
      '',
      '【各章節寫作要求（僅供你撰寫參考，絕對不可複製進輸出標題或內文）】',
      '1. 「一、核心結論與決議」：精準呈現已拍板共識、生效前提與關鍵數字。',
      '2. 「二、各議題討論重點」：以「1」「1-1」逐項保留關鍵背景、各方立場、重要異議、條件與數據。',
      '3. 「三、待確認事項與後續行動」：列出待確認事項，並附上 | 執行項目 | 負責人 | 期限 | 狀態／備註 |（未明確交代者填「待確認」）。'
    ].join('\n'),

    '老闆版摘要': [
      '目標：採倒金字塔結構，為高階決策者撰寫精準、有血有肉的《老闆版摘要》，不省略任何影響決策的前提與數字。',
      '【實際輸出章節標題（標題請照下列純淨文字使用，嚴禁在標題後方加任何括號說明）】',
      '一、核心決策與目前狀態',
      '二、關鍵財務、產能與商業條件',
      '三、主要風險與異議事項',
      '四、待高階裁示事項',
      '',
      '【各章節寫作要求（僅供你撰寫參考，絕對不可複製進輸出標題或內文）】',
      '1. 「一、核心決策與目前狀態」：先講結論、核准與否及立即影響。',
      '2. 「二、關鍵財務、產能與商業條件」：完整列出金額、幣別、單位、比例、交期與修正前後對照。',
      '3. 「三、主要風險與異議事項」：如實呈報各方異議與執行瓶頸，僅限會議實際內容。',
      '4. 「四、待高階裁示事項」：清楚列出需主管拍板的選項、前提條件與責任歸屬。'
    ].join('\n'),

    '逐字稿整理': [
      '目標：產出極高可讀性且百分之百忠於原發言的《逐字稿整理》，絕對禁止改寫成摘要或刪減發言！',
      '處理規則：',
      '1. 嚴格依照原發言順序逐段整理，保留發言人稱謂與時間碼（若有），不需在文中插入 [S01] 等系統段號。',
      '2. 僅刪除無意義口頭禪（嗯、啊、那個、就是說）、結巴重複與明顯語音辨識錯字，補上自然標點與合理段落切分。',
      '3. 100% 完整保留原意、語氣轉折、討論細節、舉例、數字、否定詞、異議與前提條件，不可省略或壓縮任何實質句段。',
      '4. 可由上下文或名詞庫確定的同音錯字直接修正；無法確定的專有名詞保留原字並加註（待確認）。'
    ].join('\n'),

    '工作追蹤表': [
      '目標：完整萃取會議中所有已交辦、承諾跟進或待確認歸屬的行動項目，不得遺漏任何口頭交辦。',
      '格式要求：',
      '1. 主體使用純文字管線表格，表頭固定為：| 執行項目 | 負責人 | 期限 | 狀態／備註 |',
      '2. 每列只寫一項具體任務；「狀態／備註」欄務必寫明交付標準、前提條件與是否已核准。',
      '3. 會議未明確指派負責人或期限者，一律填「待確認」，嚴禁自行推論指派。',
      '4. 表格後方若有尚未明確歸屬或需先核准才啟動的事項，另列純淨標題「一、待確認歸屬與前置條件」。'
    ].join('\n')
  };

  function safeMeetingMeta(meeting) {
    // 硬性排除 memo（私人備註）
    return {
      title: meeting?.title || '',
      date: meeting?.date || '',
      timezone: meeting?.timezone || '',
      location: meeting?.location || '',
      chair: meeting?.chair || '',
      attendees: meeting?.attendees || '',
      recorder: meeting?.recorder || ''
    };
  }

  function formatMetaAndGlossary(meeting, terms, revisionNote) {
    const m = safeMeetingMeta(meeting);
    const metaLines = [];
    if (m.title) metaLines.push(`- 會議名稱：${m.title}`);
    if (m.date) metaLines.push(`- 會議日期：${m.date}${m.timezone ? '（' + m.timezone + '）' : ''}`);
    if (m.location) metaLines.push(`- 會議地點：${m.location}`);
    if (m.chair) metaLines.push(`- 主席：${m.chair}`);
    if (m.attendees) metaLines.push(`- 與會單位及人員：${m.attendees}`);
    if (m.recorder) metaLines.push(`- 整理 By：${m.recorder}`);

    const cleanTerms = String(terms || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const parts = [
      '【會議基本資訊（手填資料為最高基準，不可自行改名或覆蓋）】',
      metaLines.length ? metaLines.join('\n') : '（使用者尚未預填，若內文有明確提及，僅於文末校對提醒中列出建議補充項目）',
      '※ 正式內文請直接從第一個標題（如「一、核心摘要」）開始，勿重複排版文件大標題與基本資訊表頭（系統匯出 Word／PDF 會自動排版）。',
      ''
    ];
    if (cleanTerms.length) {
      parts.push(
        '【專有名詞與對照庫（必須強制統一採用下列寫法）】',
        cleanTerms.map(t => '- ' + t).join('\n'),
        ''
      );
    }
    if (revisionNote && revisionNote.trim()) {
      parts.push(
        '【本次額外補充／修訂指示（最高優先執行）】',
        revisionNote.trim(),
        ''
      );
    }
    return parts.join('\n');
  }

  function coreIronRules() {
    return [
      '【鐵律與最高品質門檻（務必逐條嚴格遵守）】',
      '1. 嚴禁過度精簡與遺漏細節：開頭、中段、結尾每一段素材都同等重要。凡屬實質議題、背景前因、討論來回、正反立場、異議理由、前提條件、數字、承諾或交辦，一律完整保留，寧可詳實切勿偷懶簡寫。',
      '2. 忠實查核與自然語氣：清楚區分已拍板決議、討論中構想與待確認事項。凡涉及法規、營收、銷量、證照、官方資格等尚未正式查證的口頭說法，一律直接用「會中提及」「對方表示」「據會中說明」自然敘述，不可寫成既定事實，且嚴禁在句子中加上「（口述未驗證）」「【口述未驗證】」「（未驗證）」等系統分類標籤！',
      '3. 精準人物、數字與否定詞：已知姓名、公司、職稱一律寫明確，禁用「對方那邊」「幾個人」「某主管」等模糊代稱。所有金額、幣別、單位、比例、交期、數量與否定限定（「尚未核准」「不採用」「暫緩」「不超過」）必須完全忠於原文。',
      '4. 跨段去重與動態更正仲裁：多段素材若有重疊內容只整理一次，絕不重複列帳。若後續段落更正了前段數字或條件（例如前段估 50 萬、後段更正為 15 萬且尚未核准），必須明確寫出「修正估算為 15 萬，尚未核准」；若兩處數字無明確更正關係，請並列兩者供人工核對。',
      '5. 自然道地台灣繁體中文商務用語：英、泰、日、簡中等跨語內容一律轉為自然流暢的台灣繁中商務用語（關鍵專有名詞可附原文括註）。嚴禁中國大陸慣用語（如「落地」「抓手」「賦能」「誰扛」「複盤」），請改用「實務導入／啟動」「核心重點」「強化」「誰負責／責任歸屬」「檢討回顧」。',
      '6. 嚴格禁止 Markdown、寒暄語、標題括號提示與系統段號：',
      '   - 標題層級一律使用純文字「一、」「1」「1-1」，標題只留乾淨商務名稱，嚴禁在標題加上任何括號寫作提示（如「（含生效前提與關鍵數字）」「（逐項保留關鍵背景…）」），嚴禁出現 #、##、###、**粗體**、*斜體*、--- 分隔線或程式碼圍欄 ```。',
      '   - 僅在表格使用純文字管線格式 | 欄1 | 欄2 |。',
      '   - 正式內文嚴禁出現 [S01]、[S03, S08, S11]、（S02）等任何系統來源段號標記，且表格絕對禁止新增「來源段號」「來源段落」「出處段號」等系統欄位！來源段號僅供你內部對照或寫在最尾端「給整理者的校對提醒」區塊內。',
      '   - 嚴禁任何開場寒暄（如「好的，以下為您整理…」）與結尾客套語（如「希望這份紀錄對您有幫助…」）。',
      '7. 助理分析與查證建議嚴格分離：你的缺口提醒、疑似矛盾數字、查證建議或建議補填的基本資訊，絕不可混入正式紀錄本體！請全部集中寫在整份輸出最尾端的以下固定標題之後（系統會自動拆至側欄）：',
      REMINDER_HEADER
    ].join('\n');
  }

  function normalizeLangs(langs) {
    const arr = Array.isArray(langs) ? langs : ['zh'];
    const filtered = LANG_ORDER.filter(code => arr.includes(code));
    return filtered.length ? filtered : ['zh'];
  }

  function buildTargetLangRule(langCode) {
    if (langCode === 'en') {
      return [
        '【指定輸出語言：正式國際商務英文 (Professional Business English)】',
        '1. 請將全部正式內容以自然、精準、可直接對外寄送的國際商務英文撰寫（所有中文、泰文素材均轉為專業英文，專有名詞、公司名與廠名請採用專有名詞庫或常見英文拼法）。',
        '2. 標題層級請改用清楚英文層級（例如：1. Executive Summary、1-1 Sub-topic 或 I. / 1. / 1-1），不要混入 Markdown 符號（#、**、---）。',
        '3. 金額幣別（TWD / THB / USD）、數字、日期、交期與否定條件（pending approval / not approved）必須 100% 忠實精確。'
      ].join('\n');
    }
    if (langCode === 'th') {
      return [
        '【指定輸出語言：正式商務泰文 (ภาษาไทยธุรกิจทางการ)】',
        '1. 請將全部正式內容以自然、禮貌、專業的泰國企業商務與製造業用語撰寫（所有中文、英文素材均轉為道地商務泰文；重要公司名、設備型號與國際術語可括號保留英文原文）。',
        '2. 標題層級使用清楚編號（例如：1. บทสรุปผู้บริหาร、1-1 รายละเอียด），嚴禁 Markdown 符號（#、**、---）。',
        '3. 金額幣別（บาท / ดอลลาร์ไต้หวัน / ดอลลาร์สหรัฐ）、數字、日期與否定限定（ยังไม่ได้รับการอนุมัติ）必須 100% 忠實精確。'
      ].join('\n');
    }
    return '';
  }

  function buildSystemInstruction(meeting, mode, terms, revisionNote, targetLang = 'zh') {
    const extraLang = buildTargetLangRule(targetLang);
    return [
      '【角色與任務】',
      '你是台灣頂尖企業的高階幕僚長與資深專業會議紀錄專家。你的產出標準是「完整、如實、詳盡、邏輯極度清晰」，必須追平並超越人工逐字精修的水準。',
      '',
      `【本次指定產出模式：${mode}】`,
      MODE_SPECS[mode] || MODE_SPECS['正式會議紀錄'],
      extraLang ? '\n' + extraLang : '',
      '',
      formatMetaAndGlossary(meeting, terms, revisionNote),
      coreIronRules()
    ].join('\n');
  }

  // 將已校對或剛產出的主語言正式文件，1-to-1 結構對齊翻譯為目標語言（確保數字、決議與列數完全一致）
  function buildAlignedTranslationPrompt(sourceLang, targetLang, terms) {
    const srcName = LANGS[sourceLang]?.label || sourceLang;
    const dstName = LANGS[targetLang]?.label || targetLang;
    const cleanTerms = String(terms || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const styleGuide = targetLang === 'en'
      ? '採用正式、精煉且具國際商務專業度的英文（Business English）。所有「待確認」譯為 "TBD"，「尚未核准」譯為 "Pending Approval / Not Approved"。'
      : targetLang === 'th'
        ? '採用自然、正式的泰國企業商務與工廠製造用語（ภาษาไทยธุรกิจทางการ）。所有「待確認」譯為 "รอการยืนยัน"，「尚未核准」譯為 "ยังไม่ได้รับการอนุมัติ"。'
        : '採用自然道地的台灣繁體中文商務用語，禁用中國大陸慣用語。';

    return [
      `【1-to-1 結構對齊專業商務翻譯任務：${srcName} → ${dstName}】`,
      `你是一位跨國企業（台灣總部／泰國廠／國際事業部）的資深三語專業翻譯官。請將以下已編號的每一個段落或表格列（<<<L001>>>、<<<L002>>>…）逐條精準翻譯為【${dstName}】。`,
      '',
      '【絕對必須遵守的對齊鐵律】',
      '1. 必須完整保留每一行的編號標記 <<<L001>>>、<<<L002>>>…，且數量與順序必須與輸入 100% 一致，絕不可合併兩行或拆成多行！',
      '2. 若該行是管線表格（| 欄1 | 欄2 | … |），翻譯後必須保持完全相同的管線 | 結構與欄數；若是分隔線列（| --- | --- |）原樣保留。',
      '3. 所有數字、金額、幣別、比例、日期、型號、公司名與否定條件（核准與否）必須 100% 忠於原文，絕不可刪減細節或改寫結論。',
      `4. 語氣規範：${styleGuide}`,
      '5. 嚴禁輸出任何 Markdown 符號（#、**、---）、系統段號 [Sxx]、開場寒暄或結尾客套話。直接從 <<<L001>>> 輸出到最後一號。',
      cleanTerms.length ? '\n【專有名詞對照庫（必須強制遵守）】\n' + cleanTerms.map(t => '- ' + t).join('\n') : ''
    ].join('\n');
  }

  // 將文字切成「非空邏輯行」並加上 <<<L001>>> 標記供 1-to-1 精準翻譯與差異同步
  function splitLogicalLines(text) {
    return String(text || '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean);
  }

  function encodeNumberedLines(lines, indices = null) {
    return lines.map((line, i) => {
      const idx = indices ? indices[i] : i;
      return `<<<L${String(idx + 1).padStart(3, '0')}>>> ${line}`;
    }).join('\n');
  }

  function decodeNumberedLines(rawOutput, expectedIndices) {
    const map = new Map();
    const clean = String(rawOutput || '').replace(/\r\n?/g, '\n').replace(/```[a-zA-Z0-9_-]*\n?/g, '');
    const re = /<<<L(\d{1,4})>>>[ \t]*([\s\S]*?)(?=(?:\n<<<L\d{1,4}>>>)|$)/g;
    let m;
    while ((m = re.exec(clean)) !== null) {
      const idx = Number(m[1]) - 1;
      const val = stripSourceTags(m[2].replace(/\n+/g, ' ').replace(/\*\*([^*\n]+)\*\*/g, '$1').trim());
      map.set(idx, val);
    }
    // 備援：若模型少數情況漏寫標記但行數剛好吻合，依序對應
    if (map.size === 0 && expectedIndices?.length) {
      const fallbackLines = splitLogicalLines(cleanAIOutput(rawOutput).text);
      if (fallbackLines.length === expectedIndices.length) {
        expectedIndices.forEach((idx, i) => map.set(idx, fallbackLines[i]));
      }
    }
    return map;
  }

  // 比對某一語言修訂前後的差異（支援：單行修改、新增段落、刪除段落）
  function diffLanguageLines(prevText, nextText) {
    const oldLines = splitLogicalLines(prevText);
    const newLines = splitLogicalLines(nextText);
    const changedIndices = [];
    const sameLength = oldLines.length === newLines.length;
    if (sameLength) {
      for (let i = 0; i < newLines.length; i++) {
        if (oldLines[i] !== newLines[i]) changedIndices.push(i);
      }
    } else {
      // 若行數有增減，找出所有新文字中未在舊位置完全一致的段落
      for (let i = 0; i < newLines.length; i++) {
        if (oldLines[i] !== newLines[i]) changedIndices.push(i);
      }
    }
    return {
      oldLines,
      newLines,
      sameLength,
      changedIndices,
      hasChanges: !sameLength || changedIndices.length > 0
    };
  }

  // 依據選定語言與排版（逐段對照 interleaved 或 分區呈現 sectioned）即時組裝正式文件內文
  function assembleMultilingualDoc(langDocs, selectedLangs, layout = 'interleaved') {
    const langs = normalizeLangs(selectedLangs);
    const available = langs.filter(code => String(langDocs?.[code] || '').trim());
    if (!available.length) return '';
    if (available.length === 1) return String(langDocs[available[0]]).trim();

    if (layout === 'sectioned') {
      return available.map(code => {
        const title = `【${LANGS[code].docName}】`;
        return `${title}\n${String(langDocs[code]).trim()}`;
      }).join('\n\n');
    }

    // 逐段對照模式（interleaved）：每個標題、段落與表格列依序精準對照
    const linesByLang = Object.fromEntries(available.map(code => [code, splitLogicalLines(langDocs[code])]));
    const maxLen = Math.max(...available.map(code => linesByLang[code].length));
    const out = [];

    let i = 0;
    while (i < maxLen) {
      const firstLine = linesByLang[available[0]][i] || '';
      const isTableRow = /^\s*\|.*\|\s*$/.test(firstLine);

      if (isTableRow) {
        // 連續表格區：依每個語言組合成清晰表格（若是相同欄數則同列每格內三語／雙語對照，避免橫向爆版）
        const tableRowsByLang = Object.fromEntries(available.map(c => [c, []]));
        while (i < maxLen && /^\s*\|.*\|\s*$/.test(linesByLang[available[0]][i] || '')) {
          for (const c of available) {
            const rl = linesByLang[c][i] || '';
            if (/^\s*\|.*\|\s*$/.test(rl)) tableRowsByLang[c].push(rl);
          }
          i++;
        }
        // 解析主語言列，過濾 markdown 分隔線 | --- |
        const parseRows = arr => arr
          .map(l => l.trim().slice(1, -1).split('|').map(x => x.trim()))
          .filter(cells => !cells.every(x => /^:?-{2,}:?$/.test(x)));
        const parsed = Object.fromEntries(available.map(c => [c, parseRows(tableRowsByLang[c])]));
        const baseRows = parsed[available[0]];
        const canMergeCells = baseRows.length > 0 && available.every(c =>
          parsed[c].length === baseRows.length && parsed[c].every((r, idx) => r.length === baseRows[idx].length)
        );

        if (canMergeCells) {
          for (let rIdx = 0; rIdx < baseRows.length; rIdx++) {
            const cols = baseRows[rIdx].map((_, cIdx) => {
              const vals = available.map(c => parsed[c][rIdx][cIdx]).filter(Boolean);
              // 去重（例如日期 2026-12-28 或人名完全相同時只顯示一次，更清爽！）
              const uniq = [...new Set(vals)];
              return uniq.join(' / ');
            });
            out.push('| ' + cols.join(' | ') + ' |');
          }
        } else {
          // 欄數不同時依語言分別列出表格
          for (const c of available) {
            if (!parsed[c].length) continue;
            out.push(LANGS[c].tag);
            for (const row of parsed[c]) out.push('| ' + row.join(' | ') + ' |');
          }
        }
        continue;
      }

      // 一般標題或段落：逐段對照
      const isMainHeading = /^(?:[一二三四五六七八九十百]+|[壹貳參肆伍陸柒捌玖拾]+)、/.test(firstLine);
      if (isMainHeading) {
        const combinedHead = available.map(c => linesByLang[c][i]).filter(Boolean).join(' / ');
        out.push(combinedHead);
      } else {
        for (const c of available) {
          const line = linesByLang[c][i];
          if (!line) continue;
          out.push(`${LANGS[c].tag} ${line}`);
        }
      }
      i++;
    }
    return out.join('\n');
  }

  // 長文兩階段 Map（單批無損事證全量萃取）Prompt
  function buildMapExtractionPrompt(meeting, terms, batchIndex, batchTotal) {
    return [
      `【長文深度事證萃取任務｜第 ${batchIndex}/${batchTotal} 批】`,
      '你正在執行長會議紀錄的「第一階段：無損事證全量萃取」。你的唯一目標是「零遺漏」，為第二階段最終彙整保留 100% 實質資訊，嚴禁過度摘要！',
      '',
      formatMetaAndGlossary(meeting, terms, ''),
      '【萃取強制規範】',
      '1. 逐一列出本批素材涵蓋的所有議題與子議題，完整保留：背景前因、發言人姓名／職稱／公司、正反雙方觀點與異議理由、所有前提條件與限制。',
      '2. 完整抄錄每一個數字、金額、幣別、單位、比例、交期、日期、型號與否定詞（如「尚未核准」「暫緩」「不同意」），絕不可四捨五入或略過。',
      '3. 若本批內出現對先前說法的更正或補充，必須特別標記【更正聲明】並同時保留舊值與新值及核准狀態。',
      '4. 每條事證皆須標註對應來源段號 [Sxx]，並標明屬於【已決議】【討論構想】【口述未驗證】或【待確認】。',
      '5. 若有明確或隱含交辦任務，完整記錄任務內容、負責人、期限與條件（未交代寫「待確認」）。',
      '6. 使用台灣繁體中文商務用語，強制套用專有名詞庫。不要加開場白或客套話，直接輸出結構化事證清單。'
    ].join('\n');
  }

  // 長文兩階段 Reduce（整合所有事證產出最終高完整度紀錄）Prompt
  function buildReduceSynthesisPrompt(meeting, mode, terms, revisionNote, batchTotal) {
    return [
      buildSystemInstruction(meeting, mode, terms, revisionNote),
      '',
      `【長文統整特別指示】`,
      `以下提供的是由同一場會議全部素材分 ${batchTotal} 批完整萃取出的「無損事證清單（含開頭、中段、結尾）」。`,
      '請綜合全部批次事證，完成跨批次議題歸併、重複內容去重、以及後段更正前段數字／條件的動態仲裁，產出最終完整且詳盡的成果。',
      '務必檢查開頭、中段與末尾每一項重要議題、異議、數字與決議都已完整納入，嚴禁虎頭蛇尾或遺漏中後段細節！'
    ].join('\n');
  }

  // 長文「逐字稿整理」專用單批無損整理 Prompt
  function buildVerbatimChunkPrompt(meeting, terms, revisionNote, batchIndex, batchTotal) {
    return [
      `【長文逐字稿無損校對｜第 ${batchIndex}/${batchTotal} 批】`,
      MODE_SPECS['逐字稿整理'],
      '',
      formatMetaAndGlossary(meeting, terms, revisionNote),
      '【分段校對鐵律】',
      '1. 只整理本批素材，百分之百忠實保留全部實質發言、數字、異議、講者與轉折，嚴禁摘要或縮水。',
      '2. 以台灣繁體中文與專有名詞庫修正明顯同音錯字並加上標點分段，勿在內文插入 [S01] 等系統段號標記。',
      '3. 嚴禁輸出任何開場寒暄、結尾客套語或 Markdown 符號（#、**、---）。直接輸出整理後的逐字稿內文。'
    ].join('\n');
  }

  function formatSegments(segments) {
    const active = (segments || [])
      .filter(s => !s.deleted && s.included !== false && String(s.text || '').trim())
      .sort((a, b) => (a.order - b.order) || (a.createdAt - b.createdAt));

    return active.map((s, idx) => {
      const code = 'S' + String(idx + 1).padStart(2, '0');
      const kindLabel = s.label || KIND_LABELS[s.kind] || '會議素材';
      const header = `[${code}｜${kindLabel}]`;
      const text = String(s.text).trim();
      return {
        code,
        id: s.id,
        kind: s.kind,
        kindLabel,
        header,
        text,
        block: `${header}\n${text}`
      };
    });
  }

  // 安全切分超長單一段落（依換行或句點，絕不截斷遺失）
  function splitOversizedSegment(segItem, maxChars) {
    const text = segItem.text;
    const pieces = [];
    let offset = 0;
    let part = 1;
    while (offset < text.length) {
      const tag = part === 1 ? segItem.header : `[${segItem.code}-續${part}｜${segItem.kindLabel}]`;
      const avail = Math.max(800, maxChars - tag.length - 4);
      if (offset + avail >= text.length) {
        pieces.push(`${tag}\n${text.slice(offset)}`);
        break;
      }
      let cut = offset + avail;
      const nl = text.lastIndexOf('\n', cut);
      if (nl > offset + Math.floor(avail * 0.55)) {
        cut = nl + 1;
      } else {
        const punc = Math.max(
          text.lastIndexOf('。', cut),
          text.lastIndexOf('！', cut),
          text.lastIndexOf('？', cut),
          text.lastIndexOf('. ', cut)
        );
        if (punc > offset + Math.floor(avail * 0.65)) cut = punc + 1;
      }
      pieces.push(`${tag}\n${text.slice(offset, cut).trimEnd()}`);
      offset = cut;
      part++;
    }
    return pieces;
  }

  // 將所有段落打包為多個安全批次（供長文 Map-Reduce 或逐字稿分段校對使用）
  function splitSegmentsIntoBatches(segments, maxCharsPerBatch = 12000) {
    const formatted = formatSegments(segments);
    if (!formatted.length) throw Error('目前沒有已納入的會議文字段落，請先貼上逐字稿或匯入文字檔。');

    const batches = [];
    let currentBlocks = [];
    let currentLen = 0;

    const flush = () => {
      if (!currentBlocks.length) return;
      batches.push(currentBlocks.join('\n\n'));
      currentBlocks = [];
      currentLen = 0;
    };

    for (const seg of formatted) {
      const block = seg.block;
      const sep = currentBlocks.length ? 2 : 0;
      if (currentLen + sep + block.length <= maxCharsPerBatch) {
        currentBlocks.push(block);
        currentLen += sep + block.length;
      } else {
        flush();
        if (block.length <= maxCharsPerBatch) {
          currentBlocks.push(block);
          currentLen = block.length;
        } else {
          const pieces = splitOversizedSegment(seg, maxCharsPerBatch);
          for (const p of pieces) {
            if (currentLen + (currentBlocks.length ? 2 : 0) + p.length > maxCharsPerBatch) flush();
            currentBlocks.push(p);
            currentLen += (currentBlocks.length > 1 ? 2 : 0) + p.length;
          }
        }
      }
    }
    flush();
    return { formatted, batches };
  }

  // 清除正式內文中不應出現的系統來源段號（例如 [S03]、[S03, S08, S11]、【S02】、（來源：S03, S08））
  const SOURCE_TAG_RE = /[ \t]*(?:\[(?:來源[：:\s]*)?S\d{1,3}(?:-續\d+)?(?:[\s,，、;/~～\-]+S\d{1,3}(?:-續\d+)?)*\]|【(?:來源[：:\s]*)?S\d{1,3}(?:-續\d+)?(?:[\s,，、;/~～\-]+S\d{1,3}(?:-續\d+)?)*】|[（(](?:來源[：:\s]*)?S\d{1,3}(?:-續\d+)?(?:[\s,，、;/~～\-]+S\d{1,3}(?:-續\d+)?)*[）)])/gi;
  const SOURCE_COL_HEADER_RE = /^(?:來源段號|來源段落|段落編號|段號|出處段號|來源出處)$/;
  // 清除不應印入正式文件的 AI 分類標籤與標題括號指令字眼
  const AI_TAG_RE = /[ \t]*(?:[（(【\[]\s*(?:口述未驗證|口述未驗證資訊|會中口述但未驗證|未經驗證|未驗證資訊|口述待查證)\s*[）)】\]])/g;
  const HEADING_HINT_RE = /^((?:[一二三四五六七八九十百]+|[壹貳參肆伍陸柒捌玖拾]+)、[^（(\n]+?)[ \t]*[（(][^）)\n]*(?:含生效前提|逐項保留|完整交代|清楚標示|先講結論|如實呈報|純文字管線表格|未明確交代者填|關鍵背景|各方立場|前提條件|核心決議|四個層面)[^）)\n]*[）)]\s*$/;

  function stripSourceTags(str) {
    return String(str || '')
      .replace(SOURCE_TAG_RE, '')
      .replace(AI_TAG_RE, '')
      .replace(HEADING_HINT_RE, '$1')
      .replace(/[ \t]+([。，、；：！？）」』】])/g, '$1');
  }

  // 自動移除管線表格中的「來源段號」整欄
  function stripSourceTableColumns(lines) {
    const out = [];
    let removedCols = 0;
    let i = 0;
    while (i < lines.length) {
      if (!/^\s*\|.*\|\s*$/.test(lines[i])) {
        out.push(lines[i++]);
        continue;
      }
      const block = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        block.push(lines[i++]);
      }
      const headerCells = block[0].trim().slice(1, -1).split('|').map(c => c.trim());
      const dropIndices = new Set();
      headerCells.forEach((h, idx) => {
        if (SOURCE_COL_HEADER_RE.test(h)) dropIndices.add(idx);
      });
      if (!dropIndices.size || dropIndices.size >= headerCells.length) {
        out.push(...block);
        continue;
      }
      removedCols += dropIndices.size;
      for (const rowLine of block) {
        const cells = rowLine.trim().slice(1, -1).split('|').map(c => c.trim());
        const kept = cells.filter((_, idx) => !dropIndices.has(idx));
        out.push('| ' + kept.join(' | ') + ' |');
      }
    }
    return { lines: out, removedCols };
  }

  // 從專有名詞庫解析「錯字 -> 正確字」規則（支援「富泰（誤辨：福泰）」與「福泰->富泰」）
  function parseGlossaryCorrections(termsText) {
    const rules = [];
    for (const raw of String(termsText || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      let m = line.match(/^(.+?)[（(]\s*(?:誤辨|錯字|易錯|聽成)[：:]\s*(.+?)\s*[）)]$/);
      if (m) {
        const right = m[1].trim();
        for (const wrong of m[2].split(/[、,，/｜|]/).map(s => s.trim()).filter(Boolean)) {
          if (wrong && right && wrong !== right) rules.push({ wrong, right });
        }
        continue;
      }
      m = line.match(/^(.+?)\s*(?:->|=>|→)\s*(.+?)$/);
      if (m) {
        const wrong = m[1].trim();
        const right = m[2].trim();
        if (wrong && right && wrong !== right) rules.push({ wrong, right });
      }
    }
    return rules;
  }

  // 自動清理 AI 產出殘留的 Markdown、來源段號 [Sxx]、開場寒暄、結尾客套與分離校對提醒
  function cleanAIOutput(raw) {
    let text = String(raw || '').replace(/\r\n?/g, '\n').replace(/[\u200B\u200C\u200D\uFEFF]/g, '');
    let strippedMarkdown = 0;
    let strippedChatter = 0;
    let assistantNotes = '';

    const reminderRe = /(?:^|\n)[=\-─━*#\s]*給整理者的校對提醒[^\n]*[=\-─━*#\s]*\n([\s\S]*)$/;
    const remMatch = text.match(reminderRe);
    if (remMatch) {
      assistantNotes = remMatch[1].trim();
      text = text.slice(0, remMatch.index).trim();
    } else {
      const altRe = /(?:^|\n)(?:【(?:助理提醒|AI 校對提醒|查證建議|給整理者的提醒)】)\s*\n([\s\S]*)$/;
      const altMatch = text.match(altRe);
      if (altMatch) {
        assistantNotes = altMatch[1].trim();
        text = text.slice(0, altMatch.index).trim();
      }
    }

    const fenceRe = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```\s*$/;
    if (fenceRe.test(text.trim())) {
      text = text.trim().replace(fenceRe, '$1');
      strippedMarkdown++;
    }

    const introPatterns = [
      /^(?:好的|沒問題|了解|當然|以下|這份|已為您|根據您提供|遵照您的|為您整理|以下是).{0,70}(?:整理|會議紀錄|會議重點|摘要|逐字稿|工作追蹤表|如下|內容)[：:！!。.\s]*$/,
      /^(?:Sure|Here is|Certainly|Of course)[^\n]*[:：]?\s*$/i
    ];
    const outroPatterns = [
      /^(?:希望這份|如果您需要|若有任何|如需進一步|以上為本次|以上供您參考|如果還有其他|需要我幫您|祝您出差順利|請問是否需要).{0,100}$/,
      /^(?:Let me know|Hope this helps|Please let me know)[^\n]*$/i
    ];

    let lines = text.split('\n');
    while (lines.length && !lines[0].trim()) lines.shift();
    let guard = 0;
    while (lines.length && guard < 4) {
      const first = lines[0].trim();
      if (!first) { lines.shift(); continue; }
      if (introPatterns.some(re => re.test(first))) {
        lines.shift();
        strippedChatter++;
        guard++;
      } else break;
    }
    guard = 0;
    while (lines.length && guard < 4) {
      const last = lines[lines.length - 1].trim();
      if (!last) { lines.pop(); continue; }
      if (outroPatterns.some(re => re.test(last))) {
        lines.pop();
        strippedChatter++;
        guard++;
      } else break;
    }

    const cleanedLines = [];
    for (let line of lines) {
      const trimmed = line.trim();
      if (/^(?:[-*_─━]{3,})\s*$/.test(trimmed)) { strippedMarkdown++; continue; }
      if (/^```/.test(trimmed)) { strippedMarkdown++; continue; }
      // 表格列：清理粗體、反引號與系統段號 [Sxx]，保留管線結構
      if (/^\s*\|.*\|\s*$/.test(line)) {
        const before = line;
        line = stripSourceTags(line)
          .replace(/\*\*([^*\n]+)\*\*/g, '$1')
          .replace(/__([^_\n]+)__/g, '$1')
          .replace(/`([^`\n]+)`/g, '$1')
          .replace(/\s*\|\s*/g, ' | ')
          .trim();
        if (line !== before) strippedMarkdown++;
        cleanedLines.push(line);
        continue;
      }
      const orig = line;
      line = stripSourceTags(line);
      line = line.replace(/^\s{0,3}#{1,6}\s+/, '');
      line = line.replace(/^\s*>\s?/, '');
      line = line.replace(/^(\s*)[*•●▪]\s+/, '$1');
      line = line.replace(/^(\s*)-\s+(?!\d)/, '$1');
      line = line.replace(/\*\*([^*\n]+)\*\*/g, '$1');
      line = line.replace(/__([^_\n]+)__/g, '$1');
      line = line.replace(/(^|[\s（(「『【])\*([^*\n]+)\*(?=[\s）)」』】，。、；：]|$)/g, '$1$2');
      line = line.replace(/`([^`\n]+)`/g, '$1');
      if (line !== orig) strippedMarkdown++;
      cleanedLines.push(line.replace(/[ \t]+$/g, ''));
    }

    // 5. 移除表格中的「來源段號」整欄
    const colStripped = stripSourceTableColumns(cleanedLines);
    strippedMarkdown += colStripped.removedCols;

    const finalText = colStripped.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    const cleanNotes = assistantNotes
      ? assistantNotes.replace(/^\s{0,3}#{1,6}\s+/gm, '').replace(/\*\*([^*\n]+)\*\*/g, '$1').trim()
      : '';

    return {
      text: finalText,
      assistantNotes: cleanNotes,
      stats: {
        strippedMarkdown,
        strippedChatter,
        hasAssistantNotes: !!cleanNotes
      }
    };
  }

  return {
    MODES,
    LANGS,
    LANG_ORDER,
    REMINDER_HEADER,
    KIND_LABELS,
    MODE_SPECS,
    safeMeetingMeta,
    normalizeLangs,
    buildSystemInstruction,
    buildAlignedTranslationPrompt,
    buildMapExtractionPrompt,
    buildReduceSynthesisPrompt,
    buildVerbatimChunkPrompt,
    formatSegments,
    splitSegmentsIntoBatches,
    splitLogicalLines,
    encodeNumberedLines,
    decodeNumberedLines,
    diffLanguageLines,
    assembleMultilingualDoc,
    stripSourceTags,
    parseGlossaryCorrections,
    cleanAIOutput
  };
})();
