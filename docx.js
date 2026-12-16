/* Amajing Notulen — pembuat file Word (.docx) mini, tanpa library.
 * File .docx = arsip ZIP berisi XML (WordprocessingML). Di sini ZIP ditulis
 * dengan metode "store" (tanpa kompresi) supaya kodenya kecil & cepat.
 *
 * Pemakaian:
 *   const d = new DocxBuilder({ title: 'Notulen Rapat' });
 *   d.title('Notulen Rapat'); d.h1('1. Ringkasan'); d.p('Teks…');
 *   d.bullets(['a', 'b']); d.numbered(['x', 'y']); d.table([[...],[...]]);
 *   const blob = d.toBlob();
 */
(function (global) {
  'use strict';

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    // karakter kontrol tidak sah di XML
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

  /* ---------- run & paragraf ---------- */
  // runs: string | [{t, b, i, color, size}]  (size dalam pt)
  function runsXml(runs) {
    if (!Array.isArray(runs)) runs = [{ t: runs }];
    return runs.map((r) => {
      if (typeof r === 'string') r = { t: r };
      let pr = '';
      if (r.b) pr += '<w:b/><w:bCs/>';
      if (r.i) pr += '<w:i/><w:iCs/>';
      if (r.color) pr += `<w:color w:val="${r.color}"/>`;
      if (r.size) pr += `<w:sz w:val="${Math.round(r.size * 2)}"/><w:szCs w:val="${Math.round(r.size * 2)}"/>`;
      // baris baru di dalam satu paragraf → <w:br/>
      const parts = String(r.t == null ? '' : r.t).split('\n');
      const body = parts.map((p, i) => (i ? '<w:br/>' : '') + `<w:t xml:space="preserve">${esc(p)}</w:t>`).join('');
      return `<w:r>${pr ? `<w:rPr>${pr}</w:rPr>` : ''}${body}</w:r>`;
    }).join('');
  }

  class DocxBuilder {
    constructor(meta = {}) {
      this.meta = meta;
      this.body = [];
      this.nums = []; // instance numbering: {abs}
    }
    _para(runs, { style, align, numId, ilvl = 0, spaceAfter, spaceBefore, keepNext, indent } = {}) {
      let ppr = '';
      if (style) ppr += `<w:pStyle w:val="${style}"/>`;
      if (keepNext) ppr += '<w:keepNext/>';
      if (numId) ppr += `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr>`;
      if (spaceAfter != null || spaceBefore != null) {
        ppr += `<w:spacing${spaceBefore != null ? ` w:before="${spaceBefore}"` : ''}${spaceAfter != null ? ` w:after="${spaceAfter}"` : ''}/>`;
      }
      if (indent) ppr += `<w:ind w:left="${indent}"/>`;
      if (align) ppr += `<w:jc w:val="${align}"/>`;
      this.body.push(`<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${runsXml(runs)}</w:p>`);
      return this;
    }
    title(text) { return this._para([{ t: text, b: true }], { style: 'Title' }); }
    subtitle(text) { return this._para([{ t: text }], { style: 'Subtitle' }); }
    h1(text) { return this._para([{ t: text, b: true }], { style: 'Heading1' }); }
    h2(text) { return this._para([{ t: text, b: true }], { style: 'Heading2' }); }
    h3(text) { return this._para([{ t: text, b: true }], { style: 'Heading3' }); }
    p(runs, opts = {}) { return this._para(runs, Object.assign({ align: 'both' }, opts)); }
    spacer() { return this._para('', { spaceAfter: 0 }); }
    bullets(items, ilvl = 0) {
      items.forEach((it) => this._para(it, { style: 'ListParagraph', numId: 1, ilvl }));
      return this;
    }
    numbered(items) {
      // setiap daftar bernomor mulai lagi dari 1
      this.nums.push({ abs: 1 });
      const numId = this.nums.length + 1; // numId 1 = bullet
      items.forEach((it) => this._para(it, { style: 'ListParagraph', numId }));
      return this;
    }
    pageBreak() { this.body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>'); return this; }

    /* rows: array of array of (string | runs). opts.widths dalam twip (1 cm ≈ 567). */
    table(rows, { header = true, widths } = {}) {
      const cols = Math.max(...rows.map((r) => r.length));
      const total = 9360; // lebar area teks A4 dgn margin 2,5 cm ≈ 16 cm
      widths = widths || Array(cols).fill(Math.floor(total / cols));
      const grid = widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('');
      const trs = rows.map((row, ri) => {
        const isHead = header && ri === 0;
        const tcs = row.map((cell, ci) => {
          const runs = isHead ? [{ t: typeof cell === 'string' ? cell : '', b: true, color: 'FFFFFF' }] : cell;
          const shade = isHead ? '<w:shd w:val="clear" w:color="auto" w:fill="1F3864"/>' : (ri % 2 === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F5FA"/>' : '');
          return `<w:tc><w:tcPr><w:tcW w:w="${widths[ci]}" w:type="dxa"/>${shade}</w:tcPr>`
            + `<w:p><w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr>${runsXml(runs)}</w:p></w:tc>`;
        }).join('');
        return `<w:tr>${isHead ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${tcs}</w:tr>`;
      }).join('');
      this.body.push(
        `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${widths.reduce((a, b) => a + b, 0)}" w:type="dxa"/>`
        + '<w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr>'
        + `<w:tblGrid>${grid}</w:tblGrid>${trs}</w:tbl>`,
      );
      return this._para('', { spaceAfter: 0 });
    }

    /* ---------- XML part ---------- */
    _document() {
      return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        + `<w:body>${this.body.join('')}`
        + '<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter"/>'
        + '<w:pgSz w:w="11906" w:h="16838"/>'
        + '<w:pgMar w:top="1418" w:right="1418" w:bottom="1418" w:left="1418" w:header="709" w:footer="709" w:gutter="0"/>'
        + '</w:sectPr></w:body></w:document>';
    }
    _styles() {
      const font = '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/>';
      const head = (id, name, size, color, before, after, outline) =>
        `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/>`
        + `<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${before}" w:after="${after}"/><w:jc w:val="left"/>${outline != null ? `<w:outlineLvl w:val="${outline}"/>` : ''}</w:pPr>`
        + `<w:rPr><w:b/><w:bCs/><w:color w:val="${color}"/><w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/></w:rPr></w:style>`;
      return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        + `<w:docDefaults><w:rPrDefault><w:rPr>${font}<w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="id-ID"/></w:rPr></w:rPrDefault>`
        + '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
        + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
        + '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>'
        + '<w:pPr><w:spacing w:after="60"/><w:jc w:val="center"/></w:pPr><w:rPr><w:b/><w:bCs/><w:caps/><w:color w:val="1F3864"/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr></w:style>'
        + '<w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>'
        + '<w:pPr><w:spacing w:after="240"/><w:jc w:val="center"/><w:pBdr><w:bottom w:val="single" w:sz="8" w:space="8" w:color="1F3864"/></w:pBdr></w:pPr><w:rPr><w:color w:val="595959"/><w:sz w:val="22"/></w:rPr></w:style>'
        + head('Heading1', 'heading 1', 14, '1F3864', 320, 120, 0)
        + head('Heading2', 'heading 2', 12, '2F5496', 200, 80, 1)
        + head('Heading3', 'heading 3', 11, '404040', 160, 60, 2)
        + '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/>'
        + '<w:pPr><w:spacing w:after="80"/><w:contextualSpacing/><w:jc w:val="both"/></w:pPr></w:style>'
        + '<w:style w:type="paragraph" w:styleId="Footer"><w:name w:val="footer"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0"/><w:jc w:val="center"/></w:pPr><w:rPr><w:color w:val="808080"/><w:sz w:val="18"/></w:rPr></w:style>'
        + '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>'
        + '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:tblPr><w:tblBorders>'
        + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((b) => `<w:${b} w:val="single" w:sz="4" w:space="0" w:color="A6A6A6"/>`).join('')
        + '</w:tblBorders></w:tblPr></w:style>'
        + '</w:styles>';
    }
    _numbering() {
      const bulletLvl = (i) => `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="${i === 0 ? '•' : '–'}"/><w:lvlJc w:val="left"/>`
        + `<w:pPr><w:ind w:left="${720 + i * 360}" w:hanging="360"/></w:pPr><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/></w:rPr></w:lvl>`;
      const decLvl = (i) => `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${i === 0 ? 'decimal' : 'lowerLetter'}"/><w:lvlText w:val="%${i + 1}."/><w:lvlJc w:val="left"/>`
        + `<w:pPr><w:ind w:left="${720 + i * 360}" w:hanging="360"/></w:pPr></w:lvl>`;
      let x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        + `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${bulletLvl(0)}${bulletLvl(1)}</w:abstractNum>`
        + `<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${decLvl(0)}${decLvl(1)}</w:abstractNum>`
        + '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>';
      this.nums.forEach((n, i) => {
        x += `<w:num w:numId="${i + 2}"><w:abstractNumId w:val="${n.abs}"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`;
      });
      return x + '</w:numbering>';
    }
    _footer() {
      const label = esc(this.meta.footer || 'Amajing Notulen');
      return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:pPr><w:pStyle w:val="Footer"/></w:pPr>'
        + `<w:r><w:t xml:space="preserve">${label} · Halaman </w:t></w:r>`
        + '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>'
        + '<w:r><w:t xml:space="preserve"> dari </w:t></w:r>'
        + '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> NUMPAGES </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>'
        + '</w:p></w:ftr>';
    }
    toBlob() {
      const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
      const files = {
        '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
          + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
          + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
          + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
          + '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>'
          + '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
          + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>',
        '_rels/.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
          + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
          + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>',
        'docProps/core.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
          + `<dc:title>${esc(this.meta.title || '')}</dc:title><dc:creator>Amajing Notulen</dc:creator><dc:language>id-ID</dc:language>`
          + `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`,
        'word/_rels/document.xml.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
          + '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
          + '<Relationship Id="rIdNum" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>'
          + '<Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/></Relationships>',
        'word/document.xml': this._document(),
        'word/styles.xml': this._styles(),
        'word/numbering.xml': this._numbering(),
        'word/footer1.xml': this._footer(),
      };
      return new Blob([zipStore(files)], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    }
  }

  /* ---------- ZIP (store) ---------- */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function zipStore(files) {
    const enc = new TextEncoder();
    const d = new Date();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const chunks = []; const central = []; let offset = 0;
    for (const [name, content] of Object.entries(files)) {
      const nameB = enc.encode(name);
      const data = typeof content === 'string' ? enc.encode(content) : content;
      const crc = crc32(data);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
      lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true); lh.setUint32(14, crc, true);
      lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, nameB.length, true); lh.setUint16(28, 0, true);
      chunks.push(new Uint8Array(lh.buffer), nameB, data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
      ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true);
      ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, nameB.length, true);
      ch.setUint16(30, 0, true); ch.setUint16(32, 0, true); ch.setUint16(34, 0, true); ch.setUint16(36, 0, true); ch.setUint32(38, 0, true);
      ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), nameB);
      offset += 30 + nameB.length + data.length;
    }
    const cdSize = central.reduce((a, c) => a + c.length, 0);
    const n = Object.keys(files).length;
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, n, true); end.setUint16(10, n, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return new Blob([...chunks, ...central, new Uint8Array(end.buffer)]);
  }

  global.DocxBuilder = DocxBuilder;
})(typeof window !== 'undefined' ? window : globalThis);
