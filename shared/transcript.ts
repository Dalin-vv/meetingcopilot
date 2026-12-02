/**
 * Transcript assembly: pure logic, unit-tested.
 * Lesson from Natively: STT can split one sentence into fragments — merge
 * same-speaker segments that arrive close together, capped in length.
 */

export interface TranscriptSegment {
  id: number;
  text: string;
  lang?: string;
  /** 'them' (system audio) | 'me' (microphone); default 'them' */
  speaker?: 'them' | 'me';
  /** inline Chinese translation (off-session, user-triggered) */
  translation?: string;
  translating?: boolean;
  /** Date.now() of speech start/end (from ASR timings) */
  startTs: number;
  endTs: number;
  /** end-to-end latency (speech end -> rendered), for the HUD */
  e2eMs?: number;
  inferMs?: number;
}

export interface AppendOptions {
  mergeWindowMs: number;
  maxMergedChars: number;
  maxSegments: number;
}

export const DEFAULT_APPEND_OPTIONS: AppendOptions = {
  mergeWindowMs: 2500,
  maxMergedChars: 600,
  maxSegments: 500,
};

/** A longer semantic window than bubble merging: pauses may split one ask. */
export const CONTINUOUS_UTTERANCE_GAP_MS = 7000;

export interface ContinuousUtterance {
  text: string;
  parts: string[];
  segmentIds: number[];
  startTs: number;
  endTs: number;
}

const CJK_RE = /[぀-ヿ㐀-鿿豈-﫿]/;

/**
 * Whether a finalized transcript should be treated as English for automatic
 * translation. Streaming/cloud ASR backends often omit `lang`, so fall back
 * to a conservative script ratio instead of silently disabling the feature.
 */
export function isEnglishTranscript(text: string, lang?: string): boolean {
  const normalized = (lang ?? '').trim().toLowerCase();
  if (normalized === 'english' || normalized === 'en' || normalized.startsWith('en-')) return true;
  if (normalized === 'chinese' || normalized === 'zh' || normalized.startsWith('zh-')) return false;

  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  const cjk = (text.match(/[぀-ヿ㐀-鿿豈-﫿]/g) ?? []).length;
  return latin >= 4 && latin >= cjk * 2;
}

/** Pure gate shared by the UI and tests for finalized subtitle auto-translation. */
export function shouldAutoTranslateTranscript(
  seg: Pick<TranscriptSegment, 'text' | 'lang' | 'speaker' | 'translation' | 'translating'>,
  enabled: boolean,
): boolean {
  return (
    enabled &&
    (seg.speaker ?? 'them') === 'them' &&
    !seg.translation &&
    !seg.translating &&
    isEnglishTranscript(seg.text, seg.lang)
  );
}

/** Join two texts; no space between CJK boundaries, single space otherwise. */
export function joinTexts(a: string, b: string): string {
  const left = a.trimEnd();
  const right = b.trimStart();
  if (!left) return right;
  if (!right) return left;
  const lc = left[left.length - 1];
  const rc = right[0];
  if (CJK_RE.test(lc) || CJK_RE.test(rc)) return left + right;
  return `${left} ${right}`;
}

/**
 * Append a segment, merging into the previous one when it arrives within
 * mergeWindowMs of the previous end and the merged text stays short enough.
 * Returns a NEW array (react-friendly); drops oldest beyond maxSegments.
 */
export function appendSegment(
  list: readonly TranscriptSegment[],
  seg: TranscriptSegment,
  opts: AppendOptions = DEFAULT_APPEND_OPTIONS,
): TranscriptSegment[] {
  const text = seg.text.trim();
  if (!text) return [...list];

  const last = list[list.length - 1];
  // only merge fragments from the SAME speaker (dual-channel: 对方 vs 我);
  // never into a bubble that is translated/translating (译文会与合并后原文错位)
  if (
    last &&
    (last.speaker ?? 'them') === (seg.speaker ?? 'them') &&
    !last.translation &&
    !last.translating
  ) {
    const gap = seg.startTs - last.endTs;
    const merged = joinTexts(last.text, text);
    // small negative gaps happen when pre-roll audio overlaps the previous tail
    if (gap >= -750 && gap <= opts.mergeWindowMs && merged.length <= opts.maxMergedChars) {
      const next = list.slice(0, -1);
      next.push({
        ...last,
        text: merged,
        endTs: seg.endTs,
        lang: seg.lang ?? last.lang,
        e2eMs: seg.e2eMs,
        inferMs: seg.inferMs,
      });
      return next;
    }
  }

  const next = [...list, { ...seg, text }];
  if (next.length > opts.maxSegments) next.splice(0, next.length - opts.maxSegments);
  return next;
}

/**
 * Collect the latest uninterrupted speech from the other party. UI bubbles
 * remain unchanged; this only supplies continuous-answer context. A candidate
 * speaking, a long silence, or the size caps starts a new semantic turn.
 */
export function collectContinuousUtterance(
  list: readonly TranscriptSegment[],
  maxGapMs = CONTINUOUS_UTTERANCE_GAP_MS,
  maxParts = 6,
  maxChars = 900,
): ContinuousUtterance | null {
  const last = list[list.length - 1];
  if (!last || (last.speaker ?? 'them') !== 'them') return null;

  const picked: TranscriptSegment[] = [last];
  let chars = last.text.length;
  for (let i = list.length - 2; i >= 0 && picked.length < maxParts; i--) {
    const previous = list[i];
    const newer = picked[0];
    if ((previous.speaker ?? 'them') !== 'them') break;
    const gap = newer.startTs - previous.endTs;
    if (gap < -750 || gap > maxGapMs || chars + previous.text.length > maxChars) break;
    picked.unshift(previous);
    chars += previous.text.length;
  }

  const parts = picked.map((seg) => seg.text.trim()).filter(Boolean);
  if (!parts.length) return null;
  return {
    text: parts.reduce((joined, part) => joinTexts(joined, part), ''),
    parts,
    segmentIds: picked.map((seg) => seg.id),
    startTs: picked[0].startTs,
    endTs: picked[picked.length - 1].endTs,
  };
}

/**
 * Next UI-unique segment id for a session's list. The worker's own segment
 * counter resets on every engine rebuild, so its ids DUPLICATE across the
 * lifetime of a persisted session — translations keyed by id then land on
 * every bubble sharing it (and React keys collide). Always derive the id
 * from what the session already holds.
 */
export function nextSegmentId(list: readonly TranscriptSegment[]): number {
  let max = 0;
  for (const s of list) if (s.id > max) max = s.id;
  return max + 1;
}

/** re-id a legacy list sequentially (heals persisted duplicate ids). */
export function reindexSegments(list: readonly TranscriptSegment[]): TranscriptSegment[] {
  return list.map((s, i) => ({ ...s, id: i + 1 }));
}

export interface ConversationExportLabels {
  transcript: string;
  answers: string;
  them: string;
  me: string;
  answer: string;
  exportedAt: string;
}

export interface ConversationExportTurn {
  label: string;
  text: string;
  status: 'streaming' | 'done' | 'error';
  error?: string;
}

/** Build a Markdown export with original transcript text and completed AI answers. */
export function formatConversationMarkdown(
  sessionName: string,
  segments: readonly TranscriptSegment[],
  turns: readonly ConversationExportTurn[],
  labels: ConversationExportLabels,
  locale: string,
  now: number = Date.now(),
): string {
  const lines = [
    `# ${sessionName.trim() || 'MeetingCopilot'}`,
    '',
    `${labels.exportedAt}: ${new Date(now).toLocaleString(locale, { hour12: false })}`,
    '',
  ];

  if (segments.length) {
    lines.push(`## ${labels.transcript}`, '');
    for (const seg of segments) {
      const role = (seg.speaker ?? 'them') === 'me' ? labels.me : labels.them;
      const time = new Date(seg.endTs).toLocaleTimeString(locale, { hour12: false });
      lines.push(`**[${time}] ${role}**`, '', seg.text.trim(), '');
    }
  }

  const completedTurns = turns.filter((turn) => turn.status !== 'streaming');
  if (completedTurns.length) {
    lines.push(`## ${labels.answers}`, '');
    for (const turn of completedTurns) {
      lines.push(
        `**${turn.label.trim()}**`,
        '',
        `${labels.answer}: ${turn.text.trim() || turn.error?.trim() || ''}`,
        '',
      );
    }
  }

  return lines.join('\n').trimEnd() + '\n';
}

/** p50/p95 helper for the latency HUD. */
export function percentile(values: readonly number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((x, y) => x - y);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
