'use strict';
// TIFF の読み込みと書き出し。構造の解析と画素の変換はここで行い、
// Deflate の伸長は pako、JPEG と FAX (CCITT) の伸長は UTIF.js を使う
(() => {
  const TYPE_SIZE = { 1: 1, 3: 2, 4: 4, 6: 1, 7: 1, 8: 2, 9: 4 };
  const MAX_PIXELS = 16384 * 16384;

  function isTiff(b) {
    return b.length >= 8 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 42 && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 42));
  }

  // ページ (IFD) の一覧を返す。タグは UTIF と同じ t番号: [値...] の形
  function readPages(buf) {
    const dv = new DataView(buf), le = dv.getUint8(0) === 0x49;
    const pages = [], seen = new Set();
    let off = dv.getUint32(4, le);
    while (off && !seen.has(off) && off + 2 <= buf.byteLength) {
      seen.add(off);
      const n = dv.getUint16(off, le), tags = { isLE: le };
      if (off + 2 + n * 12 > buf.byteLength) break;
      for (let i = 0; i < n; i++) {
        const p = off + 2 + i * 12, type = dv.getUint16(p + 2, le), cnt = dv.getUint32(p + 4, le), size = TYPE_SIZE[type];
        if (!size) continue;
        const at = cnt * size <= 4 ? p + 8 : dv.getUint32(p + 8, le);
        if (at + cnt * size > buf.byteLength) continue;
        let v;
        if (size === 1) v = new Uint8Array(buf, at, cnt);
        else {
          v = new Array(cnt);
          for (let k = 0; k < cnt; k++) v[k] = size === 2 ? dv.getUint16(at + k * 2, le) : dv.getUint32(at + k * 4, le);
        }
        tags['t' + dv.getUint16(p, le)] = v;
      }
      pages.push(tags);
      const next = off + 2 + n * 12;
      off = next + 4 <= buf.byteLength ? dv.getUint32(next, le) : 0;
    }
    const images = pages.filter((t) => t.t256 && t.t257 && !((t.t254 ? t.t254[0] : 0) & 4)); // 4: 透過マスク
    const full = images.filter((t) => !((t.t254 ? t.t254[0] : 0) & 1)); // 1: 縮小版
    return full.length ? full : images;
  }

  function unLZW(src, size) {
    const out = new Uint8Array(size), prefix = new Uint16Array(4097), suffix = new Uint8Array(4097), len = new Uint16Array(4097);
    for (let i = 0; i < 256; i++) { suffix[i] = i; len[i] = 1; }
    let bits = 9, next = 258, prev = -1, acc = 0, nb = 0, o = 0;
    for (let p = 0; o < size;) {
      while (nb < bits && p < src.length) { acc = ((acc << 8) | src[p++]) & 0xffffff; nb += 8; }
      if (nb < bits) break;
      const code = (acc >>> (nb - bits)) & ((1 << bits) - 1); nb -= bits;
      if (code === 257) break;
      if (code === 256) { bits = 9; next = 258; prev = -1; continue; }
      if (prev < 0 ? code > 255 : code > next) throw new Error('LZW データが壊れています');
      if (prev >= 0 && next < 4096) {
        let c = code === next ? prev : code;
        while (c > 257) c = prefix[c];
        prefix[next] = prev; suffix[next] = suffix[c]; len[next] = len[prev] + 1; next++;
      }
      const l = len[code];
      for (let c = code, k = o + l - 1; k >= o; k--) { if (k < size) out[k] = suffix[c]; c = prefix[c]; }
      o += l; prev = code;
      if (next >= (1 << bits) - 1 && bits < 12) bits++;
    }
    return out;
  }

  function unPackBits(src, size) {
    const out = new Uint8Array(size);
    for (let p = 0, o = 0; p < src.length && o < size;) {
      const n = src[p++];
      if (n < 128) { for (let i = 0; i <= n; i++) out[o++] = src[p++]; }
      else if (n > 128) { out.fill(src[p++], o, o + 257 - n); o += 257 - n; }
    }
    return out;
  }

  // 共通テーブル (JPEGTables) と色変換の指定を足して 1 個の JPEG にしてから伸長する
  function unJPEG(tags, src, photometric) {
    let tables = tags.t347 || new Uint8Array(0);
    if (tables.length > 4) {
      let end = tables.length;
      if (tables[end - 2] === 0xff && tables[end - 1] === 0xd9) end -= 2;
      tables = tables.subarray(2, end);
    } else tables = new Uint8Array(0);
    const head = [0xff, 0xd8, 0xff, 0xee, 0, 14, 0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, photometric === 6 ? 1 : 0];
    const jpg = new Uint8Array(head.length + tables.length + src.length - 2);
    jpg.set(head); jpg.set(tables, head.length); jpg.set(src.subarray(2), head.length + tables.length);
    const dec = new UTIF.JpegDecoder();
    dec.parse(jpg);
    return { data: dec.getData(dec.width, dec.height), w: dec.width, h: dec.height };
  }

  const reverseBits = (src) => src.map((b) => { let r = 0; for (let i = 0; i < 8; i++) r |= ((b >> i) & 1) << (7 - i); return r; });

  // 1 ページを { width, height, data(RGBA・非乗算アルファ), orientation } にする
  function decodePage(buf, tags) {
    const bytes = new Uint8Array(buf);
    const get = (n, d) => (tags['t' + n] && tags['t' + n].length ? tags['t' + n][0] : d);
    const w = get(256), h = get(257), comp = get(259, 1), planar = get(284, 1) === 2, fillOrder = get(266, 1);
    let photometric = get(262, 1), bps = get(258, 1), spp = get(277, 1);
    const orientation = get(274, 1);
    if (!(w > 0 && h > 0) || w * h > MAX_PIXELS) throw new Error(`画像サイズが不正か大きすぎます (${w}x${h})`);
    const out = new Uint8ClampedArray(w * h * 4);

    if (comp === 6) { // 旧式 JPEG
      if (!tags.t273) throw new Error('未対応の旧式 JPEG です');
      const img = { ...tags };
      UTIF.decodeImage(buf, img, [img]);
      const n = spp === 1 ? 1 : 3;
      for (let i = 0; i < w * h; i++) {
        for (let c = 0; c < 3; c++) out[i * 4 + c] = img.data[i * n + (n === 1 ? 0 : c)];
        out[i * 4 + 3] = 255;
      }
      return { width: w, height: h, data: out, orientation };
    }

    if (![1, 3, 4, 5, 7, 8, 32773, 32946].includes(comp)) throw new Error(`未対応の圧縮方式です (${comp})`);
    if (![1, 2, 4, 8, 16].includes(bps) || (tags.t339 && tags.t339[0] === 3)) throw new Error(`未対応のビット深度です (${bps}bit)`);
    if (comp === 7 && bps !== 8) throw new Error(`未対応の JPEG です (${bps}bit)`);
    if (photometric === 6 && comp !== 7) throw new Error('未対応の色形式です (YCbCr)');
    if (![0, 1, 2, 3, 5, 6].includes(photometric)) throw new Error(`未対応の色形式です (${photometric})`);
    const colors = photometric === 5 ? 4 : photometric === 2 || photometric === 6 ? 3 : 1;
    if (spp < colors) throw new Error('チャンネル数が不正です');
    const map = tags.t320;
    if (photometric === 3 && !(map && map.length >= 3 << bps)) throw new Error('カラーパレットがありません');

    // 使うチャンネルだけを取り出す（色 + あればアルファ）
    const extra = tags.t338 ? tags.t338[0] : 0; // 1: 乗算済みアルファ, 2: 非乗算アルファ
    const hasAlpha = spp > colors && (extra === 1 || extra === 2);
    const used = colors + (hasAlpha ? 1 : 0);
    const tiled = !!tags.t322;
    const cw = tiled ? get(322) : w, ch = tiled ? get(323) : Math.min(get(278, h), h);
    const offs = tiled ? tags.t324 : tags.t273, counts = tiled ? tags.t325 : tags.t279;
    if (!offs || !(cw > 0 && ch > 0) || cw * ch > MAX_PIXELS) throw new Error('画像データの位置情報がありません');
    const nx = Math.ceil(w / cw), ny = Math.ceil(h / ch), perPlane = nx * ny;
    if (offs.length < perPlane * (planar ? spp : 1)) throw new Error('画像データが足りません');
    const cspp = planar ? 1 : spp, rowBytes = Math.ceil((cw * cspp * bps) / 8);
    const max = (1 << bps) - 1, predictor = get(317, 1);
    const samples = bps === 16 ? new Uint16Array(w * h * used) : new Uint8Array(w * h * used);
    const row = new Uint16Array(cw * cspp);

    for (let i = 0; i < perPlane * (planar ? used : 1); i++) {
      const plane = Math.floor(i / perPlane), k = i % perPlane;
      const x0 = (k % nx) * cw, y0 = Math.floor(k / nx) * ch;
      const rows = tiled ? ch : Math.min(ch, h - y0), size = rowBytes * rows;
      const len = comp === 1 ? size : counts ? counts[i] : bytes.length - offs[i];
      if (offs[i] + len > bytes.length) throw new Error('ファイルが途中で切れています');
      let src = bytes.subarray(offs[i], offs[i] + len), data, stride = rowBytes;
      if (fillOrder === 2 && ![3, 4, 7].includes(comp)) src = reverseBits(src);
      if (comp === 1) data = src;
      else if (comp === 5) data = unLZW(src, size);
      else if (comp === 32773) data = unPackBits(src, size);
      else if (comp === 8 || comp === 32946) {
        data = pako.inflate(src);
        if (!data) throw new Error('Deflate データが壊れています');
      } else if (comp === 7) {
        const j = unJPEG(tags, src, photometric);
        if (j.data.length !== j.w * j.h * cspp) throw new Error('JPEG のチャンネル数が合いません');
        data = j.data; stride = j.w * cspp;
      } else {
        data = new Uint8Array(size);
        if (comp === 4) UTIF.decode._decodeG4(src, 0, src.length, data, 0, cw, fillOrder);
        else {
          UTIF.decode._decodeG3.allow2D = !!(get(292, 0) & 1);
          UTIF.decode._decodeG3(src, 0, src.length, data, 0, cw, fillOrder);
        }
      }
      const copyW = Math.min(cw, w - x0), copyH = Math.min(rows, h - y0);
      for (let y = 0; y < copyH; y++) {
        const base = y * stride;
        if (bps === 8) for (let s = 0; s < row.length; s++) row[s] = data[base + s];
        else if (bps === 16) {
          const hi = tags.isLE ? 1 : 0;
          for (let s = 0; s < row.length; s++) row[s] = (data[base + s * 2 + hi] << 8) | data[base + s * 2 + 1 - hi];
        } else for (let s = 0; s < row.length; s++) { const b = s * bps; row[s] = (data[base + (b >> 3)] >> (8 - bps - (b & 7))) & max; }
        if (predictor === 2 && comp !== 7) for (let s = cspp; s < row.length; s++) row[s] = (row[s] + row[s - cspp]) & max;
        let d = ((y0 + y) * w + x0) * used;
        for (let x = 0; x < copyW; x++, d += used) {
          if (planar) samples[d + plane] = row[x];
          else {
            for (let c = 0; c < colors; c++) samples[d + c] = row[x * spp + c];
            if (hasAlpha) samples[d + colors] = row[x * spp + colors];
          }
        }
      }
    }

    const to8 = 255 / max;
    // パレットは 16bit 値が原則だが、8bit 値で書かれたファイルもある
    const mapShift = map && map.every((v) => v < 256) ? 0 : 8;
    for (let i = 0, s = 0, d = 0; i < w * h; i++, s += used, d += 4) {
      const a = hasAlpha ? samples[s + colors] / max : 1;
      const un = extra === 1 && hasAlpha ? (a > 0 ? to8 / a : 0) : to8;
      if (photometric === 3) {
        for (let c = 0; c < 3; c++) out[d + c] = map[(c << bps) + samples[s]] >> mapShift;
      } else if (photometric === 5) {
        const kk = 1 - (samples[s + 3] * un) / 255;
        for (let c = 0; c < 3; c++) out[d + c] = (255 - samples[s + c] * un) * kk;
      } else if (colors === 3) {
        for (let c = 0; c < 3; c++) out[d + c] = samples[s + c] * un;
      } else {
        const v = samples[s] * un;
        out[d] = out[d + 1] = out[d + 2] = photometric === 0 ? 255 - v : v;
      }
      out[d + 3] = a * 255;
    }
    return { width: w, height: h, data: out, orientation };
  }

  // 非圧縮・8bit RGBA（非乗算アルファ）・1 ページの TIFF を作る
  function encode({ width, height, data }) {
    const entries = [
      [254, 4, 0], [256, 4, width], [257, 4, height], [258, 3, [8, 8, 8, 8]], [259, 3, 1], [262, 3, 2],
      [273, 4, 0], [274, 3, 1], [277, 3, 4], [278, 4, height], [279, 4, data.length],
      [282, 5, 72], [283, 5, 72], [284, 3, 1], [296, 3, 2], [338, 3, 2],
    ];
    const extraAt = 8 + 2 + entries.length * 12 + 4, pixelAt = extraAt + 24;
    const head = new ArrayBuffer(pixelAt), dv = new DataView(head);
    dv.setUint16(0, 0x4949); dv.setUint16(2, 42, true); dv.setUint32(4, 8, true);
    dv.setUint16(8, entries.length, true);
    let ex = extraAt;
    entries.forEach(([tag, type, v], i) => {
      const p = 10 + i * 12;
      dv.setUint16(p, tag, true); dv.setUint16(p + 2, type, true); dv.setUint32(p + 4, Array.isArray(v) ? v.length : 1, true);
      if (Array.isArray(v)) { dv.setUint32(p + 8, ex, true); for (const n of v) { dv.setUint16(ex, n, true); ex += 2; } }
      else if (type === 5) { dv.setUint32(p + 8, ex, true); dv.setUint32(ex, v, true); dv.setUint32(ex + 4, 1, true); ex += 8; }
      else if (type === 3) dv.setUint16(p + 8, v, true);
      else dv.setUint32(p + 8, tag === 273 ? pixelAt : v, true);
    });
    return new Blob([head, data], { type: 'image/tiff' });
  }

  window.Tiff = { isTiff, readPages, decodePage, encode };
})();
