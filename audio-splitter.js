'use strict';
// 手機記憶體安全版大錄音檔切割引擎
// 專為 MP3（直接依 MPEG Frame 標頭位元組邊界切分）與 WAV（依 PCM BlockAlign 切分）設計：
// 完全不使用 AudioContext.decodeAudioData 解壓縮整檔，72.6 MB / 80 分鐘 MP3 在手機瀏覽器僅佔極少記憶體。
const AudioSplitter = (() => {
  // 預設每段 6 MB（Base64 後約 8 MB，傳輸快且大幅降低 API 逾時與限流風險；72.6 MB 約切 12 段）
  const DEFAULT_TARGET_BYTES = Math.floor(6 * 1024 * 1024);
  const HARD_MAX_BYTES = Math.floor(7.5 * 1024 * 1024);
  const SCAN_WINDOW_BYTES = 128 * 1024;
  const INITIAL_PROBE_BYTES = 512 * 1024;

  // MPEG Bitrate 對照表 (kbps)
  const BITRATES = {
    // MPEG-1
    '3-3': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0], // Layer I
    '3-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0],   // Layer II
    '3-1': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0],    // Layer III (MP3)
    // MPEG-2 / MPEG-2.5
    '2-3': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0],
    '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
    '2-1': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
  };

  // MPEG Sample Rate 對照表 (Hz)
  const SAMPLE_RATES = {
    3: [44100, 48000, 32000], // MPEG-1
    2: [22050, 24000, 16000], // MPEG-2
    0: [11025, 12000, 8000]   // MPEG-2.5
  };

  async function readSliceBytes(blob, start, end) {
    const s = Math.max(0, start);
    const e = Math.min(blob.size, end);
    if (e <= s) return new Uint8Array(0);
    const buf = await blob.slice(s, e).arrayBuffer();
    return new Uint8Array(buf);
  }

  function parseMp3FrameHeader(bytes, offset) {
    if (offset + 4 > bytes.length) return null;
    const b0 = bytes[offset];
    const b1 = bytes[offset + 1];
    const b2 = bytes[offset + 2];
    if (b0 !== 0xFF || (b1 & 0xE0) !== 0xE0) return null;

    const ver = (b1 >> 3) & 0x03;   // 3=MPEG1, 2=MPEG2, 0=MPEG2.5, 1=reserved
    const layer = (b1 >> 1) & 0x03; // 1=Layer III, 2=Layer II, 3=Layer I, 0=reserved
    if (ver === 1 || layer === 0) return null;

    const brIdx = (b2 >> 4) & 0x0F;
    const srIdx = (b2 >> 2) & 0x03;
    const pad = (b2 >> 1) & 0x01;
    if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null;

    const tableKey = (ver === 3 ? '3' : '2') + '-' + layer;
    const kbps = BITRATES[tableKey]?.[brIdx];
    const sampleRate = SAMPLE_RATES[ver]?.[srIdx];
    if (!kbps || !sampleRate) return null;

    const bps = kbps * 1000;
    let frameLength = 0;
    if (layer === 3) {
      frameLength = (Math.floor((12 * bps) / sampleRate) + pad) * 4;
    } else if (layer === 1 && ver !== 3) {
      frameLength = Math.floor((72 * bps) / sampleRate) + pad;
    } else {
      frameLength = Math.floor((144 * bps) / sampleRate) + pad;
    }
    if (frameLength < 24 || frameLength > 4096) return null;
    return { ver, layer, kbps, sampleRate, frameLength };
  }

  // 在位元組緩衝中尋找「連續 2 個合法 MP3 Frame」的精準起點，避免誤判音訊資料中的 0xFF 0xE0
  function findVerifiedFrameSync(bytes, startOffset = 0, preferredVer = null, preferredLayer = null) {
    const limit = bytes.length - 8;
    for (let i = Math.max(0, startOffset); i < limit; i++) {
      if (bytes[i] !== 0xFF || (bytes[i + 1] & 0xE0) !== 0xE0) continue;
      const h1 = parseMp3FrameHeader(bytes, i);
      if (!h1) continue;
      if (preferredVer !== null && (h1.ver !== preferredVer || h1.layer !== preferredLayer)) continue;
      const nextPos = i + h1.frameLength;
      if (nextPos + 4 > bytes.length) continue;
      const h2 = parseMp3FrameHeader(bytes, nextPos);
      if (!h2 || h2.ver !== h1.ver || h2.layer !== h1.layer) continue;
      // 若緩衝夠長再驗證第 3 個 Frame，準確率近乎 100%
      const thirdPos = nextPos + h2.frameLength;
      if (thirdPos + 4 <= bytes.length) {
        const h3 = parseMp3FrameHeader(bytes, thirdPos);
        if (!h3 || h3.ver !== h1.ver || h3.layer !== h1.layer) continue;
      }
      return { offset: i, header: h1 };
    }
    return null;
  }

  async function detectMp3Bounds(blob) {
    let audioStart = 0;
    let audioEnd = blob.size;

    // 1. 跳過開頭 ID3v2 標籤（可能含多組連續 ID3v2）
    for (let loop = 0; loop < 3; loop++) {
      const head = await readSliceBytes(blob, audioStart, audioStart + 10);
      if (head.length === 10 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
        const tagSize = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
        const hasFooter = (head[5] & 0x10) !== 0;
        const nextStart = audioStart + 10 + tagSize + (hasFooter ? 10 : 0);
        if (nextStart > audioStart && nextStart < audioEnd) {
          audioStart = nextStart;
          continue;
        }
      }
      break;
    }

    // 2. 排除尾端 128-byte ID3v1 標籤
    if (audioEnd - audioStart > 128) {
      const tail = await readSliceBytes(blob, audioEnd - 128, audioEnd - 125);
      if (tail.length === 3 && tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47) {
        audioEnd -= 128;
      }
    }

    // 3. 定位第一個合法 MP3 Frame（掃描前 512 KB 容納大型封面或空白填充）
    const probe = await readSliceBytes(blob, audioStart, audioStart + INITIAL_PROBE_BYTES);
    const firstSync = findVerifiedFrameSync(probe, 0);
    if (!firstSync) return null;

    return {
      audioStart: audioStart + firstSync.offset,
      audioEnd,
      ver: firstSync.header.ver,
      layer: firstSync.header.layer,
      kbps: firstSync.header.kbps,
      sampleRate: firstSync.header.sampleRate
    };
  }

  function isMp3File(fileOrBlob, name = '') {
    const t = String(fileOrBlob?.type || '').toLowerCase();
    const n = String(name || fileOrBlob?.name || '').toLowerCase();
    return t === 'audio/mpeg' || t === 'audio/mp3' || n.endsWith('.mp3');
  }

  function isWavFile(fileOrBlob, name = '') {
    const t = String(fileOrBlob?.type || '').toLowerCase();
    const n = String(name || fileOrBlob?.name || '').toLowerCase();
    return t === 'audio/wav' || t === 'audio/wave' || t === 'audio/x-wav' || n.endsWith('.wav');
  }

  function normalizeAudioMime(blob, name = '') {
    const n = String(name || blob?.name || '').toLowerCase();
    if (n.endsWith('.mp3')) return 'audio/mpeg';
    if (n.endsWith('.wav')) return 'audio/wav';
    if (n.endsWith('.m4a') || n.endsWith('.mp4')) return 'audio/mp4';
    if (n.endsWith('.aac')) return 'audio/aac';
    if (n.endsWith('.ogg')) return 'audio/ogg';
    if (n.endsWith('.flac')) return 'audio/flac';
    if (n.endsWith('.webm')) return 'audio/webm';
    const t = String(blob?.type || '').split(';')[0].trim().toLowerCase();
    if (t === 'video/mp4' || t === 'audio/x-m4a' || t === 'audio/m4a') return 'audio/mp4';
    if (t === 'video/webm') return 'audio/webm';
    return t && t.startsWith('audio/') ? t : 'audio/mpeg';
  }

  // 解析標準 WAV 標頭，支援無解碼 PCM 切割
  async function parseWavInfo(blob) {
    const head = await readSliceBytes(blob, 0, Math.min(blob.size, 4096));
    if (head.length < 44) return null;
    const str = (o, len) => String.fromCharCode(...head.slice(o, o + len));
    if (str(0, 4) !== 'RIFF' || str(8, 4) !== 'WAVE') return null;

    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let pos = 12;
    let fmtChunk = null;
    let dataStart = -1;
    let dataSize = 0;

    while (pos + 8 <= head.length) {
      const id = str(pos, 4);
      const size = view.getUint32(pos + 4, true);
      if (id === 'fmt ') {
        fmtChunk = head.slice(pos, pos + 8 + size);
      } else if (id === 'data') {
        dataStart = pos + 8;
        dataSize = Math.min(size, blob.size - dataStart);
        break;
      }
      pos += 8 + size + (size % 2);
    }
    if (!fmtChunk || dataStart < 0 || dataSize <= 0) return null;
    const fmtView = new DataView(fmtChunk.buffer, fmtChunk.byteOffset, fmtChunk.byteLength);
    const blockAlign = Math.max(1, fmtView.getUint16(20, true));
    return { fmtChunk, dataStart, dataSize, blockAlign };
  }

  function buildWavHeader(fmtChunk, pcmByteLen) {
    const header = new Uint8Array(12 + fmtChunk.length + 8);
    const view = new DataView(header.buffer);
    header.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    view.setUint32(4, 4 + fmtChunk.length + 8 + pcmByteLen, true);
    header.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    header.set(fmtChunk, 12);
    const dataOff = 12 + fmtChunk.length;
    header.set([0x64, 0x61, 0x74, 0x61], dataOff); // data
    view.setUint32(dataOff + 4, pcmByteLen, true);
    return header;
  }

  // 產生切割計畫（回傳輕量 descriptor 陣列，不預先把 72 MB 音檔載進記憶體！）
  async function planSplit(blob, name = '', targetBytes = DEFAULT_TARGET_BYTES) {
    if (!blob || !blob.size) throw Error('音檔為空，無法切割');
    const safeTarget = Math.min(HARD_MAX_BYTES, Math.max(1024 * 1024, targetBytes));
    const mimeType = normalizeAudioMime(blob, name);

    // 小於等於 12 MB：直接 1 段送出，無需切割
    if (blob.size <= HARD_MAX_BYTES) {
      return {
        method: 'direct',
        mimeType,
        totalSize: blob.size,
        chunks: [{ index: 1, total: 1, start: 0, end: blob.size, size: blob.size, mimeType }]
      };
    }

    // MP3 大檔：精準 MPEG Frame 邊界切分（零解碼、記憶體安全）
    if (isMp3File(blob, name)) {
      const bounds = await detectMp3Bounds(blob);
      if (bounds) {
        const ranges = [];
        let cursor = bounds.audioStart;

        while (cursor < bounds.audioEnd) {
          const remaining = bounds.audioEnd - cursor;
          if (remaining <= HARD_MAX_BYTES) {
            ranges.push({ start: cursor, end: bounds.audioEnd });
            break;
          }
          // 在目標位置（~10.5 MB）前後掃描合法連續 MP3 Frame 邊界
          const desired = cursor + safeTarget;
          const searchStart = Math.max(cursor + 64 * 1024, desired - SCAN_WINDOW_BYTES);
          const searchEnd = Math.min(bounds.audioEnd, cursor + HARD_MAX_BYTES);
          const win = await readSliceBytes(blob, searchStart, searchEnd);
          const sync = findVerifiedFrameSync(win, Math.max(0, desired - searchStart), bounds.ver, bounds.layer)
            || findVerifiedFrameSync(win, 0, bounds.ver, bounds.layer);

          let cutPos = sync ? (searchStart + sync.offset) : Math.min(bounds.audioEnd, cursor + safeTarget);
          if (cutPos <= cursor) cutPos = Math.min(bounds.audioEnd, cursor + safeTarget);
          ranges.push({ start: cursor, end: cutPos });
          cursor = cutPos;
        }

        const total = ranges.length;
        return {
          method: 'mp3-frame',
          mimeType: 'audio/mpeg',
          totalSize: blob.size,
          meta: { kbps: bounds.kbps, sampleRate: bounds.sampleRate },
          chunks: ranges.map((r, i) => ({
            index: i + 1,
            total,
            start: r.start,
            end: r.end,
            size: r.end - r.start,
            mimeType: 'audio/mpeg'
          }))
        };
      }
    }

    // WAV 大檔：保留 WAV 標頭的 PCM 無解碼切分
    if (isWavFile(blob, name)) {
      const wav = await parseWavInfo(blob);
      if (wav) {
        const maxPcm = Math.floor((safeTarget - 128) / wav.blockAlign) * wav.blockAlign;
        const ranges = [];
        let offset = 0;
        while (offset < wav.dataSize) {
          const len = Math.min(maxPcm, wav.dataSize - offset);
          const aligned = len === wav.dataSize - offset ? len : Math.floor(len / wav.blockAlign) * wav.blockAlign;
          ranges.push({ start: wav.dataStart + offset, end: wav.dataStart + offset + aligned, pcmLen: aligned });
          offset += aligned;
        }
        const total = ranges.length;
        return {
          method: 'wav-pcm',
          mimeType: 'audio/wav',
          totalSize: blob.size,
          wavFmt: wav.fmtChunk,
          chunks: ranges.map((r, i) => ({
            index: i + 1,
            total,
            start: r.start,
            end: r.end,
            size: r.pcmLen + 20 + wav.fmtChunk.length,
            mimeType: 'audio/wav',
            wavFmt: wav.fmtChunk
          }))
        };
      }
    }

    // 其他大於 12 MB 容器格式（例如 M4A / WebM / OGG）：改交由 Gemini Files API 上傳處理
    return {
      method: 'gemini-files-api',
      mimeType,
      totalSize: blob.size,
      chunks: [{ index: 1, total: 1, start: 0, end: blob.size, size: blob.size, mimeType, useFilesApi: true }]
    };
  }

  // 僅在需要送出該段時才切出單一段 Blob（確保記憶體常駐峰值 <= 12 MB）
  function extractChunkBlob(sourceBlob, chunkDesc) {
    if (chunkDesc.wavFmt) {
      const pcmSlice = sourceBlob.slice(chunkDesc.start, chunkDesc.end);
      const header = buildWavHeader(chunkDesc.wavFmt, chunkDesc.end - chunkDesc.start);
      return new Blob([header, pcmSlice], { type: 'audio/wav' });
    }
    return sourceBlob.slice(chunkDesc.start, chunkDesc.end, chunkDesc.mimeType);
  }

  // 記憶體安全 Base64 編碼（瀏覽器使用原生 FileReader C++ 實作；Node 測試環境自動回退 Buffer）
  async function blobToBase64(blob) {
    if (typeof FileReader !== 'undefined') {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const res = String(reader.result || '');
          const comma = res.indexOf(',');
          resolve(comma >= 0 ? res.slice(comma + 1) : res);
        };
        reader.onerror = () => reject(reader.error || Error('音檔讀取失敗'));
        reader.readAsDataURL(blob);
      });
    }
    const buf = Buffer.from(await blob.arrayBuffer());
    return buf.toString('base64');
  }

  return {
    DEFAULT_TARGET_BYTES,
    HARD_MAX_BYTES,
    parseMp3FrameHeader,
    findVerifiedFrameSync,
    detectMp3Bounds,
    normalizeAudioMime,
    planSplit,
    extractChunkBlob,
    blobToBase64
  };
})();
