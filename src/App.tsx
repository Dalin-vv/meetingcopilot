import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AnswerLang,
  AsrEvent,
  KbSlot,
  LlmAskPayload,
  PublicSettings,
  StoredSession,
} from '../shared/protocol';
import {
  appendSegment,
  collectContinuousUtterance,
  formatConversationMarkdown,
  nextSegmentId,
  percentile,
  reindexSegments,
  shouldAutoTranslateTranscript,
  type TranscriptSegment,
} from '../shared/transcript';
import { decideContinuousAnswer } from '../shared/textHeuristics';
import { captureKindForPlatform, clampWindowOpacity } from '../shared/platform';
import { deriveServiceHealth } from '../shared/healthState';
import { LoopbackCapture } from './audio/loopbackCapture';
import { MicCapture, listMics } from './audio/micCapture';
import { TranscriptPanel } from './components/TranscriptPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { ServiceHealthPanel } from './components/ServiceHealthPanel';
import { DiagnosticsPanel } from './components/DiagnosticsPanel';
import { HelpPanel } from './components/HelpPanel';
import { StatusBar } from './components/StatusBar';
import { AnswerSession, type AnswerTurn } from './components/AnswerSession';
import { I18nProvider, getDict, type Dict } from './i18n';

export interface AsrUiState {
  phase: 'loading' | 'ready' | 'error';
  ep?: string;
  gpuSuspect?: boolean;
  workerState: 'loading' | 'listening' | 'speech' | 'transcribing' | 'stopped';
  lastError?: string;
}

export interface HudStats {
  lastE2eMs?: number;
  lastInferMs?: number;
  p50?: number;
  p95?: number;
  count: number;
}

const MAX_TURNS = 200;
// v2: only the last 8 turns ride along verbatim — the rolling memo carries
// older context, keeping per-request tokens flat as the interview runs long
const HISTORY_TURNS = 8;

let seq = 0;
const uid = (p: string) => `${p}-${++seq}-${Date.now()}`;

function newSession(name: string): StoredSession {
  return { id: uid('s'), name, createdAt: Date.now(), turns: [], segments: [] };
}

/** legacy single-slot KB → resume slot (dual-slot material, P0-2) */
function migrateKbSlots(s: StoredSession, fallbackName: string): StoredSession {
  if (!s.kbText || s.resumeText) return s;
  const { kbName, kbText, ...rest } = s;
  return { ...rest, resumeName: kbName ?? fallbackName, resumeText: kbText };
}

/** first-question topic → a short session title */
function deriveName(text: string, fallback: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return fallback;
  return t.length > 14 ? t.slice(0, 14) + '…' : t;
}

export function App() {
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [asr, setAsr] = useState<AsrUiState>({ phase: 'loading', workerState: 'loading' });
  const [capturing, setCapturing] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showHealth, setShowHealth] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showHud, setShowHud] = useState(true);
  const [showOpacity, setShowOpacity] = useState(false);
  const [hud, setHud] = useState<HudStats>({ count: 0 });
  const [continuous, setContinuous] = useState(false);
  const [mics, setMics] = useState<{ deviceId: string; label: string }[]>([]);
  const [micActive, setMicActive] = useState(false);
  const [partials, setPartials] = useState<{ them?: string; me?: string }>({});
  const [sessions, setSessions] = useState<StoredSession[]>([]);
  const [currentId, setCurrentId] = useState<string>('');
  const [kbNotice, setKbNotice] = useState<string | null>(null);

  const loopbackRef = useRef<LoopbackCapture | null>(null);
  const themInputRef = useRef<MicCapture | null>(null);
  const micRef = useRef<MicCapture | null>(null);
  const settingsRef = useRef<PublicSettings | null>(null);
  const e2eSamples = useRef<number[]>([]);
  const sessionsRef = useRef<StoredSession[]>([]);
  const currentIdRef = useRef<string>('');
  const answerLangRef = useRef<AnswerLang>('chinese');
  const translationPending = useRef(new Set<string>());
  const continuousRoundRef = useRef<{
    sessionId: string;
    requestId: string;
    segmentIds: number[];
  } | null>(null);
  const loaded = useRef(false);

  // UI language: settings-driven; ref mirror so stable callbacks stay fresh
  const t = getDict(settings?.ui.lang);
  const tRef = useRef<Dict>(t);
  tRef.current = t;

  if (!loopbackRef.current) loopbackRef.current = new LoopbackCapture();
  if (!themInputRef.current) themInputRef.current = new MicCapture();
  if (!micRef.current) micRef.current = new MicCapture();
  settingsRef.current = settings;
  sessionsRef.current = sessions;
  currentIdRef.current = currentId;

  const current = useMemo(
    () => sessions.find((s) => s.id === currentId) ?? null,
    [sessions, currentId],
  );
  const segments = current?.segments ?? [];

  const patchSession = useCallback((id: string, fn: (s: StoredSession) => StoredSession) => {
    setSessions((list) => list.map((s) => (s.id === id ? fn(s) : s)));
  }, []);

  const appendTurn = useCallback(
    (sessionId: string, turn: AnswerTurn) => {
      patchSession(sessionId, (s) => {
        const turns = [...s.turns, turn];
        return { ...s, turns: turns.length > MAX_TURNS ? turns.slice(turns.length - MAX_TURNS) : turns };
      });
    },
    [patchSession],
  );

  const buildHistory = useCallback((excludeTurnId?: string): { role: 'user' | 'assistant'; content: string }[] => {
    const s = sessionsRef.current.find((x) => x.id === currentIdRef.current);
    if (!s) return [];
    const done = s.turns
      .filter((t) => t.id !== excludeTurnId && t.status === 'done' && t.kind !== 'translate')
      .slice(-HISTORY_TURNS);
    return done.flatMap((t) => [
      { role: 'user' as const, content: t.label },
      { role: 'assistant' as const, content: t.text },
    ]);
  }, []);

  /** current session's dual-slot material (resume / JD / rolling memo) */
  const currentMaterial = useCallback((): { resume?: string; jd?: string; memo?: string } => {
    const s = sessionsRef.current.find((x) => x.id === currentIdRef.current);
    return {
      resume: s?.resumeText || undefined,
      jd: s?.jdText || undefined,
      memo: s?.memo || undefined,
    };
  }, []);

  const exportCurrentConversation = useCallback(async (): Promise<boolean> => {
    if (!current || (!(current.segments?.length) && !current.turns.length)) return false;
    const content = formatConversationMarkdown(
      current.name,
      current.segments ?? [],
      current.turns,
      {
        transcript: t.transcript.exportTranscript,
        answers: t.transcript.exportAnswers,
        them: t.transcript.them,
        me: t.transcript.me,
        answer: t.transcript.exportAnswer,
        exportedAt: t.transcript.exportedAt,
      },
      t.locale,
    );
    const result = await window.mc.exportConversation({ suggestedName: current.name, content });
    return result.saved;
  }, [current, t]);

  /** P1-6: ask main to warm the DeepSeek prefix cache for the current material */
  const prewarm = useCallback(
    (immediate: boolean) => {
      const m = currentMaterial();
      window.mc.prewarm({ resume: m.resume, jd: m.jd, immediate });
    },
    [currentMaterial],
  );

  // P1-5: rolling memo — fold each finished Q&A in asynchronously, one update
  // at a time per session (promise chain), never on the answer critical path
  const memoChain = useRef(new Map<string, Promise<void>>());
  const enqueueMemoUpdate = useCallback(
    (sid: string, question: string, answer: string) => {
      if (!question.trim() || !answer.trim()) return;
      const prev = memoChain.current.get(sid) ?? Promise.resolve();
      const next = prev
        .then(async () => {
          const old = sessionsRef.current.find((x) => x.id === sid)?.memo ?? '';
          const memo = await window.mc.memoUpdate({ memo: old, question, answer });
          if (memo) patchSession(sid, (s) => ({ ...s, memo }));
        })
        .catch(() => {});
      memoChain.current.set(sid, next);
    },
    [patchSession],
  );

  /** auto-name a session from its first real question (once) */
  const maybeTitle = useCallback(
    (sid: string, text?: string) => {
      if (!text?.trim()) return;
      patchSession(sid, (s) =>
        s.titled ? s : { ...s, name: deriveName(text, tRef.current.app.newSession), titled: true },
      );
    },
    [patchSession],
  );

  const askLlm = useCallback(
    (
      mode: 'segment' | 'continuous' | 'free' | 'translate',
      text?: string,
      options: { replaceTurnId?: string } = {},
    ): string | undefined => {
      const sid = currentIdRef.current;
      if (!sid) return;
      const requestId = uid('req');
      const segs = sessionsRef.current.find((x) => x.id === sid)?.segments ?? [];
      // continuous: resolve the actual question NOW — the other party's latest
      // line — so the turn label (and thus session history) carries the real
      // question instead of a constant '对方最新发言' (v1 history-label bug)
      let question = text;
      if (mode === 'continuous' && !question?.trim()) {
        for (let i = segs.length - 1; i >= 0; i--) {
          if ((segs[i].speaker ?? 'them') === 'them') {
            question = segs[i].text;
            break;
          }
        }
      }
      const label = question ?? (mode === 'continuous' ? tRef.current.app.latestRemark : '');
      const nextTurn: AnswerTurn = { id: requestId, kind: mode, label, text: '', status: 'streaming' };
      if (options.replaceTurnId) {
        patchSession(sid, (s) => {
          const index = s.turns.findIndex((turn) => turn.id === options.replaceTurnId);
          if (index < 0) {
            const turns = [...s.turns, nextTurn];
            return { ...s, turns: turns.length > MAX_TURNS ? turns.slice(-MAX_TURNS) : turns };
          }
          const turns = [...s.turns];
          turns[index] = nextTurn;
          return { ...s, turns };
        });
      } else {
        appendTurn(sid, nextTurn);
      }
      if (mode === 'segment' || mode === 'free') maybeTitle(sid, text);
      const material = mode === 'translate' ? {} : currentMaterial();
      const payload: LlmAskPayload = {
        requestId,
        mode,
        question: mode === 'free' ? undefined : question,
        freeQuestion: mode === 'free' ? text : undefined,
        recentTranscript: segs.slice(-30).map((s) => s.text),
        answerLang: answerLangRef.current,
        history: mode === 'translate' ? undefined : buildHistory(options.replaceTurnId),
        ...material,
      };
      window.mc.llmAsk(payload);
      return requestId;
    },
    [appendTurn, buildHistory, currentMaterial, maybeTitle, patchSession],
  );

  const askShot = useCallback(
    (question: string, imageDataUrl?: string) => {
      const sid = currentIdRef.current;
      if (!sid) return;
      const requestId = uid('shot');
      appendTurn(sid, {
        id: requestId,
        kind: 'vision',
        label: question || tRef.current.app.readShot,
        text: '',
        status: 'streaming',
      });
      maybeTitle(sid, question || tRef.current.app.shotQuestion);
      const m = currentMaterial();
      const background = [m.resume, m.jd].filter(Boolean).join('\n\n') || undefined;
      window.mc.shotAsk({ requestId, question, background, imageDataUrl });
    },
    [appendTurn, currentMaterial, maybeTitle],
  );

  /** region screenshot flow (📷 button or hotkey): drag a region, then ask */
  const doRegionShot = useCallback(async () => {
    const img = await window.mc.pickRegion();
    if (img) askShot('', img);
  }, [askShot]);

  // ---- boot: load settings + sessions ----
  useEffect(() => {
    void window.mc.getSettings().then((s) => {
      setSettings(s);
      answerLangRef.current = s.llm.answerLang;
    });
    void window.mc.loadSessions().then((f) => {
      if (f.sessions.length) {
        // heal legacy duplicate segment ids (worker counter used to reset per
        // engine rebuild — translations then landed on multiple bubbles)
        setSessions(
          f.sessions.map((s) =>
            migrateKbSlots(
              { ...s, segments: reindexSegments(s.segments ?? []) },
              tRef.current.app.legacyKbName,
            ),
          ),
        );
        setCurrentId(f.currentId && f.sessions.some((s) => s.id === f.currentId) ? f.currentId : f.sessions[0].id);
      } else {
        const s = newSession(tRef.current.app.sessionN(1));
        setSessions([s]);
        setCurrentId(s.id);
      }
      loaded.current = true;
    });

    const handleAsrEvent = (ev: AsrEvent) => {
      if (ev.kind === 'ready') {
        setAsr((s) => ({ ...s, phase: 'ready', ep: ev.ep, gpuSuspect: ev.gpuSuspect, workerState: 'listening' }));
      } else if (ev.kind === 'status') {
        setAsr((s) => ({ ...s, workerState: ev.state }));
      } else if (ev.kind === 'error') {
        setAsr((s) => ({ ...s, phase: ev.fatal ? 'error' : s.phase, lastError: ev.message }));
      } else if (ev.kind === 'partial') {
        setPartials((p) => ({ ...p, [ev.speaker]: ev.text }));
      } else if (ev.kind === 'segment') {
        setPartials((p) => ({ ...p, [ev.speaker]: undefined })); // final replaces the live partial
        const e2eMs = Date.now() - ev.timings.speechEndTs;
        const inferMs = ev.timings.inferEndTs - ev.timings.inferStartTs;
        e2eSamples.current.push(e2eMs);
        if (e2eSamples.current.length > 200) e2eSamples.current.shift();
        setHud({
          lastE2eMs: e2eMs,
          lastInferMs: inferMs,
          p50: percentile(e2eSamples.current, 50),
          p95: percentile(e2eSamples.current, 95),
          count: e2eSamples.current.length,
        });
        const sid = currentIdRef.current;
        const existing = sessionsRef.current.find((s) => s.id === sid)?.segments ?? [];
        const incoming: TranscriptSegment = {
          // NOT ev.id: the worker counter resets per engine rebuild,
          // duplicating ids inside a persisted session
          id: nextSegmentId(existing),
          text: ev.text,
          lang: ev.lang,
          speaker: ev.speaker,
          startTs: ev.timings.speechStartTs,
          endTs: ev.timings.speechEndTs,
          e2eMs,
          inferMs,
        };
        const preview = appendSegment(existing, incoming);
        setSessions((list) =>
          list.map((s) =>
            s.id === sid
              ? {
                  ...s,
                  segments: appendSegment(s.segments ?? [], incoming),
                }
              : s,
          ),
        );
        const finalized = preview[preview.length - 1];
        if (finalized && shouldAutoTranslateTranscript(finalized, !!settingsRef.current?.llm.autoTranslate)) {
          translateSegment(finalized);
        }
      }
    };
    const off = window.mc.onAsrEvent(handleAsrEvent);
    // instant-ready cloud engines emit ready/status BEFORE this subscription
    // exists — pull the last ones so the UI never sticks at "模型加载中"
    void window.mc.asrReplay().then(({ ready, status }) => {
      if (ready) handleAsrEvent(ready);
      if (status) handleAsrEvent(status);
    });

    const offLlm = window.mc.onLlmEvent((ev) => {
      setSessions((list) =>
        list.map((s) => ({
          ...s,
          turns: s.turns.map((t) => {
            if (t.id !== ev.requestId) return t;
            if (ev.kind === 'delta') return { ...t, text: t.text + ev.text };
            if (ev.kind === 'done') return { ...t, text: ev.text || t.text, status: 'done' };
            return { ...t, status: 'error', error: ev.message };
          }),
        })),
      );
      // fold finished ANSWER turns into the session memo (async, off-path);
      // translate/vision turns are not interview Q&A
      if (ev.kind === 'done') {
        const s = sessionsRef.current.find((x) => x.turns.some((t) => t.id === ev.requestId));
        const t = s?.turns.find((x) => x.id === ev.requestId);
        if (s && t && (t.kind === 'segment' || t.kind === 'continuous' || t.kind === 'free')) {
          enqueueMemoUpdate(s.id, t.label, ev.text || t.text);
        }
      }
    });

    const offShot = window.mc.onShotHotkey(() => void doRegionShot());

    window.__mcAutoStart = () => void startCapture();
    // visual-QA hooks (MC_MAIN_SHOT in electron/main.ts): open a panel from the
    // main process so it can be screenshotted
    window.__mcOpenSettings = () => setShowSettings(true);
    window.__mcOpenHelp = () => setShowHelp(true);
    return () => {
      off();
      offLlm();
      offShot();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- persist sessions (debounced) ----
  useEffect(() => {
    if (!loaded.current) return;
    const t = setTimeout(() => window.mc.saveSessions({ sessions, currentId }), 400);
    return () => clearTimeout(t);
  }, [sessions, currentId]);

  // ---- apply UI theme + answer font scale to the document root ----
  useEffect(() => {
    const ui = settings?.ui;
    if (!ui) return;
    document.documentElement.dataset.fontScale = ui.fontScale ?? 'medium';
    const apply = () => {
      const mode = ui.theme ?? 'dark';
      const dark =
        mode === 'system' ? window.matchMedia('(prefers-color-scheme: dark)').matches : mode === 'dark';
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    };
    apply();
    if ((ui.theme ?? 'dark') !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [settings]);

  // auto-dismiss the KB parse notice
  useEffect(() => {
    if (!kbNotice) return;
    const t = setTimeout(() => setKbNotice(null), 8000);
    return () => clearTimeout(t);
  }, [kbNotice]);

  // switching sessions swaps the material → prefix dirty (reheats if capturing)
  useEffect(() => {
    if (!loaded.current || !currentId) return;
    prewarm(false);
  }, [currentId, prewarm]);

  // Continuous mode: collect a short same-speaker semantic window rather than
  // treating every ASR final as a new question. A clear ask responds quickly;
  // an incomplete ending waits longer so the next final can cancel the timer.
  // If that continuation belongs to the same window, cancel and replace the
  // existing turn in place — the UI keeps one answer for one interviewer turn.
  const lastSeg = segments.length ? segments[segments.length - 1] : null;
  const continuousUtterance = useMemo(() => collectContinuousUtterance(segments), [segments]);
  const continuousUtteranceKey = continuousUtterance
    ? `${continuousUtterance.segmentIds.join(',')}:${continuousUtterance.endTs}`
    : '';
  useEffect(() => {
    if (!continuous || !lastSeg || !continuousUtterance) {
      if (lastSeg && (lastSeg.speaker ?? 'them') !== 'them') continuousRoundRef.current = null;
      return;
    }
    const decision = decideContinuousAnswer(continuousUtterance.parts);
    if (decision.action === 'ignore') return;

    const timer = setTimeout(() => {
      const previous = continuousRoundRef.current;
      const sameRound =
        previous?.sessionId === currentIdRef.current &&
        previous.segmentIds.some((id) => continuousUtterance.segmentIds.includes(id));
      const replaceTurnId = sameRound ? previous.requestId : undefined;
      if (replaceTurnId) window.mc.llmCancel(replaceTurnId);
      const requestId = askLlm('continuous', continuousUtterance.text, { replaceTurnId });
      if (requestId) {
        continuousRoundRef.current = {
          sessionId: currentIdRef.current,
          requestId,
          segmentIds: continuousUtterance.segmentIds,
        };
      }
    }, decision.delayMs);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [continuous, currentId, continuousUtteranceKey]);

  // Windows: Electron system loopback. macOS/Linux: selected ordinary input
  // (typically a virtual audio device for meeting/system audio).
  const startCapture = useCallback(async () => {
    const inputMode = captureKindForPlatform(window.mc.platform) === 'input';
    const cap = inputMode ? themInputRef.current! : loopbackRef.current!;
    if (cap.running) return;
    try {
      if (inputMode) {
        await themInputRef.current!.start(
          settingsRef.current?.audio.themDeviceId,
          (buf, ts) => window.mc.sendPcm(buf, ts, 'them'),
          { audioProcessing: false },
        );
        void listMics().then(setMics).catch(() => undefined);
      } else {
        await loopbackRef.current!.start((buf, ts) => window.mc.sendPcm(buf, ts, 'them'));
      }
      window.mc.captureStarted();
      setCapturing(true);
      prewarm(true); // ▶ = the meeting starts — build the KV prefix cache now
    } catch (e) {
      setAsr((s) => ({ ...s, lastError: tRef.current.app.captureStartFail((e as Error).message) }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const stopCapture = useCallback(async () => {
    const cap =
      captureKindForPlatform(window.mc.platform) === 'input'
        ? themInputRef.current!
        : loopbackRef.current!;
    await cap.stop();
    window.mc.captureStopped();
    setCapturing(false);
  }, []);

  // 🎤 独立麦克风采集：只转麦克风(我)，与系统声音互不影响，按钮直接控制起停
  const toggleMicCapture = useCallback(async () => {
    const mic = micRef.current!;
    if (mic.running) {
      await mic.stop();
      setMicActive(false);
      return;
    }
    try {
      await mic.start(settings?.audio.micDeviceId, (buf, ts) => window.mc.sendPcm(buf, ts, 'me'));
      setMicActive(true);
      if (mics.length === 0) void listMics().then(setMics);
    } catch (e) {
      setAsr((s) => ({ ...s, lastError: tRef.current.app.micStartFail((e as Error).message) }));
    }
  }, [settings, mics]);

  const setSeg = useCallback(
    (segId: number, patch: Partial<TranscriptSegment>, sid = currentIdRef.current) => {
      setSessions((list) =>
        list.map((s) =>
          s.id === sid
            ? { ...s, segments: (s.segments ?? []).map((g) => (g.id === segId ? { ...g, ...patch } : g)) }
            : s,
        ),
      );
    },
    [],
  );

  const translateSegment = useCallback(
    (seg: TranscriptSegment) => {
      const sid = currentIdRef.current;
      const key = `${sid}:${seg.id}`;
      if (seg.translating || seg.translation || translationPending.current.has(key)) return;
      translationPending.current.add(key);
      setSeg(seg.id, { translating: true }, sid);
      window.mc
        .translate(seg.text)
        .then((zh) => setSeg(seg.id, { translation: zh, translating: false }, sid))
        .catch(() => setSeg(seg.id, { translation: tRef.current.app.translateFail, translating: false }, sid))
        .finally(() => translationPending.current.delete(key));
    },
    [setSeg],
  );

  const toggleStealth = useCallback(async () => {
    if (!settings) return;
    const on = await window.mc.setStealth(!settings.ui.stealth);
    setSettings({ ...settings, ui: { ...settings.ui, stealth: on } });
  }, [settings]);

  const toggleAnswerLang = useCallback(async () => {
    if (!settings) return;
    const next: AnswerLang = settings.llm.answerLang === 'chinese' ? 'english' : 'chinese';
    answerLangRef.current = next;
    const updated = await window.mc.setSettings({ llm: { answerLang: next } });
    setSettings(updated);
    answerLangRef.current = updated.llm.answerLang;
    prewarm(false); // lang is part of the stable prefix → mark dirty / reheat
  }, [settings, prewarm]);

  const toggleAutoTranslate = useCallback(async () => {
    if (!settings) return;
    const updated = await window.mc.setSettings({
      llm: { autoTranslate: !settings.llm.autoTranslate },
    });
    settingsRef.current = updated;
    setSettings(updated);
  }, [settings]);

  const toggleAnswerModel = useCallback(async () => {
    if (!settings) return;
    const updated = await window.mc.setSettings({ llm: { answerWithVision: !settings.llm.answerWithVision } });
    setSettings(updated);
  }, [settings]);

  const changeWindowOpacity = useCallback((percent: number) => {
    const opacity = clampWindowOpacity(percent / 100);
    setSettings((current) => {
      if (!current) return current;
      const optimistic = { ...current, ui: { ...current.ui, opacity } };
      settingsRef.current = optimistic;
      return optimistic;
    });
    void window.mc.setSettings({ ui: { opacity } }).then((updated) => {
      settingsRef.current = updated;
      // Do not let an older IPC response move a slider that the user has
      // already dragged again; the latest response will commit that value.
      setSettings((current) => (current?.ui.opacity === opacity ? updated : current));
    });
  }, []);

  const selectMic = useCallback(
    async (deviceId: string) => {
      const updated = await window.mc.setSettings({ audio: { micDeviceId: deviceId || undefined } });
      setSettings(updated);
      // if the mic is currently on, restart it on the newly chosen device
      const mic = micRef.current!;
      if (mic.running) {
        await mic.stop();
        await mic
          .start(deviceId || undefined, (buf, ts) => window.mc.sendPcm(buf, ts, 'me'))
          .catch(() => setMicActive(false));
      }
    },
    [],
  );

  const selectThemInput = useCallback(async (deviceId: string) => {
    const updated = await window.mc.setSettings({ audio: { themDeviceId: deviceId || undefined } });
    setSettings(updated);
    settingsRef.current = updated;
    const input = themInputRef.current!;
    if (input.running) {
      await input.stop();
      await input
        .start(
          deviceId || undefined,
          (buf, ts) => window.mc.sendPcm(buf, ts, 'them'),
          { audioProcessing: false },
        )
        .catch((e) => {
          window.mc.captureStopped();
          setCapturing(false);
          setAsr((s) => ({ ...s, lastError: tRef.current.app.themInputSwitchFail((e as Error).message) }));
        });
    }
  }, []);

  const clearTranscript = useCallback(() => {
    continuousRoundRef.current = null;
    patchSession(currentIdRef.current, (s) => ({ ...s, segments: [] }));
  }, [patchSession]);

  const cancelTurn = useCallback(
    (id: string) => {
      window.mc.llmCancel(id);
      patchSession(currentIdRef.current, (s) => ({
        ...s,
        turns: s.turns.map((t) => (t.id === id ? { ...t, status: 'done' } : t)),
      }));
    },
    [patchSession],
  );

  const createSession = useCallback(() => {
    const s = newSession(tRef.current.app.sessionN(sessionsRef.current.length + 1));
    setSessions((list) => [...list, s]);
    setCurrentId(s.id);
  }, []);

  const deleteSession = useCallback((id: string) => {
    setSessions((list) => {
      const next = list.filter((s) => s.id !== id);
      if (next.length === 0) {
        const s = newSession(tRef.current.app.sessionN(1));
        setCurrentId(s.id);
        return [s];
      }
      setCurrentId((cur) => (cur === id ? next[0].id : cur));
      return next;
    });
  }, []);

  const renameSession = useCallback(
    (id: string, name: string) => {
      patchSession(id, (s) => ({ ...s, name: name.trim() || s.name, titled: true }));
    },
    [patchSession],
  );

  /** the overlays are mutually exclusive: one panel at a time, never stacked */
  const closePanels = useCallback(() => {
    setShowSettings(false);
    setShowHealth(false);
    setShowDiagnostics(false);
    setShowHelp(false);
  }, []);

  /**
   * Tray menu -> renderer (Phase 4 §A). Main only forwards what it cannot do
   * itself, and it has already made the window visible. 开始/停止转写
   * deliberately runs the SAME code path as the title-bar button, readiness
   * gate included, so the two can never disagree. Re-subscribed whenever that
   * state changes — cheaper and less error-prone than a fistful of refs.
   */
  useEffect(() => {
    return window.mc.onTrayCommand(({ command }) => {
      switch (command) {
        case 'toggle-capture':
          if (capturing) void stopCapture();
          else if (asr.phase === 'ready') void startCapture();
          return;
        case 'new-session':
          createSession();
          return;
        case 'open-settings':
          closePanels();
          setShowSettings(true);
          return;
        case 'open-health':
          closePanels();
          setShowHealth(true);
          return;
        case 'open-help':
          closePanels();
          setShowHelp(true);
          return;
      }
    });
  }, [capturing, asr.phase, startCapture, stopCapture, createSession, closePanels]);

  const pickKb = useCallback(
    async (slot: KbSlot) => {
      const r = await window.mc.pickKnowledge(slot);
      if (!r) return;
      if (!r.text.trim()) {
        // deterministic parsers return '' for scanned/image-only PDFs
        setKbNotice(tRef.current.app.kbNoText(r.name));
        return;
      }
      setKbNotice(null);
      patchSession(currentIdRef.current, (s) =>
        slot === 'resume'
          ? { ...s, resumeName: r.name, resumeText: r.text }
          : { ...s, jdName: r.name, jdText: r.text },
      );
      // material changed → reheat the prefix cache with the fresh bytes;
      // patchSession is async (React state), so pass the new slots directly
      window.mc.prewarm({
        resume: slot === 'resume' ? r.text : currentMaterial().resume,
        jd: slot === 'jd' ? r.text : currentMaterial().jd,
        immediate: true,
      });
    },
    [patchSession, currentMaterial],
  );

  const clearKb = useCallback(
    (slot: KbSlot) => {
      patchSession(currentIdRef.current, (s) =>
        slot === 'resume'
          ? { ...s, resumeName: undefined, resumeText: undefined }
          : { ...s, jdName: undefined, jdText: undefined },
      );
      // prefix went stale; reheats now if capturing, else at the next ▶
      window.mc.prewarm({
        resume: slot === 'resume' ? undefined : currentMaterial().resume,
        jd: slot === 'jd' ? undefined : currentMaterial().jd,
      });
    },
    [patchSession, currentMaterial],
  );

  /** the v1 -> v2 migration marks hand-configured profiles; show the notice
   * once until the user dismisses it (persisted in onboarding state) */
  const showUpgradeNotice =
    !!settings &&
    settings.version === 2 &&
    settings.onboarding.completed &&
    !!settings.onboarding.migratedFromV1 &&
    !settings.onboarding.dismissedUpgradePrompt;

  const dismissUpgradeNotice = async () => {
    const onboarding = await window.mc.saveOnboardingProgress({ dismissedUpgradePrompt: true });
    setSettings((s) => (s ? { ...s, onboarding } : s));
  };

  const visionReady =
    !!settings?.llm.answerWithVision &&
    !!settings?.vision.baseUrl &&
    !!settings?.vision.model &&
    !!settings?.vision.apiKeySet;

  /**
   * One derivation for the status chips, the health panel and the answer
   * gating (shared/healthState.ts). A missing LLM key disables the answer
   * buttons with an explanation instead of letting every click produce the
   * same main-process error turn — but it never blocks transcription.
   */
  const health = useMemo(
    () => (settings ? deriveServiceHealth({ settings, asr, capturing }) : null),
    [settings, asr, capturing],
  );
  const answersReady = health?.answersAvailable ?? true;

  return (
    <I18nProvider lang={settings?.ui.lang}>
    <div className="app">
      <aside className="sidebar" aria-label={settings?.ui.lang === 'en' ? 'Main navigation' : '主导航'}>
        <div className="sidebar-brand">
          <span className="brand-mark" aria-hidden="true">核</span>
          <span className="brand-copy">
            <strong>语核AI</strong>
            <small>智能面试工作台</small>
          </span>
        </div>
        <div className="sidebar-label">{settings?.ui.lang === 'en' ? 'Workspace' : '工作区'}</div>
        <button
          className={showSettings || showHealth || showDiagnostics || showHelp ? 'sidebar-item' : 'sidebar-item is-active'}
          type="button"
          onClick={closePanels}
        >
          <span aria-hidden="true">◈</span>
          <span>{settings?.ui.lang === 'en' ? 'Live assistant' : '实时助手'}</span>
        </button>
        <button
          className={showSettings ? 'sidebar-item is-active' : 'sidebar-item'}
          type="button"
          onClick={() => {
            const next = !showSettings;
            closePanels();
            setShowSettings(next);
          }}
        >
          <span aria-hidden="true">⚙</span>
          <span>{settings?.ui.lang === 'en' ? 'Settings' : '设置'}</span>
        </button>
        <button
          className={showHelp ? 'sidebar-item is-active' : 'sidebar-item'}
          type="button"
          onClick={() => {
            closePanels();
            setShowHelp(true);
          }}
        >
          <span aria-hidden="true">?</span>
          <span>{settings?.ui.lang === 'en' ? 'Help' : '帮助中心'}</span>
        </button>
        <div className="sidebar-bottom">
          <div className="sidebar-note">
            <span className="sidebar-note-dot" />
            <div>
              <strong>{capturing ? (settings?.ui.lang === 'en' ? 'Listening' : '正在聆听') : (settings?.ui.lang === 'en' ? 'Ready' : '准备就绪')}</strong>
              <small>{settings?.ui.lang === 'en' ? 'Local-first workspace' : '本地优先 · 隐私保护'}</small>
            </div>
          </div>
          <div className="sidebar-license">Apache-2.0 · Open Source</div>
        </div>
      </aside>
      <div className="app-main">
      <header className="titlebar">
        <div className="titlebar-actions">
          <div className="toolbar-group toolbar-primary-actions">
            <button
              className={capturing ? 'btn top-action btn-live' : 'btn top-action btn-primary'}
              onClick={() => (capturing ? void stopCapture() : void startCapture())}
              disabled={asr.phase !== 'ready'}
              title={
                captureKindForPlatform(window.mc.platform) === 'loopback'
                  ? capturing
                    ? t.titlebar.stopTitle
                    : t.titlebar.startTitle
                  : capturing
                    ? t.titlebar.stopInputTitle
                    : t.titlebar.startInputTitle
              }
            >
              <span className="top-action-icon" aria-hidden="true">{capturing ? '■' : '▶'}</span>
              <span>{capturing ? (settings?.ui.lang === 'en' ? 'Stop' : '停止识别') : (settings?.ui.lang === 'en' ? 'Start' : '开始识别')}</span>
            </button>
            <button
              className={continuous ? 'btn top-action btn-on' : 'btn top-action'}
              onClick={() => setContinuous((v) => !v)}
              title={t.titlebar.continuousTitle}
              aria-pressed={continuous}
            >
              <span className="top-action-icon" aria-hidden="true">✦</span>
              <span>{settings?.ui.lang === 'en' ? 'Auto answer' : 'AI 自动回答'}</span>
              <span className="top-action-state">{continuous ? (settings?.ui.lang === 'en' ? 'On' : '开') : (settings?.ui.lang === 'en' ? 'Off' : '关')}</span>
            </button>
            <button
              className={settings?.llm.autoTranslate ? 'btn top-action btn-on' : 'btn top-action'}
              onClick={() => void toggleAutoTranslate()}
              title={t.titlebar.autoTranslateTitle}
              aria-pressed={!!settings?.llm.autoTranslate}
            >
              <span className="top-action-icon" aria-hidden="true">译</span>
              <span>{settings?.ui.lang === 'en' ? 'Live translate' : '实时翻译'}</span>
              <span className="top-action-state">{settings?.llm.autoTranslate ? (settings?.ui.lang === 'en' ? 'On' : '开') : (settings?.ui.lang === 'en' ? 'Off' : '关')}</span>
            </button>
            <button className="btn top-action" onClick={() => void toggleAnswerLang()} title={t.titlebar.answerLangTitle}>
              <span className="top-action-icon" aria-hidden="true">文</span>
              <span>{settings?.ui.lang === 'en' ? 'Answer' : '回答语言'}</span>
              <span className="top-action-value">{settings?.llm.answerLang === 'english' ? 'EN' : '中文'}</span>
            </button>
          </div>

          <details className="tools-menu">
            <summary className="btn top-action tools-menu-trigger">
              <span className="top-action-icon" aria-hidden="true">•••</span>
              <span>{settings?.ui.lang === 'en' ? 'More tools' : '更多工具'}</span>
            </summary>
            <div className="tools-dropdown">
              <div className="tools-dropdown-title">{settings?.ui.lang === 'en' ? 'Input' : '音频输入'}</div>
              {captureKindForPlatform(window.mc.platform) === 'input' && mics.length > 0 && (
                <label className="tools-field">
                  <span>{settings?.ui.lang === 'en' ? 'Meeting audio' : '会议音频'}</span>
                  <select
                    className="mic-select"
                    value={settings?.audio.themDeviceId ?? ''}
                    onChange={(e) => void selectThemInput(e.target.value)}
                    title={t.titlebar.themDeviceTitle}
                  >
                    <option value="">{t.titlebar.themDeviceDefault}</option>
                    {mics.map((m) => (
                      <option key={m.deviceId} value={m.deviceId}>
                        {(m.label || t.titlebar.themDeviceDefault).slice(0, 24)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="tools-row">
                <button
                  className={micActive ? 'btn tool-button btn-on' : 'btn tool-button'}
                  onClick={() => void toggleMicCapture()}
                  title={t.titlebar.micTitle}
                >
                  <span aria-hidden="true">🎤</span>
                  <span>{settings?.ui.lang === 'en' ? 'Microphone input' : '麦克风输入'}</span>
                  <span className="tool-state">{micActive ? (settings?.ui.lang === 'en' ? 'On' : '开') : (settings?.ui.lang === 'en' ? 'Off' : '关')}</span>
                </button>
                {micActive && mics.length > 0 && (
                  <select
                    className="mic-select tools-select"
                    value={settings?.audio.micDeviceId ?? ''}
                    onChange={(e) => void selectMic(e.target.value)}
                    title={t.titlebar.micDeviceTitle}
                  >
                    <option value="">{t.titlebar.micDefault}</option>
                    {mics.map((m) => (
                      <option key={m.deviceId} value={m.deviceId}>
                        {(m.label || t.titlebar.micDefault).slice(0, 24)}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="tools-dropdown-title">{settings?.ui.lang === 'en' ? 'Display' : '显示工具'}</div>
              <div className="tools-grid">
                <button
                  className={!settings?.llm.answerWithVision ? 'btn tool-button btn-on' : 'btn tool-button'}
                  onClick={() => void toggleAnswerModel()}
                  title={t.titlebar.modelTitle}
                >
                  <span aria-hidden="true">▤</span>
                  <span>{settings?.ui.lang === 'en' ? 'Text-only view' : '纯文本视图'}</span>
                  <span className="tool-state">{!settings?.llm.answerWithVision ? (settings?.ui.lang === 'en' ? 'On' : '开') : (settings?.ui.lang === 'en' ? 'Off' : '关')}</span>
                </button>
                <button className={showHud ? 'btn tool-button btn-on' : 'btn tool-button'} onClick={() => setShowHud((v) => !v)} title={t.titlebar.hudTitle}>
                  <span aria-hidden="true">▱</span>
                  <span>{settings?.ui.lang === 'en' ? 'Subtitle HUD' : '字幕浮窗'}</span>
                  <span className="tool-state">{showHud ? (settings?.ui.lang === 'en' ? 'On' : '开') : (settings?.ui.lang === 'en' ? 'Off' : '关')}</span>
                </button>
                <button
                  className={settings?.ui.stealth ? 'btn tool-button btn-on' : 'btn tool-button'}
                  onClick={() => void toggleStealth()}
                  title={window.mc.platform === 'darwin' ? t.titlebar.stealthMacTitle : t.titlebar.stealthTitle}
                >
                  <span aria-hidden="true">◉</span>
                  <span>{settings?.ui.lang === 'en' ? 'Stealth mode' : '隐身模式'}</span>
                  <span className="tool-state">{settings?.ui.stealth ? (settings?.ui.lang === 'en' ? 'On' : '开') : (settings?.ui.lang === 'en' ? 'Off' : '关')}</span>
                </button>
                <button
                  className={showOpacity ? 'btn tool-button btn-on' : 'btn tool-button'}
                  onClick={() => setShowOpacity((visible) => !visible)}
                  title={t.titlebar.opacityTitle}
                >
                  <span aria-hidden="true">◐</span>
                  <span>{settings?.ui.lang === 'en' ? 'Opacity' : '透明度'}</span>
                  <span className="tool-state">{Math.round((settings?.ui.opacity ?? 0.94) * 100)}%</span>
                </button>
              </div>
              {showOpacity && (
                <div className="opacity-popover tools-opacity">
                  <label htmlFor="window-opacity">{t.titlebar.opacityRangeLabel}</label>
                  <input
                    id="window-opacity"
                    type="range"
                    min="50"
                    max="100"
                    step="1"
                    value={Math.round((settings?.ui.opacity ?? 0.94) * 100)}
                    onChange={(e) => changeWindowOpacity(Number(e.target.value))}
                  />
                  <span>{Math.round((settings?.ui.opacity ?? 0.94) * 100)}%</span>
                </div>
              )}
            </div>
          </details>

          <div className="toolbar-group toolbar-window">
            <button className="btn window-button" onClick={() => window.mc.hide()} title={t.titlebar.hideTitle}>
              —
            </button>
            <button className="btn window-button btn-close" onClick={() => window.mc.quit()} title={t.titlebar.quitTitle}>
              ✕
            </button>
          </div>
        </div>
      </header>

      {/* grandfathered users (settings.json predates the wizard) get one
          dismissible pointer at the new wizard; wizard-created profiles never
          carry onboarding.migratedFromV1, so they never see it */}
      {showUpgradeNotice && (
        <div className="upgrade-banner">
          <span>{t.app.upgradeNotice}</span>
          <button className="btn btn-sm btn-primary" onClick={() => void window.mc.rerunOnboarding()}>
            {t.app.upgradeCheck}
          </button>
          <button className="btn btn-sm" onClick={() => void dismissUpgradeNotice()}>
            {t.app.upgradeSkip}
          </button>
        </div>
      )}

      {showHealth && settings && health && (
        <ServiceHealthPanel
          settings={settings}
          health={health}
          onClose={() => setShowHealth(false)}
          onOpenSettings={() => {
            setShowHealth(false);
            setShowSettings(true);
          }}
          onOpenDiagnostics={() => {
            setShowHealth(false);
            setShowDiagnostics(true);
          }}
          onSettingsRefreshed={setSettings}
        />
      )}

      {showDiagnostics && <DiagnosticsPanel onClose={() => setShowDiagnostics(false)} />}

      {showHelp && (
        <HelpPanel
          onClose={() => setShowHelp(false)}
          onOpenSettings={() => {
            setShowHelp(false);
            setShowSettings(true);
          }}
          onOpenDiagnostics={() => {
            setShowHelp(false);
            setShowDiagnostics(true);
          }}
        />
      )}

      {showSettings && settings && (
        <SettingsPanel
          settings={settings}
          onSaved={(s) => {
            setSettings(s);
            answerLangRef.current = s.llm.answerLang;
            setShowSettings(false);
          }}
          onClose={() => setShowSettings(false)}
          onRerunWizard={() => {
            setShowSettings(false);
            void window.mc.rerunOnboarding();
          }}
          onOpenDiagnostics={() => {
            setShowSettings(false);
            setShowDiagnostics(true);
          }}
          onOpenHelp={() => {
            setShowSettings(false);
            setShowHelp(true);
          }}
        />
      )}

      <div className="panes">
          <TranscriptPanel
            segments={segments}
            partials={partials}
            answersReady={answersReady}
            answersHint={t.health.answersDisabled}
            onAsk={(text) => askLlm('segment', text)}
            onTranslate={translateSegment}
            onExport={exportCurrentConversation}
            exportEnabled={!!current && (segments.length > 0 || current.turns.length > 0)}
            onClear={clearTranscript}
          />
          <AnswerSession
            sessions={sessions}
            currentId={currentId}
            turns={current?.turns ?? []}
            resumeName={current?.resumeName}
            resumeChars={current?.resumeText?.length ?? 0}
            jdName={current?.jdName}
            jdChars={current?.jdText?.length ?? 0}
            notice={kbNotice}
            visionReady={visionReady}
            answersReady={answersReady}
            answersHint={t.health.answersDisabled}
            onSwitch={setCurrentId}
            onNew={createSession}
            onDelete={deleteSession}
            onRename={renameSession}
            onPickKb={(slot) => void pickKb(slot)}
            onClearKb={clearKb}
            onCancel={cancelTurn}
            onClear={() => patchSession(currentIdRef.current, (s) => ({ ...s, turns: [] }))}
            onFreeAsk={(q) => askLlm('free', q)}
            onShotAsk={askShot}
          />
      </div>

      <StatusBar
        asr={asr}
        capturing={capturing}
        hud={showHud ? hud : undefined}
        health={health ?? undefined}
        onOpenHealth={() => setShowHealth((v) => !v)}
      />
      </div>
    </div>
    </I18nProvider>
  );
}
