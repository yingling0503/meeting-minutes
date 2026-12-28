'use strict';
// Word (.docx) 與 PDF (.pdf) 正式文件匯出引擎
// 規範：微軟正黑體 14 pt、黑字、單行間距、A4 直式四邊 2 公分、頁尾置中頁碼、支援「一、」「1」「1-1」層級、確保正常分頁不產生空白頁。

const EXPORT_SOURCE_TAG_RE = /[ \t]*(?:\[(?:來源[：:\s]*)?S\d{1,3}(?:-續\d+)?(?:[\s,，、;/~～\-]+S\d{1,3}(?:-續\d+)?)*\]|【(?:來源[：:\s]*)?S\d{1,3}(?:-續\d+)?(?:[\s,，、;/~～\-]+S\d{1,3}(?:-續\d+)?)*】|[（(](?:來源[：:\s]*)?S\d{1,3}(?:-續\d+)?(?:[\s,，、;/~～\-]+S\d{1,3}(?:-續\d+)?)*[）)])/gi;
const EXPORT_AI_TAG_RE = /[ \t]*(?:[（(【\[]\s*(?:口述未驗證|口述未驗證資訊|會中口述但未驗證|未經驗證|未驗證資訊|口述待查證)\s*[）)】\]])/g;
const EXPORT_HEADING_HINT_RE = /^((?:[一二三四五六七八九十百]+|[壹貳參肆伍陸柒捌玖拾]+)、[^（(\n]+?)[ \t]*[（(][^）)\n]*(?:含生效前提|逐項保留|完整交代|清楚標示|先講結論|如實呈報|純文字管線表格|未明確交代者填|關鍵背景|各方立場|前提條件|核心決議|四個層面)[^）)\n]*[）)]\s*$/gm;
const EXPORT_SOURCE_COL_RE = /^(?:來源段號|來源段落|段落編號|段號|出處段號|來源出處)$/;
const COPYRIGHT_FOOTER = '2026 YL AI Studio  Copy Right';

function sanitizeExportText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B\u200C\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(EXPORT_SOURCE_TAG_RE, '')
    .replace(EXPORT_AI_TAG_RE, '')
    .replace(EXPORT_HEADING_HINT_RE, '$1')
    .replace(/[ \t]+([。，、；：！？）」』】])/g, '$1');
}

function classifyHeading(line) {
  const t = line.trim();
  // 語系分區標題：【繁體中文版】、【English Version】、【ฉบับภาษาไทย】
  if (/^【(?:繁體中文版|English Version|ฉบับภาษาไทย)】$/.test(t)) {
    return { level: 1, heading: true, indent: 0 };
  }
  // 第一層：一、 二、 … 或 壹、 貳、 …
  if (/^(?:[一二三四五六七八九十百]+|[壹貳參肆伍陸柒捌玖拾]+)、/.test(t)) {
    return { level: 1, heading: true, indent: 0 };
  }
  // 第三層：1-1、2-3 或 (1)、（1）
  if (/^[1-9]\d?-[1-9]\d?(?:[\s、.．]|$)/.test(t) || /^[（(]\d{1,2}[）)]/.test(t)) {
    return { level: 3, heading: false, indent: 2 };
  }
  // 第二層：1 議題名稱 / 1. 議題名稱 / 1、議題名稱（排除 0.9 克、3.5%、12.5 萬、2026.12.23 等數據）
  if (/^[1-9]\d?(?:[、]\s*|[.．]\s+(?=[^\d])|\s+(?=[^\d%％萬億元克片個件名條點時分秒年]))/.test(t)) {
    return { level: 2, heading: true, indent: 1 };
  }
  return { level: 0, heading: false, indent: 0 };
}

function paragraphs(m) {
  const rows = [{ text: sanitizeExportText(m.title || m.tempTitle || m.mode), heading: true, center: true, level: 0, indent: 0 }];
  const dateDisplay = m.date ? (m.timezone ? `${m.date}（${m.timezone}）` : m.date) : '';
  for (const [label, val] of [
    ['整理 By', m.recorder],
    ['會議日期', dateDisplay],
    ['會議地點', m.location],
    ['主席', m.chair],
    ['與會者', m.attendees]
  ]) {
    if (val && String(val).trim()) {
      rows.push({ text: label + '　' + sanitizeExportText(val).trim(), heading: false, level: 0, indent: 0 });
    }
  }

  const cleanBody = sanitizeExportText(m.body || '');
  for (const rawLine of cleanBody.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line.trim().slice(1, -1).split('|').map(x => x.trim());
      if (cells.every(x => /^:?-{2,}:?$/.test(x))) continue;
      const prev = rows.at(-1);
      if (prev?.table && prev.table[0].length === cells.length) {
        prev.table.push(cells);
      } else {
        rows.push({ table: [cells] });
      }
    } else {
      const cls = classifyHeading(line);
      rows.push({ text: line.trim(), ...cls });
    }
  }
  // 匯出安全防線：自動剔除表頭為「來源段號」等系統欄位，確保正式 Word／PDF 絕對乾淨
  for (const r of rows) {
    if (!r.table || !r.table.length) continue;
    const dropIdx = new Set();
    r.table[0].forEach((h, idx) => {
      if (EXPORT_SOURCE_COL_RE.test(String(h || '').trim())) dropIdx.add(idx);
    });
    if (dropIdx.size > 0 && dropIdx.size < r.table[0].length) {
      r.table = r.table.map(row => row.filter((_, idx) => !dropIdx.has(idx)));
    }
  }
  return rows;
}

async function wordFile(rows) {
  const { Document, Paragraph, TextRun, Footer, PageNumber, Table, TableRow, TableCell, WidthType, Packer, ImageRun } = window.docx;
  // cs 使用 Leelawadee UI，確保 Word 開啟中英泰三語時泰文母音與聲調精準塑形不重疊
  const font = { ascii: 'Microsoft JhengHei', eastAsia: '微軟正黑體', hAnsi: 'Microsoft JhengHei', cs: 'Leelawadee UI' };
  const style = { font, size: 28, color: '000000' }; // 14 pt = 28 half-points

  const para = r => new Paragraph({
    alignment: r.center ? 'center' : 'left',
    keepNext: !!r.heading,
    indent: r.indent ? { left: r.indent * 240 } : undefined,
    spacing: {
      line: 240, // 單行間距
      lineRule: 'auto',
      before: r.level === 1 ? 140 : (r.level === 2 ? 80 : 0),
      after: 60
    },
    children: [new TextRun({ ...style, bold: !!r.heading, text: r.text })]
  });

  const children = rows.map(r => {
    if (r.table) {
      return new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: r.table.map((row, j) => new TableRow({
          tableHeader: !j,
          cantSplit: true,
          children: row.map(c => new TableCell({
            width: { size: 100 / row.length, type: WidthType.PERCENTAGE },
            children: [para({ text: c, heading: !j, level: 0, indent: 0 })]
          }))
        }))
      });
    }
    if (r.img) {
      return new Paragraph({
        alignment: 'center',
        spacing: { before: 80, after: 40 },
        children: [new ImageRun({ type: 'jpg', data: r.img, transformation: { width: Math.round(r.w * 4 / 3), height: Math.round(r.h * 4 / 3) } })]
      });
    }
    return para(r);
  });

  const doc = new Document({
    styles: {
      default: {
        document: {
          run: style,
          paragraph: { spacing: { line: 240, lineRule: 'auto' } }
        }
      }
    },
    sections: [{
      properties: {
        page: {
          size: { width: 11906, height: 16838 }, // A4
          margin: { top: 1134, left: 1134, right: 1134, bottom: 1134, footer: 560 } // 四邊 2 cm
        }
      },
      footers: {
        default: new Footer({
          children: [new Paragraph({
            alignment: 'center',
            children: [
              new TextRun({ font, size: 20, color: '333333', text: `${COPYRIGHT_FOOTER}　|　` }),
              new TextRun({ font, size: 20, color: '333333', children: [PageNumber.CURRENT] })
            ]
          })]
        })
      },
      children
    }]
  });
  return Packer.toBlob(doc);
}

let fontPromise = null;
async function vectorFont() {
  if (!fontPromise) {
    fontPromise = (async () => {
      const src = window.fontData
        ? await fetch('data:application/octet-stream;base64,' + window.fontData)
        : await fetch('./letters.gz');
      if (!src.ok) throw Error('PDF 繁中字型檔（letters.gz）載入失敗，請重新連線後再試');
      let buf = await src.arrayBuffer();
      if (new Uint8Array(buf)[0] === 31) {
        buf = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
      }
      const view = new DataView(buf);
      const map = new Map();
      for (let p = 0; p < buf.byteLength;) {
        const len = view.getUint16(p + 4, true);
        map.set(view.getUint16(p, true), [view.getUint16(p + 2, true), p + 6, len]);
        p += 6 + len;
      }
      return { view, map };
    })().catch(e => { fontPromise = null; throw e; });
  }
  return fontPromise;
}

// 僅對等價標點符號做相容對應，絕不靜默刪除實質文字
const CHAR_FALLBACK = {
  '\u00A0': ' ',
  '\u2002': ' ',
  '\u2003': '　',
  '\u2013': '—',
  '\u2014': '—',
  '\u2015': '—',
  '\u2022': '·',
  '\u25CF': '·',
  '\u25AA': '·',
  '\u2717': '×',
  '\u2718': '×',
  '\u2714': '✓',
  '\u2705': '✓',
  '\u274C': '×',
  '\u21D2': '→',
  '\u279C': '→'
};

function hasThaiScript(rows) {
  const thaiRe = /[\u0E00-\u0E7F]/;
  for (const r of (rows || [])) {
    if (r.text && thaiRe.test(r.text)) return true;
    if (r.table && r.table.some(row => row.some(c => thaiRe.test(String(c || ''))))) return true;
  }
  return false;
}

// 依字素群（Grapheme Cluster）切分字串，確保泰文子音＋上下母音＋聲調絕不被拆斷
function splitGraphemes(text) {
  const s = String(text || '');
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter('th', { granularity: 'grapheme' });
    return [...seg.segment(s)].map(x => x.segment);
  }
  return s.match(/[\u0E00-\u0E7F][\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]*|./gu) || [];
}

// 智慧詞組斷行切分：保留泰文完整詞彙、英文單字與完整數字（如 15、12.5%、BD1/AD1），中文字可彈性換行
function splitWrapTokens(text) {
  const s = String(text || '');
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter('th', { granularity: 'word' });
    const raw = [...seg.segment(s)].map(x => x.segment);
    // 合併帶小數點／斜線／百分比的連續數字或型號（例如 12.5%、BD1/AD1、2026-12-28），並將純中文片段拆為單字以利平順排滿行寬
    const tokens = [];
    for (const part of raw) {
      if (/^[\u4E00-\u9FFF\u3400-\u4DBF]+$/.test(part)) {
        for (const ch of part) tokens.push(ch);
      } else if (
        tokens.length &&
        /^[./\-:%％]$/.test(part) &&
        /[A-Za-z0-9]$/.test(tokens[tokens.length - 1])
      ) {
        tokens[tokens.length - 1] += part;
      } else if (
        tokens.length &&
        /^[A-Za-z0-9%％]+$/.test(part) &&
        /[./\-:]$/.test(tokens[tokens.length - 1])
      ) {
        tokens[tokens.length - 1] += part;
      } else {
        tokens.push(part);
      }
    }
    return tokens;
  }
  return splitGraphemes(s);
}

// 將多張 JPEG 頁面打包為標準 A4 %PDF-1.5 檔案（用於含泰文之跨國多語文件，完美保留原生字型塑形且零空白頁）
function packJpegPagesToPdf(pageJpegs) {
  const enc = new TextEncoder();
  const bytes = t => enc.encode(t);
  const objs = [null, null, null];
  const add = x => objs.push(x) - 1;
  const ref = n => n + ' 0 R';
  const stream = (s, props = '') => {
    const b = typeof s === 'string' ? bytes(s) : s;
    return add([bytes('<< ' + props + ' /Length ' + b.length + ' >>\nstream\n'), b, bytes('\nendstream')]);
  };

  const pageW = 595.28;
  const pageH = 841.89;
  const kids = [];

  for (let i = 0; i < pageJpegs.length; i++) {
    const pg = pageJpegs[i];
    const imgId = stream(
      pg.bytes,
      `/Type /XObject /Subtype /Image /Width ${pg.w} /Height ${pg.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`
    );
    const contentId = stream(`q ${pageW} 0 0 ${pageH} 0 0 cm /Im0 Do Q\n`);
    const resId = add(`<< /XObject << /Im0 ${ref(imgId)} >> >>`);
    const pageId = add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources ${ref(resId)} /Contents ${ref(contentId)} >>`);
    kids.push(ref(pageId));
  }

  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.join(' ')}] >>`;

  const pieces = [];
  let totalSize = 0;
  let xref = `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  const put = v => {
    const b = typeof v === 'string' ? bytes(v) : v;
    pieces.push(b);
    totalSize += b.length;
  };
  put('%PDF-1.5\n');
  for (let n = 1; n < objs.length; n++) {
    xref += String(totalSize).padStart(10, '0') + ' 00000 n \n';
    put(n + ' 0 obj\n');
    if (Array.isArray(objs[n])) objs[n].forEach(put);
    else put(objs[n]);
    put('\nendobj\n');
  }
  put(xref + `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${totalSize}\n%%EOF`);
  return new Blob(pieces, { type: 'application/pdf' });
}

// 含泰文字元時的瀏覽器原生字型塑形 A4 PDF 渲染器（150 DPI、微軟正黑體＋Leelawadee UI、零缺字零空白頁）
async function pdfFileMultilingual(rows) {
  if (typeof document === 'undefined') {
    throw Error('含泰文之 PDF 需於瀏覽器環境匯出（請改用 Word 匯出或於瀏覽器開啟）');
  }
  const W = 1240;     // A4 @ 150 DPI
  const H = 1754;
  const M = 118;      // 2 cm 邊界
  const usableW = W - 2 * M;
  const limitY = H - M - 24;
  const usableH = limitY - M;
  const fontSize = 29; // 14 pt @ 150 DPI
  const lh = 41;       // 預留泰文上下聲調空間的單行間距
  const fontFamily = '"Leelawadee UI","Tahoma","Noto Sans Thai","Microsoft JhengHei","PingFang TC",sans-serif';

  const pages = [];
  let canvas = null;
  let ctx = null;
  let y = M;
  let hasContent = false;

  const setFont = bold => { ctx.font = `${bold ? '700' : '400'} ${fontSize}px ${fontFamily}`; };

  function startPage() {
    canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#000000';
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 1.5;
    ctx.textBaseline = 'top';
    setFont(false); // 換頁後立即初始化 14 pt（29px），避免退回預設 10px 小字
    y = M;
    hasContent = false;
  }

  async function finishPage() {
    if (!canvas || (!hasContent && pages.length > 0)) return;
    // 頁尾置中：智慧財產權聲明與頁碼
    ctx.font = `400 21px ${fontFamily}`;
    ctx.fillStyle = '#333333';
    const footerText = `${COPYRIGHT_FOOTER}   |   ${pages.length + 1}`;
    const nw = ctx.measureText(footerText).width;
    ctx.fillText(footerText, (W - nw) / 2, H - M + 16);
    ctx.fillStyle = '#000000';
    const blob = await new Promise(ok => canvas.toBlob(ok, 'image/jpeg', 0.92));
    pages.push({ bytes: new Uint8Array(await blob.arrayBuffer()), w: W, h: H });
  }

  async function nextPageIfNeeded() {
    if (!hasContent) return;
    await finishPage();
    startPage();
  }

  function wrapCanvasText(text, maxW, bold = false) {
    setFont(bold);
    const clean = sanitizeExportText(text).replace(/\t/g, '    ');
    if (!clean) return [''];
    const tokens = splitWrapTokens(clean);
    const out = [];
    let row = '';
    for (const tok of tokens) {
      const candidate = row + tok;
      if (ctx.measureText(candidate).width <= maxW) {
        row = candidate;
        continue;
      }
      if (row) {
        out.push(row.trimEnd());
        row = tok.replace(/^\s+/, '');
        if (!row) continue;
      } else {
        row = tok;
      }
      // 僅當單一超長詞（例如長網址）超過整行寬度時，才退回字素群安全切分
      if (ctx.measureText(row).width > maxW) {
        const clusters = splitGraphemes(row);
        row = '';
        for (const g of clusters) {
          if (ctx.measureText(row + g).width > maxW && row) {
            out.push(row);
            row = g;
          } else {
            row += g;
          }
        }
      }
    }
    if (row || !out.length) out.push(row);
    return out;
  }

  startPage();

  for (const r of rows) {
    if (r.img) {
      const imgBlob = new Blob([r.img], { type: 'image/jpeg' });
      const u = URL.createObjectURL(imgBlob);
      const im = new Image();
      im.src = u;
      try {
        await im.decode();
        let dw = Math.round(r.w * (W / 595.28));
        let dh = Math.round(r.h * (H / 841.89));
        const maxH = usableH - 40;
        if (dh > maxH) {
          const s = maxH / dh;
          dw = Math.round(dw * s);
          dh = Math.round(dh * s);
        }
        if (hasContent && y + dh + 24 > limitY) await nextPageIfNeeded();
        ctx.drawImage(im, Math.round((W - dw) / 2), Math.round(y), dw, dh);
        y += dh + 14;
        hasContent = true;
      } finally {
        URL.revokeObjectURL(u);
      }
      continue;
    }

    if (r.table) {
      for (const [j, row] of r.table.entries()) {
        const cw = usableW / row.length;
        const cols = row.map(c => wrapCanvasText(c, Math.max(48, cw - 20), !j));
        const total = Math.max(1, ...cols.map(a => a.length));
        const fullH = total * lh + 20;
        if (hasContent && y + fullH > limitY && fullH <= usableH) await nextPageIfNeeded();

        for (let offset = 0; offset < total;) {
          if (hasContent && y + lh + 20 > limitY) await nextPageIfNeeded();
          const maxFit = Math.max(1, Math.floor((limitY - y - 20) / lh));
          const cnt = Math.min(total - offset, maxFit);
          const h = cnt * lh + 20;
          cols.forEach((lines, k) => {
            const x = M + cw * k;
            ctx.strokeRect(x, y, cw, h);
            setFont(!j);
            lines.slice(offset, offset + cnt).forEach((t, l) => {
              ctx.fillText(t, x + 10, y + 10 + l * lh);
            });
          });
          y += h;
          offset += cnt;
          hasContent = true;
        }
      }
      y += 14;
      continue;
    }

    const indentPx = (r.indent || 0) * 30;
    const maxW = Math.max(120, usableW - indentPx);
    const wrapped = wrapCanvasText(r.text, maxW, !!r.heading);
    if (r.heading && hasContent && y + lh * 2 + 20 > limitY) await nextPageIfNeeded();
    if (r.level === 1 && hasContent) y += 10;

    for (const t of wrapped) {
      if (hasContent && y + lh > limitY) await nextPageIfNeeded();
      // 每次換頁後都確保套用正確 14 pt 粗細字型，絕不因新畫布重置為 10px 小字
      setFont(!!r.heading);
      const x = r.center ? (W - ctx.measureText(t).width) / 2 : (M + indentPx);
      ctx.fillText(t, x, y);
      y += lh;
      hasContent = true;
    }
    y += r.heading ? 12 : 6;
  }

  await finishPage();
  return packJpegPagesToPdf(pages);
}

async function pdfFile(rows) {
  // 若文件含泰文字元（中泰／中英泰三語），自動切換瀏覽器原生泰文塑形高解析 A4 PDF 引擎
  if (hasThaiScript(rows)) {
    return pdfFileMultilingual(rows);
  }
  const { view, map } = await vectorFont();
  const enc = new TextEncoder();
  const bytes = t => enc.encode(t);
  const objs = [null, null, null];
  const add = x => objs.push(x) - 1;
  const ref = n => n + ' 0 R';
  const f = v => Number(v.toFixed(3));
  const hex = (v, n = 2) => v.toString(16).padStart(n, '0');
  const stream = (s, props = '') => {
    const b = typeof s === 'string' ? bytes(s) : s;
    return add([bytes('<< ' + props + ' /Length ' + b.length + ' >>\nstream\n'), b, bytes('\nendstream')]);
  };

  const glyphs = new Map();
  const groups = [];
  const imgs = [];
  const pages = [];

  function resolveChar(rawChar) {
    const code = rawChar.codePointAt(0);
    if (map.has(code)) return rawChar;
    const alt = CHAR_FALLBACK[rawChar];
    if (alt && map.has(alt.codePointAt(0))) return alt;
    throw Error(`PDF 內嵌字型缺少字元「${rawChar}」，為避免漏字已停止匯出。請改用 Word 匯出或系統列印，原文已完整保留。`);
  }

  function glyph(rawChar, bold = false) {
    const c = resolveChar(rawChar);
    const key = (bold ? 'B' : 'N') + c;
    if (glyphs.has(key)) return glyphs.get(key);
    const code = c.codePointAt(0);
    const info = map.get(code);
    let [w, p, len] = info;
    let path = w + ' 0 d0\n';
    const hasOutline = len > 0;
    const end = p + len;
    while (p < end) {
      const cmd = view.getUint8(p++);
      const num = cmd === 4 ? 0 : cmd === 3 ? 6 : 2;
      for (let j = 0; j < num; j++, p += 2) path += view.getInt16(p, true) + ' ';
      path += ['', 'm', 'l', 'c', 'h'][cmd] + '\n';
    }
    const group = Math.floor(glyphs.size / 220);
    const i = glyphs.size % 220 + 1;
    const paintOp = hasOutline ? (bold ? '18 w 1 j B' : 'f') : '';
    const g = { id: stream(path + paintOp), group, i, code, width: w, px: w * 0.014 };
    (groups[group] ??= []).push(g);
    glyphs.set(key, g);
    return g;
  }

  const pageW = 595.28;
  const pageH = 841.89;
  const margin = 56.7; // 2 cm
  const width = pageW - 2 * margin;
  const limit = pageH - margin;
  const usableH = limit - margin;
  const lh = 18.4; // 14 pt 單行間距

  let content = '';
  let y = margin;
  let hasContent = false;

  const measure = (t, fontSize = 14) => Array.from(t).reduce((s, c) => s + glyph(c).width * (fontSize / 1000), 0);

  function drawLine(t, x, top, bold = false, fontSize = 14) {
    if (!t) return;
    let chunk = '';
    let group = -1;
    content += `BT 0 Tr ${f(x)} ${f(pageH - top - fontSize)} Td `;
    for (const c of t) {
      const g = glyph(c, bold);
      if (group !== g.group) {
        if (chunk) content += '<' + chunk + '> Tj ';
        group = g.group;
        chunk = '';
        content += `/F${group} ${fontSize} Tf `;
      }
      chunk += hex(g.i);
    }
    if (chunk) content += '<' + chunk + '> Tj ';
    content += 'ET\n';
    if (bold) content += '0.5 w\n';
  }

  function wrap(t, maxW) {
    const clean = sanitizeExportText(t).replace(/\t/g, '    ');
    if (!clean) return [''];
    const out = [];
    let row = '';
    let used = 0;
    for (const c of clean) {
      const w = glyph(c).px;
      if (used + w > maxW && row) {
        out.push(row);
        row = '';
        used = 0;
      }
      row += c;
      used += w;
    }
    if (row || !out.length) out.push(row);
    return out;
  }

  function openPage() {
    content = '0.5 w\n';
    y = margin;
    hasContent = false;
    const footerTxt = `${COPYRIGHT_FOOTER}  |  ${pages.length + 1}`;
    drawLine(footerTxt, (pageW - measure(footerTxt, 10)) / 2, 804, false, 10);
  }

  function nextPageIfNeeded() {
    // 嚴格防空白頁：只有本頁已有實際內容時才換頁
    if (!hasContent) return;
    pages.push(stream(content));
    openPage();
  }

  openPage();

  for (const r of rows) {
    if (r.img) {
      // 若圖片高度超過可用頁高，等比縮小確保不觸發無限／空白換頁
      let drawW = r.w;
      let drawH = r.h;
      const maxImgH = usableH - 28;
      if (drawH > maxImgH) {
        const ratio = maxImgH / drawH;
        drawW = Math.round(drawW * ratio);
        drawH = Math.round(drawH * ratio);
      }
      if (hasContent && y + drawH + 20 > limit) nextPageIfNeeded();
      const k = imgs.length;
      imgs.push(stream(
        r.img,
        `/Type /XObject /Subtype /Image /Width ${r.iw} /Height ${r.ih} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`
      ));
      content += `q ${drawW} 0 0 ${drawH} ${f((pageW - drawW) / 2)} ${f(pageH - y - drawH)} cm /Im${k} Do Q\n`;
      y += drawH + 6;
      hasContent = true;
      continue;
    }

    if (r.table) {
      for (const [j, row] of r.table.entries()) {
        const cw = width / row.length;
        const cols = row.map(c => wrap(c, Math.max(24, cw - 10)));
        const total = Math.max(1, ...cols.map(a => a.length));
        const rowFullH = total * lh + 10;
        // 若本頁已有內容且整列放不下、而新頁放得下整列，先換頁讓表格列保持完整
        if (hasContent && y + rowFullH > limit && rowFullH <= usableH) {
          nextPageIfNeeded();
        }
        for (let offset = 0; offset < total;) {
          if (hasContent && y + lh + 10 > limit) nextPageIfNeeded();
          const maxFit = Math.max(1, Math.floor((limit - y - 10) / lh));
          const cnt = Math.min(total - offset, maxFit);
          const h = cnt * lh + 10;
          cols.forEach((lines, k) => {
            const x = margin + cw * k;
            content += `${f(x)} ${f(pageH - y - h)} ${f(cw)} ${f(h)} re S\n`;
            lines.slice(offset, offset + cnt).forEach((t, l) => drawLine(t, x + 5, y + 5 + l * lh, !j));
          });
          y += h;
          offset += cnt;
          hasContent = true;
        }
      }
      y += 6;
      continue;
    }

    const indentPx = (r.indent || 0) * 14;
    const lineMaxW = Math.max(60, width - indentPx);
    const wrapped = wrap(r.text, lineMaxW);
    if (r.heading && hasContent && y + lh * 2 + 10 > limit) {
      nextPageIfNeeded();
    }
    if (r.level === 1 && hasContent) y += 4;
    for (const t of wrapped) {
      if (hasContent && y + lh > limit) nextPageIfNeeded();
      const x = r.center ? (pageW - measure(t)) / 2 : (margin + indentPx);
      drawLine(t, x, y, !!r.heading);
      y += lh;
      hasContent = true;
    }
    y += r.heading ? 6 : 3;
  }

  // 僅在本頁有實質內容或整份文件為空時才寫入最後一頁，絕不產生尾端空白頁
  if (hasContent || pages.length === 0) {
    pages.push(stream(content));
  }

  const fonts = groups.map((a, k) => {
    const cm = stream(
      '/CIDInit /ProcSet findresource begin\n12 dict begin begincmap\n' +
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n' +
      '/CMapName /YL' + k + ' def /CMapType 2 def\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n' +
      a.map(g => `1 beginbfchar\n<${hex(g.i)}> <${hex(g.code, 4)}>\nendbfchar\n`).join('') +
      'endcmap CMapName currentdict /CMap defineresource pop end end'
    );
    return '/F' + k + ' ' + ref(add(
      '<< /Type /Font /Subtype /Type3 /FontBBox [-1100 -600 2100 1500] /FontMatrix [0.001 0 0 0.001 0 0] ' +
      '/CharProcs << ' + a.map(g => `/g${g.i} ${ref(g.id)}`).join(' ') + ' >> ' +
      '/Encoding << /Type /Encoding /Differences [1 ' + a.map(g => `/g${g.i}`).join(' ') + '] >> ' +
      '/FirstChar 1 /LastChar ' + a.length + ' /Widths [' + a.map(g => g.width).join(' ') + '] ' +
      '/Resources << >> /ToUnicode ' + ref(cm) + ' >>'
    ));
  });

  const resources = add(
    '<< /Font << ' + fonts.join(' ') + ' >> /XObject << ' + imgs.map((id, i) => `/Im${i} ${ref(id)}`).join(' ') + ' >> >>'
  );
  const kids = pages.map(id => ref(add(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources ${ref(resources)} /Contents ${ref(id)} >>`
  )));

  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.join(' ')}] >>`;

  const pieces = [];
  let totalSize = 0;
  let xref = `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  const put = v => {
    const b = typeof v === 'string' ? bytes(v) : v;
    pieces.push(b);
    totalSize += b.length;
  };
  put('%PDF-1.5\n');
  for (let n = 1; n < objs.length; n++) {
    xref += String(totalSize).padStart(10, '0') + ' 00000 n \n';
    put(n + ' 0 obj\n');
    if (Array.isArray(objs[n])) objs[n].forEach(put);
    else put(objs[n]);
    put('\nendobj\n');
  }
  put(xref + `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${totalSize}\n%%EOF`);
  return new Blob(pieces, { type: 'application/pdf' });
}
