'use strict';
// JPEG を 1 ページに 1 枚ずつ置いた PDF を作る。長さの単位は pt (1/72 インチ)
(() => {
  const num = (v) => String(+v.toFixed(3));

  // pages: [{ jpeg: Uint8Array, imgW, imgH, pageW, pageH, x, y, w, h }]（x, y は画像の左下）
  function build(pages) {
    const enc = new TextEncoder(), parts = [], offsets = [];
    let pos = 0;
    const put = (v) => { const b = typeof v === 'string' ? enc.encode(v) : v; parts.push(b); pos += b.length; };
    const obj = (id, dict, stream) => {
      offsets[id] = pos;
      put(`${id} 0 obj\n${dict}\n`);
      if (stream) { put('stream\n'); put(stream); put('\nendstream\n'); }
      put('endobj\n');
    };
    // 2 行目はバイナリファイルであることを示す決まりのコメント
    put('%PDF-1.4\n'); put(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] >>`);
    pages.forEach((p, i) => {
      const id = 3 + i * 3;
      const content = enc.encode(`q ${num(p.w)} 0 0 ${num(p.h)} ${num(p.x)} ${num(p.y)} cm /Im0 Do Q`);
      obj(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(p.pageW)} ${num(p.pageH)}] /Resources << /XObject << /Im0 ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`);
      obj(id + 1, `<< /Length ${content.length} >>`, content);
      obj(id + 2, `<< /Type /XObject /Subtype /Image /Width ${p.imgW} /Height ${p.imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>`, p.jpeg);
    });
    const xref = pos, size = offsets.length;
    put(`xref\n0 ${size}\n0000000000 65535 f \n`);
    for (let id = 1; id < size; id++) put(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
    put(`trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(parts, { type: 'application/pdf' });
  }

  window.Pdf = { build };
})();
