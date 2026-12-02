/**
 * Deterministic document→text extraction for session material (resume / JD).
 * NO LLM / function calling — parsing is a pure I/O task and the main answer
 * path is latency-first (HANDOFF §5 P0-2). Scanned/image-only PDFs have no
 * text layer and yield '' — the renderer surfaces that as a warning.
 */
import { readFileSync } from 'fs';
import { extname } from 'path';

/** extensions offered in the pick dialog (parse support below must match) */
export const DOC_EXTENSIONS = ['md', 'markdown', 'txt', 'docx', 'pdf'];

/** collapse parser artifacts: CRLF, trailing spaces, 3+ consecutive newlines */
export function normalizeDocText(t: string): string {
  return t
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface PdfTextResultLike {
  text?: string;
  pages?: { text?: string }[];
}

interface PdfScreenshotResultLike {
  pages?: { dataUrl?: string }[];
}

export interface PdfParserLike {
  getText(params?: Record<string, unknown>): Promise<PdfTextResultLike>;
  getScreenshot?(params?: Record<string, unknown>): Promise<PdfScreenshotResultLike>;
  /** pdf-parse keeps the loaded PDF.js document here (TS-private, runtime property). */
  doc?: {
    numPages: number;
    getPage(pageNumber: number): Promise<{
      getTextContent(params?: Record<string, unknown>): Promise<{ items?: unknown[] }>;
    }>;
  };
}

/** Render every page for the opt-in vision OCR fallback. */
export async function renderPdfPagesForOcr(parser: PdfParserLike): Promise<string[]> {
  if (!parser.getScreenshot) return [];
  const result = await parser.getScreenshot({
    desiredWidth: 1600,
    imageBuffer: false,
    imageDataUrl: true,
  });
  return (result.pages ?? [])
    .map((page) => page.dataUrl ?? '')
    .filter((dataUrl) => dataUrl.startsWith('data:image/'));
}

/** Join raw PDF.js TextItems without depending on pdf-parse's layout layer. */
export function joinPdfTextItems(items: readonly unknown[]): string {
  let text = '';
  for (const item of items) {
    if (!item || typeof item !== 'object' || !('str' in item)) continue;
    const str = (item as { str?: unknown }).str;
    if (typeof str !== 'string' || !str) continue;
    text += str;
    text += (item as { hasEOL?: boolean }).hasEOL ? '\n' : ' ';
  }
  return normalizeDocText(text);
}

function resultText(result: PdfTextResultLike): string {
  const aggregate = normalizeDocText(result.text ?? '');
  if (aggregate) return aggregate;
  return normalizeDocText((result.pages ?? []).map((page) => page.text ?? '').join('\n'));
}

/**
 * pdf-parse v2's layout aggregation can return an empty string for PDFs whose
 * text layer uses unusual marked-content/font encodings. Retry with the
 * package's compatibility knobs, then read the already-loaded PDF.js TextItems
 * directly. A genuinely image-only/outlined PDF still correctly returns ''.
 */
export async function extractPdfParserText(parser: PdfParserLike): Promise<string> {
  const normal = resultText(await parser.getText({ pageJoiner: '' }));
  if (normal) return normal;

  const compatible = resultText(
    await parser.getText({
      pageJoiner: '',
      itemJoiner: ' ',
      lineEnforce: false,
      includeMarkedContent: true,
      disableNormalization: true,
    }),
  );
  if (compatible) return compatible;

  const doc = parser.doc;
  if (!doc) return '';
  const pages: string[] = [];
  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
    const page = await doc.getPage(pageNumber);
    const content = await page.getTextContent({ includeMarkedContent: true, disableNormalization: true });
    const text = joinPdfTextItems(content.items ?? []);
    if (text) pages.push(text);
  }
  return normalizeDocText(pages.join('\n\n'));
}

export async function extractDocText(filePath: string): Promise<string> {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.docx') {
    const mod: any = await import('mammoth');
    const mammoth = mod.default ?? mod;
    const r = await mammoth.extractRawText({ path: filePath });
    return normalizeDocText(r.value ?? '');
  }
  if (ext === '.pdf') {
    const mod: any = await import('pdf-parse');
    const PDFParse = mod.PDFParse ?? mod.default?.PDFParse;
    const parser = new PDFParse({
      data: new Uint8Array(readFileSync(filePath)),
      // Helps PDFs that reference system fonts or store content in XFA forms.
      useSystemFonts: true,
      enableXfa: true,
    });
    try {
      return await extractPdfParserText(parser);
    } finally {
      await parser.destroy();
    }
  }
  return normalizeDocText(readFileSync(filePath, 'utf8'));
}

/**
 * Render an otherwise textless PDF for OCR. Kept separate from extractDocText
 * so ordinary PDFs never pay the render cost and never leave the device.
 */
export async function extractPdfPagesForOcr(filePath: string): Promise<string[]> {
  const mod: any = await import('pdf-parse');
  const PDFParse = mod.PDFParse ?? mod.default?.PDFParse;
  const parser = new PDFParse({
    data: new Uint8Array(readFileSync(filePath)),
    useSystemFonts: true,
    enableXfa: true,
  });
  try {
    return await renderPdfPagesForOcr(parser);
  } finally {
    await parser.destroy();
  }
}
