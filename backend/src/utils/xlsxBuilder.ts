import zlib from 'zlib';

export type XlsxCellValue = string | number | boolean | null | undefined;

export interface XlsxSheetInput {
  name: string;
  headers: string[];
  rows: XlsxCellValue[][];
}

interface ZipEntry {
  name: string;
  data: Buffer;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Valid DOS timestamp (2026-01-01 00:00:00) so strict ZIP/Excel readers never
// flag a zeroed month/day date field.
const DOS_MOD_TIME = 0x0000;
const DOS_MOD_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

function buildZip(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const compressed = zlib.deflateRawSync(uncompressed);
    const checksum = crc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4);         // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8);          // Compression method: deflate
    localHeader.writeUInt16LE(DOS_MOD_TIME, 10);
    localHeader.writeUInt16LE(DOS_MOD_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);         // Extra field length

    localParts.push(localHeader, nameBytes, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4);         // Version made by
    centralHeader.writeUInt16LE(20, 6);         // Version needed
    centralHeader.writeUInt16LE(0x0800, 8);     // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10);         // Compression method: deflate
    centralHeader.writeUInt16LE(DOS_MOD_TIME, 12);
    centralHeader.writeUInt16LE(DOS_MOD_DATE, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);         // Extra length
    centralHeader.writeUInt16LE(0, 32);         // Comment length
    centralHeader.writeUInt16LE(0, 34);         // Disk number
    centralHeader.writeUInt16LE(0, 36);         // Internal attrs
    centralHeader.writeUInt32LE(0, 38);         // External attrs
    centralHeader.writeUInt32LE(offset, 42);    // Local header offset

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4);          // Disk number
  eocd.writeUInt16LE(0, 6);          // Start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);         // Comment length

  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function escapeXml(value: string): string {
  return value
    // Strip illegal XML 1.0 control characters
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function columnLetters(colIndex: number): string {
  let index = colIndex + 1;
  let letters = '';
  while (index > 0) {
    const rem = (index - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    index = Math.floor((index - 1) / 26);
  }
  return letters;
}

export function sanitizeSheetName(raw: string, fallback = 'Marks'): string {
  const cleaned = raw
    .replace(/[\[\]:*?/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^'+|'+$/g, '');
  if (!cleaned) return fallback;
  return cleaned.slice(0, 31).trim() || fallback;
}

function buildCellXml(cellRef: string, value: XlsxCellValue, isHeader: boolean): string {
  const styleAttr = isHeader ? ' s="1"' : ' s="2"';
  if (value === null || value === undefined || value === '') {
    return `<c r="${cellRef}"${styleAttr}/>`;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${cellRef}"${styleAttr}><v>${value}</v></c>`;
  }
  if (typeof value === 'boolean') {
    return `<c r="${cellRef}" t="b"${styleAttr}><v>${value ? 1 : 0}</v></c>`;
  }
  const text = escapeXml(String(value));
  const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : '';
  return `<c r="${cellRef}" t="inlineStr"${styleAttr}><is><t${preserve}>${text}</t></is></c>`;
}

function buildWorksheetXml(headers: string[], rows: XlsxCellValue[][], isFirstSheet: boolean): string {
  const allRows: XlsxCellValue[][] = [headers, ...rows];
  const colCount = Math.max(1, headers.length);
  const lastCol = columnLetters(colCount - 1);
  const lastRow = Math.max(1, allRows.length);

  const colWidths = headers.map((header, colIdx) => {
    let maxLen = header.length;
    for (const row of rows) {
      const len = String(row[colIdx] ?? '').length;
      if (len > maxLen) maxLen = len;
    }
    return Math.min(48, Math.max(12, maxLen + 4));
  });

  const colsXml = colWidths
    .map((width, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${width}" customWidth="1"/>`)
    .join('');

  const rowsXml = allRows
    .map((row, rowIdx) => {
      const excelRow = rowIdx + 1;
      const isHeader = rowIdx === 0;
      const cells = row
        .map((value, colIdx) => buildCellXml(`${columnLetters(colIdx)}${excelRow}`, value, isHeader))
        .join('');
      return `<row r="${excelRow}">${cells}</row>`;
    })
    .join('');

  const tabSelectedAttr = isFirstSheet ? ' tabSelected="1"' : '';

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + `<dimension ref="A1:${lastCol}${lastRow}"/>`
    + `<sheetViews><sheetView${tabSelectedAttr} workbookViewId="0">`
    + `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>`
    + `</sheetView></sheetViews>`
    + `<cols>${colsXml}</cols>`
    + `<sheetData>${rowsXml}</sheetData>`
    + `</worksheet>`;
}

export function buildXlsxWorkbookFromSheets(sheets: XlsxSheetInput[]): Buffer {
  const safeSheets = sheets.length > 0
    ? sheets
    : [{ name: 'Marks', headers: ['Message'], rows: [['No data']] }];

  const usedNames = new Set<string>();
  const resolvedSheets = safeSheets.map((sheet, idx) => {
    const base = sanitizeSheetName(sheet.name, `Sheet ${idx + 1}`);
    let name = base;
    let suffix = 2;
    while (usedNames.has(name.toLowerCase())) {
      const tag = ` (${suffix++})`;
      name = `${base.slice(0, 31 - tag.length).trim()}${tag}`;
    }
    usedNames.add(name.toLowerCase());
    return { ...sheet, name };
  });

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + `<fonts count="2">`
    + `<font><sz val="11"/><name val="Calibri"/></font>`
    + `<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>`
    + `</fonts>`
    + `<fills count="3">`
    + `<fill><patternFill patternType="none"/></fill>`
    + `<fill><patternFill patternType="gray125"/></fill>`
    + `<fill><patternFill patternType="solid"><fgColor rgb="FF047857"/><bgColor indexed="64"/></patternFill></fill>`
    + `</fills>`
    + `<borders count="2">`
    + `<border><left/><right/><top/><bottom/><diagonal/></border>`
    + `<border>`
    + `<left style="thin"><color rgb="FFDCE0E5"/></left>`
    + `<right style="thin"><color rgb="FFDCE0E5"/></right>`
    + `<top style="thin"><color rgb="FFDCE0E5"/></top>`
    + `<bottom style="thin"><color rgb="FFDCE0E5"/></bottom>`
    + `<diagonal/>`
    + `</border>`
    + `</borders>`
    + `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`
    + `<cellXfs count="3">`
    + `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`
    + `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>`
    + `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>`
    + `</cellXfs>`
    + `</styleSheet>`;

  const sheetsTagXml = resolvedSheets
    .map((sheet, idx) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`)
    .join('');

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" `
    + `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
    + `<sheets>${sheetsTagXml}</sheets>`
    + `</workbook>`;

  const sheetRels = resolvedSheets
    .map((_, idx) => `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`)
    .join('');
  const stylesRelId = `rId${resolvedSheets.length + 1}`;
  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `${sheetRels}`
    + `<Relationship Id="${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
    + `</Relationships>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>`
    + `</Relationships>`;

  const sheetContentTypes = resolvedSheets
    .map((_, idx) => `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join('');

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`
    + `<Default Extension="xml" ContentType="application/xml"/>`
    + `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`
    + `${sheetContentTypes}`
    + `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`
    + `</Types>`;

  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRelsXml, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
    ...resolvedSheets.map((sheet, idx) => ({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: Buffer.from(buildWorksheetXml(sheet.headers, sheet.rows, idx === 0), 'utf8'),
    })),
  ];

  return buildZip(entries);
}

export function buildXlsxWorkbook(sheetTitle: string, headers: string[], rows: XlsxCellValue[][]): Buffer {
  return buildXlsxWorkbookFromSheets([{ name: sheetTitle, headers, rows }]);
}
