import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  DOC_EXTENSIONS,
  extractDocText,
  extractPdfParserText,
  joinPdfTextItems,
  normalizeDocText,
  renderPdfPagesForOcr,
} from '../electron/docparse';

const FIX = join(__dirname, 'fixtures');

describe('extractDocText (deterministic resume/JD parsing)', () => {
  // mammoth/pdf-parse cold-load can exceed vitest default; observed 43 s+ on slow GitHub Windows runners
  it('reads a .docx via mammoth (zh + en)', { timeout: 120_000 }, async () => {
    const text = await extractDocText(join(FIX, 'sample.docx'));
    expect(text).toContain('Docx fixture resume');
    expect(text).toContain('项目经历：实时转录 whisper DirectML');
  });

  it('reads a .pdf via pdf-parse without page-number artifacts', { timeout: 120_000 }, async () => {
    const text = await extractDocText(join(FIX, 'sample.pdf'));
    expect(text).toContain('Resume PDF fixture: Python and SQL');
    expect(text).not.toContain('-- 1 of 1 --');
  });

  it('reads plain .md/.txt as utf8', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-doc-'));
    const p = join(dir, 'kb.md');
    writeFileSync(p, '# 简历\n\n项目：MeetingCopilot', 'utf8');
    expect(await extractDocText(p)).toBe('# 简历\n\n项目：MeetingCopilot');
  });

  it('advertised extensions match parse support', () => {
    expect(DOC_EXTENSIONS).toEqual(['md', 'markdown', 'txt', 'docx', 'pdf']);
  });
});

describe('normalizeDocText', () => {
  it('collapses CRLF, trailing spaces and 3+ newlines', () => {
    expect(normalizeDocText('a  \r\n\r\n\r\n\r\nb\t\n')).toBe('a\n\nb');
  });
  it('empty input (scanned pdf) stays empty', () => {
    expect(normalizeDocText('  \n \n')).toBe('');
  });
});

describe('PDF compatibility fallbacks', () => {
  it('retries empty aggregation with marked-content/font compatibility options', async () => {
    const calls: Record<string, unknown>[] = [];
    const text = await extractPdfParserText({
      getText: async (params = {}) => {
        calls.push(params);
        return calls.length === 1 ? { text: '', pages: [] } : { text: 'Recovered CV text' };
      },
    });
    expect(text).toBe('Recovered CV text');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      includeMarkedContent: true,
      disableNormalization: true,
      itemJoiner: ' ',
    });
  });

  it('falls back to raw PDF.js page TextItems when the wrapper stays empty', async () => {
    const text = await extractPdfParserText({
      getText: async () => ({ text: '', pages: [] }),
      doc: {
        numPages: 2,
        getPage: async (pageNumber) => ({
          getTextContent: async () => ({
            items:
              pageNumber === 1
                ? [{ str: 'Jialin Li', hasEOL: true }, { str: 'Experience' }]
                : [{ type: 'beginMarkedContent' }, { str: 'Python' }, { str: 'SQL', hasEOL: true }],
          }),
        }),
      },
    });
    expect(text).toContain('Jialin Li\nExperience');
    expect(text).toContain('Python SQL');
  });

  it('joins only real text items and preserves explicit line endings', () => {
    expect(joinPdfTextItems([{ str: 'A' }, null, { type: 'tag' }, { str: 'B', hasEOL: true }])).toBe('A B');
  });

  it('renders data URLs only when the explicit OCR fallback is requested', async () => {
    let params: Record<string, unknown> | undefined;
    const pages = await renderPdfPagesForOcr({
      getText: async () => ({ text: '' }),
      getScreenshot: async (nextParams) => {
        params = nextParams;
        return {
          pages: [
            { dataUrl: 'data:image/png;base64,abc' },
            { dataUrl: '' },
            { dataUrl: 'not-an-image' },
          ],
        };
      },
    });
    expect(params).toMatchObject({ desiredWidth: 1600, imageBuffer: false, imageDataUrl: true });
    expect(pages).toEqual(['data:image/png;base64,abc']);
  });
});
